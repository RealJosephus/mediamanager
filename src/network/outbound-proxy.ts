import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';
import { writePrivateJson } from '../core/private-json.js';
import { OutboundRouting } from './outbound-dispatcher.js';
import { initialOutboundSettings, parseOutboundSettings, type ProxyEnvironment } from './outbound-settings.js';
import { systemProxyEnvironment } from './system-proxy.js';

/** Per-server settings. No secret-bearing object is returned to a caller. */
export class OutboundProxyStore {
  #environment: ProxyEnvironment;
  #settings = initialOutboundSettings();
  #revision = 'default';
  #file?: string;
  #routing: OutboundRouting;
  #pending = Promise.resolve();
  #closed = false;

  constructor(environment: ProxyEnvironment = process.env) {
    this.#environment = environment;
    this.#routing = new OutboundRouting(this.#settings, environment);
  }

  async initialize(directory?: string) {
    if (directory) await this.#load(directory);
    this.#routing.replace(this.#settings, await this.#resolve(this.#settings.Mode));
  }

  async #resolve(mode: string) {
    return mode === 'system' ? systemProxyEnvironment(this.#environment) : this.#environment;
  }

  async #load(directory: string) {
    // Machine-local proxy credentials must not enter portable Config backups.
    const file = path.join(directory, 'private', 'outbound-proxy.json');
    let text: string;
    try { text = await readFile(file, 'utf8'); }
    catch (error) {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
      this.#file = file;
      return;
    }
    try {
      const { version, revision, settings } = JSON.parse(text);
      if (version !== 1 || typeof revision !== 'string' || !revision) throw new Error();
      this.#settings = parseOutboundSettings(settings, initialOutboundSettings());
      this.#revision = revision;
      this.#file = file;
    } catch {
      // JSON parse errors can contain fragments of a credential. Fail closed.
      throw new Error('Invalid persisted outbound proxy configuration.');
    }
  }

  get snapshot() {
    const { Mode, Url, Bypass, Credentials } = this.#settings;
    return { value: { Mode, Url, Bypass: [...Bypass], HasCredentials: !!Credentials }, revision: this.#revision };
  }

  save(input: unknown, check?: (revision: string) => void) {
    if (this.#closed || !this.#file) {
      return Promise.reject(Object.assign(new Error('Outbound proxy persistence is unavailable.'), { status: 503 }));
    }
    const file = this.#file;
    const update = this.#pending.then(async () => {
      check?.(this.#revision);
      const settings = parseOutboundSettings(input, this.#settings);
      const environment = await this.#resolve(settings.Mode);
      // Opaque version changes even for a password-only edit. Never use a
      // digest of a password for the publicly visible entity tag.
      const revision = randomUUID();
      await writePrivateJson(file, { version: 1, revision, settings });
      this.#routing.replace(settings, environment);
      this.#settings = settings;
      this.#revision = revision;
      // Capture the committed generation inside the queue. A later write
      // may already be in progress when the HTTP response is serialized.
      return revision;
    });
    this.#pending = update.then(() => {}, () => {});
    return update;
  }

  run<T>(operation: () => T) { return this.#routing.run(operation); }
  runRequest<T>(operation: () => Promise<T>) { return this.#routing.runRequest(operation); }

  async close() {
    this.#closed = true;
    await this.#pending;
    await this.#routing.close();
  }
}
