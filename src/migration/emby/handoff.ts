import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { rebaseSystemConfiguration } from '../instance-system-configuration.js';
import { directory, exists, inside, inventory, validateEntries } from './files.js';
import type { ExchangeEndpoint, ExchangeEntry, ExchangeRow, ExchangeRows } from './exchange-contracts.js';
import type { IdentityMap } from './identity-map.js';
import { translatedKey } from './identities.js';

// Receipts contain identities, never a path or a database connection to open.
// The operator supplies the retained instance again when handing it back.
export interface Handoff {
  kind: 'emby' | 'postgres';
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
  const snapshot = await inventory(await directory(root), { skipState: true, exclude: omitArtwork(root, artwork) });
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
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

// The verified, stopped source is the dictionary for BOTH sides. Keep the
// key sequence (including deletions) and just the non-equivalent fields.
// In particular an unchanged overview, stream list or image list is never
// serialized again just to support a future three-way comparison.
export function* differenceRows(rows: ExchangeRows, source: ExchangeRows, mapping?: IdentityMap): Generator<ExchangeEntry> {
  const lookup = mapping && reverse(mapping);
  for (const [key, row] of rows) {
    const base = source.get(lookup ? translatedKey(key, lookup) : key);
    if (!base) { yield [key, { set: row }]; continue; }
    const set = Object.entries(row).filter(([field, value]) => value !== undefined && !same(value, base[field]));
    const unset = Object.keys(base).filter(field => !Object.hasOwn(row, field) || row[field] === undefined);
    yield [key, { ...set.length && { set: Object.fromEntries(set) }, ...unset.length && { unset } }];
  }
}

export function restoreDifference(source: ExchangeRows, mapping?: IdentityMap) {
  const lookup = mapping && reverse(mapping);
  return ([key, diff]: ExchangeEntry): ExchangeEntry => {
    if (Object.keys(diff).some(name => name !== 'set' && name !== 'unset') ||
      diff.set !== undefined && (!diff.set || typeof diff.set !== 'object' || Array.isArray(diff.set)) ||
      diff.unset !== undefined && (!Array.isArray(diff.unset) || !diff.unset.every(field => typeof field === 'string')))
      throw new Error('Invalid handoff field differences');
    const base = source.get(lookup ? translatedKey(key, lookup) : key);
    if (!base && !diff.set) throw new Error('Missing original handoff row');
    const value: ExchangeRow = { ...base, ...diff.set as ExchangeRow };
    if (Array.isArray(diff.unset)) for (const field of diff.unset) delete value[field];
    validateEntries([[key, value]]);
    return [key, value];
  };
}
