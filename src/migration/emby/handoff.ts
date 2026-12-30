import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, opendir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { rebaseSystemConfiguration } from '../instance-system-configuration.js';
import { directory, exists, inside, inventory, validateEntries } from './files.js';
import type { ExchangeEndpoint, ExchangeEntry, ExchangeRow, ExchangeRows } from './exchange-contracts.js';
import type { IdentityMap } from './identity-map.js';
import { translatedKey } from './identities.js';
import { CatalogOverlay, catalogSet, type CatalogStore } from './catalog-store.js';

// Receipts contain identities, never a path or a database connection to open.
// The operator supplies the retained instance again when handing it back.
export interface Handoff {
  kind: 'emby' | 'postgres';
  rows: 'changes';
  artwork: string;
  hasUsers: boolean;
  catalog: string;
}

export async function artworkIdentity(folder: string) {
  const root = await directory(folder);
  if (path.basename(root) !== 'metadata' || path.dirname(root) === path.parse(root).root)
    throw new Error('Emby requires a persistent, writable directory named metadata below its configured parent.');
  await access(root, constants.W_OK | constants.R_OK);
  const stat = await lstat(root, { bigint: true });
  if (!stat.ino) throw new Error('The metadata volume has no stable directory identity.');
  return createHash('sha256').update([stat.dev, stat.ino].join('/')).digest('hex');
}

export function omitArtwork(root: string, artwork: string, exclude?: ReadonlySet<string>) {
  const names = new Set(exclude);
  if (inside(artwork, root)) throw new Error('The artwork folder cannot contain an installation.');
  if (inside(root, artwork)) {
    const relative = path.relative(root, artwork).split(path.sep).join('/');
    if (relative !== 'metadata' && relative !== 'data/metadata')
      throw new Error('Use an independent metadata volume or the standard metadata directory.');
    names.add(relative);
  }
  return names;
}

export async function nativeFingerprint(root: string, artwork: string) {
  const snapshot = await inventory(await directory(root), { skipState: true, exclude: await excludedArtwork(root, 'emby', artwork) });
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export async function excludedArtwork(root: string, kind: ExchangeEndpoint, artwork: string, exclude?: ReadonlySet<string>) {
  const names = omitArtwork(root, artwork, exclude);
  const relative = kind === 'emby' ? 'metadata' : 'data/metadata';
  const fallback = path.join(root, relative);
  if (!names.has(relative) && await exists(fallback)) {
    // Docker can leave an empty mount point when a volume is detached.
    // Never duplicate or silently drop a second, populated artwork tree.
    const handle = await opendir(await directory(fallback));
    try {
      if (await handle.read()) throw new Error('Resolve the inactive metadata folder before handoff.');
    } finally { await handle.close(); }
    names.add(relative);
  }
  return names;
}

export async function bindArtwork(target: string, kind: ExchangeEndpoint, artwork: string) {
  const file = path.join(target, 'config/system.xml');
  const setting = kind === 'emby' ? path.dirname(artwork) : artwork;
  if (!await exists(file) && kind === 'emby') {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, '<ServerConfiguration></ServerConfiguration>', { mode: 0o600, flag: 'wx' });
  }
  const bytes = await readFile(file);
  await writeFile(file, rebaseSystemConfiguration(bytes, { MetadataPath: setting }, { allowNewMetadataPath: true }));
}

const invert = (map: Record<string, string>) => Object.fromEntries(Object.entries(map).map(([a, b]) => [b, a]));
const reverse = (map: IdentityMap) => ({ users: invert(map.users), items: invert(map.items) });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The verified, stopped source is the dictionary for BOTH sides. Missing
// patches mean unchanged rows. Explicit tombstones distinguish deletions.
// In particular an unchanged overview, stream list or image list is never
// serialized again just to support a future three-way comparison.
export function* differenceRows(rows: ExchangeRows, source: ExchangeRows, mapping?: IdentityMap): Generator<ExchangeEntry> {
  if (rows === source && !mapping) return;
  const lookup = mapping && reverse(mapping);
  for (const [key, row] of rows) {
    const original = lookup ? translatedKey(key, lookup) : key;
    const base = source.get(original);
    if (!base) { yield [key, { set: row }]; continue; }
    const set = Object.entries(row).filter(([field, value]) => value !== undefined && !same(value, base[field]));
    const unset = Object.keys(base).filter(field => base[field] !== undefined && (!Object.hasOwn(row, field) || row[field] === undefined));
    if (original !== key || set.length || unset.length)
      yield [key, { ...set.length && { set: Object.fromEntries(set) }, ...unset.length && { unset } }];
  }
  for (const key of source.keys()) if (!rows.has(key)) yield [key, { removed: true }];
}

export async function restoreDifference(source: ExchangeRows, patches: AsyncIterable<ExchangeEntry>, store: CatalogStore, mapping?: IdentityMap) {
  const lookup = mapping && reverse(mapping);
  const decode = (key: string, diff: ExchangeRow): ExchangeRow => {
    if (Object.keys(diff).some(name => name !== 'set' && name !== 'unset') ||
      diff.set !== undefined && (!diff.set || typeof diff.set !== 'object' || Array.isArray(diff.set)) ||
      diff.unset !== undefined && (!Array.isArray(diff.unset) || !diff.unset.every(field => typeof field === 'string')))
      throw new Error('Invalid handoff field differences');
    const base = source.get(lookup ? translatedKey(key, lookup) : key);
    if (!base && !diff.set) throw new Error('Missing original handoff row');
    const value: ExchangeRow = { ...base, ...diff.set as ExchangeRow };
    if (Array.isArray(diff.unset)) for (const field of diff.unset) delete value[field];
    validateEntries([[key, value]]);
    return value;
  };
  // Keep the patches in the paged store. Materializing all reconstructed
  // rows would duplicate the stopped database in temporary storage.
  const records = new CatalogOverlay(source, store, decode);
  const seen = catalogSet<string>(store);
  for await (const [key, diff] of patches) {
    if (seen.has(key)) throw new Error('Repeated handoff row');
    seen.add(key);
    if (diff.removed === true) {
      if (!source.has(key) || Object.keys(diff).length !== 1) throw new Error('Invalid handoff deletion');
      records.delete(key);
    } else {
      decode(key, diff);
      records.set(key, diff);
    }
  }
  return records;
}
