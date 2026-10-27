import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { executionObservation, diagnosticFixture } from '../../tools/validation/execution-diagnostics.ts';

export interface TestResourceOwner {
  schemaVersion: 1;
  resource: string;
  token: string;
  pid: number;
  processEntry?: unknown;
}

export interface TestResourceOptions {
  root?: string;
  signal?: AbortSignal;
  onWait?(owner: TestResourceOwner): unknown;
}

function hasCode(error: unknown, code: string): error is { code: string; cause?: unknown } {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isOwner(value: unknown, key: string): value is TestResourceOwner {
  return value !== null && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1
    && 'resource' in value && value.resource === key && 'token' in value && typeof value.token === 'string' && value.token.length > 0
    && 'pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid >= 1;
}

const pollMilliseconds = 50;
const publicationMilliseconds = 5000;

function leaseError(code: string, key: string, directory: string | null, message: string, owner?: TestResourceOwner | null, cause?: unknown) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), {
    code, resource: key, directory, owner: owner ?? null,
  });
}

async function readPublishedOwner(key: string, directory: string): Promise<TestResourceOwner | null | undefined> {
  let info;
  try { info = await lstat(directory); }
  catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw leaseError('test-resource-directory-invalid', key, directory, 'A test resource lease must be a physical directory.');
  }
  const filename = path.join(directory, 'owner.json');
  try { info = await lstat(filename); }
  catch (error) { if (hasCode(error, 'ENOENT')) return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw leaseError('test-resource-owner-invalid', key, directory, 'A test resource owner must be an ordinary file.');
  }
  let owner: unknown;
  try { owner = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw leaseError('test-resource-owner-invalid', key, directory, 'The published test resource owner is unreadable.', null, error);
  }
  if (!isOwner(owner, key)) {
    throw leaseError('test-resource-owner-invalid', key, directory, 'The published test resource owner is invalid.');
  }
  return owner;
}

async function readOwner(key: string, directory: string, signal?: AbortSignal) {
  const deadline = performance.now() + publicationMilliseconds;
  for (;;) {
    signal?.throwIfAborted();
    try { return await readPublishedOwner(key, directory); }
    catch (error) {
      // Windows may deny open while another process unlinks the published file.
      // Recheck the physical lease without granting admission on a read error.
      if (process.platform !== 'win32' || !hasCode(error, 'test-resource-owner-invalid')
        || !hasCode(error.cause, 'EPERM') || !('syscall' in error.cause) || error.cause.syscall !== 'open' || performance.now() >= deadline) throw error;
      await delay(pollMilliseconds, undefined, { signal });
    }
  }
}

function ownerIsAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (hasCode(error, 'ESRCH')) return false;
    if (hasCode(error, 'EPERM')) return true;
    throw error;
  }
}

/** Hold one job-local resource until its owner finishes the protected work. */
export async function acquireTestResource(key: string, {
  root = process.env.MEDIAMANAGER_TEST_RESOURCE_ROOT, signal, onWait,
}: TestResourceOptions = {}) {
  if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(key)) {
    throw leaseError('test-resource-key-invalid', key, null, 'A test resource requires a single lowercase key.');
  }
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw leaseError('test-resource-root-required', key, null, 'MEDIAMANAGER_TEST_RESOURCE_ROOT must name an absolute job-local output directory.');
  }
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw leaseError('test-resource-root-invalid', key, root, 'The test resource root must be a physical output directory.');
  }
  const directory = path.join(await realpath(root), key);
  const diagnostic = executionObservation('test-resource', { resource: key,
    fixture: diagnosticFixture(process.argv[1]) });
  await diagnostic.record('requested');
  let unpublishedSince, waitingOwner;
  for (;;) {
    signal?.throwIfAborted();
    let acquired = false;
    try { await mkdir(directory); acquired = true; }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
    if (acquired) {
      const owner = { schemaVersion: 1 as const, resource: key, token: randomUUID(), pid: process.pid,
        processEntry: process.argv[1] ?? null, acquiredAt: new Date().toISOString() };
      const temporary = path.join(directory, 'owner-' + owner.token + '.pending');
      const filename = path.join(directory, 'owner.json');
      // The directory is exclusive before publication. A failed publication
      // remains visible to the job audit; no contender may reclaim it.
      await writeFile(temporary, JSON.stringify(owner) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, filename);
      await diagnostic.record('acquired');
      let released = false, releasing: Promise<void> | undefined;
      const release = async (): Promise<void> => {
        if (released) return;
        if (releasing) return releasing;
        releasing = (async () => {
          const current = await readOwner(key, directory);
          if (current?.token !== owner.token || current.pid !== owner.pid) {
            throw leaseError('test-resource-owner-mismatch', key, directory,
              'A test resource may be released only by its owning token and process.', current);
          }
          const entries = await readdir(directory);
          if (entries.length !== 1 || entries[0] !== 'owner.json') {
            throw leaseError('test-resource-not-empty', key, directory,
              'Unexpected files remain in the test resource lease; they were preserved.', current);
          }
          await unlink(filename);
          const deadline = performance.now() + publicationMilliseconds;
          for (;;) {
            try { await rmdir(directory); break; }
            catch (error) {
              if (process.platform !== 'win32' || !['ENOTEMPTY', 'EBUSY', 'EPERM'].some(code => hasCode(error, code)) || performance.now() >= deadline) throw error;
              const remaining = await readdir(directory).catch(() => null);
              if (remaining && remaining.length > 0) throw error;
              await delay(pollMilliseconds);
            }
          }
          released = true;
          await diagnostic.record('released');
        })();
        try { await releasing; } finally { releasing = undefined; }
      };
      // Cancellation during admission cannot leave a newly published owner.
      if (signal?.aborted) { await release(); signal.throwIfAborted(); }
      return { resource: key, directory, owner: { ...owner }, release };
    }
    const owner = await readOwner(key, directory, signal);
    if (owner === undefined) { unpublishedSince = undefined; continue; }
    if (owner === null) {
      unpublishedSince ??= performance.now();
      if (performance.now() - unpublishedSince >= publicationMilliseconds) {
        throw leaseError('test-resource-owner-unpublished', key, directory,
          'A test resource directory has no published owner; the unreleased directory was preserved.');
      }
    } else {
      unpublishedSince = undefined;
      if (!ownerIsAlive(owner.pid)) {
        // A normal owner may release and exit between the read and PID probe.
        // Only a still-published identical receipt establishes abandonment.
        const current = await readOwner(key, directory, signal);
        if (current?.token !== owner.token || current.pid !== owner.pid) continue;
        throw leaseError('test-resource-owner-exited', key, directory,
          'The test resource owner exited without releasing its lease; its receipt was preserved.', owner);
      }
      if (waitingOwner !== owner.token) {
        waitingOwner = owner.token;
        await diagnostic.record('waiting', { ownerPid: owner.pid, ownerFixture: diagnosticFixture(owner.processEntry) });
      }
      await onWait?.({ ...owner });
    }
    try { await delay(pollMilliseconds, undefined, { signal }); }
    catch (error) { signal?.throwIfAborted(); throw error; }
  }
}

/** Release a shared resource after the protected operation's normal cleanup. */
export async function withTestResource<T>(key: string, operation: () => T | Promise<T>, options?: TestResourceOptions) {
  if (typeof operation !== 'function') throw new TypeError('A protected test operation is required.');
  const lease = await acquireTestResource(key, options);
  let failed = false, primary;
  try {
    options?.signal?.throwIfAborted();
    return await operation();
  } catch (error) { failed = true; primary = error; throw error; }
  finally {
    try { await lease.release(); }
    catch (error) {
      if (failed) throw new AggregateError([primary, error], primary !== null && typeof primary === 'object' && 'message' in primary ? String(primary.message) : undefined, { cause: primary });
      throw error;
    }
  }
}
