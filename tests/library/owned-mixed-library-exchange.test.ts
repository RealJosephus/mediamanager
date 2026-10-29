import { readNativeRows } from '../../src/database/native-table-reader.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import { fixtureField, fixtureObject, requireFixture } from '../helpers/required-fixture.ts';

import { observationVariants } from '../helpers/observation-variants.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { describeFile } from '../../tools/validation/inventory.ts';
import { startProductionInstance } from '../../src/main.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { transferDatabase, exportCurrentSqlite } from '../../src/migration/database-transfer.js';
import { runNativeCompleteLibraryScan } from '../../src/migration/complete-library-verifier.js';
import { dateText } from '../../src/library/records.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { assertRemoved, completeSnapshot, databaseFilename, idKey, installStoppedExport, itemSnapshot,
  portAvailable, removeSyntheticPreparation, sha, stoppedDatabase, unusedPort } from '../helpers/library-exchange-state.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import { assets, configureStorage, declaredMedia, input, inputBytes, libraryOptions,
  materializePhase, observeSourceFiles, restoreEmptyInstance, saveEmptyInstance, sidecarFiles, sourceFiles } from './fixtures/owned-mixed-library-exchange/scenario.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES
  && process.env.MEDIAMANAGER_JELLYFIN_DLL;
const mediaLease = declareFileTestResource('native-media-5244', { enabled: Boolean(enabled) });
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(enabled) });
const dateFields = new Set(['DateCreated', 'DateLastMediaAdded', 'DateLastRefreshed', 'DateLastSaved', 'PremiereDate',
  'EndDate', 'StartDate', 'LastPlayedDate']);
type MediaDefinition = {
  key: string; filename: string; type?: string; family?: string; name?: string; overview?: string;
  asset?: string; text?: string; number?: number; ownedExtra?: boolean; untypedAlternatePart?: boolean;
  owner?: string; primaryVersion?: string; parent?: string; shortcut?: string; sourceOnly?: boolean;
  bytes?: Buffer; sourceFilePresent?: boolean;
};
type AfterDeleteItem = MediaDefinition & { nativePostDelete: true; nativeRow: NativeItemRow };
type MediaItem = (MediaDefinition & { nativePostDelete?: false }) | AfterDeleteItem;
type AfterDeleteState = { families: Set<string>; items: AfterDeleteItem[]; rows: NativeItemRow[]; roots: string[];
  allRows: NativeItemRow[]; removedIds: string[]; removedItems: Awaited<ReturnType<typeof itemSnapshot>>;
  previousIdentities: Array<{ key: string; id: string; path: string }> };
interface ExchangeRequestOptions { method?: string; body?: unknown; binary?: boolean; range?: string; cleanup?: boolean }
interface ExchangeResponse<Body> {
  status: number;
  headers: Record<string, string>;
  bytes: number;
  sha256: string;
  bodyFile?: string;
  bodyText?: string;
  bodyJson?: Body;
}
interface MediaSource { Id: string; Path?: string | null; Protocol?: string }
interface ItemDto {
  Id: string;
  Type?: string;
  Path?: string | null;
  Name?: string | null;
  MediaSources?: MediaSource[];
  ProviderIds?: Record<string, string | undefined>;
  UserData?: { IsFavorite?: boolean; Played?: boolean };
  [field: string]: unknown;
}
interface ItemPage { Items: ItemDto[] }
type ThemeResult = { ThemeSongsResult: ItemPage } & Partial<Record<string, ItemPage>>;
interface OwnedRelation { itemId: string; path: string | null; ownerId: string; ownerPath: string | null;
  parentId: string | null; primaryVersionId: string | null; extraType: NativeItemRow['ExtraType'] }
type OwnedMedia = Array<{ ownerId: string; trailers: unknown; themes: unknown }>;
interface ExchangeObservation {
  additionalParts?: unknown;
  ownedMedia?: Record<string, OwnedMedia>;
  previousFamilyIdentities?: Record<string, { id: string; status: number }>;
  [field: string]: unknown;
}
interface MetadataEdit {
  Overview: string;
  ProviderIds?: Record<string, string | undefined>;
  Tags?: string[];
  Artists?: string[];
  ArtistItems?: { Name: string; Id?: string }[];
  AlbumArtists?: { Name: string; Id?: string }[];
  Album?: string;
}

function observedDto(observation: ExchangeObservation, name: string) {
  return fixtureObject(fixtureField(observation[name], 'dto'));
}
const dtoProjection = (value: unknown, kind = 'item') : unknown => Array.isArray(value) ? value.map(item => dtoProjection(item, kind))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if ((kind === 'item' && dateFields.has(key) || kind === 'user-data' && key === 'LastPlayedDate') && typeof item === 'string') {
      return [key, dateText(item)];
    }
    if (kind === 'item' && key === 'UserData') return [key, dtoProjection(item, 'user-data')];
    if (kind === 'item' && key === 'MediaSources') return [key, dtoProjection(item, 'source')];
    if (kind === 'result' && key === 'Items') return [key, dtoProjection(item, 'item')];
    if (kind === 'result' && ['ThemeSongsResult', 'ThemeVideosResult', 'SoundtrackSongsResult'].includes(key)) return [key, dtoProjection(item, 'result')];
    // ProviderIds, image tags, streams and other dictionaries retain their
    // complete values, even when a business key happens to name a date field.
    return [key, item] as const;
  })) : value;
const decodedImage = async (bytes: string | NonSharedBuffer) => {
  const { data, info } = await sharp(bytes, { failOn: 'warning' }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, channels: info.channels, bytes: data.length, sha256: sha(data), base64: data.toString('base64') };
};
const failureObservation = (value: unknown, seen = new Set<object>()): unknown => {
    try {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : { valueType: 'number', value: String(value) };
    if (typeof value !== 'object') return { valueType: typeof value, ...(typeof value === 'bigint' ? { value: value.toString() } : {}) };
    if (seen.has(value)) return { circular: true };
    seen.add(value);
    try {
      if (Array.isArray(value)) return Array.from(value, item => failureObservation(item, seen));
      const result: Record<string, unknown> = {}, keys = new Set<string>(Object.getOwnPropertyNames(value));
      if (value instanceof Error) for (const key of ['name', 'code', 'status', 'statusCode', 'message', 'stack', 'cause', 'errors']) {
        if (key in value) keys.add(key);
      }
      for (const key of keys) {
        try { result[key] = failureObservation(Reflect.get(value, key), seen); }
        catch { result[key] = { unavailable: true }; }
      }
      return result;
    } finally { seen.delete(value); }
  } catch { return { unavailable: true }; }
};

test('one owned mixed TV/music/version/part/STRM/Book/Photo graph survives cold PostgreSQL and actual Native continuation', {
  skip: !enabled, timeout: 900000,
}, async t => mediaLease.run(() => discovery.run(async () => {
  const destination = path.join(validationOutputRoot(), 'owned-mixed-library-exchange-' + randomUUID());
  const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
  assert.ok(connectionString);
  const output = await createPrivateFilterOutput(destination), secrets = new Set([connectionString]);
  output.addSecret(connectionString);
  await mkdir(output.root);
  const root = await realpath(output.root), instanceRoot = path.join(root, 'instance'), media = declaredMedia(root);
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`, identities: Record<string, ReturnType<typeof idKey>> = {}, bodies = new Map<string, Buffer<ArrayBuffer>>(), edited = new Map<string, MetadataEdit>();
  const initialReport = { schemaVersion: 1, inputSha256: sha(inputBytes), requests: [] as Array<unknown>, scans: [] as Array<{ label: string; result: unknown; observed: unknown }>, snapshots: {} as {
    nativeEmpty?: Awaited<ReturnType<typeof completeSnapshot>>;
    nativeBaseline?: Awaited<ReturnType<typeof completeSnapshot>>;
    nativeBaselineRepeated?: Awaited<ReturnType<typeof completeSnapshot>>;
    nodeClosed?: Awaited<ReturnType<typeof completeSnapshot>>;
    nativeAdded?: Awaited<ReturnType<typeof completeSnapshot>>;
    nativeReturned?: Awaited<ReturnType<typeof completeSnapshot>>;
  },
    graphs: {} as Record<string, Awaited<ReturnType<typeof itemSnapshot>>>,
    graphPrefixes: {} as Record<string, { rows: NativeItemRow[]; itemsAndRelations?: Awaited<ReturnType<typeof itemSnapshot>>; complete?: Awaited<ReturnType<typeof completeSnapshot>> }>,
    nativeOwnedRelationships: {} as Record<string, OwnedRelation>,
    libraryConfigurations: [] as Array<{ phase: string; libraries: unknown }>,
    cleanup: [] as Array<{ label: string; runtimeClosed?: boolean; portAvailable?: boolean; error?: unknown }
      | { schema: string | undefined; removed: boolean }>,
    errors: [] as unknown[], scope: input.scope,
    jointTopologyVerified: false, completeLibraryVerified: false, fullInstanceVerified: false,
    productionScaleVerified: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    transferBoundaries?: Record<string, { afterMediaPhase: string; dtoOnly: boolean; firstRequest: number; endRequest: number;
      sourceBindings: Array<{ path: string; sha256: string }>; storedRows?: NativeItemRow[] }>;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    input?: unknown;
    assetInputs?: Array<{ kind: string; bytes: number; sha256: string; base64: string; }>;
    syntheticPreparation?: ReturnType<typeof removeSyntheticPreparation>;
    proxy?: { port: number; requests: Array<unknown>; errors: Array<{ name: unknown; code: unknown; message: unknown; } | { name: string; code: unknown; message: string; }>; closed: boolean; };
    binding?: { serverId: unknown; originIdentityDigest: ReturnType<typeof sha> };
    mountContract?: { mounts: { mountId: string; identityRoot: string; accessRoot: string; pathStyle: string; caseSensitive: boolean; returnPolicy: string; }[]; };
    imported?: Awaited<ReturnType<typeof transferDatabase>>;
    savedEmptyConfiguration?: Awaited<ReturnType<typeof describeFile>>;
    nativeBaselineFirst?: ExchangeObservation;
    nativeBaseline?: ExchangeObservation;
    nativeBaselineFiles?: Awaited<ReturnType<typeof sourceFiles>>;
    restoredEmpty?: Awaited<ReturnType<typeof restoreEmptyInstance>> & { configuration?: Awaited<ReturnType<typeof describeFile>> };
    nodeScanned?: ExchangeObservation;
    initialFiles?: Awaited<ReturnType<typeof sourceFiles>>;
    trackEditArtistBindings?: Array<{ name: string; rows: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow[] }>;
    nodeChanged?: ExchangeObservation;
    nodeFiles?: Awaited<ReturnType<typeof sourceFiles>>;
    nodeSidecars?: Awaited<ReturnType<typeof sidecarFiles>>;
    nodeChangedTransfer?: ExchangeObservation;
    nodeCold?: ExchangeObservation;
    nodeColdTransfer?: ExchangeObservation;
    exported?: Awaited<ReturnType<typeof exportCurrentSqlite>>;
    nativeImported?: ExchangeObservation;
    nativeContinued?: ExchangeObservation;
    nativeAddedTransfer?: ExchangeObservation;
    addedImport?: Awaited<ReturnType<typeof transferDatabase>>;
    nodeNativeAdded?: ExchangeObservation;
    postDeleteBoundary?: unknown;
    nativeFinal?: ExchangeObservation;
    nativeFinalTransfer?: ExchangeObservation;
    nativeFiles?: Awaited<ReturnType<typeof sourceFiles>>;
    nativeSidecars?: Awaited<ReturnType<typeof sidecarFiles>>;
    reimported?: Awaited<ReturnType<typeof transferDatabase>>;
    freshNode?: ExchangeObservation;
    failure?: ReturnType<typeof failureObservation>;
    identities?: typeof identities;
    passed?: boolean;
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>>, native: ReturnType<typeof current.start> | undefined, runtime: Awaited<ReturnType<typeof startProductionInstance>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, returnedDatabase: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, sqlite: InstanceType<typeof SqliteDatabase> | undefined, proxy: Awaited<ReturnType<typeof startOwnedMediaProxy>> | undefined, token: string, failed = false, failure, safeToRemove = true;
  let saveLocalMetadata = false, phase = 'prepare', postDeleteState: AfterDeleteState | undefined;
  const setPhase = (value: string) => { phase = value; if (proxy) proxy.report.phase = value; };
  const definitions: MediaDefinition[] = [...media.directories, ...media.files.filter(file => !file.sourceOnly)];
  const selectedDefinitions = (): MediaItem[] => {
    const after = postDeleteState;
    return after ? [...definitions.filter(item => !item.family || !after.families.has(item.family)), ...after.items] : definitions;
  };
  const itemPresent = (item: { nativePostDelete?: boolean; asset?: string; text?: string; key: string }) => item.nativePostDelete || !item.asset && !item.text || present.has(item.key);
  const relationship = (row: NativeItemRow) => {
    const data = JSON.parse(row.Data ?? '{}');
    return { id: idKey(row.Id), type: row.Type, path: row.Path,
      parentId: row.ParentId == null ? null : idKey(row.ParentId), ownerId: row.OwnerId == null ? null : idKey(row.OwnerId),
      primaryVersionId: row.PrimaryVersionId == null ? null : idKey(row.PrimaryVersionId), extraType: row.ExtraType,
      additionalParts: data.AdditionalParts, localAlternateVersions: data.LocalAlternateVersions,
      linkedAlternateVersions: data.LinkedAlternateVersions };
  };
  const allInitial = media.files.filter(file => file.phase === 'initial').map(file => file.key);
  const present = new Set<string>(allInitial);
  const bind = (definition: { key: string }, id: unknown) => {
    assert.ok(typeof id === 'string', definition.key + ' needs an actual item identity.');
    const value = idKey(id);
    if (identities[definition.key]) assert.equal(value, identities[definition.key], definition.key + ' retains its identity.');
    else identities[definition.key] = value;
  };
  const request = async <Body = unknown>(route: string, {
    method = 'GET', body, binary = false, range, cleanup = false
  }: ExchangeRequestOptions = {}): Promise<ExchangeResponse<Body> & { data: NonSharedBuffer }> => {
    if (!cleanup) t.signal.throwIfAborted();
    const itemId = /\/(?:Items|Videos|UserFavoriteItems|UserPlayedItems)\/([a-f0-9-]{32,36})(?:[/?]|$)/iu.exec(route)?.[1];
    const initialObserved = { phase, route, method, completed: false, ...(itemId ? { itemId: idKey(itemId) } : {}),
      ...(range ? { range } : {}), ...(body === undefined ? {} : { body }) };
    const observed: typeof initialObserved & { response?: ExchangeResponse<Body>; error?: unknown } = initialObserved;
    report.requests.push(observed);
    try {
      const response = await fetch(origin + route, { method,
        signal: cleanup ? AbortSignal.timeout(30000) : AbortSignal.any([t.signal, AbortSignal.timeout(30000)]),
        headers: { Authorization: `MediaBrowser Token="${token}"`, Accept: binary ? '*/*' : 'application/json',
          ...(range ? { Range: range } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const bytes = Buffer.from(await response.arrayBuffer()), digest = sha(bytes);
      const result: ExchangeResponse<Body> = {
        status: response.status, headers: Object.fromEntries(response.headers), bytes: bytes.length, sha256: digest
      };
      const retainBody = () => {
        const bodyFile = 'http-body-' + digest + '.json';
        if (!bodies.has(bodyFile)) bodies.set(bodyFile, bytes);
        result.bodyFile = bodyFile;
      };
      if (binary) retainBody();
      else {
        result.bodyText = bytes.toString('utf8');
        if (bytes.length) { try { result.bodyJson = JSON.parse(result.bodyText); } catch { retainBody(); } }
      }
      observed.response = result; observed.completed = true;
      return { ...result, data: bytes };
    } catch (error) { observed.error = failureObservation(error); throw error; }
  };
  const idle = async () => {
    const deadline = performance.now() + 120000;
    for (;;) {
      const response = await request<Array<{ Id: string; State: string }>>('/ScheduledTasks'); assert.equal(response.status, 200);
      const tasks = requireFixture(response.bodyJson, 'scheduled tasks');
      if (tasks.every(task => !['Running', 'Cancelling'].includes(task.State))) return tasks;
      assert.ok(performance.now() < deadline, 'Actual task owners must drain before the exchange boundary.');
      await delay(100, undefined, { signal: t.signal });
    }
  };
  const scan = async (label: string) => {
    setPhase(label);
    await idle();
    const result = await runNativeCompleteLibraryScan({ baseUrl: origin, accessToken: token, signal: t.signal,
      scanTimeoutMs: 180000, pollIntervalMs: 100 });
    const observed = await request('/ScheduledTasks/' + result.taskId); assert.equal(observed.status, 200);
    report.scans.push({ label, result, observed: observed.bodyJson }); await idle();
  };
  const stopNative = async (label: string) => {
    if (!native) return;
    const result = await native.stop(async () => (await request('/System/Shutdown', { method: 'POST', cleanup: true })).status,
      () => portAvailable(port));
    report.cleanup.push({ label, ...result }); safeToRemove &&= result.pidGone;
    if (result.pidGone) native = undefined;
    assert.ok(result.cleanShutdown && result.pidGone && result.portAvailable, label);
  };
  const stopNode = async (label: string) => {
    if (!runtime) return;
    const listeners = runtime.networkHost.listeners;
    await runtime.close(); runtime = undefined;
    assert.ok(listeners.every((listener) => !listener.server.listening)); assert.equal(await portAvailable(port), true);
    report.cleanup.push({ label, runtimeClosed: true, portAvailable: true });
  };
  const startNode = async (target: PostgresDatabase) => {
    t.signal.throwIfAborted();
    runtime = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instanceRoot,
      MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA: target.schemaName,
      MEDIAMANAGER_STORAGE: path.join(root, 'storage.json') }, onError: error => report.errors.push(failureObservation(error)) });
    assert.ok(runtime.networkHost.listeners.some((listener) => listener.scheme === 'http' && listener.port === port)); await idle();
  };
  const withSqlite = async <Result>(filename: string, operation: (arg: SqliteDatabase) => Result) => {
    await stoppedDatabase(filename);
    sqlite = new SqliteDatabase(filename, { readOnly: true, requireMigrationHistory: true });
    try { return await operation(sqlite); } finally { sqlite.close(); sqlite = undefined; }
  };
  const observeLibraries = async (phase: string) => {
    const response = await request<Array<{ ItemId: string; Name: string; CollectionType?: string | null; Locations: string[];
      LibraryOptions: Record<string, unknown> & { PathInfos: Array<{ Path: string }> } }>>('/Library/VirtualFolders');
    assert.equal(response.status, 200);
    const folders = requireFixture(response.bodyJson, 'virtual folders');
    report.libraryConfigurations.push({ phase, libraries: folders });
    for (const library of media.libraries) {
      const actual = folders.filter(value => value.Name === library.name); assert.equal(actual.length, 1);
      assert.equal(actual[0].CollectionType ?? null, library.type);
      assert.deepEqual(actual[0].Locations, [library.filename]);
      assert.deepEqual(actual[0].LibraryOptions.PathInfos.map((info: { Path: unknown }) => info.Path), [library.filename]);
      for (const [key, value] of Object.entries(input.libraryOptions)) {
        if (['SaveLocalMetadata', 'MetadataSavers'].includes(key)) continue;
        assert.deepEqual(actual[0].LibraryOptions[key], value, library.key + ' ' + key);
      }
      assert.equal(actual[0].LibraryOptions.SaveLocalMetadata, saveLocalMetadata && ['mixed', 'movies', 'music'].includes(library.key));
      assert.deepEqual(actual[0].LibraryOptions.MetadataSavers, saveLocalMetadata && ['mixed', 'movies', 'music'].includes(library.key) ? ['Nfo'] : []);
    }
    return folders;
  };
  const assertGraph = async (target: SqliteDatabase | PostgresDatabase, phase: string) => {
    const rows = await readNativeRows(target, 'BaseItems'), active = selectedDefinitions().filter(item => item.type && itemPresent(item));
    // Preserve the actual full values before any topology assertion can fail.
    // Successful graph comparisons below still retain their complete relation
    // order and raw native Data, including fields unknown to this fixture.
    report.graphPrefixes[phase] = { rows };
    report.graphPrefixes[phase].itemsAndRelations = await itemSnapshot(target, rows.map((row) => row.Id));
    report.graphPrefixes[phase].complete = await completeSnapshot(target);
    for (const item of active) {
      if (item.nativePostDelete) {
        const row = rows.find((value) => idKey(value.Id) === identities[item.key]);
        assert.ok(row, item.key + ' actual stopped Native item');
        assert.deepEqual(relationship(row), relationship(item.nativeRow), item.key + ' exact post-delete Native relationship');
        continue;
      }
      if (item.untypedAlternatePart) {
        assert.equal(rows.some((row) => row.Path === item.filename), false, item.key + ' retains the actual Native untyped owned-row boundary');
        const owner = rows.find((row) => row.Path === definitions.find(value => value.key === item.owner)!.filename);
        assert.ok(owner); assert.ok(!owner.ParentId || /^0{32}$/u.test(idKey(owner.ParentId)), item.owner + ' has no physical parent after native type coercion');
        continue;
      }
      const matches = rows.filter((row) => row.Path === item.filename); assert.equal(matches.length, 1, item.key + ' actual typed row');
      const row = matches[0]; bind(item, row.Id);
      assert.equal(row.Type!.split('.').at(-1), item.type, item.key);
      if (item.parent) assert.equal(idKey(row.ParentId), identities[item.parent], item.key + ' physical parent');
      if (item.owner) assert.equal(idKey(row.OwnerId), identities[item.owner], item.key + ' actual owner');
      if (item.ownedExtra) {
        const owner = rows.find((value) => value.Id && row.OwnerId && idKey(value.Id) === idKey(row.OwnerId));
        assert.ok(owner, item.key + ' has an actual persisted owner');
        const declaration = observationVariants(definitions.find(value => value.filename === owner.Path));
        assert.equal(declaration?.family, item.family, item.key + ' owner is an actual member of its declared physical family');
        const relation = { itemId: idKey(row.Id), path: row.Path, ownerId: idKey(row.OwnerId), ownerPath: owner.Path,
          parentId: row.ParentId == null ? null : idKey(row.ParentId),
          primaryVersionId: row.PrimaryVersionId == null ? null : idKey(row.PrimaryVersionId), extraType: row.ExtraType };
        if (phase === 'native-baseline') report.nativeOwnedRelationships[item.key] = relation;
        else {
          assert.ok(report.nativeOwnedRelationships[item.key], 'The actual Native baseline supplies the owned relationship.');
          assert.deepEqual(relation, report.nativeOwnedRelationships[item.key], item.key + ' exact actual Native Path/ownership relationship');
        }
      }
      if (item.primaryVersion) assert.equal(idKey(row.PrimaryVersionId), identities[item.primaryVersion]);
      if (item.type === 'Episode') {
        assert.equal(idKey(row.SeriesId), identities.series); assert.equal(idKey(row.SeasonId), identities.season);
        assert.equal(row.IndexNumber, item.number); assert.equal(row.ParentIndexNumber, 1);
      }
      if (item.asset === 'audio' || item.asset === 'video') {
        assert.ok(BigInt(row.RunTimeTicks!) > 0n, item.key + ' has actual probe duration.');
        const streams = await readNativeRows(target, 'MediaStreamInfos', { where: { ItemId: row.Id } });
        assert.ok(streams.some((stream) => stream.StreamType === (item.asset === 'audio' ? 0 : 1)), item.key + ' actual media stream');
      }
      const data = JSON.parse((row.Data as string | null | undefined) ?? '{}');
      if (item.shortcut) { assert.equal(data.IsShortcut, true); assert.equal(data.ShortcutPath, requireFixture(item.text, item.key + ' shortcut').trim()); }
      const parts = active.filter(part => part.owner === item.key && part.type === 'Video');
      if (parts.length) assert.deepEqual(data.AdditionalParts, parts.map(part => part.filename));
      const versions = active.filter(version => version.primaryVersion === item.key);
      if (versions.length === 1) assert.deepEqual(data.LocalAlternateVersions, versions.map(version => version.filename));
      else if (versions.length) {
        assert.equal(data.LocalAlternateVersions.length, versions.length);
        for (const version of versions) assert.ok(data.LocalAlternateVersions.includes(version.filename));
      }
    }
    for (const item of media.files.filter(item => !item.sourceOnly && !present.has(item.key)
      && !postDeleteState?.families.has(item.family!))) {
      assert.equal(rows.some((row) => row.Path === item.filename), false, item.key + ' deleted/undeclared row');
      if (identities[item.key]) assertRemoved(await itemSnapshot(target, [identities[item.key]]), identities[item.key]);
    }
    if (postDeleteState) {
      const expected = postDeleteState.rows.map(relationship);
      const { roots } = postDeleteState;
      const actual = rows.filter(row => roots.some(root => row.Path === root || row.Path?.startsWith(root + path.sep))).map(relationship);
      assert.deepEqual(actual, expected, 'The complete actual Native post-delete family rows and order are retained.');
      assert.deepEqual(await itemSnapshot(target, postDeleteState.removedIds), postDeleteState.removedItems,
        'Removed identities retain the exact actual Native post-delete relation state.');
    }
    const snapshot = await itemSnapshot(target, active.filter(item => !item.untypedAlternatePart).map(item => identities[item.key]));
    report.graphs[phase] = snapshot; return snapshot;
  };
  const discover = async () => {
    const observed = { parts: {} as Record<string, ItemPage>, ownedMedia: {} as Record<string, OwnedMedia> };
    const response = await request<ItemPage>('/Items?Recursive=true&Fields=Path,MediaSources,MediaStreams&IncludeItemTypes=Movie,Video,Trailer,Series,Season,Episode,MusicArtist,MusicAlbum,Audio,Book,Photo,PhotoAlbum');
    assert.equal(response.status, 200);
    const page = requireFixture(response.bodyJson, 'recursive library results'), candidates = [...page.Items];
    for (const dto of page.Items) for (const source of dto.MediaSources ?? []) {
      candidates.push({ Id: source.Id, Path: source.Path });
    }
    for (const item of selectedDefinitions().filter(item => !item.nativePostDelete && !item.owner && !item.ownedExtra && itemPresent(item))) {
      const actual = candidates.filter(candidate => candidate.Path === item.filename); assert.ok(actual.length, item.key + ' public discovery');
      bind(item, actual[0].Id);
    }
    for (const item of selectedDefinitions().filter(item => !item.nativePostDelete && item.primaryVersion && present.has(item.key))) {
      if (!identities[item.key]) {
        const owner = await request<ItemDto>('/Items/' + identities[requireFixture(item.primaryVersion, 'primary alternate version')] + '?Fields=MediaSources'); assert.equal(owner.status, 200);
        const source = owner.bodyJson!.MediaSources!.find(value => value.Path === item.filename); assert.ok(source, item.key + ' actual alternate source');
        bind(item, source.Id);
      }
    }
    for (const item of selectedDefinitions().filter(item => !item.nativePostDelete && item.type === 'Movie' && present.has(item.key))) {
      const children = definitions.filter(part => part.type === 'Video' && (part as ObservationVariants<typeof part>).owner === item.key && present.has(part.key));
      if (!children.length) continue;
      const response = await request<ItemPage>('/Videos/' + identities[item.key] + '/AdditionalParts'); assert.equal(response.status, 200);
      observed.parts[item.key] = requireFixture(response.bodyJson, item.key + ' additional parts');
      for (const part of children) {
        if ((part as ObservationVariants<typeof part>).untypedAlternatePart) {
          assert.equal(response.bodyJson!.Items.some(value => value.Path === part.filename), false, part.key + ' is not a public owned item in the actual untyped branch');
          continue;
        }
        const actual = response.bodyJson!.Items.filter(value => value.Path === part.filename); assert.equal(actual.length, 1); bind(part, actual[0].Id);
      }
    }
    for (const family of input.ownedFamilies.filter(family => !postDeleteState && present.has(family.primary))) {
      const trailerRelation = report.nativeOwnedRelationships[family.trailer], themeRelation = report.nativeOwnedRelationships[family.theme];
      assert.ok(trailerRelation && themeRelation, 'Owned HTTP consumers require the actual Native ownership baseline.');
      // Keep the primary's real empty responses when the actual untyped Video
      // part owns these extras. Also consume each exact owner from Native;
      // neither side may choose a convenient owner or omit the negative route.
      const owners = [...new Set([identities[family.primary], trailerRelation.ownerId, themeRelation.ownerId])];
      observed.ownedMedia[family.primary] = [];
      for (const ownerId of owners) {
        const trailers = await request<ItemDto[]>('/Items/' + ownerId + '/LocalTrailers'); assert.equal(trailers.status, 200);
        const themes = await request<ThemeResult>('/Items/' + ownerId + '/ThemeMedia'); assert.equal(themes.status, 200);
        assert.deepEqual(trailers.bodyJson!.map((item: { Id: unknown }) => idKey(item.Id)), trailerRelation.ownerId === ownerId ? [trailerRelation.itemId] : []);
        assert.deepEqual(themes.bodyJson!.ThemeSongsResult.Items.map((item: { Id: unknown }) => idKey(item.Id)), themeRelation.ownerId === ownerId ? [themeRelation.itemId] : []);
        if (trailerRelation.ownerId === ownerId) {
          const trailer = trailers.bodyJson!.find(value => value.Path === trailerRelation.path);
          assert.ok(trailer); bind(definitions.find(item => item.key === family.trailer)!, trailer.Id);
        }
        if (themeRelation.ownerId === ownerId) {
          const theme = themes.bodyJson!.ThemeSongsResult.Items.find(value => value.Path === themeRelation.path);
          assert.ok(theme); bind(definitions.find(item => item.key === family.theme)!, theme.Id);
        }
        observed.ownedMedia[family.primary].push({ ownerId, trailers: dtoProjection(trailers.bodyJson), themes: dtoProjection(themes.bodyJson, 'result') });
      }
    }
    const after = postDeleteState;
    if (after) {
      const rowFor = (dto: ItemDto) => {
        const row = after.allRows.find(row => idKey(row.Id) === idKey(dto.Id));
        assert.ok(row?.Type, 'Every post-delete public item has a stopped actual Native row.');
        assert.equal(dto.Type, row.Type.split('.').at(-1));
        assert.equal(dto.Path, row.Path);
        return row;
      };
      const videos = after.items.filter(item => item.type && ['Movie', 'Video', 'Trailer'].includes(item.type));
      for (const item of videos) {
        const response = await request<ItemPage>('/Videos/' + identities[item.key] + '/AdditionalParts'); assert.equal(response.status, 200);
        for (const dto of response.bodyJson!.Items) rowFor(dto);
        observed.parts[item.key] = requireFixture(response.bodyJson, item.key + ' additional parts');
      }
      const { allRows } = after;
      const owners = [...new Set([...videos.map(item => identities[item.key]), ...after.rows
        .filter(row => row.OwnerId && allRows.some(owner => idKey(owner.Id) === idKey(row.OwnerId)))
        .map(row => idKey(row.OwnerId))])];
      observed.ownedMedia.nativePostDelete = [];
      for (const ownerId of owners) {
        const trailers = await request<ItemDto[]>('/Items/' + ownerId + '/LocalTrailers'); assert.equal(trailers.status, 200);
        const themes = await request<ThemeResult>('/Items/' + ownerId + '/ThemeMedia'); assert.equal(themes.status, 200);
        for (const dto of trailers.bodyJson!) rowFor(dto);
        for (const value of Object.values(themes.bodyJson!)) for (const dto of value?.Items ?? []) rowFor(dto);
        observed.ownedMedia.nativePostDelete.push({ ownerId, trailers: dtoProjection(trailers.bodyJson), themes: dtoProjection(themes.bodyJson, 'result') });
      }
    }
    return observed;
  };
  const observe = async (phase: string): Promise<ExchangeObservation> => {
    setPhase(phase);
    await observeLibraries(phase); const discovered = await discover();
    const initialResult = { additionalParts: Object.fromEntries(Object.entries(discovered.parts).map(([key, value]) => [key, dtoProjection(value, 'result')] as const)),
      ownedMedia: discovered.ownedMedia };
    const result: ExchangeObservation = initialResult;
    if (postDeleteState) {
      result.previousFamilyIdentities = {};
      for (const old of postDeleteState.previousIdentities) {
        const expected: NativeItemRow | undefined = postDeleteState.allRows.find(row => idKey(row.Id) === old.id);
        const response = await request<ItemDto>('/Items/' + old.id);
        assert.equal(response.status, expected ? 200 : 404, old.key + ' actual post-delete old identity');
        if (expected) {
          assert.equal(idKey(response.bodyJson!.Id), old.id); assert.equal(response.bodyJson!.Path, expected.Path);
          assert.equal(response.bodyJson!.Type, expected.Type!.split('.').at(-1));
        }
        result.previousFamilyIdentities[old.key] = { id: old.id, status: response.status };
      }
    }
    for (const item of selectedDefinitions()) {
      if (!itemPresent(item)) {
        if (identities[item.key]) assert.equal((await request('/Items/' + identities[item.key])).status, 404);
        continue;
      }
      if (item.untypedAlternatePart) {
        result[item.key] = { declaredPath: item.filename, persistedOwnedItem: false,
          additionalParts: dtoProjection(discovered.parts[requireFixture(item.owner, item.key + ' owning item')], 'result') };
        continue;
      }
      const detail = await request<ItemDto>('/Items/' + identities[item.key] + '?Fields=Path,MediaSources,MediaStreams,Overview,Genres,Tags,ProviderIds');
      assert.equal(detail.status, 200, item.key); assert.equal(detail.bodyJson!.Type, item.type); assert.equal(detail.bodyJson!.Path, item.filename);
      assert.equal(idKey(detail.bodyJson!.Id), identities[item.key]);
      if (item.name) assert.equal(detail.bodyJson!.Name, item.name);
      const fields = { ...(item.overview === undefined ? {} : { Overview: item.overview }), ...edited.get(item.key) };
      for (const [field, value] of Object.entries(fields)) assert.deepEqual(detail.bodyJson![field], value, item.key + ' actual saved ' + field);
      if (item.type === 'Book') { assert.equal(detail.bodyJson!.Name, ' Rich title '); assert.equal(detail.bodyJson!.ProviderIds!.ISBN, '978-123'); }
      const initialObserved = { dto: dtoProjection(detail.bodyJson) };
      const observed: typeof initialObserved & {
        sourceFileAbsent?: boolean;
        original?: { bytes: number; sha256: string; };
        image?: { width?: number; height?: number ; bytes?: unknown;  sha256?: string; };
        shortcut?: { source: ReturnType<typeof dtoProjection>; bytes: number; sha256: string };
      } = initialObserved;
      if (item.nativePostDelete && (item.asset || item.text) && !item.sourceFilePresent) observed.sourceFileAbsent = true;
      if ((item.asset || item.text) && (!item.nativePostDelete || item.sourceFilePresent)) {
        const expectedBytes = requireFixture(item.bytes, item.key + ' original bytes');
        const original = await request('/Items/' + identities[item.key] + '/File', { binary: true });
        assert.equal(original.status, 200); assert.deepEqual(original.data, expectedBytes);
        const partial = await request('/Items/' + identities[item.key] + '/File', { binary: true, range: 'bytes=1-15' });
        assert.equal(partial.status, 206); assert.deepEqual(partial.data, expectedBytes.subarray(1, 16));
        assert.equal(partial.headers['content-range'], `bytes 1-15/${expectedBytes.length}`);
        observed.original = { bytes: original.bytes, sha256: original.sha256 };
        if (item.type === 'Book' || item.type === 'Photo') {
          const image = await request('/Items/' + identities[item.key] + '/Images/Primary?format=Png', { binary: true });
          assert.equal(image.status, 200); assert.equal(image.headers['content-type']?.split(';')[0], 'image/png');
          if (item.type === 'Book') {
            assert.equal(image.bytes, input.bookCover.bytes); assert.equal(image.sha256, input.bookCover.sha256);
            observed.image = { bytes: image.bytes, sha256: image.sha256 };
          } else {
            observed.image = await decodedImage(image.data); assert.deepEqual(observed.image, await decodedImage(assets.photo));
            assert.equal(observed.image.width, input.photoPixels.width); assert.equal(observed.image.height, input.photoPixels.height);
          }
        }
        if (item.shortcut) {
          const playback = await request<{ MediaSources: MediaSource[] }>('/Items/' + identities[item.key] + '/PlaybackInfo?UserId=' + current.userId); assert.equal(playback.status, 200);
          const source = playback.bodyJson!.MediaSources.find(value => value.Path === requireFixture(item.text, item.key + ' shortcut').trim()); assert.ok(source); assert.equal(source.Protocol, 'Http');
          const stream = await request('/Videos/' + identities[item.key] + '/stream?Static=true&MediaSourceId=' + encodeURIComponent(source.Id), { binary: true });
          assert.equal(stream.status, 200); assert.deepEqual(stream.data, media.files.find(file => file.key === item.shortcut)!.bytes);
          observed.shortcut = { source: dtoProjection(source, 'source'), bytes: stream.bytes, sha256: stream.sha256 };
        }
      }
      result[item.key] = observed;
    }
    return result;
  };
  const readTransferDtos = async (observation: ExchangeObservation, label: string): Promise<ExchangeObservation> => {
    const afterMediaPhase = phase, firstRequest = report.requests.length;
    setPhase(label);
    const discovered = await discover();
    const result: ExchangeObservation = { ...observation,
      additionalParts: Object.fromEntries(Object.entries(discovered.parts).map(([key, value]) => [key, dtoProjection(value, 'result')] as const)),
      ownedMedia: discovered.ownedMedia };
    for (const item of selectedDefinitions()) {
      const entry = observation[item.key];
      if (fixtureField(entry, 'persistedOwnedItem') === false) {
        result[item.key] = { ...fixtureObject(entry), additionalParts: dtoProjection(discovered.parts[requireFixture(item.owner, item.key + ' owning item')], 'result') };
      }
      if (!fixtureField(entry, 'dto')) continue;
      const response = await request<ItemDto>('/Items/' + identities[item.key] + '?Fields=Path,MediaSources,MediaStreams,Overview,Genres,Tags,ProviderIds');
      assert.equal(response.status, 200, item.key + ' transfer DTO readback');
      assert.equal(idKey(response.bodyJson!.Id), identities[item.key]);
      assert.equal(response.bodyJson!.Type, item.type); assert.equal(response.bodyJson!.Path, item.filename);
      result[item.key] = { ...fixtureObject(entry), dto: dtoProjection(response.bodyJson) };
    }
    (report.transferBoundaries ??= {})[label] = { afterMediaPhase, dtoOnly: true, firstRequest, endRequest: report.requests.length,
      sourceBindings: requireFixture(report.sourceBindings, 'designated Native source bindings').filter((binding: { path: string }) => binding.path.replaceAll('\\', '/').endsWith('/Library/MediaSourceManager.cs')
        || binding.path.replaceAll('\\', '/').endsWith('/Helpers/MediaInfoHelper.cs')) };
    return result;
  };
  const edit = async (key: string, fields: MetadataEdit, expected: MetadataEdit = fields) => {
    const existing = await request<ItemDto>('/Items/' + identities[key]); assert.equal(existing.status, 200);
    assert.equal((await request('/Items/' + identities[key], { method: 'POST', body: { ...existing.bodyJson, ...fields } })).status, 204);
    edited.set(key, { ...edited.get(key), ...expected });
  };
  try {
    current = await currentNativeReference(); token = current.accessToken; output.addSecret(token); secrets.add(token);
    report.input = current.preparation;
    report.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/LibraryController.cs', 'Jellyfin.Api/Controllers/UserLibraryController.cs',
      'Jellyfin.Api/Controllers/ItemUpdateController.cs',
      'Jellyfin.Api/Controllers/LibraryStructureController.cs', 'Jellyfin.Api/Controllers/VideosController.cs',
      'Jellyfin.Api/Helpers/MediaInfoHelper.cs', 'Emby.Server.Implementations/Library/MediaSourceManager.cs',
      'Emby.Server.Implementations/Library/LibraryManager.cs', 'Emby.Server.Implementations/Library/Resolvers/Movies/MovieResolver.cs',
      'MediaBrowser.Providers/MediaInfo/AudioFileProber.cs', 'MediaBrowser.Providers/MediaInfo/FFProbeVideoInfo.cs',
      'MediaBrowser.Providers/Music/AlbumMetadataService.cs', 'MediaBrowser.Controller/Entities/Video.cs', 'MediaBrowser.Controller/Entities/BaseItem.cs',
      'MediaBrowser.Providers/Books/OpenPackagingFormat/EpubProvider.cs', 'Emby.Photos/PhotoProvider.cs']);
    report.assetInputs = Object.entries(assets).map(([kind, bytes]) => ({ kind, bytes: bytes.length, sha256: sha(bytes), base64: bytes.toString('base64') }));
    await cp(current.sourceRoot, instanceRoot, { recursive: true, force: false, errorOnExist: true });
    await current.prepareClone(instanceRoot, port); report.syntheticPreparation = removeSyntheticPreparation(instanceRoot);
    for (const library of media.libraries) await mkdir(library.filename, { recursive: true });
    proxy = await startOwnedMediaProxy(media.files); report.proxy = proxy.report;
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-empty-owned', origin }); await native.ready();
    for (const task of await idle()) assert.equal((await request('/ScheduledTasks/' + task.Id + '/Triggers', { method: 'POST', body: [] })).status, 204);
    const administrator = await request<{ Policy: Record<string, unknown> }>('/Users/' + current.userId); assert.equal(administrator.status, 200);
    assert.equal((await request('/Users/' + current.userId + '/Policy', { method: 'POST',
      body: { ...requireFixture(administrator.bodyJson, 'administrator').Policy, EnableContentDeletion: true } })).status, 204);
    for (const library of media.libraries) assert.equal((await request('/Library/VirtualFolders?name=' + encodeURIComponent(library.name)
      + (library.type === null ? '' : '&collectionType=' + library.type) + '&refreshLibrary=false', { method: 'POST',
      body: { LibraryOptions: libraryOptions(library) } })).status, 204);
    await scan('native-empty-owned'); await observeLibraries('native-empty'); await stopNative('native-empty-owned');
    const baseline = path.join(root, 'native-empty.db'); await stoppedDatabase(databaseFilename(instanceRoot)); await copyFile(databaseFilename(instanceRoot), baseline);
    report.binding = { serverId: current.preparation.nativeServerId, originIdentityDigest: sha(await readFile(baseline)) };
    const storage = await configureStorage(root); report.mountContract = storage.mountContract;
    database = await createPostgresTestDatabase(null, 'owned_exchange');
    await withSqlite(baseline, async (source) => {
      report.snapshots.nativeEmpty = await completeSnapshot(source);
      report.imported = await transferDatabase(source, database!, { instanceBinding: report.binding, portableMountContract: report.mountContract });
    });
    assert.deepEqual(await completeSnapshot(database), report.snapshots.nativeEmpty);
    const savedEmpty = await saveEmptyInstance(root, instanceRoot);
    report.savedEmptyConfiguration = await describeFile(path.join(savedEmpty, 'config'));
    assert.equal(report.savedEmptyConfiguration.available, true);
    await materializePhase(media, 'initial');
    const initialSidecars = await sidecarFiles(media);
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-owned-baseline', origin }); await native.ready();
    await scan('native-owned-baseline'); await stopNative('native-after-baseline-scan');
    await withSqlite(databaseFilename(instanceRoot), async (source) => {
      report.snapshots.nativeBaseline = await completeSnapshot(source); await assertGraph(source, 'native-baseline');
    });
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-baseline-http', origin }); await native.ready(); await idle();
    report.nativeBaselineFirst = await observe('native-baseline-first-http');
    await scan('native-owned-baseline-repeat'); report.nativeBaseline = await observe('native-baseline-repeat-http');
    await stopNative('native-after-baseline-http');
    await withSqlite(databaseFilename(instanceRoot), async (source) => {
      report.snapshots.nativeBaselineRepeated = await completeSnapshot(source); await assertGraph(source, 'native-baseline-repeat');
    });
    report.nativeBaselineFiles = await sourceFiles(media, [...present]);
    assert.deepEqual(await sidecarFiles(media), initialSidecars, 'Native baseline leaves the frozen media sidecars unchanged for Node.');
    report.restoredEmpty = await restoreEmptyInstance(root, instanceRoot, savedEmpty);
    report.restoredEmpty.configuration = await describeFile(path.join(instanceRoot, 'config'));
    assert.ok('entries' in report.restoredEmpty.configuration && 'entries' in report.savedEmptyConfiguration);
    assert.deepEqual(report.restoredEmpty.configuration.entries, report.savedEmptyConfiguration.entries,
      'Node consumes the complete saved configuration bytes, including unknown configuration members.');
    await withSqlite(databaseFilename(instanceRoot), async (source) => assert.deepEqual(await completeSnapshot(source), report.snapshots.nativeEmpty));
    assert.deepEqual(await completeSnapshot(database), report.snapshots.nativeEmpty, 'Node starts from the unscanned original empty PostgreSQL import.');
    await startNode(database); await scan('node-owned-first-scan');
    await assertGraph(database, 'node-first-scan'); report.nodeScanned = await observe('node-first-scan'); report.initialFiles = await sourceFiles(media, [...present]);
    const configured = await observeLibraries('before-savers');
    for (const library of media.libraries.filter(library => ['mixed', 'movies', 'music'].includes(library.key))) {
      const actual = configured.find(value => value.Name === library.name);
      assert.ok(actual, library.name);
      assert.equal((await request('/Library/VirtualFolders/LibraryOptions', { method: 'POST',
        body: { Id: actual.ItemId, LibraryOptions: { ...actual.LibraryOptions, SaveLocalMetadata: true, MetadataSavers: ['Nfo'] } } })).status, 204);
    }
    saveLocalMetadata = true;
    await materializePhase(media, 'node'); present.add('nodeTrack'); await scan('node-add-original-flac');
    await assertGraph(database, 'node-added'); setPhase('node-metadata-and-user-edits');
    await edit('episode1', input.mutations.nodeEpisode); await edit('album', input.mutations.nodeAlbum);
    const trackEdit = input.mutations.nodeTrack;
    const trackArtistIds = new Map<string, string>(); report.trackEditArtistBindings = [];
    for (const name of new Set([...trackEdit.ArtistItems, ...trackEdit.AlbumArtists].map(artist => artist.Name))) {
      const rows: NativeItemRow[] = await database.rows('BaseItems', { where: { Name: name, Type: 'MediaBrowser.Controller.Entities.Audio.MusicArtist' } });
      report.trackEditArtistBindings.push({ name, rows });
      assert.equal(rows.length, 1, 'The declared edit artist binds one actual SQL Name/Type row.');
      assert.equal(idKey(rows[0].Id), identities.artist, 'The edit keeps the actual scanned artist identity.');
      trackArtistIds.set(name, idKey(rows[0].Id));
    }
    await edit('track1', trackEdit, { ...trackEdit,
      Artists: trackEdit.ArtistItems.map(artist => artist.Name),
      ArtistItems: trackEdit.ArtistItems.map(artist => ({ ...artist, Id: trackArtistIds.get(artist.Name) })),
      AlbumArtists: trackEdit.AlbumArtists.map(artist => ({ ...artist, Id: trackArtistIds.get(artist.Name) })) });
    assert.equal((await request('/UserFavoriteItems/' + identities[input.mutations.favorite], { method: 'POST' })).status, 200);
    assert.equal((await request('/UserPlayedItems/' + identities[input.mutations.played], { method: 'POST' })).status, 200);
    for (const key of input.mutations.nodeDelete) {
      assert.equal((await request('/Items/' + identities[key], { method: 'DELETE' })).status, 204); present.delete(key);
    }
    await scan('node-owned-after-delete'); await assertGraph(database, 'node-changed');
    report.nodeChanged = await observe('node-changed'); report.nodeFiles = await sourceFiles(media, [...present]); report.nodeSidecars = await sidecarFiles(media);
    assert.equal(fixtureField(fixtureField(observedDto(report.nodeChanged, 'retainedBook'), 'UserData'), 'IsFavorite'), true); assert.equal(fixtureField(fixtureField(observedDto(report.nodeChanged, 'episode1'), 'UserData'), 'Played'), true);
    assert.equal(fixtureField(fixtureField(observedDto(report.nodeChanged, 'episode1'), 'ProviderIds'), 'JointUnknown'), input.mutations.nodeEpisode.ProviderIds.JointUnknown);
    report.nodeChangedTransfer = await readTransferDtos(report.nodeChanged, 'node-before-cold-dtos');
    await stopNode('node-before-cold'); const beforeCold = await itemSnapshot(database, Object.values(identities));
    const schema = database.schemaName; await database.close(); database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema });
    await startNode(database);
    assert.deepEqual(await itemSnapshot(database, Object.values(identities)), beforeCold);
    report.nodeCold = await observe('node-cold');
    assert.deepEqual(report.nodeCold, report.nodeChangedTransfer);
    report.nodeColdTransfer = await readTransferDtos(report.nodeCold, 'node-before-export-dtos');
    await stopNode('node-after-cold');
    report.snapshots.nodeClosed = await completeSnapshot(database);
    const exported = path.join(root, 'node-export.db'); report.exported = await exportCurrentSqlite(database, exported); assert.equal(report.exported.verified, true);
    await withSqlite(exported, async (source) => assert.deepEqual(await completeSnapshot(source), report.snapshots.nodeClosed));
    await installStoppedExport({ root, instanceRoot, exported });
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-owned-continuation', origin }); await native.ready(); await idle();
    report.nativeImported = await observe('native-imported'); assert.deepEqual(report.nativeImported, report.nodeColdTransfer);
    await materializePhase(media, 'native'); for (const file of media.files.filter(file => file.phase === 'native')) present.add(file.key);
    await scan('native-owned-joint-additions'); report.nativeContinued = await observe('native-continued');
    for (const file of media.files.filter(file => present.has(file.key) && !file.sourceOnly && !file.untypedAlternatePart)) {
      assert.ok(proxy.report.requests.some(observation => observation.phase === 'native-continued'
        && observation.filename === file.filename && observation.method === 'GET' && observation.completed && observation.bodyBytes! > 0),
      file.key + ' was read by the real Native through its declared source.');
    }
    report.nativeAddedTransfer = await readTransferDtos(report.nativeContinued, 'native-added-transfer-dtos');
    await stopNative('native-after-joint-additions');
    returnedDatabase = await createPostgresTestDatabase(null, 'owned_added');
    await withSqlite(databaseFilename(instanceRoot), async (source) => {
      report.snapshots.nativeAdded = await completeSnapshot(source); await assertGraph(source, 'native-added');
      report.transferBoundaries!['native-added-transfer-dtos'].storedRows = report.graphPrefixes['native-added'].rows;
      report.addedImport = await transferDatabase(source, returnedDatabase!, { instanceBinding: report.binding, portableMountContract: report.mountContract });
    });
    assert.deepEqual(await completeSnapshot(returnedDatabase), report.snapshots.nativeAdded);
    await assertGraph(returnedDatabase, 'node-added-import'); assert.deepEqual(report.graphs['node-added-import'], report.graphs['native-added']);
    await startNode(returnedDatabase); report.nodeNativeAdded = await observe('node-native-additions');
    assert.deepEqual(report.nodeNativeAdded, report.nativeAddedTransfer); await stopNode('node-after-native-additions');
    await dropPostgresTestDatabase(returnedDatabase); report.cleanup.push({ schema: returnedDatabase.schemaName, removed: true }); returnedDatabase = undefined;
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-owned-deletion', origin }); await native.ready(); await idle();
    await edit('episode1', { ...input.mutations.nativeEpisode, ProviderIds: fixtureObject(fixtureField(observedDto(report.nativeContinued, 'episode1'), 'ProviderIds')) as Record<string, string> });
    for (const deletion of input.mutations.nativeDeletePrimaries) {
      assert.equal((await request('/Items/' + identities[deletion.primary], { method: 'DELETE' })).status, 204);
    }
    await scan('native-after-owned-primary-delete');
    await stopNative('native-after-owned-primary-delete');
    // A primary deletion can promote an existing alternate or the following
    // scan can resolve another physical file to a new type/identity. Freeze the
    // stopped actual Native rows and remaining original files before any HTTP
    // assertion; the initial family tuple applies only before this mutation.
    const families = new Set(input.mutations.nativeDeletePrimaries.map(deletion => deletion.family));
    const roots = input.mutations.nativeDeletePrimaries.map(deletion => path.dirname(definitions.find(item => item.key === deletion.primary)!.filename));
    const previousIdentities = definitions.filter(item => families.has((item as ObservationVariants<typeof item>).family!) && identities[item.key])
      .map(item => ({ key: item.key, id: identities[item.key], path: item.filename }));
    const physicalFiles = await observeSourceFiles(media);
    await withSqlite(databaseFilename(instanceRoot), async (source) => {
      const allRows = await source.rows('BaseItems');
      const rows = allRows.filter(row => roots.some(root => row.Path === root || row.Path?.startsWith(root + path.sep)));
      const removedIds = previousIdentities.filter(old => !allRows.some((row) => idKey(row.Id) === old.id)).map(old => old.id);
      const removedItems = await itemSnapshot(source, removedIds);
      report.postDeleteBoundary = { stoppedBeforePublicRead: true, roots, previousIdentities, allRows, rows,
        complete: await completeSnapshot(source), itemsAndRelations: await itemSnapshot(source, rows.map(row => row.Id)),
        physicalFiles, removedIds, removedItems };
      for (const deletion of input.mutations.nativeDeletePrimaries) {
        assert.ok(removedIds.includes(identities[deletion.primary]), deletion.primary + ' was actually deleted by Native.');
        assert.equal(physicalFiles.find(file => file.key === deletion.primary)!.absent, true, deletion.primary + ' original source was deleted.');
      }
      for (const file of physicalFiles) {
        const declaration = media.files.find(item => item.key === file.key);
        if (!families.has(declaration!.family!)) assert.equal(!file.absent, present.has(file.key), file.key + ' is outside the two deleted-primary families.');
        if (file.absent) present.delete(file.key); else present.add(file.key);
      }
      const items: AfterDeleteItem[] = rows.map(row => {
        assert.ok(typeof row.Path === 'string' && typeof row.Type === 'string');
        const original = definitions.find(item => item.filename === row.Path);
        const key = 'native-post-delete-' + idKey(row.Id);
        const item = { ...original, key, filename: row.Path, type: row.Type.split('.').at(-1), nativeRow: row,
          nativePostDelete: true as const, sourceFilePresent: original ? !physicalFiles.find(file => file.key === original.key)?.absent : false,
          owner: undefined, primaryVersion: undefined, parent: undefined, ownedExtra: false, untypedAlternatePart: false };
        bind(item, row.Id); return item;
      });
      postDeleteState = { families, roots, allRows, rows, previousIdentities, removedIds, removedItems, items };
      await assertGraph(source, 'native-post-delete-stopped');
    });
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-owned-post-delete-cold', origin });
    await native.ready(); await idle(); report.nativeFinal = await observe('native-final-cold');
    report.nativeFinalTransfer = await readTransferDtos(report.nativeFinal, 'native-final-transfer-dtos');
    report.nativeFiles = await sourceFiles(media, [...present]); report.nativeSidecars = await sidecarFiles(media);
    await stopNative('native-owned-continuation');
    const returned = path.join(root, 'native-returned.db'); await stoppedDatabase(databaseFilename(instanceRoot)); await copyFile(databaseFilename(instanceRoot), returned);
    returnedDatabase = await createPostgresTestDatabase(null, 'owned_returned');
    await withSqlite(returned, async (source) => {
      report.snapshots.nativeReturned = await completeSnapshot(source); await assertGraph(source, 'native-returned');
      report.transferBoundaries!['native-final-transfer-dtos'].storedRows = report.graphPrefixes['native-returned'].rows;
      report.reimported = await transferDatabase(source, returnedDatabase!, { instanceBinding: report.binding, portableMountContract: report.mountContract });
    });
    assert.deepEqual(await completeSnapshot(returnedDatabase), report.snapshots.nativeReturned);
    await assertGraph(returnedDatabase, 'fresh-postgres'); assert.deepEqual(report.graphs['fresh-postgres'], report.graphs['native-returned']);
    await startNode(returnedDatabase); report.freshNode = await observe('node-reimported'); assert.deepEqual(report.freshNode, report.nativeFinalTransfer);
    assert.equal(fixtureField(fixtureField(observedDto(report.freshNode, 'retainedBook'), 'UserData'), 'IsFavorite'), true); assert.equal(fixtureField(fixtureField(observedDto(report.freshNode, 'episode1'), 'UserData'), 'Played'), true);
    assert.equal(fixtureField(fixtureField(observedDto(report.freshNode, 'episode1'), 'ProviderIds'), 'JointUnknown'), input.mutations.nodeEpisode.ProviderIds.JointUnknown);
    assert.equal(fixtureField(fixtureField(observedDto(report.freshNode, 'album'), 'ProviderIds'), 'JointUnknown'), input.mutations.nodeAlbum.ProviderIds.JointUnknown);
    await stopNode('node-after-native-continuation'); assert.deepEqual(await sourceFiles(media, [...present]), report.nativeFiles);
    report.jointTopologyVerified = true;
  } catch (error) { failed = true; failure = error; report.failure = failureObservation(error); }
  finally {
    const attempt = async (label: string, operation: () => unknown) => { try { await operation(); } catch (error) {
      report.cleanup.push({ label, error: failureObservation(error) }); if (!failed) { failed = true; failure = error; }
    } };
    await attempt('native-finally', () => stopNative('native-finally')); await attempt('node-finally', () => stopNode('node-finally'));
    await attempt('sqlite-close', () => { sqlite?.close(); sqlite = undefined; });
    if (!runtime) for (const target of [returnedDatabase, database]) await attempt('postgres-cleanup', async () => {
      await dropPostgresTestDatabase(target); report.cleanup.push({ schema: target?.schemaName, removed: Boolean(target) });
    });
    else { safeToRemove = false; await attempt('returned-close', () => returnedDatabase?.close()); await attempt('database-close', () => database?.close()); }
    await attempt('proxy-close', async () => {
      if (proxy) { await proxy.close(); assert.equal(proxy.report.closed, true); assert.equal(await portAvailable(5244), true); proxy = undefined; }
    });
    await attempt('native-input-finish', () => current?.finish());
    report.identities = identities; report.passed = !failed;
    await attempt('report-publication', async () => {
      for (const [name, bytes] of bodies) await writeFile(path.join(root, name), JSON.stringify({ bytes: bytes.length,
        sha256: sha(bytes), base64: bytes.toString('base64') }) + '\n', { flag: 'wx' });
      await writeFile(path.join(root, 'report.json'), filterEvidenceJson(report, secrets));
      await writeFile(path.join(root, 'provenance.json'), filterEvidenceJson({ inputSha256: sha(inputBytes), nativeInput: current?.preparation,
        sourceBindings: report.sourceBindings, actualNativeBaseline: Boolean(report.nativeBaseline), actualNativeContinuation: Boolean(report.nativeContinued),
        productionColdRead: Boolean(report.nodeCold), freshPostgresRuntime: Boolean(report.freshNode),
        jointTopologyVerified: report.jointTopologyVerified, completeLibraryVerified: false, fullInstanceVerified: false,
        productionScaleVerified: false, phaseAcceptance: false, releaseAcceptance: false }, secrets));
    });
    if (native || runtime || proxy) safeToRemove = false;
    if (safeToRemove) await attempt('private-publication', () => output.publishAndClose());
    else {
      await attempt('retained-private-report', async () => { await mkdir(destination); await writeFile(path.join(destination, 'report.json'),
        filterEvidenceJson({ ...report, privateRootRetained: true }, secrets)); });
      if (!failed) { failed = true; failure = new Error('An owned library runtime did not release its private root.'); }
    }
  }
  if (failed) throw failure;
}, { signal: t.signal }), { signal: t.signal }));
