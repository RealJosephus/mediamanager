import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty, operationFailure } from '../core/operation-failure.js';

const owners = new Set<string>();
const ORPHAN_FALLBACK_AGE_MS = 24 * 60 * 60 * 1000;

function processExists(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return failureProperty(error, 'code') !== 'ESRCH'; }
}

export class TranscodeCache {
  #owner: { pid: number; id: string; kind: string };
  declare readonly prefix: string;
  declare readonly onError: (error: unknown) => unknown;

  constructor(kind: string, onError: (error: unknown) => unknown) {
    this.#owner = { pid: process.pid, id: randomUUID(), kind: `mediamanager-${kind}` };
    this.prefix = `${this.#owner.kind}-`;
    this.onError = onError;
    owners.add(this.#owner.id);
  }

  async prepare(root: string) {
    await mkdir(root, { recursive: true });
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(this.prefix) || !/^[A-Za-z0-9_-]+$/u.test(entry.name.slice(this.prefix.length))) continue;
      const directory = path.join(root, entry.name);
      try {
        const owner: unknown = JSON.parse(await readFile(path.join(directory, 'owner.json'), 'utf8'));
        if (failureProperty(owner, 'kind') !== this.#owner.kind) continue;
        const pid = failureProperty(owner, 'pid'), id = failureProperty(owner, 'id');
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || typeof id !== 'string') continue;
        if (pid === process.pid ? owners.has(id) : processExists(pid)) continue;
        await this.remove(root, directory);
      } catch (error) {
        if (failureProperty(error, 'code') === 'ENOENT' || error instanceof SyntaxError) {
          try {
            const info = await stat(directory);
            if (Date.now() - info.mtimeMs >= ORPHAN_FALLBACK_AGE_MS) await this.remove(root, directory);
          } catch (sweepError) {
            if (failureProperty(sweepError, 'code') !== 'ENOENT') this.onError(sweepError);
          }
        } else {
          this.onError(error);
        }
      }
    }
  }

  async create(root: string) {
    const directory = await mkdtemp(path.join(root, this.prefix));
    try { await writeFile(path.join(directory, 'owner.json'), JSON.stringify(this.#owner), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      try { await this.remove(root, directory); }
      catch (cleanup) { throw operationFailure([error, cleanup], 'Transcode directory creation failed.'); }
      throw error;
    }
    return directory;
  }

  remove(root: string, directory: string) {
    if (path.dirname(directory) !== root || !path.basename(directory).startsWith(this.prefix)) throw new Error('Invalid transcode cache directory.');
    return rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }

  close() { owners.delete(this.#owner.id); }
}
