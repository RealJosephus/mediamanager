import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { failureProperty } from '../../core/operation-failure.js';
import { directory, exists, inventory, makeWritableTree, writeJson } from './files.js';

export type ExchangeDirection = 'import' | 'export';
type PublicationRequest = Readonly<Record<string, unknown> & { direction: ExchangeDirection }>;
export type PublicationInputHash = Readonly<Record<string, string>> | null;
export interface PreparedPublication {
  result: unknown;
  inputHash: PublicationInputHash;
  operationId: string;
  createdAdminId: string | null;
  sealVersion: 1;
  targetHash: string;
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hashPattern = /^[a-f0-9]{64}$/u;
const operationIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const seal = async (root: string) => digest(JSON.stringify(await inventory(root, { attributes: true })));

function validatePending(value: unknown): asserts value is PreparedPublication {
  if (!isRecord(value) || typeof value.operationId !== 'string' || !operationIdPattern.test(value.operationId)
    || typeof value.targetHash !== 'string' || !hashPattern.test(value.targetHash)
    || value.createdAdminId !== null && (typeof value.createdAdminId !== 'string' || !value.createdAdminId)) {
    throw new Error('Invalid prepared migration record');
  }
  if (value.sealVersion !== 1) throw new Error('Unknown prepared migration seal version');
  const hashes = value.inputHash;
  if (hashes !== null && (!isRecord(hashes) || typeof hashes[''] !== 'string'
    || Object.values(hashes).some(hash => typeof hash !== 'string' || !hashPattern.test(hash)))) {
    throw new Error('Invalid prepared migration input hashes');
  }
}

// The operating system releases the SQLite lock when a process dies. The named
// lock file stays in place so all concurrent or later opens lock the same inode.
export async function openPublication(output: string, request: PublicationRequest) {
  const caseFolded = process.platform === 'win32' || process.platform === 'darwin';
  const id = digest(caseFolded ? output.toLowerCase() : output).slice(0, 32);
  const work = path.join(path.dirname(output), '.mm-exchange-' + id),
    lockName = work + '.sqlite';
  try {
    // Closing a second ordinary descriptor for an already locked inode can
    // release all POSIX record locks held by this process on that inode.
    closeSync(openSync(lockName, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600));
  } catch (error) {
    if (failureProperty(error, 'code') === 'ELOOP') throw new Error('Invalid migration lock file', { cause: error });
    if (failureProperty(error, 'code') !== 'EEXIST') throw error;
  }
  const info = await lstat(lockName);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid migration lock file');
  if (process.platform !== 'win32' && (info.mode & 0o022) !== 0) throw new Error('Migration lock file has overly permissive permissions');
  const db = new DatabaseSync(lockName);
  try {
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    const owner = path.join(work, 'request.json'),
      record = path.join(work, 'ready.json'),
      build = path.join(work, 'build'),
      target = path.join(build, 'target');
    const fingerprint = digest(JSON.stringify(request));
    const existing = await exists(work);
    if (existing) {
      await directory(work);
      if (await exists(owner)) {
        const previous: unknown = JSON.parse(await readFile(owner, 'utf8'));
        if (!isRecord(previous) || previous.output !== output || previous.fingerprint !== fingerprint)
          throw new Error('An unfinished migration with different inputs owns ' + work);
      } else if ((await readdir(work)).some(name => name !== 'request.json.new')) throw new Error('Unrecognized migration directory: ' + work);
    } else {
      if (await exists(output)) throw new Error('Output already exists: ' + output);
      await mkdir(work, { mode: 0o700 });
    }
    if (!(await exists(owner))) {
      const temporary = owner + '.new';
      await rm(temporary, { force: true });
      await writeJson(temporary, { output, fingerprint });
      await rename(temporary, owner);
    }
    let pending: PreparedPublication | null = null;
    if (await exists(record)) {
      const saved: unknown = JSON.parse(await readFile(record, 'utf8'));
      validatePending(saved);
      pending = saved;
    }
    if (!pending) {
      if (await exists(output)) throw new Error('Output already exists: ' + output);
      if (await exists(build)) {
        await directory(build);
        await makeWritableTree(build);
        await rm(build, { recursive: true });
      }
      await mkdir(build, { mode: 0o700 });
    }
    return {
      build,
      target,
      pending,
      async ready<Result>(result: Result, inputHash: PublicationInputHash, createdAdminId?: string | null) {
        const next = { result, inputHash, operationId: randomUUID(), createdAdminId: createdAdminId ?? null, sealVersion: 1 as const, targetHash: await seal(target) };
        await writeJson(record + '.new', next);
        await rename(record + '.new', record);
        pending = next;
        return next;
      },
      async validate(p: PreparedPublication) {
        const targetExists = await exists(target),
          published = await exists(output);
        if (targetExists === published)
          throw new Error('Cannot determine which instance belongs to the prepared migration');
        const location = targetExists ? target : output;
        await directory(location);
        if ((await seal(location)) !== p.targetHash)
          throw new Error('Prepared migration files have changed: ' + location);
        return published;
      },
      async publish() {
        await rename(target, output);
      },
      async close(success: boolean) {
        try {
          if (success || !pending) {
            await directory(work);
            await makeWritableTree(work);
            await rm(work, { recursive: true });
          }
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
