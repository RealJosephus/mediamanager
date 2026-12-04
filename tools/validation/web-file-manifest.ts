import { isJsonObject } from './json-object.ts';
import type { FileState } from './file-inputs.ts';

export interface WebFile extends Record<string, unknown> {
  path: string;
  bytes: number;
  sha256: string;
}

export interface WebInput { filename: string; sha256: string; bytes?: number }

export function isWebFile(value: unknown): value is WebFile {
  return isJsonObject(value) && typeof value.path === 'string'
    && typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes >= 0
    && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.sha256);
}

export function webFiles(value: unknown): value is WebFile[] {
  return Array.isArray(value) && value.every(isWebFile);
}

export function webObject(value: unknown) {
  if (!isJsonObject(value)) throw new Error('Web input metadata requires a JSON object.');
  return value;
}

export function webTreeFiles(entry: FileState, relative = ''): string[] {
  if (entry.available && entry.kind === 'file') return [relative];
  if (entry.available && entry.kind === 'directory' && entry.entries) {
    return entry.entries.flatMap(child => webTreeFiles(child, relative ? `${relative}/${child.name}` : child.name));
  }
  throw new Error('Web input tree contains an unsupported member.');
}
