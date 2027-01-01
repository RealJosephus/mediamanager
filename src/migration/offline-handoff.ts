import { lstat, mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';

// The fence belongs to the old instance, never to the shared volume.
// Create it BEFORE publication. A crash or an unreadable receipt must not
// make the old database, scanners or image writers eligible for startup.
export const handoffDirectory = '.mediamanager-handoff';
// Local seals stay with the stopped owner, outside the browser-visible status.
export type PreferenceSeal = { storage: string; digest: string };
type Receipt = { session: string; expires: number; preferences?: PreferenceSeal;
  status: { id: string; direction: string; state: 'done'; receipt: object } };

export async function beginHandoff(instance: string) {
  const folder = path.join(instance, handoffDirectory);
  await mkdir(folder, { mode: 0o700 });
  return {
    async seal(receipt: Receipt) {
      await writeFile(path.join(folder, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true });
    },
    // Only on a failed operation with no published destination.
    async cancel() { await rmdir(folder); },
  };
}

export async function offlineHandoff(instance: string) {
  const folder = path.join(instance, handoffDirectory);
  try {
    if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid offline handoff directory.');
  } catch (error) {
    if (failureProperty(error, 'code') === 'ENOENT') return;
    throw error;
  }
  const file = path.join(folder, 'receipt.json');
  try {
    if (!(await lstat(file)).isFile()) throw new Error();
    const saved: Receipt = JSON.parse(await readFile(file, 'utf8'));
    if (saved.preferences !== undefined && ![saved.preferences.storage, saved.preferences.digest]
      .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) throw new Error();
    if (!/^[a-f0-9]{64}$/.test(saved.session) || !Number.isSafeInteger(saved.expires) ||
      saved.status?.state !== 'done' || !['to-emby', 'to-jellyfin'].includes(saved.status.direction)) throw new Error();
    return saved;
  } catch {
    throw new Error('Offline handoff interrupted. Check the destination and keep both servers stopped before recovering this instance.');
  }
}
