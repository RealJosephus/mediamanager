import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { failureProperty } from '../core/operation-failure.js';

export interface PluginStateStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly string[]>;
  prune(keepKeys: ReadonlySet<string>): Promise<number>;
}

const stateFilename = 'plugin-state.v1.json';

interface StateOwner {
  controller: AbortController;
  track<T>(value: PromiseLike<T>): Promise<Awaited<T>>;
}

// Each activation has its own in-memory snapshot of the same durable file.
// Finish admitted writes before a replacement can load or modify that file.
export function activationStateStore(dataPath: string, owner: StateOwner): PluginStateStore {
  const store = new FilePluginStateStore(dataPath);
  const run = async <T>(operation: () => Promise<T>) => {
    owner.controller.signal.throwIfAborted();
    return owner.track(operation());
  };
  const api: PluginStateStore = {
    get: key => run(() => store.get(key)),
    set: (key, value) => run(() => store.set(key, value)),
    delete: key => run(() => store.delete(key)),
    keys: () => run(() => store.keys()),
    prune: keys => run(() => store.prune(keys)),
  };
  return Object.freeze(api);
}

function parseStoredEntries(raw: string): Map<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid plugin state store format.');
  }
  const version = failureProperty(parsed, 'version');
  const entries = failureProperty(parsed, 'entries');
  if (version !== 1 || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('Invalid plugin state store format.');
  }
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(entries)) {
    if (typeof value !== 'string') throw new Error('Invalid plugin state store entry.');
    map.set(key, value);
  }
  return map;
}

export class FilePluginStateStore implements PluginStateStore {
  readonly #filename: string;
  #entries: Map<string, string> | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(dataPath: string) {
    this.#filename = path.join(dataPath, stateFilename);
  }

  #serialized<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async #load(): Promise<Map<string, string>> {
    if (this.#entries) return this.#entries;
    try {
      const text = await fs.readFile(this.#filename, 'utf8');
      this.#entries = parseStoredEntries(text);
    } catch (error) {
      if (failureProperty(error, 'code') === 'ENOENT') {
        this.#entries = new Map();
      } else {
        throw error;
      }
    }
    return this.#entries;
  }

  async #persist(entries: Map<string, string>): Promise<void> {
    const directory = path.dirname(this.#filename);
    await fs.mkdir(directory, { recursive: true });
    const temporary = path.join(directory, `.${stateFilename}.${randomUUID()}.tmp`);
    const payload = JSON.stringify({ version: 1, entries: Object.fromEntries(entries) });
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(temporary, this.#filename);
          return;
        } catch (error) {
          const code = failureProperty(error, 'code');
          if (process.platform !== 'win32' || attempt >= 3 || (code !== 'EBUSY' && code !== 'EACCES' && code !== 'EPERM')) {
            throw error;
          }
          await delay(25 * 2 ** attempt);
        }
      }
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  get(key: string): Promise<string | undefined> {
    return this.#serialized(async () => (await this.#load()).get(key));
  }

  set(key: string, value: string): Promise<void> {
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new TypeError('Plugin state store keys and values must be strings.');
    }
    return this.#serialized(async () => {
      const entries = await this.#load();
      if (entries.get(key) === value) return;
      const next = new Map(entries);
      next.set(key, value);
      await this.#persist(next);
      this.#entries = next;
    });
  }

  delete(key: string): Promise<boolean> {
    return this.#serialized(async () => {
      const entries = await this.#load();
      if (!entries.has(key)) return false;
      const next = new Map(entries);
      next.delete(key);
      await this.#persist(next);
      this.#entries = next;
      return true;
    });
  }

  keys(): Promise<readonly string[]> {
    return this.#serialized(async () => [...(await this.#load()).keys()]);
  }

  prune(keepKeys: ReadonlySet<string>): Promise<number> {
    const keep = new Set(keepKeys);
    return this.#serialized(async () => {
      const entries = await this.#load();
      let removed = 0;
      const next = new Map<string, string>();
      for (const [key, value] of entries) {
        if (keep.has(key)) next.set(key, value);
        else removed++;
      }
      if (!removed) return 0;
      await this.#persist(next);
      this.#entries = next;
      return removed;
    });
  }
}
