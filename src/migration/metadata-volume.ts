import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { directory, exists } from './emby/files.js';

export const metadataVolumeMarker = '.mediamanager-metadata-volume.json';

// Content changes during normal use. Check the directory itself, without
// creating a sentinel in the user's artwork or accepting an empty remount.
export async function metadataVolumeIdentity(folder: string, accessMode: 'writer' | 'source' = 'writer') {
  const root = await directory(folder);
  if (root === path.parse(root).root) throw new Error('Use a dedicated metadata directory.');
  await access(root, accessMode === 'source' ? constants.R_OK | constants.X_OK : constants.W_OK | constants.R_OK);
  const stat = await lstat(root, { bigint: true });
  if (!stat.ino) throw new Error('The metadata volume has no stable directory identity.');
  return createHash('sha256').update([stat.dev, stat.ino].join('/')).digest('hex');
}

export async function bindMetadataVolume(instance: string, serverId: string, identity: string) {
  // Jellyfin state discovery accounts for every top-level entry. Keep the
  // binding with system.xml so the normal sealed configuration covers it.
  await writeFile(path.join(instance, 'config', metadataVolumeMarker), JSON.stringify({ serverId, identity }),
    { flag: 'wx', mode: 0o600, flush: true });
}

export async function verifyMetadataVolume(instance: string, serverId: string, folder?: string, expected?: string,
  config = path.join(instance, 'config'), accessMode: 'writer' | 'source' = 'writer') {
  const marker = path.join(config, metadataVolumeMarker);
  const legacy = path.join(instance, metadataVolumeMarker);
  try {
    for (const file of new Set([marker, legacy])) {
      if (!await exists(file)) continue;
      if (!(await lstat(file)).isFile()) throw new Error();
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.serverId !== serverId || typeof saved.identity !== 'string' ||
        expected !== undefined && saved.identity !== expected) throw new Error();
      expected = saved.identity;
    }
    if (expected === undefined) return;
    if (!folder || await metadataVolumeIdentity(folder, accessMode) !== expected) throw new Error();
  } catch (cause) {
    if (accessMode === 'source')
      throw new Error('Reconnect the original metadata volume before copying this installation.', { cause });
    throw new Error('Reconnect the original writable metadata volume before opening this installation.', { cause });
  }
}
