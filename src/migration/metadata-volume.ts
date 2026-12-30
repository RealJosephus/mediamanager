import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { directory, exists } from './emby/files.js';

const filename = '.mediamanager-metadata-volume.json';

// Content changes during normal use. Check the directory itself, without
// creating a sentinel in the user's artwork or accepting an empty remount.
export async function metadataVolumeIdentity(folder: string) {
  const root = await directory(folder);
  if (root === path.parse(root).root) throw new Error('Use a dedicated metadata directory.');
  await access(root, constants.W_OK | constants.R_OK);
  const stat = await lstat(root, { bigint: true });
  if (!stat.ino) throw new Error('The metadata volume has no stable directory identity.');
  return createHash('sha256').update([stat.dev, stat.ino].join('/')).digest('hex');
}

export async function bindMetadataVolume(instance: string, serverId: string, identity: string) {
  await writeFile(path.join(instance, filename), JSON.stringify({ serverId, identity }),
    { flag: 'wx', mode: 0o600, flush: true });
}

export async function verifyMetadataVolume(instance: string, serverId: string, folder?: string, expected?: string) {
  const marker = path.join(instance, filename);
  if (expected === undefined && !await exists(marker)) return;
  try {
    if (expected === undefined) {
      if (!(await lstat(marker)).isFile()) throw new Error();
      const saved = JSON.parse(await readFile(marker, 'utf8'));
      if (saved.serverId !== serverId || typeof saved.identity !== 'string') throw new Error();
      expected = saved.identity;
    }
    if (!folder || await metadataVolumeIdentity(folder) !== expected) throw new Error();
  } catch (cause) {
    throw new Error('Reconnect the original writable metadata volume before opening this installation.', { cause });
  }
}
