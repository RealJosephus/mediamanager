import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { metadataVolumeMarker } from '../../src/migration/metadata-volume.js';

export const instanceFormat = 'MediaManager Jellyfin instance 1';
export const mainCatalog = 'data/data/jellyfin.db';
export const digestPattern = /^[0-9a-f]{64}$/u;
export const maxEntries = 4_000_000;
const limit = 64 * 1024;
export type Member = { name: string; mode: number; mtimeUs: string; bytes: number; sha256: string | null };
export type Offer = { serverId: string; destination: string; databaseBytes: number; streamSha256: string;
  count: number; generation: string };
export type InstanceGreeting = {
  receiver: string; serverId: string; output: string; programData: string; availableBytes: string;
  destination: string; libraries: string[]; partial?: string;
};

export class InstanceTransferError extends Error {
  readonly problem: 'receiver-space' | 'receiver-generation' | 'receiver-destination';
  constructor(problem: InstanceTransferError['problem']) {
    super(problem === 'receiver-space' ? 'Insufficient receiver space for the remaining transfer.'
      : problem === 'receiver-destination' ? 'The SSH receiver destination changed. Check its mount and review it again.'
      : 'The receiver contains a different transfer. Keep the existing files and review a new destination.');
    this.problem = problem;
  }
}

export function invalid(): never { throw new Error('Invalid or interrupted instance transfer. Keep the private receiving directory.'); }
export function send(output: Writable, bytes: Uint8Array) {
  return new Promise<void>((resolve, reject) => {
    output.write(bytes, error => error ? reject(error) : resolve());
  });
}
export function line(output: Writable, record: object) {
  const bytes = Buffer.from(JSON.stringify(record) + '\n');
  if (bytes.length > limit) invalid();
  return send(output, bytes);
}

// Keep binary payloads out of JSON. One iterator owns all input so reading
// a control frame cannot discard the start of the next file or SQL stream.
export class Input {
  readonly #chunks: AsyncIterator<Uint8Array>;
  #buffer: Uint8Array = new Uint8Array();
  constructor(source: AsyncIterable<Uint8Array>) { this.#chunks = source[Symbol.asyncIterator](); }
  async #fill() {
    while (!this.#buffer.length) {
      const item = await this.#chunks.next();
      if (item.done) return false;
      this.#buffer = item.value;
    }
    return true;
  }
  async eof() { return !await this.#fill(); }
  async record() {
    const parts: Uint8Array[] = [];
    let length = 0;
    while (await this.#fill()) {
      const end = this.#buffer.indexOf(10);
      length += end === -1 ? this.#buffer.length : end;
      if (length >= limit) invalid();
      parts.push(end === -1 ? this.#buffer : this.#buffer.subarray(0, end));
      this.#buffer = this.#buffer.subarray(end < 0 ? this.#buffer.length : end + 1);
      if (end === -1) continue;
      const raw = Buffer.concat(parts).toString('utf8');
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== raw) invalid();
      return value as Record<string, unknown>;
    }
    return invalid();
  }
  async *read(length: number) {
    if (!Number.isSafeInteger(length) || length < 0) invalid();
    while (length) {
      if (!await this.#fill()) invalid();
      const chunk = this.#buffer.subarray(0, length);
      this.#buffer = this.#buffer.subarray(chunk.length);
      length -= chunk.length;
      yield chunk;
    }
  }
}

export function member(value: Record<string, unknown>): Member {
  const { name, mode, mtimeUs, bytes, sha256 } = value;
  if (typeof name !== 'string' || name.length > 4096 || !name.isWellFormed() ||
    !/^(?:data|config|log|cache)(?:\/|$)/u.test(name) || /[\\:<>"|?*\u0000-\u001f\u007f]/u.test(name) ||
    name.split('/').some(part => !part || /[. ]$/u.test(part) || /^(?:aux|con|nul|prn|lpt\d|com\d)(?:\.|$)/iu.test(part)) ||
    /^data\/data\/jellyfin\.db(?:$|[-/])/iu.test(name) || path.posix.basename(name).toLowerCase() === metadataVolumeMarker ||
    typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > (sha256 === null ? 0o7777 : 0o777) ||
    typeof mtimeUs !== 'string' || !/^-?\d{1,18}$/u.test(mtimeUs) ||
    typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 ||
    sha256 !== null && (typeof sha256 !== 'string' || !digestPattern.test(sha256)) ||
    sha256 === null && bytes !== 0) invalid();
  return { name, mode, mtimeUs, bytes, sha256 };
}

export function inventoryDigest(offer: Omit<Offer, 'generation'>, entries: readonly Member[]) {
  if (!entries.length || entries.length !== offer.count || entries.length > maxEntries) invalid();
  const digest = createHash('sha256');
  digest.update(JSON.stringify([instanceFormat, offer.serverId, offer.destination, offer.databaseBytes, offer.streamSha256]));
  const directories = new Set<string>(), names = new Set<string>();
  for (const entry of entries) {
    const key = entry.name.normalize('NFC').toLowerCase(), parent = path.posix.dirname(entry.name);
    if (names.has(key) || parent !== '.' && !directories.has(parent)) invalid();
    names.add(key);
    if (entry.sha256 === null) directories.add(entry.name);
    digest.update('\n' + JSON.stringify(member(entry)));
  }
  for (const dir of ['data', 'data/data', 'data/metadata', 'config', 'cache', 'log']) if (!directories.has(dir)) invalid();
  return digest.digest('hex');
}
