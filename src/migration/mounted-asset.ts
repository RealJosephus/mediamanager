import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, readdir } from 'node:fs/promises';
import { failureProperty } from '../core/operation-failure.js';
import { matchesVobSubCompanion } from '../playback/subtitle-source.js';
import { identityPathStyle } from '../storage/uri.js';
import { directory } from './emby/files.js';

export interface ReviewedLibrary { identityRoot: string; root: string }
export const pathApi = (value: string) => identityPathStyle(value) === 'windows' ? path.win32 : path.posix;
export function relativeTo(root: string, value: unknown) {
  const api = pathApi(root);
  if (typeof value !== 'string' || pathApi(value) !== api || !api.isAbsolute(value)) return null;
  const rel = api.relative(root, value);
  if (api.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + api.sep)) return null;
  return rel.split(api.sep).join('/');
}
export function assetIdentity(media: unknown, value: string) {
  if (typeof media !== 'string' || !pathApi(media).isAbsolute(media) || pathApi(value).isAbsolute(value) ||
      /^[%\\/]|[:\u0000]/u.test(value)) return value;
  const api = pathApi(media);
  const segments = value.split(api === path.win32 ? /[\\/]/u : '/');
  return segments.some(part => !part || part === '..' || part === '.') ? value
    : api.join(api.dirname(media), ...segments);
}
export function companionSubtitle(name: string, stream: Record<string, unknown>) {
  if (/\.idx$/iu.test(name)) return name.slice(0, -4) + '.sub';
  if (/\.sub$/iu.test(name) && /^(?:dvd_?sub(?:title)?|vobsub)$/iu.test(String(stream.Codec ?? ''))) return name.slice(0, -4) + '.idx';
  return null;
}
export async function hasSubtitleCompanion(filename: string): Promise<boolean> {
  const missing = (error: unknown) => failureProperty(error, 'code') === 'ENOENT';
  try {
    if (!(await lstat(filename)).isFile()) return false;
    await access(filename, fsConstants.R_OK);
    return true;
  }
  catch (error) { if (!missing(error)) throw error; }
  const requested = path.basename(filename);
  try {
    const siblings = await readdir(path.dirname(filename), { withFileTypes: true });
    const matches = siblings.filter(entry => entry.isFile() && matchesVobSubCompanion(entry.name, requested));
    if (matches.length !== 1) return false;
    await access(path.join(path.dirname(filename), matches[0].name), fsConstants.R_OK);
    return true;
  } catch (error) { if (missing(error)) return false; throw error; }
}
// A file beside a movie can stay on its existing read-only media mount.
// Only use a physical path selected by the operator, never a path from SQLite
// directly. Walk the components so a link cannot redirect the check.
export async function mountedAsset(libraries: readonly ReviewedLibrary[], identity: string, stream?: Record<string, unknown>,
  protectedDatabase?: { dev: bigint; ino: bigint }) {
  for (const { identityRoot, root } of libraries) {
    const name = relativeTo(identityRoot, identity);
    if (!name) continue;
    const parts = name.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[:\\\0]/u.test(part))) return 'missing';
    try {
      let folder = await directory(root);
      for (const part of parts.slice(0, -1)) {
        folder = path.join(folder, part);
        if (!(await lstat(folder)).isDirectory()) return 'missing';
      }
      const file = path.join(folder, parts[parts.length - 1]);
      const entry = await lstat(file, { bigint: true });
      // Closing another descriptor of a reserved SQLite inode breaks POSIX locks.
      if (!entry.isFile() || protectedDatabase && entry.dev === protectedDatabase.dev && entry.ino === protectedDatabase.ino) return 'missing';
      const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try { if (!(await handle.stat()).isFile()) return 'missing'; }
      finally { await handle.close(); }
      const pair = stream && companionSubtitle(file, stream);
      if (pair && !await hasSubtitleCompanion(pair)) return 'unpaired';
      return 'mounted';
    } catch { return 'missing'; }
  }
  return undefined;
}
