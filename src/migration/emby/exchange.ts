import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { canonicalNativeSqliteSchema } from '../../database/sqlite-schema.js';
import { pinnedNativeSqliteMigrationHistory } from '../../database/native-envelope.js';
import { equalsIgnoreCase, nativeGuid } from '../../users/native.js';
import { parsePasswordHash, verifyPasswordHash } from '../../core/password.js';
import { failureProperty } from '../../core/operation-failure.js';
import { embyCatalog, jellyfinCatalog } from './catalog.js';
import { changesBetween } from './reconcile.js';
import { activeSystemRoots, alignIdentities, readIdentityMap, translatedKey, translatedRows } from './identities.js';
import type { IdentityMap } from './identities.js';
import { writeJellyfin } from './write-jellyfin.js';
import { writeEmby } from './write-emby.js';
import { openPublication } from './publication.js';
import type { ExchangeDirection, PreparedPublication, PublicationInputHash } from './publication.js';
import { originCoverage } from './coverage.js';
import { readJellyfinLibraryOptions, reconcileJellyfinLibraryRemovals, writeJellyfinLibraryOptions } from './libraries.js';
import { activateMetadata, cloneInstance, collectAssets, libraryRoot, metadataDirectory, projectAssetRows } from './assets.js';
import type { AssetRoot, CollectedAssets } from './assets.js';
import {
  directory,
  exists,
  inside,
  stateDirectory,
  openExchangeState,
  writeRowChunks,
  sealState,
  mergeAssets,
  writeJson,
} from './files.js';
import { fromBlob } from './format.js';
import type { ProviderId } from './format.js';
import { chapterMarkerName, isMarkerField, markerProviderId } from './chapter-markers.js';
import { attachSkipper, projectSkipper } from '../intro-skipper.js';
import type { ExchangeEndpoint, ExchangeReport, ExchangeRow, ExchangeRows, ExchangeStatus, NativeRow, RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

type MaybePromise<T> = T | PromiseLike<T>;
type EndpointRole = 'source' | 'target';
type EndpointPair<Value> = Record<EndpointRole, Value>;
type ExchangeIssue = { status: ExchangeStatus; kind: string; id: string | null | undefined; field: string; reason: unknown; evidence?: unknown };
type ExchangeStats = { sourceRecords: number; changes: number; targetRecords: number };
type ExchangeResult = ExchangeStats & { output: string; issues: number; conflicts: number; report: string };
type ProviderSnapshot = { instanceId: string; itemId: string; values: ProviderId[]; previous: ProviderId[] };
type ProviderEvidence = { source: ProviderSnapshot; target: ProviderSnapshot };
type PersistedProviderState = Record<string, unknown> & { id: string; provider: string };
type ProviderIndex = Map<string, Map<string, PersistedProviderState>>;
type InputAssets = CollectedAssets & { targetLibrary: string; libraryRoots: string[] };
type AssetPaths = Record<string, string>;
type Baseline = {
  source?: ExchangeRows;
  target?: ExchangeRows;
  chapterMarkerVersion: unknown;
  aliases?: IdentityMap;
  providerState?: { conflicts?: unknown; targetEdits?: unknown };
  assets?: Partial<EndpointPair<unknown>> & {
    libraries?: Partial<EndpointPair<unknown>>;
    paths?: Partial<EndpointPair<AssetPaths>>;
    libraryRoots?: Partial<EndpointPair<string[]>>;
  };
};
interface ExchangeOptions {
  direction: ExchangeDirection;
  source: string;
  output: string;
  template?: string;
  identityMap?: Partial<IdentityMap>;
  assetRoots?: readonly AssetRoot[];
  metadataRoot?: string;
  templateMetadataRoot?: string;
  prepareSource?(root: string, database: string, work: string): MaybePromise<ExchangeIssue[] | null | undefined>;
  publicationKey?: unknown;
  prepareTarget?(root: string, database: string, sourceId: string, targetId: string, work: string,
    options: { capturedSource: string }): MaybePromise<PublicationInputHash>;
  finishTarget?(root: string, work: string, inputHash: PublicationInputHash, resuming: boolean, operationId?: string): MaybePromise<void>;
  afterDatabaseCommit?(): MaybePromise<unknown>;
  adminUser?: string;
  adminPassword?: string;
  creditsEnd?: 'preserve' | 'runtime';
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const jellyDb = (root: string) => path.join(root, 'data', 'data', 'jellyfin.db');

async function verifyPreparedAdministrator(location: string, pending: PreparedPublication, username: string | undefined,
  password: string | undefined, seed: string) {
  if (!username || pending.createdAdminId === null) return;
  let account: NativeRow | undefined;
  const db = connect(location, 'jellyfin', true);
  try {
    if (pending.createdAdminId !== undefined) {
      account = db.prepare('SELECT Password FROM Users WHERE Id=?').get(pending.createdAdminId);
    } else {
      // Old preparations omitted the created account ID. Imported accounts keep
      // the source login, while users already in the seed keep their credentials.
      const users = db.prepare('SELECT Id,Username,Password FROM Users').all().filter(user => equalsIgnoreCase(user.Username, username));
      if (await exists(jellyDb(seed))) {
        const original = connect(seed, 'jellyfin', true);
        try {
          const existsInSeed = original.prepare('SELECT 1 FROM Users WHERE Id=?');
          const added = users.filter(user => !existsInSeed.get(user.Id));
          if (!added.length) return;
          if (added.length === 1) account = added[0];
        } finally { original.close(); }
      } else if (users.length === 1) account = users[0];
    }
  } finally { db.close(); }
  if (!account?.Password || !await verifyPasswordHash(parsePasswordHash(account.Password), password)) {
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
function connect(root: string, type: ExchangeEndpoint, readOnly: boolean) {
  const filename = type === 'emby' ? path.join(root, 'data', 'library.db') : jellyDb(root);
  const db = new DatabaseSync(filename, { readOnly, allowExtension: false, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    if (type === 'emby') db.prepare('ATTACH DATABASE ? AS accounts').run(path.join(root, 'data', 'users.db'));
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
  await mkdir(path.join(root, 'data/data'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(root, 'config'), { mode: 0o700 });
  const id = nativeGuid(digest(srcIdentity).slice(0, 32)).replaceAll('-', '').toLowerCase();
  await writeFile(path.join(root, 'data/data/device.txt'), id, { mode: 0o600 });
  const db = new DatabaseSync(jellyDb(root));
  try {
    for (const ddl of canonicalNativeSqliteSchema().ddl.sort(
      (a, b) => Number(!a.startsWith('CREATE TABLE')) - Number(!b.startsWith('CREATE TABLE')),
    ))
      db.exec(ddl);
    const put = db.prepare('INSERT INTO __EFMigrationsHistory VALUES(?,?)');
    db.exec('BEGIN');
    for (const { MigrationId, ProductVersion } of pinnedNativeSqliteMigrationHistory)
      put.run(MigrationId, ProductVersion);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
const silent = () => {};
const emptyRelation = Object.freeze([]);
function getCatalog(type: ExchangeEndpoint, db: DatabaseSync, id: string, report: ExchangeReport, peerRows?: ExchangeRows) {
  const catalog = type === 'emby'
    ? { endpoint: 'emby' as const, ...embyCatalog(db, id, report, peerRows) }
    : { endpoint: 'jellyfin' as const, ...jellyfinCatalog(db, report, peerRows) };
  // Relations have finished loading. The exchange compares these snapshots
  // without mutating their arrays, so empty relations can share one value.
  for (const row of catalog.rows.values()) {
    for (const field of Object.keys(row)) {
      if (Array.isArray(row[field]) && row[field].length === 0) row[field] = emptyRelation;
    }
  }
  return catalog;
}
// An observed edit is acknowledged only once it has reached the other side.
// Keep the last comparison values in each endpoint's own ID and path space.
function receiptRows(rows: ExchangeRows, previous: ExchangeRows | undefined, retainedFields: ReadonlyMap<string, readonly string[]>,
  retainedRows: ReadonlySet<string>, aliases?: IdentityMap): ExchangeRows {
  if (!retainedFields.size && !retainedRows.size) return rows;
  const baseline = previous ?? new Map<string, ExchangeRow>(), result = new Map(rows);
  for (const key of new Set([...rows.keys(), ...baseline.keys()])) {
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
function isProviderState(value: unknown): value is PersistedProviderState {
  return record(value) && typeof value.id === 'string' && typeof value.provider === 'string';
}
function indexProviderState(records: unknown, aliases: IdentityMap): ProviderIndex {
  const result: ProviderIndex = new Map();
  if (records == null) return result;
  if (!Array.isArray(records)) throw new TypeError('Expected persisted provider ID state');
  const entries: readonly unknown[] = records;
  for (const entry of entries) {
    if (!isProviderState(entry)) throw new TypeError('Invalid persisted provider ID state');
    const id = aliases.items[entry.id] ?? entry.id;
    const group = result.get(id);
    if (group) group.set(entry.provider, entry);
    else result.set(id, new Map([[entry.provider, entry]]));
  }
  return result;
}
async function olderProviderConflicts(source: string, aliases: IdentityMap): Promise<Set<string>> {
  try {
    const report: unknown = JSON.parse(await readFile(path.join(source, stateDirectory, 'report.json'), 'utf8'));
    if (!record(report) || !Array.isArray(report.issues)) return new Set();
    const issues: readonly unknown[] = report.issues, conflicts = new Set<string>();
    for (const issue of issues) {
      if (record(issue) && issue.status === 'conflict' && issue.kind === 'item' && issue.field === 'Providers' && typeof issue.id === 'string') {
        conflicts.add(aliases.items[issue.id] ?? issue.id);
      }
    }
    return conflicts;
  } catch (error) {
    // Old reports are optional. The sealed receipt still supplies the baselines.
    if (failureProperty(error, 'code') === 'ENOENT' || error instanceof SyntaxError) return new Set();
    throw error;
  }
}
function nativeCount(db: DatabaseSync, sql: string): number {
  const count = db.prepare(sql).get()?.n;
  if (typeof count !== 'number') throw new TypeError('Expected a native SQLite count');
  return count;
}
export async function inspectEmby(root: string) {
  root = await directory(root);
  await assertInput(root, 'emby');
  const db = connect(root, 'emby', true);
  try {
    verifyDb(db, ['main', 'accounts']);
    const id = await identity(root, 'emby', db),
      counts: Record<string, number> = {};
    for (const name of ['MediaItems', 'UserDatas', 'ListItems', 'Chapters3', 'MediaStreams2', 'ItemPeople2'])
      counts[name] = nativeCount(db, 'SELECT count(*) AS n FROM ' + name);
    counts.users = nativeCount(db, 'SELECT count(*) AS n FROM accounts.LocalUsersv2');
    const markerIssues: { status: ExchangeStatus; item: string | null | undefined; field: string; reason: unknown }[] = [];
    const catalog = embyCatalog(db, id, (status, _kind, item, field, reason) => {
      if (isMarkerField(field) || field.startsWith('Chapters3.')) markerIssues.push({ status, item, field, reason });
    });
    return {
      identity: id,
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
    db.close();
  }
}

function baselineRecord(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  if (!record(value)) throw new Error('Invalid migration field baseline');
  return value;
}
function baselinePaths(value: unknown): AssetPaths | undefined {
  const paths = baselineRecord(value);
  if (!paths) return undefined;
  return Object.fromEntries(Object.entries(paths).map(([identity, filename]) => {
    if (typeof filename !== 'string') throw new Error('Invalid migration asset path receipt');
    return [identity, filename];
  }));
}
function baselineLibraryRoots(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  const isPath = (path: unknown): path is string => typeof path === 'string';
  if (!Array.isArray(value) || !value.every(isPath)) throw new Error('Invalid migration library root receipt');
  return value;
}
function baselinePair<T>(value: unknown, decode: (value: unknown) => T | undefined): Partial<EndpointPair<T>> | undefined {
  const pair = baselineRecord(value);
  return pair && { source: decode(pair.source), target: decode(pair.target) };
}
function readBaseline(base: Record<string, unknown>): Baseline {
  const assets = baselineRecord(base.assets), libraries = baselineRecord(assets?.libraries);
  return {
    chapterMarkerVersion: base.chapterMarkerVersion,
    aliases: base.aliases == null ? undefined : readIdentityMap(base.aliases),
    providerState: baselineRecord(base.providerState),
    assets: assets && { source: assets.source, target: assets.target, libraries,
      paths: baselinePair(assets.paths, baselinePaths), libraryRoots: baselinePair(assets.libraryRoots, baselineLibraryRoots) },
  };
}
function assertExchangeResult(value: unknown): asserts value is ExchangeResult {
  if (!record(value) || typeof value.output !== 'string' || typeof value.report !== 'string'
    || typeof value.sourceRecords !== 'number' || typeof value.targetRecords !== 'number'
    || typeof value.changes !== 'number' || typeof value.issues !== 'number' || typeof value.conflicts !== 'number') {
    throw new Error('Invalid prepared migration result');
  }
}

export async function exchange({
  direction,
  source,
  output,
  template,
  identityMap,
  assetRoots = [],
  metadataRoot,
  templateMetadataRoot,
  prepareSource,
  publicationKey,
  prepareTarget,
  finishTarget,
  afterDatabaseCommit,
  adminUser,
  adminPassword,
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
  }
  const publication = await openPublication(output, {
    direction,
    source,
    template,
    identityMap,
    assetRoots,
    metadataRoot,
    templateMetadataRoot,
    adminUser,
    publicationKey,
    creditsEnd,
  });
  const work = publication.build,
    target = publication.target,
    captured = path.join(work, 'source');
  let success = false;
  async function publish(pending: PreparedPublication, resuming: boolean): Promise<ExchangeResult> {
    const result = pending.result;
    assertExchangeResult(result);
    const already = resuming && (await publication.validate(pending));
    if (resuming && direction === 'import') {
      await verifyPreparedAdministrator(already ? output : target, pending, adminUser, adminPassword,
        template ?? path.join(source, stateDirectory, 'origin'));
    }
    if (!already) {
      if (finishTarget) await finishTarget(target, work, pending.inputHash, resuming, pending.operationId);
      if (afterDatabaseCommit) await afterDatabaseCommit();
      await publication.publish();
    }
    success = true;
    return result;
  }
  try {
    if (publication.pending) return await publish(publication.pending, true);
    const prior = await openExchangeState(source, sourceType);
    await cloneInstance(source, captured, sourceType, metadataRoot);
    const preparationIssues = prepareSource ? await prepareSource(captured, jellyDb(captured), work) : [];
    await assertInput(captured, sourceType);
    const sourceDb = connect(captured, sourceType, sourceType !== 'jellyfin');
    let sourceId: string, targetId: string, baseline: Baseline | null, aliases: IdentityMap;
    let inputAssets: InputAssets, pathMaps: EndpointPair<AssetPaths>;
    let retainedSourceColumns: ReturnType<typeof originCoverage> | undefined, importedMarkerReader: boolean;
    let excludedLibraryDirectories: ReadonlySet<string> | undefined;
    let removeDeletedLibraries: ((committedRows: ExchangeRows) => Promise<void>) | undefined;
    let createdAdminId: string | null | undefined;
    const stats: ExchangeStats = { sourceRecords: 0, changes: 0, targetRecords: 0 };
    const issues = preparationIssues ?? [];
    const rowChunks: EndpointPair<string[]> = { source: [], target: [] }, previousTargetRows = new Map<string, ExchangeRow>();
    const state = path.join(target, stateDirectory);
    const providerState: { conflicts: (ProviderEvidence & { id: string; provider: string; firstSeen: unknown })[];
      targetEdits: { id: string; provider: string }[] } = { conflicts: [], targetEdits: [] };
    const retainedFields = new Map<string, string[]>(), retainedRows = new Set<string>();
    let pendingProviders: ProviderIndex | undefined, sourceItemIds: Map<string, string> | undefined;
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
      issues.push(issue);
    };
    try {
      verifyDb(sourceDb, sourceType === 'emby' ? ['main', 'accounts'] : ['main']);
      if (sourceType === 'emby') retainedSourceColumns = originCoverage(sourceDb);
      sourceId = await identity(captured, sourceType, sourceDb);
      const seed = template ?? prior?.origin;
      if (seed) await cloneInstance(seed, target, targetType, template ? templateMetadataRoot : prior?.external ?? undefined);
      else if (targetType === 'jellyfin') await createJellyfin(target, sourceId);
      else
        throw new Error(
          'Supply --template with a stopped official Emby program-data directory for a first export.',
        );
      await assertInput(target, targetType);
      const collectedSeedAssets = await collectAssets({
        instance: target,
        original: seed ?? target,
        type: targetType,
        stage: path.join(work, 'template-metadata'),
        override: template ? templateMetadataRoot : prior?.external ?? undefined,
        roots: [],
        report,
      });
      await activateMetadata(target, targetType, collectedSeedAssets.directory, path.join(work, 'inactive-metadata'));
      const targetDb = connect(target, targetType, false);
      try {
        verifyDb(targetDb, targetType === 'emby' ? ['main', 'accounts'] : ['main']);
        targetId = await identity(target, targetType, targetDb);
        baseline = prior && prior.originIdentity === targetId ? readBaseline(prior.base) : null;
        const targetLibrary = targetType === 'emby' ? '%RootFolderPath%' : libraryRoot(output, targetType);
        const seedAssets: InputAssets = {
          ...collectedSeedAssets,
          directory: metadataDirectory(target, targetType),
          targetLibrary,
          libraryRoots: [libraryRoot(seed ?? target, targetType), ...(baseline?.assets?.libraryRoots?.source ?? [])],
        };
        let sourceView: ReturnType<typeof getCatalog>;
        const skipperSource = sourceType === 'jellyfin' && await attachSkipper(sourceDb, captured, report);
        const skipperTarget = targetType === 'jellyfin' && await attachSkipper(targetDb, target, report);
        if (skipperSource && skipperSource !== 'unknown') {
          sourceDb.exec('BEGIN');
          try {
            projectSkipper(sourceDb, skipperSource, report);
            sourceView = getCatalog(sourceType, sourceDb, sourceId, report);
          } finally { sourceDb.exec('ROLLBACK'); }
        } else sourceView = getCatalog(sourceType, sourceDb, sourceId, report);
        if (skipperTarget && skipperTarget !== 'unknown') projectSkipper(targetDb, skipperTarget, report);
        const targetView = getCatalog(targetType, targetDb, targetId, silent, sourceView.rows);
        if (targetType === 'jellyfin' && !targetView.users.size && sourceView.users.size && !adminUser) {
          throw new Error('Importing accounts into an empty target requires --admin-user <Emby-name> and --admin-password-env <variable>.');
        }
        if (sourceType === 'jellyfin') await readJellyfinLibraryOptions(sourceView, captured);
        if (targetType === 'jellyfin') await readJellyfinLibraryOptions(targetView, target);
        if (prior) {
          // A return trip reverses the two endpoints. Verify one sealed chunk
          // at a time and share unchanged rows with the matching live view.
          for (const [endpoint, current] of [['target', sourceView.rows], ['source', targetView.rows]] as const) {
            const records = new Map<string, ExchangeRow>();
            for await (const [key, previous] of prior.rows(endpoint)) {
              if (baseline) {
                const live = current.get(key);
                records.set(key, live && isDeepStrictEqual(previous, live) ? live : previous);
              }
            }
            if (baseline) baseline[endpoint] = records;
          }
        }
        const transferable =
          sourceType === 'jellyfin' ? activeSystemRoots(sourceView.rows, report) : sourceView.rows;
        const collectedInputAssets = await collectAssets({
          instance: captured,
          original: source,
          type: sourceType,
          stage: path.join(work, 'input-metadata'),
          override: metadataRoot,
          roots: assetRoots,
          rows: transferable,
          report,
        });
        inputAssets = {
          ...collectedInputAssets,
          targetLibrary,
          libraryRoots: [libraryRoot(source, sourceType), ...(baseline?.assets?.libraryRoots?.target ?? [])],
        };
        aliases = alignIdentities(
          transferable,
          targetView.rows,
          baseline?.aliases,
          identityMap,
          !seed && targetType === 'jellyfin' ? output : undefined,
        );
        sourceItemIds = new Map(Object.entries(aliases.items).map(([from, to]) => [to, from]));
        pendingProviders = indexProviderState(baseline?.providerState?.conflicts, aliases);
        const pendingProviderEdits = indexProviderState(baseline?.providerState?.targetEdits, aliases);
        const legacyProviderItems = baseline && !baseline.providerState
          ? await olderProviderConflicts(source, aliases)
          : null;
        const sourceAssets = await projectAssetRows(
          transferable,
          inputAssets,
          report,
          baseline?.assets?.paths?.target,
        );
        const targetAssets = await projectAssetRows(
          targetView.rows,
          seedAssets,
          silent,
          baseline?.assets?.paths?.source,
        );
        const oldSource: ExchangeRows = baseline?.target ?? new Map();
        const beforeSource = await projectAssetRows(
          sourceType === 'jellyfin' ? activeSystemRoots(oldSource, silent) : oldSource,
          inputAssets,
          silent,
          sourceAssets.paths,
        );
        const beforeTarget = await projectAssetRows(
          baseline?.source ?? new Map(),
          seedAssets,
          silent,
          targetAssets.paths,
        );
        pathMaps = { source: sourceAssets.paths, target: targetAssets.paths };
        const aligned = {
          ...sourceView,
          ambiguous: new Map<string, ReadonlySet<string>>(
            [...(sourceView.endpoint === 'jellyfin' ? sourceView.ambiguous : [])].map(([key, names]) => {
              const [, item, user] = key.split('/');
              return [['play', aliases.items[item] ?? item, aliases.users[user] ?? user].join('/'), names];
            }),
          ),
          rows: translatedRows(sourceAssets.rows, aliases, targetAssets.rows, !baseline),
          users: new Map<string, NativeRow>([...sourceView.users].flatMap(([id, row]) =>
            id === null ? [] : [[aliases.users[id] ?? id, row]])),
        };
        const previousSource = translatedRows(beforeSource.rows, aliases, targetAssets.rows, false);
        const retainRowBaseline: RetainRowBaseline | null = baseline && (key => { retainedRows.add(key); });
        const retainFieldBaseline: RetainFieldBaseline = (key, field) => {
          const fields = retainedFields.get(key);
          if (fields) fields.push(field);
          else retainedFields.set(key, [field]);
        };
        let changes = changesBetween(
          aligned.rows,
          targetAssets.rows,
          previousSource,
          beforeTarget.rows,
          report,
          {
            sourceType, legacyChapters: baseline != null && !baseline.chapterMarkerVersion,
            sourceHasSearchHistory: sourceView.endpoint === 'emby' ? sourceView.hasDateLastSearched : undefined,
            pendingProviders, pendingProviderEdits, legacyProviderItems,
            rememberTargetEdit: (id, provider) => providerState.targetEdits.push({ id, provider }),
            retainRowBaseline,
            retainFieldBaseline,
          },
        );
        targetDb.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
        try {
          if (targetType === 'jellyfin') {
            const libraryRemovals = await reconcileJellyfinLibraryRemovals(changes, target, {
              sourceRows: aligned.rows, targetRows: targetView.rows, previousSource,
              previousTargetAssets: baseline?.assets?.libraries?.source, report, retainRowBaseline,
            });
            changes = libraryRemovals.changes;
            excludedLibraryDirectories = libraryRemovals.excludedDirectories;
            removeDeletedLibraries = libraryRemovals.removeDeletedLibraries;
          }
          const writes = [...targetAssets.changes, ...changes];
          if (targetView.endpoint === 'emby') {
            await writeEmby(targetDb, writes, targetView, aligned, report, target, {
              retainRowBaseline, retainFieldBaseline,
            });
          } else {
            createdAdminId = await writeJellyfin(targetDb, writes, targetView, aligned, report, {
              adminUser,
              adminPassword,
              creditsEnd,
              skipperTarget: skipperTarget || undefined,
              previousSource,
              previousTarget: beforeTarget.rows,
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
        stats.sourceRecords = sourceView.rows.size;
        stats.changes = changes.length;
        await mkdir(state, { mode: 0o700 });
        rowChunks.source = await writeRowChunks(state, 'source',
          receiptRows(sourceView.rows, baseline?.target, retainedFields, retainedRows, aliases));
        if (baseline) {
          for (const key of [...retainedRows, ...retainedFields.keys()]) {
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
    }
    // Re-open the committed destination after both input views and their
    // comparison projections have gone out of scope. Only conflicts need
    // rows from the previous target when sealing its new receipt.
    const committedDb = connect(target, targetType, true);
    try {
      const committed = getCatalog(targetType, committedDb, targetId, silent);
      await removeDeletedLibraries?.(committed.rows);
      importedMarkerReader = targetType === 'jellyfin' && Boolean(committedDb.prepare(
        'SELECT 1 FROM MediaSegments WHERE SegmentProviderId=? LIMIT 1').get(markerProviderId));
      if (targetType === 'jellyfin') await readJellyfinLibraryOptions(committed, target);
      stats.targetRecords = committed.rows.size;
      rowChunks.target = await writeRowChunks(state, 'target', receiptRows(committed.rows, previousTargetRows, retainedFields, retainedRows));
    } finally {
      committedDb.close();
    }
    const metadata = await mergeAssets(
      inputAssets.directory,
      metadataDirectory(target, targetType),
      baseline?.assets?.target,
      baseline?.assets?.source,
      report,
      { attributes: true },
    );
    const libraries = (root: string, type: ExchangeEndpoint) => path.join(root, type === 'emby' ? '' : 'data', 'root', 'default');
    // The destination writer applies library options using its native format.
    // The original options.xml stays with the captured instance.
    const libraryAssets = await mergeAssets(
      libraries(captured, sourceType),
      libraries(target, targetType),
      baseline?.assets?.libraries?.target,
      baseline?.assets?.libraries?.source,
      report,
      { include: name => !excludedLibraryDirectories?.has(name.split('/')[0]) && !/^[^/]+\/options\.xml$/iu.test(name) },
    );
    const assets = { ...metadata, libraries: libraryAssets, paths: pathMaps,
      libraryRoots: { source: inputAssets.libraryRoots, target: [libraryRoot(output, targetType)] } };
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
    );
    // Copying and hashing the origin precedes the PG commit. A rename failure
    // after that point leaves a complete, identifiable directory for recovery.
    await writeJson(path.join(target, stateDirectory, 'report.json'), {
      direction,
      sourceId,
      targetId,
      retainedSourceColumns,
      ...stats,
      issues,
    });
    const inputHash = prepareTarget
      ? await prepareTarget(target, jellyDb(target), sourceId, targetId, work, { capturedSource: captured })
      : null;
    const result = {
      output,
      ...stats,
      issues: issues.length,
      conflicts: issues.filter((i) => i.status === 'conflict').length,
      report: path.join(output, stateDirectory, 'report.json'),
    };
    return await publish(await publication.ready(result, inputHash, createdAdminId), false);
  } finally {
    await publication.close(success);
  }
}
