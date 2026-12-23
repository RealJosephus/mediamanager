import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { failureProperty } from '../core/operation-failure.js';

export type Credentials = Readonly<Record<string, string>>;
export const credentialKeyPath = (filename: string) => filename + '.credentials.key';
const unavailable = () => new TypeError('Storage credentials cannot be opened for this connection.');
const invalid = () => new TypeError('Invalid storage credential.');

async function keyFor(filename: string | undefined, create: boolean) {
  if (!filename) throw unavailable();
  const path = credentialKeyPath(filename);
  if (create) {
    const file = await open(path, 'wx', 0o600).catch(error => {
      if (failureProperty(error, 'code') !== 'EEXIST') throw unavailable();
    });
    if (file) {
      try {
        const key = randomBytes(32);
        await file.writeFile(key);
        await file.sync();
        return key;
      } finally { await file.close(); }
    }
  }
  const stat = await lstat(path, { bigint: true }).catch(() => { throw unavailable(); });
  if (!stat.isFile() || stat.size !== 32n || process.platform !== 'win32' && (stat.mode & 0o077n)) throw unavailable();
  const file = await open(path, 'r').catch(() => { throw unavailable(); });
  try {
    const current = await file.stat({ bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino || !current.isFile()) throw unavailable();
    const key = await file.readFile();
    if (key.length !== 32) throw unavailable();
    return key;
  } finally { await file.close(); }
}

function credential(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value) || !value.isWellFormed()) throw invalid();
}

const associatedData = (scope: readonly unknown[], name: string) => Buffer.from(JSON.stringify([scope, name]));

// Only changed fields get new ciphertext. A scope change requires new inputs
// for every retained secret, even if a caller bypasses the administration UI.
export async function sealCredentials(filename: string, scope: readonly unknown[], names: readonly string[], input: unknown,
  previous: Credentials = {}, sameScope = true): Promise<Credentials> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const result = { ...previous };
  const entries = Object.entries<unknown>(input);
  for (const [name, value] of entries) {
    if (!names.includes(name)) throw invalid();
    if (value !== null) credential(value);
    delete result[name];
  }
  if (!sameScope && Object.keys(result).length) throw new TypeError('Re-enter the credentials for this destination.');
  if (entries.every(([, value]) => value === null)) return result;
  const key = await keyFor(filename, !Object.keys(previous).length);
  try {
    for (const [name, value] of entries) {
      if (value === null) continue;
      credential(value);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(associatedData(scope, name));
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      result[name] = Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
    }
    return result;
  } finally { key.fill(0); }
}

export async function openCredentials(filename: string | undefined, scope: readonly unknown[], names: readonly string[],
  stored: Credentials = {}): Promise<Credentials> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw invalid();
  if (!Object.keys(stored).length) return Object.freeze({});
  const result: Record<string, string> = {};
  const key = await keyFor(filename, false);
  try {
    for (const [name, value] of Object.entries(stored)) {
      if (!names.includes(name) || typeof value !== 'string') throw invalid();
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.length <= 28 || bytes.toString('base64url') !== value) throw invalid();
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAAD(associatedData(scope, name));
      cipher.setAuthTag(bytes.subarray(12, 28));
      result[name] = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
      credential(result[name]);
    }
    return Object.freeze(result);
  } catch { throw unavailable(); }
  finally { key.fill(0); }
}
