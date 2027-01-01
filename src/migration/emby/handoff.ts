import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, opendir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { failureProperty } from '../../core/operation-failure.js';
import { rebaseSystemConfiguration } from '../instance-system-configuration.js';
import { metadataVolumeIdentity } from '../metadata-volume.js';
import { directory, exists, inside, inventory, validateEntries } from './files.js';
import type { ExchangeEndpoint, ExchangeEntry, ExchangeRow, ExchangeRows } from './exchange-contracts.js';
import type { IdentityMap } from './identity-map.js';
import { translatedKey, translatedLinks } from './identities.js';
import { CatalogOverlay, catalogSet, type CatalogStore } from './catalog-store.js';

// Receipts contain identities, never a path or a database connection to open.
// The operator supplies the retained instance again when handing it back.
export interface Handoff {
  kind: 'emby' | 'postgres';
  rows: 'changes' | 'mapped-changes';
  artwork: string;
  hasUsers: boolean;
  catalog: string;
}

export async function artworkIdentity(folder: string) {
  const root = await directory(folder);
  if (path.basename(root) !== 'metadata' || path.dirname(root) === path.parse(root).root)
    throw new Error('Emby requires a persistent, writable directory named metadata below its configured parent.');
  return metadataVolumeIdentity(root);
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

export class EmbyRecoveryRequired extends Error {}

// Inspect both databases BEFORE opening either, including in the wizard.
// SQLite can create an empty WAL and a shared-memory index on an ordinary
// read. Neither contains a committed transaction. A nonempty WAL or
// rollback journal must be reconciled by the native installation.
export async function assertStoppedEmby(root: string, mountsOnly = false) {
  const data = await directory(path.join(root, 'data'));
  const generation = [];
  for (const name of ['library.db', 'users.db']) {
    const file = path.join(data, name);
    // A standalone library is sufficient to discover mounts. If a user
    // catalog is present, it must belong to the same stopped generation.
    if (mountsOnly && name === 'users.db' && !await exists(file)) continue;
    const info = await lstat(file, { bigint: true });
    if (!info.isFile() || !info.size || info.nlink !== 1n)
      throw new Error('Use an ordinary stopped Emby catalog without hard links.');
    generation.push([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/'));
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (!await exists(file + suffix)) continue;
      const state = await lstat(file + suffix);
      if (!state.isFile() || state.nlink !== 1 || suffix !== '-shm' && state.size > 0) {
        throw new EmbyRecoveryRequired('Keep ' + name + ' and its recovery files together. Let Emby recover and shut down cleanly.');
      }
    }
  }
  return generation.join('|');
}

// A clean WAL-mode database on a read-only bind mount cannot create
// SQLite's shared-memory index. Only use immutable reads after ruling out
// uncheckpointed changes in BOTH catalogs. Recheck the pair after closing.
export async function stoppedEmbyReader(root: string, mountsOnly = false) {
  const data = path.join(root, 'data');
  const generation = await assertStoppedEmby(root, mountsOnly);
  let immutable = false;
  try { await access(data, constants.W_OK); }
  catch (error) {
    if (!['EACCES', 'EROFS', 'EPERM'].includes(String(failureProperty(error, 'code')))) throw error;
    immutable = true;
  }
  const filename = (name: string) => {
    const file = path.join(data, name);
    return immutable ? pathToFileURL(file).href + '?mode=ro&immutable=1' : file;
  };
  return { library: filename('library.db'), users: filename('users.db'), async verify() {
    if (await assertStoppedEmby(root, mountsOnly) !== generation)
      throw new EmbyRecoveryRequired('The Emby catalogs changed. Stop the other server and review again.');
  } };
}

export async function nativeFingerprint(root: string, artwork: string) {
  await assertStoppedEmby(root);
  const exclude = await excludedArtwork(root, 'emby', artwork);
  // The zero-length log and its transient page index can appear or
  // disappear between two read-only opens of a clean WAL-mode database.
  for (const name of ['library.db', 'users.db']) {
    exclude.add('data/' + name + '-shm');
    exclude.add('data/' + name + '-wal');
  }
  const snapshot = await inventory(await directory(root), { skipState: true, exclude });
  await assertStoppedEmby(root);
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

// Project keys and references lazily. An account ID change can affect millions
// of playback rows, all recoverable from a single entry in the alias table.
class MappedCatalog implements ExchangeRows {
  private readonly inverse: IdentityMap;
  private readonly source: ExchangeRows;
  private readonly aliases: IdentityMap;
  constructor(source: ExchangeRows, aliases: IdentityMap) {
    this.source = source;
    this.aliases = aliases;
    this.inverse = reverse(aliases);
    // A mapped ID can shadow an existing unaliased key. Never lose that
    // original record or infer a new owner from an ambiguous correspondence.
    for (const key of source.keys()) {
      if (translatedKey(translatedKey(key, aliases), this.inverse) !== key)
        throw new Error('Ambiguous handoff identity');
    }
  }
  get size() { return this.source.size; }
  private original(key: string) {
    const raw = translatedKey(key, this.inverse);
    return translatedKey(raw, this.aliases) === key ? raw : undefined;
  }
  has(key: string) {
    const raw = this.original(key);
    return raw !== undefined && this.source.has(raw);
  }
  get(key: string) {
    const raw = this.original(key);
    const value = raw === undefined ? undefined : this.source.get(raw);
    return value && key.startsWith('item/') ? translatedLinks(value, this.aliases) : value;
  }
  *entries(): Generator<ExchangeEntry, undefined> {
    for (const [key, row] of this.source) yield [translatedKey(key, this.aliases),
      key.startsWith('item/') ? translatedLinks(row, this.aliases) : row];
  }
  *keys(): Generator<string, undefined> { for (const key of this.source.keys()) yield translatedKey(key, this.aliases); }
  *values(): Generator<ExchangeRow, undefined> { for (const [, value] of this) yield value; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: ExchangeRow, key: string, map: ExchangeRows) => void, receiver?: unknown) {
    for (const [key, value] of this) fn.call(receiver, value, key, this);
  }
}

const projected = (source: ExchangeRows, map?: IdentityMap) => map && (Object.keys(map.items).length || Object.keys(map.users).length)
  ? new MappedCatalog(source, map) : source;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const object = (entry: unknown): entry is Record<string, unknown> =>
  entry !== null && typeof entry === 'object' && !Array.isArray(entry);
const missing = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  Object.keys(before).filter(key => before[key] !== undefined && (!Object.hasOwn(after, key) || after[key] === undefined));

// Keep list order and duplicate entries. A replaced image timestamp, track
// language or chapter title must not replicate all the paths in the list.
// For insertions/deletions keep the common prefix and suffix by reference.
function listDifference(before: unknown[], after: unknown[]) {
  let first = 0, tail = 0;
  const limit = Math.min(before.length, after.length);
  while (first < limit && same(before[first], after[first])) first++;
  while (first + tail < limit && same(before[before.length - 1 - tail], after[after.length - 1 - tail])) tail++;
  const length = after.length - first - tail;
  const splice = [first, before.length - first - tail, after.slice(first, first + length)];
  if (before.length !== after.length) return { splice };
  const edits: unknown[][] = [];
  for (let i = first; i < first + length; i++) {
    const old = before[i], current = after[i];
    if (same(old, current)) continue;
    if (!object(old) || !object(current)) return { splice };
    const set = Object.fromEntries(Object.entries(current).filter(([name, value]) => value !== undefined && !same(old[name], value)));
    const unset = missing(old, current);
    // The existing reconciler compares serialized projections. A change of
    // field order needs an exact replacement even for equal property values.
    const trial = { ...old, ...set };
    for (const name of unset) delete trial[name];
    if (!same(trial, current)) return { splice };
    edits.push([i, set, unset]);
  }
  return JSON.stringify(edits).length < JSON.stringify(splice).length ? { edits } : { splice };
}

function restoreList(before: unknown[], patch: unknown): unknown[] {
  if (!object(patch) || Object.keys(patch).length !== 1) throw new Error('Invalid handoff list difference');
  if (Array.isArray(patch.splice)) {
    const [start, count, replacements] = patch.splice as unknown[];
    if (patch.splice.length !== 3 || typeof start !== 'number' || typeof count !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 0 ||
      start + count > before.length || !Array.isArray(replacements)) throw new Error('Invalid handoff list range');
    return before.slice(0, start).concat(replacements, before.slice(start + count));
  }
  if (!Array.isArray(patch.edits) || !patch.edits.length) throw new Error('Invalid handoff list edits');
  const result = before.slice();
  let last = -1;
  for (const edit of patch.edits as unknown[]) {
    if (!Array.isArray(edit) || edit.length !== 3) throw new Error('Invalid handoff list edit');
    const [index, set, unset] = edit as unknown[];
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index <= last || !object(set) ||
      !Array.isArray(unset) || !unset.every(key => typeof key === 'string' && !Object.hasOwn(set, key)))
      throw new Error('Invalid handoff list edit');
    const previous = before[index];
    if (!object(previous)) throw new Error('Missing original handoff list entry');
    const entry = { ...previous, ...set };
    for (const key of unset) delete entry[key];
    result[index] = entry;
    last = index;
  }
  return result;
}

// The verified, stopped source is the dictionary for BOTH sides. Missing
// patches mean unchanged rows. Explicit tombstones distinguish deletions.
// In particular an unchanged overview, stream list or image list is never
// serialized again just to support a future three-way comparison.
export function* differenceRows(rows: ExchangeRows, source: ExchangeRows, mapping?: IdentityMap): Generator<ExchangeEntry> {
  source = projected(source, mapping);
  if (rows === source) return;
  for (const [key, row] of rows) {
    const base = source.get(key);
    if (!base) { yield [key, { set: row }]; continue; }
    const set: [string, unknown][] = [], lists: [string, unknown][] = [];
    for (const [field, value] of Object.entries(row)) {
      const old = base[field];
      if (value === undefined || same(value, old)) continue;
      if (Array.isArray(old) && Array.isArray(value)) {
        const change = listDifference(old, value);
        if (Buffer.byteLength(JSON.stringify(change)) < Buffer.byteLength(JSON.stringify(value))) {
          lists.push([field, change]);
          continue;
        }
      }
      set.push([field, value]);
    }
    const unset = missing(base, row);
    if (set.length || unset.length || lists.length)
      yield [key, { ...set.length && { set: Object.fromEntries(set) }, ...unset.length && { unset },
        ...lists.length && { lists: Object.fromEntries(lists) } }];
  }
  for (const key of source.keys()) if (!rows.has(key)) yield [key, { removed: true }];
}

export async function restoreDifference(source: ExchangeRows, patches: AsyncIterable<ExchangeEntry>, store: CatalogStore,
  mapping?: IdentityMap, encoding: Handoff['rows'] = 'mapped-changes') {
  // The initial receipt format explicitly removed and re-added renamed keys.
  const lookup = encoding === 'changes' && mapping ? reverse(mapping) : undefined;
  if (encoding === 'mapped-changes') source = projected(source, mapping);
  const decode = (key: string, diff: ExchangeRow): ExchangeRow => {
    if (Object.keys(diff).some(name => name !== 'set' && name !== 'unset' && name !== 'lists') ||
      diff.set !== undefined && !object(diff.set) || diff.lists !== undefined && !object(diff.lists) ||
      diff.unset !== undefined && (!Array.isArray(diff.unset) || !diff.unset.every(field => typeof field === 'string')))
      throw new Error('Invalid handoff field differences');
    const base = source.get(lookup ? translatedKey(key, lookup) : key);
    if (!base && !diff.set) throw new Error('Missing original handoff row');
    const value: ExchangeRow = { ...base, ...diff.set as ExchangeRow };
    if (Array.isArray(diff.unset)) for (const field of diff.unset) delete value[field];
    if (object(diff.lists)) for (const [field, patch] of Object.entries(diff.lists)) {
      const list = base?.[field];
      if (!Array.isArray(list) || value[field] !== list || !Object.hasOwn(base!, field))
        throw new Error('Missing original handoff list');
      value[field] = restoreList(list, patch);
    }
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
