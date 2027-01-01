import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { directory } from '../../src/migration/emby/files.js';
import type { InstallationFiles } from './installation-storage.ts';

type Engine = 'emby' | 'jellyfin';
export type CatalogReceipt = { kind: Engine; identity: string; folder?: string[] };

// Never follow a historical absolute path, even if a restored control
// schema came from a host where the same installation used another drive.
function withinWorkspace(parts: unknown): parts is string[] {
  return Array.isArray(parts) && parts.at(-1) === 'data' && parts.every(part =>
    typeof part === 'string' && /^[\p{Letter}\p{Number}_-][\p{Letter}\p{Number} ._-]*$/u.test(part)
    && !/[. ]$/u.test(part) && !/^(?:nul|aux|con|prn|com\d|lpt\d)(?:\.|$)/iu.test(part));
}

export function readCatalogReceipts(value: unknown): CatalogReceipt[] {
  if (!Array.isArray(value)) throw new Error('Invalid catalog history.');
  const seen = new Set<string>();
  return value.map(entry => {
    const { kind, identity, folder } = entry ?? {};
    if ((kind !== 'emby' && kind !== 'jellyfin') || typeof identity !== 'string'
        || !/^[a-f0-9]{64}$/u.test(identity) || seen.has(identity)
        || folder !== undefined && !withinWorkspace(folder)) throw new Error('Invalid catalog receipt.');
    seen.add(identity);
    return { kind, identity, ...folder && { folder } };
  });
}

async function observe(kind: Engine, root: string) {
  const names = kind === 'emby' ? ['library.db', 'users.db'] : ['jellyfin.db'];
  const folder = await directory(root);
  const parent = await lstat(folder, { bigint: true });
  const catalogs = await Promise.all(names.map(name => lstat(path.join(folder, name), { bigint: true })));
  if (!parent.isDirectory() || !catalogs.every(file => file.isFile())) throw new Error('Invalid catalog location.');
  const stable = [parent, ...catalogs].every(file => file.ino !== 0n);
  const key = (file: BigIntStats) => [file.dev, file.ino, file.birthtimeNs].join('/');
  const identity = createHash('sha256').update(JSON.stringify([kind, key(parent),
    ...catalogs.map(file => [key(file), file.size, file.mtimeNs].join('/'))])).digest('hex');
  return { identity, stable, catalogs, names };
}

async function measure(workspace: string, receipt: CatalogReceipt) {
  if (!receipt.folder) return;
  let root = workspace;
  for (const part of receipt.folder) root = await directory(path.join(root, part));
  const { identity, stable, catalogs, names } = await observe(receipt.kind, root);
  if (!stable || identity !== receipt.identity) return;
  const journals: BigIntStats[] = [];
  for (const file of names) {
    for (const suffix of ['-wal', '-journal', '-shm']) {
      const state = await lstat(path.join(root, file + suffix), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!state) continue;
      if (!state.isFile()) return;
      journals.push(state);
    }
  }
  // Commit a complete observation or no charge at all. Never open SQLite,
  // replay journals or treat an accounting receipt as authority to delete.
  if ((await observe(receipt.kind, root)).identity !== identity) return;
  return { catalogs, journals };
}

export async function accountForCatalogs(workspace: string, usage: InstallationFiles, history: CatalogReceipt[],
  reviewed?: { kind: Engine; root: string; importing: boolean }) {
  const receipts = readCatalogReceipts(history);
  let current: CatalogReceipt | undefined;
  if (reviewed) {
    const { kind, root } = reviewed;
    const { identity, stable } = await observe(kind, root);
    const parts = path.relative(workspace, root).split(path.sep);
    current = { kind, identity, ...stable && withinWorkspace(parts) && { folder: parts } };
  }
  for (const receipt of receipts) {
    // The source or return template has already been counted by the review.
    if (receipt.identity === current?.identity) continue;
    const result = await measure(workspace, receipt).catch(() => undefined);
    if (!result) {
      usage.earlierCatalogs.unavailable++;
      continue;
    }
    usage.earlierCatalogs.verified++;
    for (const file of result.catalogs) usage.record(receipt.kind === 'emby' ? 'earlierEmby' : 'earlierJellyfin', file);
    for (const journal of result.journals) usage.record('earlierJournal', journal);
  }
  if (current && reviewed?.importing && !receipts.some(row => row.identity === current?.identity)) receipts.push(current);
  return receipts;
}
