import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { failureProperty } from '../../core/operation-failure.js';
import { metadataDirectory } from './assets.js';
import { directory, exists, inventory, makeWritableTree, stateDirectory, writeJson } from './files.js';

export type ExchangeDirection = 'import' | 'export';
type PublicationRequest = Readonly<Record<string, unknown> & { direction: ExchangeDirection }>;
export type PublicationInputHash = string | Readonly<Record<string, string>> | null | undefined;
export interface PreparedPublication {
  result: unknown;
  inputHash?: PublicationInputHash;
  operationId?: string;
  createdAdminId?: string | null;
  sealVersion?: unknown;
  targetHash: string;
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const seal = async (root: string, attributes: boolean) => digest(JSON.stringify(await inventory(root, { attributes })));

async function verifyLegacyMetadata(root: string, direction: ExchangeDirection) {
  // The old publication digest already authenticates base.json and all file bytes.
  // Use its recorded metadata attributes when resuming a pre-upgrade operation.
  const metadata = metadataDirectory(root, direction === 'import' ? 'jellyfin' : 'emby');
  if (!await exists(metadata)) return;
  const base: unknown = JSON.parse(await readFile(path.join(root, stateDirectory, 'base.json'), 'utf8'));
  const expected = failureProperty(failureProperty(failureProperty(base, 'assets'), 'target'), 'attributes');
  const { attributes } = await inventory(metadata, { attributes: true });
  if (!isRecord(expected) || Object.keys(attributes).length !== Object.keys(expected).length
    || Object.entries(attributes).some(([name, value]) => failureProperty(expected[name], 'mode') !== value.mode
      || failureProperty(expected[name], 'mtimeUs') !== value.mtimeUs)) {
    throw new Error('Prepared migration metadata attributes changed or cannot be verified: ' + metadata);
  }
}

function validatePending(value: unknown): asserts value is PreparedPublication {
  if (!isRecord(value) || value.operationId !== undefined && typeof value.operationId !== 'string'
    || typeof value.targetHash !== 'string' || value.createdAdminId != null && typeof value.createdAdminId !== 'string') {
    throw new Error('Invalid prepared migration record');
  }
  const hashes = value.inputHash;
  if (hashes != null && typeof hashes !== 'string'
    && (!isRecord(hashes) || Object.values(hashes).some(hash => typeof hash !== 'string'))) {
    throw new Error('Invalid prepared migration input hashes');
  }
}

// The operating system releases the SQLite lock when a process dies. The named
// lock file stays in place so all concurrent or later opens lock the same inode.
export async function openPublication(output: string, request: PublicationRequest) {
  const id = digest(process.platform === 'win32' ? output.toLowerCase() : output).slice(0, 32);
  const work = path.join(path.dirname(output), '.mm-exchange-' + id),
    lockName = work + '.sqlite';
  let file: FileHandle;
  try {
    file = await open(lockName, fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  } catch (error) {
    if (failureProperty(error, 'code') === 'ELOOP') throw new Error('Invalid migration lock file', { cause: error });
    throw error;
  }
  try {
    const opened = await file.stat();
    if (!opened.isFile()) throw new Error('Invalid migration lock file');
  } finally {
    await file.close();
  }
  const info = await lstat(lockName);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid migration lock file');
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
      } else if ((await readdir(work)).length) throw new Error('Unrecognized migration directory: ' + work);
    } else {
      if (await exists(output)) throw new Error('Output already exists: ' + output);
      await mkdir(work, { mode: 0o700 });
    }
    if (!(await exists(owner))) await writeJson(owner, { output, fingerprint });
    const saved: unknown = (await exists(record)) ? JSON.parse(await readFile(record, 'utf8')) : null;
    let pending: PreparedPublication | null = null;
    if (saved) {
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
        const next = { result, inputHash, operationId: randomUUID(), createdAdminId, sealVersion: 2, targetHash: await seal(target, true) };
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
        if (p.sealVersion !== undefined && p.sealVersion !== 2) throw new Error('Unknown prepared migration seal version');
        if ((await seal(location, p.sealVersion === 2)) !== p.targetHash)
          throw new Error('Prepared migration files have changed: ' + location);
        if (p.sealVersion === undefined) await verifyLegacyMetadata(location, request.direction);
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
