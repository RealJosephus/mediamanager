import path from 'node:path';
import { channel } from 'node:diagnostics_channel';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createInstanceSeed, writeInitialSettings, type StartupPreferences } from '../instance-seed.js';
import { ChangedExchangeInput, inspectExchangeInput } from '../metadata-inventory.js';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { readXml } from '../../core/xml.js';
import { equalsIgnoreCase, nativeGuid } from '../../users/native.js';
import { parsePasswordHash, pendingPasswordUpgrade, transferablePassword, verifyPasswordHash } from '../../core/password.js';
import { failureProperty } from '../../core/operation-failure.js';
import { handoffDirectory } from '../offline-handoff.js';
import { rebaseSystemConfiguration } from '../instance-system-configuration.js';
import { embyCatalog, jellyfinCatalog } from './catalog.js';
import { CatalogStore, CatalogOverlay, catalogList, catalogMap, catalogSet, concatenate, select } from './catalog-store.js';
import { changedRows } from './reconcile.js';
import { activeSystemRoots, alignIdentities, translatedKey, translatedRows } from './identities.js';
import type { IdentityMap } from './identity-map.js';
import { writeJellyfin, type ReviewedAdministrator } from './write-jellyfin.js';
import { administratorOptions, ambiguousPolicyDirectories, exportedSubtitlePolicy } from './account-policy.js';
import { isPlaybackPreference } from './account-preferences.js';
import { writeEmby } from './write-emby.js';
import { openPublication } from './publication.js';
import type { ExchangeDirection, PreparedPublication, PublicationInputHash } from './publication.js';
import { originCoverage } from './coverage.js';
import { readJellyfinLibraryOptions, reconcileJellyfinLibraryRemovals, writeJellyfinLibraryOptions } from './libraries.js';
import { activateMetadata, cloneInstance, collectAssets, exchangeMetadataRoot, libraryRoot, metadataDirectory, projectAssetRows } from './assets.js';
import { artworkIdentity, bindArtwork, differenceRows, excludedArtwork, nativeFingerprint, restoreDifference, stoppedEmbyReader, type Handoff } from './handoff.js';
import type { AssetRoot, CollectedAssets, ReviewedLibrary } from './assets.js';
import {
  directory,
  exists,
  fileHash,
  inside,
  stateDirectory,
  readEmbyExportManifest,
  openExchangeState,
  writeRowChunks,
  sealState,
  mergeAssets,
} from './files.js';
import type { ExchangeBaseline } from './files.js';
import { fromBlob, itemTypes } from './format.js';
import { chapterMarkerName, isMarkerField, markerProviderId } from './chapter-markers.js';
import { attachSkipper, projectSkipper } from '../intro-skipper.js';
import type { ExchangeChange, ExchangeEndpoint, ExchangeReport, ExchangeRow, ExchangeRows, ExchangeStatus, NativeRow, ProviderConflictReceipt, ProviderEditReceipt, ProviderReceipts, RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

type MaybePromise<T> = T | PromiseLike<T>;
type EndpointRole = 'source' | 'target';
type EndpointPair<Value> = Record<EndpointRole, Value>;
type ExchangeIssue = { status: ExchangeStatus; kind: string; id: string | null | undefined; field: string; reason: unknown; evidence?: unknown };
type ExchangeStats = { sourceRecords: number; changes: number; targetRecords: number };
const emptyCounts = (): Record<ExchangeStatus, number> => ({
  conflict: 0, external: 0, inferred: 0, missing: 0, 'origin-only': 0, 'requires-action': 0, retained: 0,
});
// Only fixed categories and counts can leave the private report. A field
// name may be an unrecognized provider, marker or account setting.
const originGroups = ['library', 'sortTitles', 'fieldLocks', 'metadata', 'artwork', 'tracks', 'chapters', 'accounts', 'history', 'other'] as const;
type OriginGroup = typeof originGroups[number];
type OriginCounts = Partial<Record<OriginGroup, number>>;
function originGroup({ kind, field }: ExchangeIssue): OriginGroup {
  if (kind === 'user') return 'accounts';
  if (kind === 'play' || kind === 'search') return 'history';
  if (kind !== 'item') return 'other';
  if (isMarkerField(field) || ['Chapters3.MarkerType', 'Chapters3.MarkerMetadata', 'MediaSegments.Type'].includes(field)) return 'chapters';
  switch (field) {
    case 'type': case 'system root': case 'ParentId': case 'SeriesId': case 'Members':
    case 'PhysicalFolders': case 'ItemLinks2.Type': return 'library';
    case 'SortName': case 'ForcedSortName': return 'sortTitles';
    case 'LockedFields': return 'fieldLocks';
    case 'Images': return 'artwork';
    case 'Streams': return 'tracks';
    case 'Data': case 'People': case 'Providers': case 'ProviderIds': return 'metadata';
    default: return 'other';
  }
}
export type ExchangeResult = ExchangeStats & {
  output: string; issues: number; conflicts: number; report: string;
  originOnlyCounts?: OriginCounts;
  issueCounts: Record<ExchangeStatus, number>; loginReviews: number; loginAccountIds: string[]; loginNames?: string[]; playbackNotes: number;
};
export class BlockedHandoff extends Error {
  readonly report: string;
  constructor(report: string) {
    super('Missing files or conflicting edits prevent a lossless handoff. No destination was published. Review ' + report);
    this.report = report;
  }
}
type ProviderIndex<Entry> = Map<string, Map<string, Entry>>;
type InputAssets = CollectedAssets & { targetLibrary: string; libraryRoots: string[]; reviewedLibraries?: readonly ReviewedLibrary[]; handoff?: boolean };
type AssetPaths = Record<string, string>;
type Baseline = ExchangeBaseline & {
  source?: ExchangeRows;
  target?: ExchangeRows;
};
interface ExchangeOptions {
  initialHttpPort?: number;
  direction: ExchangeDirection;
  source: string;
  output: string;
  template?: string;
  identityMap?: Partial<IdentityMap>;
  assetRoots?: readonly AssetRoot[];
  reviewedLibraries?: readonly ReviewedLibrary[];
  reviewedInputs?: readonly string[];
  metadataRoot?: string;
  reuse?: boolean;
  postgresFingerprint?(): string;
  restorePostgres?(filename: string, serverId: string): Promise<string>;
  templateMetadataRoot?: string;
  prepareSource?(root: string, database: string, work: string): MaybePromise<ExchangeIssue[] | null | undefined>;
  publicationKey?: unknown;
  prepareTarget?(root: string, database: string, sourceId: string, targetId: string, work: string,
    options: { capturedSource: string }): MaybePromise<PublicationInputHash>;
  finishTarget?(root: string, work: string, inputHash: PublicationInputHash, resuming: boolean, operationId: string): MaybePromise<void>;
  afterDatabaseCommit?(): MaybePromise<unknown>;
  adminUser?: string;
  adminPassword?: string;
  adminVerifier?: string;
  reviewedAdministrators?: readonly ReviewedAdministrator[];
  creditsEnd?: 'preserve' | 'runtime';
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const jellyDb = (root: string) => path.join(root, 'data', 'data', 'jellyfin.db');
export const postgresInput = (work: string) => path.join(work, 'postgres-input.db');

async function verifyPreparedAdministrator(location: string, work: string, pending: PreparedPublication, username: string | undefined,
  password: string | undefined, verifier: string | undefined) {
  if (!username || pending.createdAdminId === null) return;
  let account: NativeRow | undefined;
  const moved = pending.inputHash && !await exists(jellyDb(location));
  const filename = moved ? postgresInput(work) : jellyDb(location);
  if (moved && (!(await lstat(filename)).isFile() || await fileHash(filename) !== pending.inputHash?.['']))
    throw new Error('The prepared PostgreSQL input changed');
  const db = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    account = db.prepare('SELECT Username,Password FROM Users WHERE Id=?').get(pending.createdAdminId);
  } finally { db.close(); }
  // With the original login, the request fingerprint binds the selected
  // mode and user. The sealed target includes the randomly salted verifier.
  if (!equalsIgnoreCase(account?.Username, username) || !account?.Password || (verifier ? account.Password !== verifier :
    password !== undefined ? !await verifyPasswordHash(parsePasswordHash(account.Password), password) :
    !transferablePassword(account.Password) && !pendingPasswordUpgrade(account.Password))) {
    throw new Error('The administrator password differs from the prepared migration');
  }
}

function verifyDb(db: DatabaseSync, schemas: readonly ('main' | 'accounts')[]) {
  for (const schema of schemas) {
    const integrity = db.prepare('PRAGMA ' + schema + '.integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok')
      throw new Error(schema + ' integrity check failed: ' + JSON.stringify(integrity));
    if (db.prepare('PRAGMA ' + schema + '.foreign_key_check').get())
      throw new Error(schema + ' contains foreign key violations');
  }
}
function connect(root: string, type: ExchangeEndpoint, readOnly: boolean, source?: Awaited<ReturnType<typeof stoppedEmbyReader>>) {
  const filename = type === 'emby' ? source?.library ?? path.join(root, 'data', 'library.db') : jellyDb(root);
  const db = new DatabaseSync(filename, { readOnly, allowExtension: false, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    if (type === 'emby') db.prepare('ATTACH DATABASE ? AS accounts').run(source?.users ?? path.join(root, 'data', 'users.db'));
    if (readOnly) db.exec('PRAGMA query_only=ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
async function identity(root: string, type: ExchangeEndpoint, db: DatabaseSync) {
  const candidates =
    type === 'emby'
      ? [path.join(root, 'data', 'device.txt'), path.join(root, 'device.txt')]
      : [path.join(root, 'data', 'data', 'device.txt')];
  for (const file of candidates)
    if (await exists(file)) {
      const value = (await readFile(file, 'utf8')).replace(/^\uFEFF/u, '').trim();
      if (value) return type + ':' + value;
    }
  if (type === 'emby') {
    const row = db
      .prepare('SELECT guid FROM MediaItems WHERE type=1 AND guid IS NOT NULL ORDER BY Id LIMIT 1')
      .get();
    if (row) return 'emby:' + fromBlob(row.guid, '').replaceAll('-', '').toLowerCase();
  }
  throw new Error('The stopped ' + type + ' instance has no stable identity.');
}
async function assertInput(root: string, type: ExchangeEndpoint) {
  const names =
    type === 'emby' ? [path.join(root, 'data/library.db'), path.join(root, 'data/users.db')] : [jellyDb(root)];
  for (const name of names) {
    const info = await lstat(name);
    if (!info.isFile() || info.isSymbolicLink() || !info.size)
      throw new Error('Expected a populated ordinary SQLite database: ' + name);
  }
}
async function createJellyfin(root: string, srcIdentity: string) {
  const id = nativeGuid(digest(srcIdentity).slice(0, 32)).replaceAll('-', '').toLowerCase();
  await createInstanceSeed(root, id);
}
const phase = channel('mediamanager.emby.exchange.phase');
const silent = () => {};
function getCatalog(type: ExchangeEndpoint, db: DatabaseSync, id: string, report: ExchangeReport, store: CatalogStore, peerRows?: ExchangeRows) {
  return type === 'emby'
    ? { endpoint: 'emby' as const, ...embyCatalog(db, id, report, peerRows, store) }
    : { endpoint: 'jellyfin' as const, ...jellyfinCatalog(db, report, peerRows, store) };
}
// An observed edit is acknowledged only once it has reached the other side.
// Keep the last comparison values in each endpoint's own ID and path space.
function receiptRows(rows: ExchangeRows, previous: ExchangeRows | undefined, retainedFields: ReadonlyMap<string, readonly string[]>,
  retainedRows: Pick<ReadonlySet<string>, 'has' | 'size'>, store: CatalogStore, aliases?: IdentityMap): ExchangeRows {
  if (!retainedFields.size && !retainedRows.size) return rows;
  const baseline = previous ?? new Map<string, ExchangeRow>(), result = new CatalogOverlay(rows, store);
  for (const key of concatenate(rows.keys(), select(baseline.keys(), key => !rows.has(key)))) {
    const targetKey = aliases ? translatedKey(key, aliases) : key;
    if (retainedRows.has(targetKey)) {
      const before = baseline.get(key);
      if (before) result.set(key, before);
      else result.delete(key);
      continue;
    }
    const fields = retainedFields.get(targetKey), row = rows.get(key);
    if (!fields || !row) continue;
    const copy: ExchangeRow = { ...row }, old = baseline.get(key);
    for (const field of fields) {
      if (old && Object.hasOwn(old, field)) copy[field] = old[field];
      else delete copy[field];
    }
    result.set(key, copy);
  }
  return result;
}
function indexProviderState<Entry extends ProviderEditReceipt>(records: readonly Entry[], aliases: IdentityMap, store: CatalogStore) {
  const result: ProviderIndex<Entry> = catalogMap(store);
  for (const entry of records) {
    const id = aliases.items[entry.id] ?? entry.id;
    const group = result.get(id) ?? new Map<string, Entry>();
    group.set(entry.provider, entry);
    result.set(id, group);
  }
  return result;
}
function nativeCount(db: DatabaseSync, sql: string): number {
  const count = db.prepare(sql).get()?.n;
  if (typeof count !== 'number') throw new TypeError('Expected a native SQLite count');
  return count;
}
// A new target can inherit user-facing preferences without adopting the
// source's listeners, authentication providers, paths or setup state.
async function startupPreferences(captured: string) {
  const file = path.join(captured, 'config', 'system.xml');
  const preferences: StartupPreferences = {};
  if (!await exists(file)) return preferences;
  const xml = readXml(decodeConfigurationXml(await readFile(file)));
  if (xml.name !== 'ServerConfiguration') return preferences;
  for (const key of ['ServerName', 'UICulture', 'MetadataCountryCode', 'PreferredMetadataLanguage'] as const) {
    const fields = xml.children.filter(child => child.name === key);
    if (fields.length !== 1 || fields[0].children.length) continue;
    const text = fields[0].text.trim();
    if (text) preferences[key] = text;
  }
  return preferences;
}

// An Emby installation exported by MediaManager may already carry its
// previous users. This is a read-only hint for review. Conversion still
// checks the complete sealed origin and baseline before accepting any row.
async function restoredAccounts(root: string) {
  const prior = await readEmbyExportManifest(root);
  if (!prior) return;
  if (prior.handoff) {
    if (!/^jellyfin:[a-f0-9]{32}$/iu.test(prior.originIdentity)) throw new Error('Invalid original server identity');
    return prior.handoff.hasUsers ? prior.originIdentity.slice('jellyfin:'.length) : undefined;
  }
  const origin = await directory(path.join(root, stateDirectory, 'origin'));
  await directory(path.dirname(jellyDb(origin)));
  await assertInput(origin, 'jellyfin');
  if (!(await lstat(path.join(origin, 'data/data/device.txt'))).isFile()) throw new Error('Invalid previous server identity file');
  const db = connect(origin, 'jellyfin', true);
  try {
    if (await identity(origin, 'jellyfin', db) !== prior.originIdentity) throw new Error('The previous instance identity changed');
    if (db.prepare('SELECT 1 FROM Users LIMIT 1').get()) return prior.originIdentity.slice('jellyfin:'.length);
  } finally { db.close(); }
}

export async function inspectEmby(root: string, includeAccounts = false) {
  root = await directory(root);
  await assertInput(root, 'emby');
  const reader = await stoppedEmbyReader(root);
  const db = connect(root, 'emby', true, reader);
  let store: CatalogStore | undefined;
  try {
    store = new CatalogStore();
    verifyDb(db, ['main', 'accounts']);
    const id = await identity(root, 'emby', db),
      counts: Record<string, number> = {};
    for (const name of ['MediaItems', 'UserDatas', 'ListItems', 'Chapters3', 'MediaStreams2', 'ItemPeople2'])
      counts[name] = nativeCount(db, 'SELECT count(*) AS n FROM ' + name);
    counts.users = nativeCount(db, 'SELECT count(*) AS n FROM accounts.LocalUsersv2');
    const markerIssues: { status: ExchangeStatus; item: string | null | undefined; field: string; reason: unknown }[] = [];
    const catalog = embyCatalog(db, id, (status, _kind, item, field, reason) => {
      if (isMarkerField(field) || field.startsWith('Chapters3.')) markerIssues.push({ status, item, field, reason });
    }, undefined, store);
    const accounts: { id: string; name: string; administrator?: boolean; canKeepPassword?: true }[] = [];
    if (includeAccounts) {
      // Reuse the identities chosen by the exchange, including the stable
      // fallback for older accounts without a native GUID. Never return the
      // serialized account, policy or any authentication material.
      const ambiguous = ambiguousPolicyDirectories(catalog.users.values());
      for (const [userId, row] of catalog.users) {
        const name = catalog.rows.get('user/' + userId)?.Username;
        if (typeof name !== 'string' || !name) throw new Error('Emby account name is missing');
        const options = await administratorOptions(root, JSON.parse(String(row.data)), row.guid, ambiguous);
        accounts.push({ id: userId, name, ...options });
      }
    }
    const restoredServerId = includeAccounts && await restoredAccounts(root);
    return {
      identity: id,
      ...includeAccounts && { embyAccounts: accounts },
      ...restoredServerId && { restoredServerId },
      counts,
      mappedRecords: catalog.rows.size,
      chapterMarkers: {
        counts: db.prepare('SELECT MarkerType AS type, count(*) AS rows FROM Chapters3 GROUP BY MarkerType ORDER BY MarkerType')
          .all().map(row => ({ ...row, name: chapterMarkerName(row.type) })),
        issues: markerIssues,
      },
      hasDateLastSearched: catalog.hasDateLastSearched,
      retainedSourceColumns: originCoverage(db),
    };
  } finally {
    try { store?.close(); } finally { db.close(); }
    await reader.verify();
  }
}

function assertExchangeResult(value: unknown, output: string): asserts value is ExchangeResult {
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!record(value) || value.output !== output || value.report !== path.join(output, stateDirectory, 'report.json')
    || !count(value.sourceRecords) || !count(value.targetRecords) || !count(value.changes)
    || !count(value.issues) || !count(value.conflicts) || !count(value.loginReviews) || !count(value.playbackNotes) || !record(value.issueCounts)
    || !Array.isArray(value.loginAccountIds) || value.loginAccountIds.length !== value.loginReviews
    || new Set(value.loginAccountIds).size !== value.loginReviews
    || value.loginNames !== undefined && (!Array.isArray(value.loginNames) || value.loginNames.length !== value.loginReviews ||
      value.loginNames.some(name => typeof name !== 'string' || !name.trim()) || new Set(value.loginNames).size !== value.loginReviews)
    || !value.loginAccountIds.every(id => typeof id === 'string' && nativeGuid(id) === id)) {
    throw new Error('Invalid prepared migration result');
  }
  const counts = value.issueCounts, statuses = Object.keys(emptyCounts());
  const groups = value.originOnlyCounts;
  // Prepared handoffs from earlier installations have only status totals.
  if (groups !== undefined && (!record(groups) ||
      Object.entries(groups).some(([key, n]) => !originGroups.some(group => group === key) || !count(n) || !n) ||
      Object.values(groups).reduce<number>((sum, n) => sum + Number(n), 0) !== counts['origin-only'])) {
    throw new Error('Invalid prepared migration categories');
  }
  if (Object.keys(counts).length !== statuses.length || !statuses.every(key => count(counts[key]))
    || statuses.reduce((n, key) => n + Number(counts[key]), 0) !== value.issues
    || counts.conflict !== value.conflicts || value.loginReviews > Number(counts['requires-action'])
    || value.playbackNotes > Number(counts['origin-only']) + Number(counts.inferred) + Number(counts.retained)) {
    throw new Error('Invalid prepared migration result');
  }
}

export async function exchange({
  initialHttpPort,
  direction,
  source,
  output,
  template,
  identityMap,
  assetRoots = [],
  reviewedLibraries,
  reviewedInputs,
  metadataRoot,
  reuse = false,
  postgresFingerprint,
  restorePostgres,
  templateMetadataRoot,
  prepareSource,
  publicationKey,
  prepareTarget,
  finishTarget,
  afterDatabaseCommit,
  adminUser,
  adminPassword,
  adminVerifier,
  reviewedAdministrators,
  creditsEnd = 'preserve',
}: ExchangeOptions): Promise<ExchangeResult> {
  const sourceType = direction === 'import' ? 'emby' : 'jellyfin',
    targetType = direction === 'import' ? 'jellyfin' : 'emby';
  source = await directory(source);
  output = path.resolve(output);
  await directory(path.dirname(output));
  if (inside(source, output) || inside(output, source)) throw new Error('Source and output must be disjoint');
  if (template) {
    template = await directory(template);
    if (inside(template, output) || inside(output, template)) throw new Error('Template and output overlap');
    if (reuse && (inside(template, source) || inside(source, template))) throw new Error('Source and handoff template overlap');
  }
  const shared = reuse ? await exchangeMetadataRoot(source, sourceType, metadataRoot) : undefined;
  if (shared && (inside(shared, output) || inside(output, shared) || assetRoots.length))
    throw new Error('Keep the metadata volume separate from the output and use existing media mounts.');
  if (shared) for (const { root } of reviewedLibraries ?? []) {
    if (root === null) continue;
    if (path.parse(root).root === root || [source, shared, output, ...template ? [template] : []]
      .some(folder => inside(root, folder) || inside(folder, root)))
      throw new Error('Separate the media mount from the handoff data and output.');
  }
  const artwork = shared ? await artworkIdentity(shared) : undefined;
  const sharedRevision = shared ? (await inspectExchangeInput(source, sourceType, shared, !!prepareSource)).revision : undefined;
  const direct = !!shared && !prepareSource;
  if (direct && sourceType !== 'emby')
    throw new Error('An in-place export requires the stopped MediaManager PostgreSQL instance.');
  const native = shared && direct ? await nativeFingerprint(source, shared) : undefined;
  const retained = shared && template ? { root: template, fingerprint: await nativeFingerprint(template, shared) } : undefined;
  const publication = await openPublication(output, {
    direction,
    source,
    template,
    identityMap,
    assetRoots,
    reviewedLibraries,
    metadataRoot,
    templateMetadataRoot,
    artwork,
    sharedRevision,
    initialHttpPort,
    native,
    retained,
    adminUser,
    reviewedAdministrators,
    adminLogin: adminUser ? adminPassword !== undefined ? 'new' : adminVerifier !== undefined ? 'current' : 'emby' : undefined,
    publicationKey,
    creditsEnd,
  });
  const work = publication.build,
    target = publication.target,
    captured = direct ? source : path.join(work, 'source');
  let success = false;
  let scratch: CatalogStore | undefined;
  async function publish(pending: PreparedPublication, resuming: boolean): Promise<ExchangeResult> {
    const result = pending.result;
    assertExchangeResult(result, output);
    const already = resuming && (await publication.validate(pending));
    if (resuming && direction === 'import') {
      await verifyPreparedAdministrator(already ? output : target, work, pending, adminUser, adminPassword, adminVerifier);
    }
    if (!already) {
      if (shared && (await inspectExchangeInput(source, sourceType, shared, !!prepareSource)).revision !== sharedRevision)
        throw new ChangedExchangeInput('The retained metadata changed before handoff.');
      if (finishTarget) await finishTarget(target, work, pending.inputHash, resuming, pending.operationId);
      if (afterDatabaseCommit) await afterDatabaseCommit();
      if (shared && (await inspectExchangeInput(source, sourceType, shared, !!prepareSource)).revision !== sharedRevision)
        throw new ChangedExchangeInput('The retained metadata changed before publication.');
      await publication.publish();
    }
    success = true;
    return result;
  }
  try {
    if (publication.pending) return await publish(publication.pending, true);
    const store = scratch = new CatalogStore();
    const prior = await openExchangeState(source, sourceType, retained);
    if (prior?.handoff && (prior.handoff.artwork !== artwork || prior.handoff.kind === 'postgres' && template))
      throw new ChangedExchangeInput('Use the same metadata volume and original catalog to resume this handoff.');
    if (shared && !prior?.handoff && (prior || template))
      throw new Error('An independent exchange or unrelated template must be completed separately.');
    // A PostgreSQL export will build the current catalog in the captured
    // instance. Do not copy a stale SQLite seed only to discard it.
    const rebuild = sourceType === 'jellyfin' && prepareSource
      ? new Set(['', '-wal', '-shm', '-journal'].map(suffix => 'data/data/jellyfin.db' + suffix)) : undefined;
    const readInputs = async () => {
      const inputs = [(await inspectExchangeInput(source, sourceType, metadataRoot, !!rebuild)).revision];
      if (template) inputs.push((await inspectExchangeInput(template, targetType, templateMetadataRoot)).revision);
      return inputs;
    };
    const approvedInputs = reviewedInputs ?? await readInputs();
    if (!direct) await cloneInstance(source, captured, sourceType, metadataRoot,
      shared ? await excludedArtwork(source, sourceType, shared, new Set([...(rebuild ?? []), handoffDirectory])) : rebuild);
    const preparationIssues = prepareSource ? await prepareSource(captured, jellyDb(captured), work) : [];
    await assertInput(captured, sourceType);
    const reader = sourceType === 'emby' ? await stoppedEmbyReader(captured) : undefined;
    const sourceDb = connect(captured, sourceType, sourceType !== 'jellyfin', reader);
    let sourceId: string, targetId: string, baseline: Baseline | null, aliases: IdentityMap;
    let inputAssets: InputAssets, seedAssets: InputAssets, pathMaps: EndpointPair<AssetPaths>;
    let originalRows: ExchangeRows | undefined, handoff: Handoff | undefined;
    let retainedSourceColumns: ReturnType<typeof originCoverage> | undefined, importedMarkerReader: boolean;
    let excludedLibraryDirectories: ReadonlySet<string> | undefined;
    let removeDeletedLibraries: ((committedRows: ExchangeRows) => Promise<void>) | undefined;
    let createdAdminId: string | null | undefined;
    const stats: ExchangeStats = { sourceRecords: 0, changes: 0, targetRecords: 0 };
    const issues = catalogList<ExchangeIssue>(store);
    const issueCounts = emptyCounts();
    const originOnlyCounts: OriginCounts = {};
    const loginAccountIds: string[] = [];
    let playbackNotes = 0;
    function addIssue(issue: ExchangeIssue) {
      issueCounts[issue.status]++;
      if (issue.status === 'origin-only') {
        const group = originGroup(issue);
        originOnlyCounts[group] = (originOnlyCounts[group] ?? 0) + 1;
      }
      if (issue.status === 'requires-action' && issue.kind === 'user' && issue.field === 'login')
        loginAccountIds.push(nativeGuid(issue.id));
      // Only known playback details are optional. An unmapped identity,
      // missing file, or malformed policy must still block activation.
      if (issue.status === 'origin-only' && issue.kind === 'user' && isPlaybackPreference(issue.field) ||
        issue.kind === 'item' && ['origin-only', 'inferred', 'retained'].includes(issue.status) &&
          (isMarkerField(issue.field) || ['Chapters3.MarkerType', 'Chapters3.MarkerMetadata'].includes(issue.field))) playbackNotes++;
      issues.push(issue);
    }
    for (const issue of preparationIssues ?? []) addIssue(issue);
    const rowChunks: EndpointPair<string[]> = { source: [], target: [] }, previousTargetRows = catalogMap<string, ExchangeRow>(store);
    const state = path.join(target, stateDirectory);
    const providerState: ProviderReceipts = { conflicts: [], targetEdits: [] };
    const retainedFields = catalogMap<string, string[]>(store), retainedRows = catalogSet<string>(store);
    let pendingProviders: ProviderIndex<ProviderConflictReceipt> | undefined, sourceItemIds: Map<string, string> | undefined;
    const report: ExchangeReport = (status, kind, id, field, reason, evidence) => {
      const issue: ExchangeIssue = { status, kind, id, field, reason };
      if (status === 'conflict' && field === 'Providers' && evidence && typeof id === 'string') {
        const { provider, source, target, previousSource, previousTarget } = evidence;
        const now = {
          source: { instanceId: sourceId, itemId: sourceItemIds?.get(id) ?? id, values: source, previous: previousSource },
          target: { instanceId: targetId, itemId: id, values: target, previous: previousTarget },
        };
        const firstSeen = pendingProviders?.get(id)?.get(provider)?.firstSeen ?? now;
        const conflict = { id, provider, firstSeen, ...now };
        providerState.conflicts.push(conflict);
        issue.evidence = conflict;
      }
      addIssue(issue);
    };
    try {
      verifyDb(sourceDb, sourceType === 'emby' ? ['main', 'accounts'] : ['main']);
      if (sourceType === 'emby') retainedSourceColumns = originCoverage(sourceDb);
      sourceId = await identity(captured, sourceType, sourceDb);
      const seed = template ?? prior?.origin;
      if (seed) await cloneInstance(seed, target, targetType, template ? templateMetadataRoot : prior?.external ?? undefined,
        shared ? await excludedArtwork(seed, targetType, shared) : undefined);
      else if (targetType === 'jellyfin') await createJellyfin(target, sourceId);
      else
        throw new Error(
          'Supply --template with a stopped official Emby program-data directory for a first export.',
        );
      if (prior?.handoff?.kind === 'postgres') {
        if (!restorePostgres || await restorePostgres(jellyDb(target), prior.originIdentity.slice('jellyfin:'.length)) !== prior.handoff.catalog)
          throw new ChangedExchangeInput('The retained PostgreSQL catalog is missing or has changed.');
      }
      await assertInput(target, targetType);
      const collectedSeedAssets = await collectAssets({
        instance: target,
        original: seed ?? target,
        type: targetType,
        stage: path.join(work, 'template-metadata'),
        shared,
        override: template ? templateMetadataRoot : prior?.external ?? undefined,
        roots: [],
        report,
      });
      if (!shared) await activateMetadata(target, targetType, collectedSeedAssets.directory, path.join(work, 'inactive-metadata'));
      const targetDb = connect(target, targetType, false);
      try {
        verifyDb(targetDb, targetType === 'emby' ? ['main', 'accounts'] : ['main']);
        targetId = await identity(target, targetType, targetDb);
        baseline = prior && prior.originIdentity === targetId ? prior.base : null;
        if (shared && prior && !baseline) throw new ChangedExchangeInput('The original server identity changed.');
        const targetLibrary = targetType === 'emby' ? '%RootFolderPath%' : libraryRoot(output, targetType);
        seedAssets = {
          ...collectedSeedAssets,
          handoff: !!shared,
          reviewedLibraries,
          directory: shared ?? metadataDirectory(target, targetType),
          targetLibrary,
          libraryRoots: [libraryRoot(seed ?? target, targetType), ...(baseline?.assets.libraryRoots.source ?? [])],
        };
        let sourceView: ReturnType<typeof getCatalog>;
        const skipperSource = sourceType === 'jellyfin' && await attachSkipper(sourceDb, captured, report);
        const skipperTarget = targetType === 'jellyfin' && await attachSkipper(targetDb, target, report);
        if (skipperSource && skipperSource !== 'unknown') {
          sourceDb.exec('BEGIN');
          try {
            projectSkipper(sourceDb, skipperSource, report);
            sourceView = getCatalog(sourceType, sourceDb, sourceId, report, store);
          } finally { sourceDb.exec('ROLLBACK'); }
        } else sourceView = getCatalog(sourceType, sourceDb, sourceId, report, store);
        if (skipperTarget && skipperTarget !== 'unknown') projectSkipper(targetDb, skipperTarget, report);
        const targetView = getCatalog(targetType, targetDb, targetId, silent, store, sourceView.rows);
        if (targetType === 'jellyfin' && !targetView.users.size && sourceView.users.size && !adminUser) {
          throw new Error('Importing accounts into an empty target requires --admin-user <Emby-name>.');
        }
        if (targetType === 'jellyfin' && prior && !template && targetView.users.size && adminUser) {
          throw new Error('This return restores existing MediaManager accounts. Omit --admin-user and use the previous MediaManager login.');
        }
        if (sourceType === 'jellyfin') await readJellyfinLibraryOptions(sourceView, captured);
        if (targetType === 'jellyfin') await readJellyfinLibraryOptions(targetView, target);
        if (shared && artwork) {
          originalRows = sourceView.rows;
          const catalog = native ?? postgresFingerprint?.();
          if (!catalog) throw new Error('Missing handoff catalog fingerprint');
          handoff = { kind: direct ? 'emby' : 'postgres', rows: 'mapped-changes', artwork, catalog, hasUsers: sourceView.users.size > 0 };
        }
        phase.publish('catalogs-read');
        if (prior) {
          // Verify every sealed chunk even when an endpoint has a different identity.
          for (const endpoint of ['target', 'source'] as const) {
            if (prior.handoff && baseline) {
              baseline[endpoint] = await restoreDifference(targetView.rows, prior.rows(endpoint), store,
                endpoint === 'target' ? prior.base.aliases : undefined, prior.handoff.rows);
              continue;
            }
            const records = catalogMap<string, ExchangeRow>(store);
            for await (const [key, previous] of prior.rows(endpoint)) {
              if (baseline) records.set(key, previous);
            }
            if (baseline) baseline[endpoint] = records;
          }
        }
        phase.publish('baseline-loaded');
        const transferable =
          sourceType === 'jellyfin' ? activeSystemRoots(sourceView.rows, report, store) : sourceView.rows;
        const collectedInputAssets = await collectAssets({
          instance: captured,
          original: source,
          type: sourceType,
          stage: path.join(work, 'input-metadata'),
          shared,
          override: metadataRoot,
          roots: assetRoots,
          rows: transferable,
          report,
        });
        inputAssets = {
          ...collectedInputAssets,
          handoff: !!shared,
          reviewedLibraries,
          targetLibrary,
          libraryRoots: [libraryRoot(source, sourceType), ...(baseline?.assets.libraryRoots.target ?? [])],
        };
        aliases = alignIdentities(
          transferable,
          targetView.rows,
          baseline?.aliases,
          identityMap,
          !seed && targetType === 'jellyfin' ? output : undefined,
        );
        sourceItemIds = catalogMap<string, string>(store);
        for (const from of Object.keys(aliases.items)) sourceItemIds.set(aliases.items[from], from);
        pendingProviders = indexProviderState(baseline?.providerState.conflicts ?? [], aliases, store);
        const pendingProviderEdits = indexProviderState(baseline?.providerState.targetEdits ?? [], aliases, store);
        const sourceAssets = await projectAssetRows(
          transferable,
          inputAssets,
          report,
          baseline?.assets.paths.target, store,
        );
        const targetAssets = await projectAssetRows(
          targetView.rows,
          seedAssets,
          silent,
          baseline?.assets.paths.source, store,
        );
        const oldSource: ExchangeRows = baseline?.target ?? new Map();
        const beforeSource = await projectAssetRows(
          sourceType === 'jellyfin' ? activeSystemRoots(oldSource, silent, store) : oldSource,
          inputAssets,
          silent,
          sourceAssets.paths, store,
        );
        const beforeTarget = await projectAssetRows(
          baseline?.source ?? new Map(),
          seedAssets,
          silent,
          targetAssets.paths, store,
        );
        pathMaps = { source: sourceAssets.paths, target: targetAssets.paths };
        const ambiguous = catalogMap<string, ReadonlySet<string>>(store), users = catalogMap<string, NativeRow>(store);
        if (sourceView.endpoint === 'jellyfin') for (const [key, names] of sourceView.ambiguous) {
          ambiguous.set(translatedKey(key, aliases), names);
        }
        for (const [id, row] of sourceView.users) if (id !== null) users.set(aliases.users[id] ?? id, row);
        const liveViewTitles = sourceView.endpoint === 'jellyfin'
          ? new Set(Array.from(sourceView.liveViewTitles, key => translatedKey(key, aliases))) : undefined;
        const aligned = { ...sourceView, ambiguous, users, liveViewTitles,
          rows: translatedRows(sourceAssets.rows, aliases, targetAssets.rows, !baseline, store) };
        const previousSource = translatedRows(beforeSource.rows, aliases, targetAssets.rows, false, store);
        const retainRowBaseline: RetainRowBaseline | null = baseline && (key => { retainedRows.add(key); });
        const retainFieldBaseline: RetainFieldBaseline = (key, field) => {
          const fields = retainedFields.get(key);
          retainedFields.set(key, fields ? [...fields, field] : [field]);
        };
        const pendingChanges = catalogList<ExchangeChange>(store);
        for (const change of changedRows(
          aligned.rows,
          targetAssets.rows,
          previousSource,
          beforeTarget.rows,
          report,
          {
            sourceType,
            sourceHasSearchHistory: sourceView.endpoint === 'emby' ? sourceView.hasDateLastSearched : undefined,
            pendingProviders, pendingProviderEdits,
            rememberTargetEdit: (id, provider) => providerState.targetEdits.push({ id, provider }),
            retainRowBaseline,
            retainFieldBaseline,
          },
        )) pendingChanges.push(change);
        phase.publish('changes-indexed');
        let changes: Iterable<ExchangeChange> = pendingChanges;
        let applied = pendingChanges.length;
        targetDb.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
        try {
          if (targetType === 'jellyfin') {
            const libraryRemovals = await reconcileJellyfinLibraryRemovals(changes, target, {
              sourceRows: aligned.rows, targetRows: targetView.rows, previousSource,
              previousTargetAssets: baseline?.assets.libraries.source, report, retainRowBaseline, store,
            });
            changes = libraryRemovals.changes;
            applied -= libraryRemovals.heldDeletions;
            excludedLibraryDirectories = libraryRemovals.excludedDirectories;
            removeDeletedLibraries = libraryRemovals.removeDeletedLibraries;
          }
          const writes = concatenate(targetAssets.changes, changes);
          if (targetView.endpoint === 'emby') {
            await writeEmby(targetDb, writes, targetView, aligned, report, target, {
              retainRowBaseline, retainFieldBaseline, store,
              imagePaths: targetAssets.paths,
              subtitleGrants(id) {
                const original = users.get(id)?.Id;
                return typeof original === 'string' ? exportedSubtitlePolicy(sourceDb, original) : undefined;
              },
            });
          } else {
            createdAdminId = await writeJellyfin(targetDb, writes, targetView, aligned, report, {
              embyRoot: captured,
              folderId(value) {
                if (sourceView.endpoint !== 'emby') throw new Error('Expected an Emby account.');
                const folder = /^\d{1,19}$/.test(value) ? sourceView.idMap.get(BigInt(value)) : nativeGuid(value);
                if (!folder || sourceView.rows.get('item/' + folder)?.type !== itemTypes[4])
                  throw new Error('Unknown library identity.');
                return aliases.items[folder] ?? folder;
              },
              adminUser,
              adminPassword,
              adminVerifier,
              freshServer: !seed,
              reviewedAdministrators,
              creditsEnd,
              skipperTarget: skipperTarget || undefined,
              previousSource,
              previousTarget: beforeTarget.rows, store,
              retainRowBaseline,
              retainFieldBaseline,
            });
            await writeJellyfinLibraryOptions(writes, target, report, { retainFieldBaseline });
          }
          verifyDb(targetDb, targetType === 'emby' ? ['main', 'accounts'] : ['main']);
          targetDb.exec('COMMIT');
        } catch (error) {
          try { targetDb.exec('ROLLBACK'); } catch (rollbackError) {
            const message = failureProperty(error, 'message');
            throw new AggregateError([error, rollbackError], message === undefined ? undefined : String(message), { cause: error });
          }
          throw error;
        }
        if (!seed && targetType === 'jellyfin') {
          // A completed account import must never offer anonymous first-run
          // setup over the newly provisioned administrator. A catalog with
          // no accounts still needs the ordinary first-run workflow.
          if (sourceView.users.size && !createdAdminId) throw new Error('The imported administrator was not created.');
          // An empty directory created by the seed would look like an
          // independent edit to the target root's mode and timestamps.
          // Let mergeAssets create it from the stopped source when present.
          await writeInitialSettings(target, initialHttpPort ?? 8096, !!createdAdminId, {
            createMetadata: !await exists(inputAssets.directory),
            preferences: await startupPreferences(captured),
          });
        } else if (targetType === 'jellyfin' && prior && initialHttpPort !== undefined) {
          // A reinstall may be listening on a different port. Keep the
          // browser on the approved address without editing the saved copy.
          const network = path.join(target, 'config/network.xml');
          await writeFile(network, rebaseSystemConfiguration(await readFile(network), { InternalHttpPort: String(initialHttpPort) }));
        }
        phase.publish('target-committed');
        stats.sourceRecords = sourceView.rows.size;
        stats.changes = applied;
        await mkdir(state, { mode: 0o700 });
        const sourceReceipt = receiptRows(sourceView.rows, baseline?.target, retainedFields, retainedRows, store, aliases);
        rowChunks.source = await writeRowChunks(state, 'source', originalRows ? differenceRows(sourceReceipt, originalRows) : sourceReceipt);
        if (baseline) {
          for (const key of concatenate(retainedRows, retainedFields.keys())) {
            const previous = baseline.source?.get(key);
            if (previous) previousTargetRows.set(key, previous);
          }
          delete baseline.source;
          delete baseline.target;
        }
      } finally {
        targetDb.close();
      }
    } finally {
      sourceDb.close();
      await reader?.verify();
    }
    // Re-open the committed destination after both input views and their
    // comparison projections have gone out of scope. Only conflicts need
    // rows from the previous target when sealing its new receipt.
    const committedReader = targetType === 'emby' ? await stoppedEmbyReader(target) : undefined;
    const committedDb = connect(target, targetType, true, committedReader);
    let loginNames: string[] | undefined;
    try {
      const committed = getCatalog(targetType, committedDb, targetId, silent, store);
      // The target may have different user IDs or names. Use only its
      // committed rows. Do not copy entire accounts into the receipt.
      if (targetType === 'emby' && loginAccountIds.length) {
        const names = loginAccountIds.map(id => committed.rows.get('user/' + id)?.Username);
        // The signed-in operator can page the receipt after the writer
        // shuts down. Never drop the whole list to fit one display page.
        if (names.every((name): name is string => typeof name === 'string' && !!name.trim()) &&
          new Set(names).size === names.length) loginNames = names;
      }
      await removeDeletedLibraries?.(committed.rows);
      importedMarkerReader = targetType === 'jellyfin' && Boolean(committedDb.prepare(
        'SELECT 1 FROM MediaSegments WHERE SegmentProviderId=? LIMIT 1').get(markerProviderId));
      if (targetType === 'jellyfin') await readJellyfinLibraryOptions(committed, target);
      if (shared && !issueCounts.missing) {
        // A prior native row may refer to a file deliberately replaced by
        // the live server. Check what survived reconciliation, never the
        // obsolete pre-merge references from the stopped template.
        await projectAssetRows(committed.rows, seedAssets, (status, ...details) => {
          if (status === 'missing') report(status, ...details);
        }, pathMaps.target, store);
      }
      stats.targetRecords = committed.rows.size;
      const targetReceipt = receiptRows(committed.rows, previousTargetRows, retainedFields, retainedRows, store);
      rowChunks.target = await writeRowChunks(state, 'target', originalRows ? differenceRows(targetReceipt, originalRows, aliases) : targetReceipt);
    } finally {
      committedDb.close();
      await committedReader?.verify();
    }
    phase.publish('receipts-written');
    if (shared) await bindArtwork(target, targetType, shared);
    const metadata = shared ? { source: { directories: [], members: {} }, target: { directories: [], members: {} } } : await mergeAssets(
      inputAssets.directory,
      metadataDirectory(target, targetType),
      baseline?.assets.target,
      baseline?.assets.source,
      report,
      { attributes: true },
    );
    const libraries = (root: string, type: ExchangeEndpoint) => path.join(root, type === 'emby' ? '' : 'data', 'root', 'default');
    // The destination writer applies library options using its native format.
    // The original options.xml stays with the captured instance.
    const libraryAssets = await mergeAssets(
      libraries(captured, sourceType),
      libraries(target, targetType),
      baseline?.assets.libraries.target,
      baseline?.assets.libraries.source,
      report,
      { include: name => !excludedLibraryDirectories?.has(name.split('/')[0]) && !/^[^/]+\/options\.xml$/iu.test(name) },
    );
    const assets = { ...metadata, libraries: libraryAssets, paths: pathMaps,
      libraryRoots: { source: inputAssets.libraryRoots, target: [libraryRoot(output, targetType)] } };
    const loginReviews = loginAccountIds.length;
    const categories = issueCounts['origin-only'] ? { originOnlyCounts } : {};
    const header = { direction, sourceId, targetId, retainedSourceColumns, ...stats, issueCounts, ...categories, loginReviews, playbackNotes };
    if (shared && (issueCounts.missing || issueCounts.conflict)) {
      // Leave only a private diagnostic. In particular do not commit an
      // inbound PG schema or fence the current writer behind a broken return.
      const review = path.join(path.dirname(output), 'handoff-review-' + randomUUID() + '.json');
      await writeFile(review, reportJson(), { flag: 'wx', mode: 0o600 });
      throw new BlockedHandoff(review);
    }
    // This is the last consumer of the private input path. No PostgreSQL
    // commit is allowed until the entire return generation has been sealed.
    const inputHash = prepareTarget
      ? await prepareTarget(target, jellyDb(target), sourceId, targetId, work, { capturedSource: captured })
      : null;
    if (handoff?.kind === 'postgres') await unlink(jellyDb(captured));
    await sealState(
      target,
      targetType,
      captured,
      sourceId,
      rowChunks,
      assets,
      aliases,
      inputAssets,
      importedMarkerReader,
      providerState,
      handoff,
    );
    // Copying and hashing the origin precedes the PG commit. A rename failure
    // after that point leaves a complete, identifiable directory for recovery.
    function* reportJson() {
      yield JSON.stringify(header).slice(0, -1) + ',"issues":[';
      let buffer = '', separator = '';
      for (const issue of issues) {
        buffer += separator + JSON.stringify(issue);
        separator = ',';
        if (buffer.length >= 65536) { yield buffer; buffer = ''; }
      }
      yield buffer + ']}\n';
    }
    await writeFile(path.join(target, stateDirectory, 'report.json'), reportJson(), { mode: 0o600 });
    const result = {
      output,
      ...stats,
      issues: issues.length,
      conflicts: issueCounts.conflict,
      issueCounts,
      ...categories,
      loginReviews,
      loginAccountIds,
      ...loginNames && { loginNames },
      playbackNotes,
      report: path.join(output, stateDirectory, 'report.json'),
    };
    const finalInputs = await readInputs().catch((cause: unknown) => {
      throw new ChangedExchangeInput('The stopped catalog or metadata is no longer available.', { cause });
    });
    if (JSON.stringify(approvedInputs) !== JSON.stringify(finalInputs))
      throw new ChangedExchangeInput('The stopped database or its metadata changed during conversion. Review the source again.');
    if (shared && (artwork !== await artworkIdentity(shared) || native && native !== await nativeFingerprint(source, shared) ||
      retained && retained.fingerprint !== await nativeFingerprint(retained.root, shared)))
      throw new ChangedExchangeInput('The original handoff files changed during conversion.');
    const pending = await publication.ready(result, inputHash, createdAdminId);
    phase.publish('publication-ready');
    return await publish(pending, false);
  } finally {
    try { scratch?.close(); } finally { await publication.close(success); }
  }
}
