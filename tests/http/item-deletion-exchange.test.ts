import { fixtureField, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { LosslessJsonValue } from '../../src/core/json.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { copyFile, cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { parseLosslessJson } from '../../src/core/json.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { startProductionInstance } from '../../src/main.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { transferDatabase, exportCurrentSqlite } from '../../src/migration/database-transfer.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { errorObservation } from '../helpers/error-observation.ts';
import { addOpaquePreparation, assertAssets, assertRemoved, assertUserDataRetention, completeSnapshot, createMedia, databaseFilename,
  idKey, imageFiles, input, inputBytes, installStoppedExport, itemSnapshot, photoBytes,
  portAvailable, removeSyntheticPreparation, responseProjection, sha, stoppedDatabase, unusedPort,
  userDataSnapshot } from './fixtures/item-deletion-exchange/scenario.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
type NativeDevice = {
  UserId?: unknown;
  DeviceId: string;
  AppName?: unknown;
  AppVersion?: unknown;
  DeviceName?: unknown;
};
interface PreparationFrame {
  body: string;
  base64: string;
  sha256: string;
  isBinary: boolean;
  receivedAt: string;
  message?: LosslessJsonValue;
  parseError?: ReturnType<typeof errorObservation>;
}
interface FavoriteWrite {
  itemId: string;
  userId: string;
  IsFavorite: unknown;
  requestedAt: string;
  response: unknown;
}
interface PreparationSocketRecord {
  device: NativeDevice;
  connection: { origin: string; path: string; queryKeys: string[]; accessTokenSha256: string };
  frames: PreparationFrame[];
  sentFrames: { body: string; base64: string; sha256: string; sentAt: string }[];
  errors: ReturnType<typeof errorObservation>[];
  favoriteWrites: FavoriteWrite[];
  closed: boolean;
  scope: string;
  openedAt?: string;
  close?: { code: number; reason: string; base64: string; at: string };
  terminatedAfterCloseDeadline?: boolean;
  matchedFavorites?: unknown;
}
interface PreparationClient {
  socket: WebSocket;
  record: PreparationSocketRecord;
  failed: boolean;
  reason?: unknown;
  closed: Promise<void>;
  waitFor<Value extends object>(predicate: () => Value | undefined, label: string): Promise<Value>;
}

const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES
  && process.env.MEDIAMANAGER_JELLYFIN_DLL;

test('Item DELETE committed prefix survives complete SQLite export, actual Native continuation and fresh PostgreSQL reimport', {
  skip: !enabled, timeout: 720000,
}, async t => {
  const destination = path.join(validationOutputRoot(), 'item-deletion-exchange-' + randomUUID());
  const output = await createPrivateFilterOutput(destination);
  output.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
  const secrets = new Set<string>([process.env.MEDIAMANAGER_TEST_POSTGRES].filter((value): value is NonNullable<typeof value> => Boolean(value)));
  await mkdir(output.root);
  const root = await realpath(output.root), instanceRoot = path.join(root, 'instance');
  const nativePort = await unusedPort(), nativeOrigin = `http://127.0.0.1:${nativePort}`;
  const initialReport = { schemaVersion: 1, inputSha256: sha(inputBytes), photoSha256: sha(photoBytes),
    requests: [] as Array<unknown>, snapshots: {} as {
      nativeInitial?: { items: Awaited<ReturnType<typeof import('./fixtures/item-deletion-exchange/scenario.mts').itemSnapshot>> };
      postgresImported?: Awaited<ReturnType<typeof completeSnapshot>>;
      nodeClosed?: Awaited<ReturnType<typeof completeSnapshot>>;
      nodeExport?: { items: Awaited<ReturnType<typeof import('./fixtures/item-deletion-exchange/scenario.mts').itemSnapshot>> };
      postgresReimported?: Awaited<ReturnType<typeof completeSnapshot>>;
      [key: string]: unknown;
    }, cleanup: [] as Record<string, unknown>[], errors: [] as Array<{ name: unknown; message: unknown; code: unknown; }>, phaseAcceptance: false, releaseAcceptance: false,
    completeLibraryVerified: false, fullInstanceVerified: false,
    scope: 'Four actual scanned Photo items; real Native and Node HTTP deletion with a committed batch prefix, 31 business tables and both EF tables, unchanged unknown Data and declared assets, actual Native edit and deletion, fresh-PG reimport. No full-library, arbitrary Folder/owned/version, state-package or production-scale claim.' };
  const report: typeof initialReport & {
    nativePreparationSocket?: PreparationSocketRecord;
    nodeNetworkInputs?: unknown;
    input?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    syntheticPreparation?: ReturnType<typeof removeSyntheticPreparation>;
    registeredLibrary?: unknown;
    scan?: unknown;
    identities?: unknown;
    nativeInitialReads?: Awaited<ReturnType<typeof readItems>>;
    opaquePreparation?: typeof opaque;
    initialImages?: typeof images;
    initialUserData?: typeof initialUserData;
    assetsBefore?: Awaited<ReturnType<typeof assertAssets>>;
    mountContract?: { mounts: { mountId: string; identityRoot: string; accessRoot: string; pathStyle: string; caseSensitive: boolean; returnPolicy: string; }[]; };
    binding?: { serverId: unknown; originIdentityDigest: ReturnType<typeof sha> };
    importReceipt?: Awaited<ReturnType<typeof transferDatabase>>;
    nodeInitialReads?: Awaited<ReturnType<typeof readItems>>;
    nodeAfterDelete?: { removed: unknown; survivors: unknown; userData: Awaited<ReturnType<typeof assertUserDataRetention>>; assets: Awaited<ReturnType<typeof assertAssets>>; reads: Awaited<ReturnType<typeof readItems>> };
    exportReceipt?: Awaited<ReturnType<typeof exportCurrentSqlite>>;
    nativeImportedReads?: Awaited<ReturnType<typeof readItems>>;
    nativeImportedAssets?: Awaited<ReturnType<typeof assertAssets>>;
    nativeContinuedReads?: Awaited<ReturnType<typeof readItems>>;
    nativeContinuedAssets?: Awaited<ReturnType<typeof assertAssets>>;
    nativeRemoved?: Awaited<ReturnType<typeof itemSnapshot>>;
    nativeRetainedUserData?: Awaited<ReturnType<typeof assertUserDataRetention>>;
    reimportReceipt?: Awaited<ReturnType<typeof transferDatabase>>;
    freshPostgresRetainedUserData?: Awaited<ReturnType<typeof assertUserDataRetention>>;
    freshNodeReads?: Awaited<ReturnType<typeof readItems>>;
    freshNodeAssets?: Awaited<ReturnType<typeof assertAssets>>;
    passed?: boolean;
    failure?: { name: unknown; message: unknown; stack: unknown; };
  } = initialReport;
  let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, native: ReturnType<NonNullable<typeof current>["start"]> | undefined, runtime: Awaited<ReturnType<typeof startProductionInstance>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>>, returnedDatabase: Awaited<ReturnType<typeof createPostgresTestDatabase>>, sqlite: InstanceType<typeof SqliteDatabase> | undefined, failure, safeToRemove = true;
  let nodeOrigin, token: string, ids: string[], media: Awaited<ReturnType<typeof createMedia>>, opaque: Awaited<ReturnType<typeof addOpaquePreparation>>, images: Awaited<ReturnType<typeof imageFiles>>, initialSurvivors: Awaited<ReturnType<typeof itemSnapshot>>, initialUserData: Awaited<ReturnType<typeof userDataSnapshot>>, nativeDevice: NativeDevice, preparationClient: PreparationClient | undefined;
  const request = async (origin: string | undefined, route: string, { method = 'GET', body, raw, contentType }: { method?: string; body?: unknown; raw?: string; contentType?: string } = {}) => {
    const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(30000),
      headers: { Authorization: `MediaBrowser Token="${token}"`, Accept: 'application/json',
        ...(body === undefined && raw === undefined ? {} : { 'Content-Type': contentType ?? 'application/json' }) },
      ...(raw === undefined ? body === undefined ? {} : { body: JSON.stringify(body) } : { body: raw }) });
    const bodyText = await response.text();
    let bodyJson;
    try { if (bodyText !== '') bodyJson = JSON.parse(bodyText); } catch { /* Preserve text and empty responses. */ }
    const result = { status: response.status, contentType: response.headers.get('content-type'), bodyText,
      ...(bodyJson === undefined ? {} : { bodyJson }) };
    report.requests.push({ origin, route, method, ...(body === undefined ? {} : { body }),
      ...(raw === undefined ? {} : { rawBytes: Buffer.byteLength(raw), rawSha256: sha(raw) }), response: result });
    return result;
  };
  const connectPreparationSocket = async () => {
    const device = nativeDevice;
    const authorization = 'MediaBrowser ' + Object.entries({ Client: device.AppName, Device: device.DeviceName,
      DeviceId: device.DeviceId, Version: device.AppVersion, Token: token }).map(([key, value]) => key + '=' + JSON.stringify(value)).join(', ');
    const socket = new WebSocket(nativeOrigin.replace('http:', 'ws:') + '/socket?'
      + new URLSearchParams({ ApiKey: token, DeviceId: device.DeviceId }), { headers: { Authorization: authorization } });
    const record: PreparationSocketRecord = { device, connection: { origin: nativeOrigin, path: '/socket',
      queryKeys: ['ApiKey', 'DeviceId'], accessTokenSha256: sha(Buffer.from(token)) },
      frames: [], sentFrames: [], errors: [], favoriteWrites: [], closed: false,
      scope: 'Actual authenticated Native WebSocket; complete frames and semantic Favorite notifications for this fixture\'s own writes. Batches, ordering of unrelated frames and diagnostic counts are not acceptance conditions.' };
    report.nativePreparationSocket = record;
    const waiters = new Set<() => void>();
    const notify = () => { for (const check of [...waiters]) check(); };
    const closed = new Promise<void>(resolve => socket.once('close', (code, reason) => {
      record.closed = true;
      record.close = { code, reason: reason.toString('utf8'), base64: reason.toString('base64'), at: new Date().toISOString() };
      resolve(); notify();
    }));
    const client: PreparationClient = { socket, record, failed: false, closed, waitFor };
    preparationClient = client;
    const fail = (reason: unknown) => {
      if (!client.failed) { client.failed = true; client.reason = reason; }
      record.errors.push(errorObservation(reason));
      notify();
    };
    const send = (message: unknown) => {
      const body = JSON.stringify(message), bytes = Buffer.from(body);
      record.sentFrames.push({ body, base64: bytes.toString('base64'), sha256: sha(bytes), sentAt: new Date().toISOString() });
      socket.send(body, error => { if (error) fail(error); });
    };
    socket.on('error', fail);
    socket.on('message', (bytes, isBinary) => {
      const raw = Buffer.isBuffer(bytes) ? bytes : Array.isArray(bytes) ? Buffer.concat(bytes) : Buffer.from(bytes);
      const frame: PreparationFrame = { body: raw.toString('utf8'), base64: raw.toString('base64'), sha256: sha(raw),
        isBinary, receivedAt: new Date().toISOString() };
      record.frames.push(frame);
      try { frame.message = parseLosslessJson(frame.body); } catch (error) { frame.parseError = errorObservation(error); }
      if (fixtureField(frame.message, 'MessageType') === 'ForceKeepAlive' && socket.readyState === WebSocket.OPEN) {
        try { send({ MessageType: 'KeepAlive' }); } catch (error) { fail(error); }
      }
      notify();
    });
    function waitFor<Value extends object>(predicate: () => Value | undefined, label: string) {
      const completion = Promise.withResolvers<Value>();
      let settled = false;
      const reject = (error: unknown) => {
        if (settled) return;
        settled = true;
        completion.reject(error);
      };
      const check = () => {
        if (settled) return;
        try {
          t.signal.throwIfAborted();
          if (client.failed) { reject(client.reason); return; }
          const value = predicate();
          if (value) { settled = true; completion.resolve(value); }
          else if (record.closed) reject(new Error('The authenticated Native WebSocket closed before ' + label));
        } catch (error) { reject(error); }
      };
      waiters.add(check);
      const aborted = addAbortListener(t.signal, check);
      const timer = setTimeout(() => reject(new Error('The authenticated Native WebSocket did not deliver ' + label)), 30000);
      check();
      return completion.promise.finally(() => { clearTimeout(timer); aborted[Symbol.dispose](); waiters.delete(check); });
    }
    await once(socket, 'open', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(30000)]) });
    record.openedAt = new Date().toISOString();
    send({ MessageType: 'KeepAlive' });
    await client.waitFor(() => record.frames.find(frame => fixtureField(frame.message, 'MessageType') === 'KeepAlive'), 'its real KeepAlive response');
    return client;
  };
  const closePreparationSocket = async () => {
    if (!preparationClient) return;
    const { socket, record } = preparationClient;
    if (socket.readyState !== WebSocket.CLOSED) {
      const timer = setTimeout(() => { record.terminatedAfterCloseDeadline = true; socket.terminate(); }, 10000);
      timer.unref();
      try { socket.close(1000, 'Favorite notifications received'); await preparationClient.closed; }
      finally { clearTimeout(timer); }
    }
    if (preparationClient.failed) throw preparationClient.reason;
    assert.equal(record.close?.code, 1000, 'The authenticated Native WebSocket must complete its real close handshake.');
  };
  const stopNative = async (label: string) => {
    if (!native) return;
    const process = await native.stop(async () => (await request(nativeOrigin, '/System/Shutdown', { method: 'POST' })).status,
      () => portAvailable(nativePort));
    report.cleanup.push({ name: label, ...process });
    safeToRemove &&= process.pidGone;
    if (process.pidGone) native = undefined;
    assert.ok(process.cleanShutdown && process.pidGone && process.portAvailable, label);
  };
  const stopNode = async (label: string) => {
    if (!runtime) return;
    const listeners = runtime.networkHost.listeners;
    await runtime.close();
    assert.ok(listeners.every((listener) => !listener.server.listening)); runtime = undefined;
    const released = (await Promise.all(listeners.filter((listener) => listener.bound).map((listener) => portAvailable(listener.port)))).every(Boolean);
    report.cleanup.push({ name: label, runtimeClosed: true, portAvailable: released,
      listeners: listeners.map(({ scheme, address, port, server }) => ({ scheme, address, port, listening: server.listening })) });
    assert.ok(released);
  };
  const idleTasks = async (origin: string) => {
    const deadline = Date.now() + 90000;
    while (true) {
      const tasks = await request(origin, '/ScheduledTasks'); assert.equal(tasks.status, 200);
      if (tasks.bodyJson.every((task: { State: string }) => !['Running', 'Cancelling'].includes(task.State))) return tasks.bodyJson;
      assert.ok(Date.now() < deadline, 'Actual scheduled workers must finish before the transfer boundary.');
      await delay(100);
    }
  };
  const readItems = async (origin: string | undefined, absent: number[], overview = input.initialOverview) => {
    const values = [];
    for (const [index, id] of ids.entries()) {
      const value = await request(origin!, '/Items/' + id);
      assert.equal(value.status, absent.includes(index) ? 404 : 200);
      if (!absent.includes(index)) {
        assert.equal(idKey(value.bodyJson.Id), id);
        assert.equal(value.bodyJson.Path, media.files[index]);
        assert.equal(value.bodyJson.Type, 'Photo');
        assert.equal(value.bodyJson.Overview, index === 2 ? overview : input.initialOverview);
        assert.deepEqual(value.bodyJson.ProviderIds, input.providerIds);
        assert.equal(value.bodyJson.UserData.IsFavorite, true);
      }
      values.push(value);
    }
    return values;
  };
  const startNode = async (target: PostgresDatabase) => {
    const settings = await readInstanceConfiguration(instanceRoot);
    assert.equal(idKey(settings.serverId), idKey(current!.preparation.nativeServerId));
    // Native is stopped; retain its actual copy configuration and reserved port.
    const networkFilename = path.join(instanceRoot, 'config/network.xml'), networkBytes = await readFile(networkFilename);
    ((report.nodeNetworkInputs ??= []) as unknown[]).push({ bytes: networkBytes.length, sha256: sha(networkBytes), base64: networkBytes.toString('base64'),
      scope: 'Unmodified current private copy, shared sequentially with the stopped Native lifetime.' });
    runtime = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instanceRoot,
      MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA: target.schemaName,
      MEDIAMANAGER_STORAGE: path.join(root, 'storage.json') },
      onError: error => report.errors.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code') }) });
    const listener = runtime.networkHost.listeners.find((entry) => entry.scheme === 'http');
    assert.equal(listener!.port, nativePort); assert.deepEqual(await readFile(networkFilename), networkBytes);
    nodeOrigin = `http://127.0.0.1:${listener!.port}`;
    await idleTasks(nodeOrigin);
  };
  const captureSqlite = async (label: string, filename: string) => {
    await stoppedDatabase(filename);
    sqlite = new SqliteDatabase(filename, { readOnly: true, requireMigrationHistory: true });
    try {
      const full = await completeSnapshot(sqlite);
      report.snapshots[label] = { full, items: await itemSnapshot(sqlite, ids) };
      return full;
    } finally { sqlite.close(); sqlite = undefined; }
  };
  const assertOpaque = (snapshot: Awaited<ReturnType<typeof import('./fixtures/item-deletion-exchange/scenario.mts').itemSnapshot>>) => {
    const row = snapshot.items.find((item) => item.id === ids[3]);
    assert.equal(row!.dataHex, opaque.dataHex, 'The untouched item must preserve the complete raw Data TEXT, including unknown members.');
  };
  try {
    current = await currentNativeReference(); token = current.accessToken; output.addSecret(token); secrets.add(token);
    report.input = current.preparation;
    report.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/LibraryController.cs',
      'Jellyfin.Api/Controllers/ItemUpdateController.cs', 'Jellyfin.Api/Controllers/LibraryStructureController.cs',
      'Emby.Server.Implementations/Library/LibraryManager.cs', 'MediaBrowser.Controller/Entities/Photo.cs',
      'MediaBrowser.Model/Entities/CollectionTypeOptions.cs',
      'MediaBrowser.Controller/Entities/BaseItem.cs', 'Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs',
      'Emby.Server.Implementations/Library/Resolvers/PhotoResolver.cs', 'Jellyfin.Api/Controllers/ImageController.cs',
      'Emby.Server.Implementations/EntryPoints/UserDataChangeNotifier.cs',
      'Emby.Server.Implementations/Session/SessionWebSocketListener.cs',
      'Emby.Server.Implementations/HttpServer/WebSocketManager.cs']);
    await cp(current.sourceRoot, instanceRoot, { recursive: true, force: false, errorOnExist: true });
    await current.prepareClone(instanceRoot, nativePort);
    report.syntheticPreparation = removeSyntheticPreparation(instanceRoot);
    await stoppedDatabase(databaseFilename(instanceRoot));
    const deviceDatabase = new SqliteDatabase(databaseFilename(instanceRoot), { readOnly: true, requireMigrationHistory: true });
    try {
      const device = requireFixture(deviceDatabase.rows('Devices', { where: { AccessToken: token } })[0], 'device bound to the producer access token');
      const { UserId, AppName, AppVersion, DeviceName } = device;
      nativeDevice = { UserId, DeviceId: fixtureString(device, 'DeviceId'), AppName, AppVersion, DeviceName };
      assert.ok(nativeDevice.DeviceId, 'The copied producer must supply the device bound to its actual access token.');
      assert.equal(idKey(nativeDevice.UserId), idKey(current.userId));
    } finally { deviceDatabase.close(); }
    media = await createMedia(root);
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-preparation', origin: nativeOrigin });
    await native.ready();
    const registered = await idleTasks(nativeOrigin);
    for (const task of registered) assert.equal((await request(nativeOrigin, '/ScheduledTasks/' + task.Id + '/Triggers',
      { method: 'POST', body: [] })).status, 204);
    const quietTasks = await request(nativeOrigin, '/ScheduledTasks');
    assert.equal(quietTasks.status, 200);
    assert.ok(quietTasks.bodyJson.length && quietTasks.bodyJson.every((task: { Triggers: { length: number } }) => task.Triggers.length === 0));
    const administrator = await request(nativeOrigin, '/Users/' + current.userId);
    assert.equal(administrator.status, 200);
    assert.equal((await request(nativeOrigin, '/Users/' + current.userId + '/Policy', { method: 'POST',
      body: { ...administrator.bodyJson.Policy, EnableContentDeletion: true } })).status, 204);
    const libraryOptions = { Enabled: true, EnablePhotos: true, EnableRealtimeMonitor: false, EnableInternetProviders: false,
      SaveLocalMetadata: false, AutomaticRefreshIntervalDays: 0, MetadataSavers: [],
      PathInfos: [{ Path: media.root }],
      TypeOptions: ['Photo', 'PhotoAlbum', 'Folder', 'CollectionFolder'].map(Type => ({ Type,
        MetadataFetchers: [], MetadataFetcherOrder: [], ImageFetchers: [], ImageFetcherOrder: [] })) };
    assert.equal((await request(nativeOrigin, '/Library/VirtualFolders?name=' + encodeURIComponent(input.libraryName)
      + '&collectionType=' + input.collectionType + '&refreshLibrary=false', { method: 'POST', body: { LibraryOptions: libraryOptions } })).status, 204);
    const libraries = await request(nativeOrigin, '/Library/VirtualFolders');
    assert.equal(libraries.status, 200);
    const registeredLibrary = libraries.bodyJson.find((library: { Name: string }) => library.Name === input.libraryName);
    assert.equal(registeredLibrary?.CollectionType, input.collectionType);
    assert.equal(registeredLibrary.LibraryOptions.EnablePhotos, true);
    assert.deepEqual(registeredLibrary.Locations, [media.root]);
    report.registeredLibrary = registeredLibrary;
    const beforeScan = (await idleTasks(nativeOrigin)).find((task: { Key: string }) => task.Key === 'RefreshLibrary');
    assert.ok(beforeScan);
    assert.equal((await request(nativeOrigin, '/ScheduledTasks/Running/' + beforeScan.Id, { method: 'POST' })).status, 204);
    const deadline = Date.now() + 120000;
    while (true) {
      const scan = await request(nativeOrigin, '/ScheduledTasks/' + beforeScan.Id); assert.equal(scan.status, 200);
      if (scan.bodyJson.State === 'Idle' && scan.bodyJson.LastExecutionResult
        && scan.bodyJson.LastExecutionResult.StartTimeUtc !== beforeScan.LastExecutionResult?.StartTimeUtc) {
        assert.equal(scan.bodyJson.LastExecutionResult.Status, 'Completed'); report.scan = scan.bodyJson; break;
      }
      assert.ok(Date.now() < deadline, 'The actual Native photo scan must complete a new execution.'); await delay(100);
    }
    const listed = await request(nativeOrigin, '/Items?Recursive=true&IncludeItemTypes=Photo&Fields=Path,Overview,Tags,ProviderIds,Settings,Genres');
    assert.equal(listed.status, 200); assert.equal(listed.bodyJson.Items.length, input.photos.length);
    const photos = media.files.map((filename) => {
      const matches = listed.bodyJson.Items.filter((item: { Path: unknown }) => item.Path === filename);
      assert.equal(matches.length, 1); return matches[0];
    });
    ids = photos.map(photo => idKey(photo.Id)); media.ids = ids;
    assert.equal(new Set(ids).size, input.photos.length); report.identities = photos;
    const client = await connectPreparationSocket(), favorites: Array<{ frameBoundary: number | undefined; userId: string; itemId: string; IsFavorite: unknown }> = [];
    for (const photo of photos) {
      const detail = await request(nativeOrigin, '/Items/' + photo.Id); assert.equal(detail.status, 200);
      assert.equal((await request(nativeOrigin, '/Items/' + photo.Id, { method: 'POST', body: { ...detail.bodyJson,
        Overview: input.initialOverview, Genres: input.genres, Tags: input.tags, ProviderIds: input.providerIds,
        LockData: true, LockedFields: input.lockedFields } })).status, 204);
      assert.equal((await request(nativeOrigin, '/Items/' + photo.Id + '/Images/Banner', { method: 'POST',
        contentType: 'image/png', raw: photoBytes.toString('base64') })).status, 204);
      const frameBoundary = client.record.frames.length, requestedAt = new Date().toISOString();
      const favorite = await request(nativeOrigin, '/UserFavoriteItems/' + photo.Id, { method: 'POST' });
      assert.equal(favorite.status, 200); assert.equal(favorite.bodyJson.IsFavorite, true);
      const expected = { itemId: idKey(photo.Id), userId: idKey(current.userId), IsFavorite: favorite.bodyJson.IsFavorite,
        requestedAt, response: favorite.bodyJson };
      favorites.push({ ...expected, frameBoundary }); client.record.favoriteWrites.push(expected);
    }
    client.record.matchedFavorites = await client.waitFor(() => {
      const matches = favorites.map(expected => {
        const frame = client.record.frames.slice(expected.frameBoundary).find((frame) => fixtureField(frame.message, 'MessageType') === 'UserDataChanged'
          && idKey((fixtureValue(frame.message, "Data") as { UserId: unknown })?.UserId) === expected.userId
          && Array.isArray((fixtureValue(frame.message, "Data") as { UserDataList: unknown })?.UserDataList)
          && (fixtureValue(frame.message, "Data") as { UserDataList: Array<unknown> }).UserDataList.some((value) => idKey((value as { ItemId: unknown })?.ItemId!) === expected.itemId && (value as { IsFavorite: unknown })?.IsFavorite === expected.IsFavorite));
        return frame ? { itemId: expected.itemId, userId: expected.userId, frameSha256: frame.sha256, receivedAt: frame.receivedAt,
          userData: (fixtureValue(frame.message, "Data", "UserDataList") as Array<Record<string, unknown>>).find((value) => idKey(value?.ItemId!) === expected.itemId && value?.IsFavorite === expected.IsFavorite) } : null;
      });
      return matches.every(Boolean) ? matches : undefined;
    }, 'the Favorite result for every Photo/UserId it actually wrote');
    await idleTasks(nativeOrigin);
    report.nativeInitialReads = await readItems(nativeOrigin, []);
    await closePreparationSocket();
    await stopNative('native-preparation');
    opaque = await addOpaquePreparation(instanceRoot, ids[3]); report.opaquePreparation = opaque;
    const sourceFilename = path.join(root, 'initial-native.db');
    await stoppedDatabase(databaseFilename(instanceRoot)); await copyFile(databaseFilename(instanceRoot), sourceFilename);
    const initialFull = await captureSqlite('nativeInitial', sourceFilename);
    sqlite = new SqliteDatabase(sourceFilename, { readOnly: true, requireMigrationHistory: true });
    try {
      images = await imageFiles(sqlite, ids, instanceRoot, root); report.initialImages = images;
      for (const id of ids) {
        const selected = await itemSnapshot(sqlite, [id]);
        for (const table of ['AncestorIds', 'BaseItemImageInfos', 'BaseItemProviders', 'BaseItemMetadataFields', 'ItemValuesMap', 'UserData']) {
          assert.ok(fixtureValue(selected.relations[table], "length"), `${table} must have a real Native-created relation for each photo.`);
        }
        assert.ok(images.some(image => image.itemId === id && image.imageType === 3), 'Actual image upload must create an internal Banner asset.');
      }
      initialSurvivors = await itemSnapshot(sqlite, ids.slice(1));
      initialUserData = await userDataSnapshot(sqlite, ids);
      report.initialUserData = initialUserData;
      assertOpaque(report.snapshots.nativeInitial!.items);
      report.assetsBefore = await assertAssets(media, images, opaque, []);
      const style = process.platform === 'win32' ? 'windows' : 'posix', caseSensitive = style === 'posix';
      report.mountContract = { mounts: [{ mountId: 'item-deletion-exchange', identityRoot: root, accessRoot: '/deletion-exchange',
        pathStyle: style, caseSensitive, returnPolicy: 'required' }] };
      const storage = { instances: [{ id: 'deletion-exchange', type: 'local', config: { root, writable: true } }],
        mounts: [{ path: '/deletion-exchange', instanceId: 'deletion-exchange', capabilities: {
          create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } }],
        prefixes: [{ identityRoot: root, accessRoot: '/deletion-exchange', style, caseSensitive,
          returnAccess: 'The same isolated media and instance remain available to Native after PostgreSQL export.' }] };
      await writeFile(path.join(root, 'storage.json'), JSON.stringify(storage, null, 2) + '\n', { flag: 'wx' });
      report.binding = { serverId: current.preparation.nativeServerId, originIdentityDigest: sha(await readFile(sourceFilename)) };
      database = await createPostgresTestDatabase(null, 'item_delete_export');
      report.importReceipt = await transferDatabase(sqlite, database, { instanceBinding: report.binding, portableMountContract: report.mountContract });
    } finally { sqlite.close(); sqlite = undefined; }
    report.snapshots.postgresImported = await completeSnapshot(database);
    assert.deepEqual(report.snapshots.postgresImported, initialFull, 'Initial import must preserve every table, migration and sequence.');
    await startNode(database);
    report.nodeInitialReads = await readItems(nodeOrigin, []);
    const nodeDeletion = await request(nodeOrigin, '/Items?ids=' + [ids[0], ids[0], ids[1]].join(','), { method: 'DELETE' });
    assert.equal(nodeDeletion.status, 404);
    const nodeRemoved = await itemSnapshot(database, [ids[0]]); assertRemoved(nodeRemoved, [ids[0]]);
    const nodeSurvivors = await itemSnapshot(database, ids.slice(1));
    assert.deepEqual(nodeSurvivors, initialSurvivors, 'The failed second occurrence must leave the complete later-item rows and relations unchanged.');
    assertOpaque(nodeSurvivors);
    report.nodeAfterDelete = { removed: nodeRemoved, survivors: nodeSurvivors,
      userData: await assertUserDataRetention(database, initialUserData, [ids[0]]),
      assets: await assertAssets(media, images, opaque, [0]), reads: await readItems(nodeOrigin, [0]) };
    await stopNode('node-after-deletion');
    await database.close();
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema: database.schemaName });
    report.snapshots.nodeClosed = await completeSnapshot(database);
    const exported = path.join(root, 'node-export.db');
    report.exportReceipt = await exportCurrentSqlite(database, exported);
    assert.equal(report.exportReceipt.verified, true);
    const exportedFull = await captureSqlite('nodeExport', exported);
    assert.deepEqual(exportedFull, report.snapshots.nodeClosed, 'The stopped Node export must preserve the complete PostgreSQL state.');
    assertOpaque(report.snapshots.nodeExport!.items);
    await installStoppedExport({ root, instanceRoot, exported });
    native = current.start({ referenceRoot: instanceRoot, outputRoot: root, label: 'native-continuation', origin: nativeOrigin });
    await native.ready(); await idleTasks(nativeOrigin);
    report.nativeImportedReads = await readItems(nativeOrigin, [0]);
    report.nativeImportedAssets = await assertAssets(media, images, opaque, [0]);
    const nativeDeletion = await request(nativeOrigin, '/Items?ids=' + [ids[1], ids[1], ids[2]].join(','), { method: 'DELETE' });
    assert.equal(nativeDeletion.status, 404);
    assert.deepEqual(responseProjection(nodeDeletion), responseProjection(nativeDeletion),
      'Both real controllers must return the same public duplicate-after-commit response.');
    await readItems(nativeOrigin, [0, 1]);
    const edit = await request(nativeOrigin, '/Items/' + ids[2]); assert.equal(edit.status, 200);
    assert.equal((await request(nativeOrigin, '/Items/' + ids[2], { method: 'POST',
      body: { ...edit.bodyJson, Overview: input.continuedOverview } })).status, 204);
    report.nativeContinuedReads = await readItems(nativeOrigin, [0, 1], input.continuedOverview);
    await stopNative('native-continuation');
    report.nativeContinuedAssets = await assertAssets(media, images, opaque, [0, 1]);
    const returnedFilename = path.join(root, 'native-returned.db');
    await stoppedDatabase(databaseFilename(instanceRoot)); await copyFile(databaseFilename(instanceRoot), returnedFilename);
    const returnedFull = await captureSqlite('nativeReturned', returnedFilename);
    sqlite = new SqliteDatabase(returnedFilename, { readOnly: true, requireMigrationHistory: true });
    let returnedItems: Awaited<ReturnType<typeof itemSnapshot>>;
    try {
      report.nativeRemoved = await itemSnapshot(sqlite, ids.slice(0, 2)); assertRemoved(report.nativeRemoved, ids.slice(0, 2));
      report.nativeRetainedUserData = await assertUserDataRetention(sqlite, initialUserData, ids.slice(0, 2));
      returnedItems = await itemSnapshot(sqlite, ids.slice(2)); assertOpaque(returnedItems);
      assert.equal(returnedItems.items[0].item.Overview, input.continuedOverview);
      returnedDatabase = await createPostgresTestDatabase(null, 'item_delete_return');
      report.reimportReceipt = await transferDatabase(sqlite, returnedDatabase,
        { instanceBinding: report.binding, portableMountContract: report.mountContract });
    } finally { sqlite.close(); sqlite = undefined; }
    report.snapshots.postgresReimported = await completeSnapshot(returnedDatabase);
    assert.deepEqual(report.snapshots.postgresReimported, returnedFull,
      'A fresh PostgreSQL schema must retain the complete Native continuation, including relation order.');
    assert.deepEqual(await itemSnapshot(returnedDatabase, ids.slice(2)), returnedItems);
    assertRemoved(await itemSnapshot(returnedDatabase, ids.slice(0, 2)), ids.slice(0, 2));
    report.freshPostgresRetainedUserData = await assertUserDataRetention(returnedDatabase, initialUserData, ids.slice(0, 2));
    await startNode(returnedDatabase);
    report.freshNodeReads = await readItems(nodeOrigin, [0, 1], input.continuedOverview);
    assertOpaque(await itemSnapshot(returnedDatabase, [ids[3]]));
    report.freshNodeAssets = await assertAssets(media, images, opaque, [0, 1]);
    await stopNode('node-after-native-continuation');
    report.passed = true;
  } catch (error) { failure = error; report.failure = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; }
  finally {
    const attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) {
      failure ??= error; report.cleanup.push({ error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') } });
    } };
    await attempt(() => closePreparationSocket());
    await attempt(() => stopNative('native-finally'));
    await attempt(() => stopNode('node-finally'));
    await attempt(() => { sqlite?.close(); sqlite = undefined; });
    if (!runtime) {
      await attempt(async () => { await dropPostgresTestDatabase(returnedDatabase); report.cleanup.push({ name: 'returned-postgres', dropped: Boolean(returnedDatabase) }); });
      await attempt(async () => { await dropPostgresTestDatabase(database); report.cleanup.push({ name: 'initial-postgres', dropped: Boolean(database) }); });
    } else {
      safeToRemove = false;
      report.cleanup.push({ name: 'postgres', dropped: false, reason: 'The owned runtime has not confirmed closure.' });
      await attempt(() => returnedDatabase?.close());
      await attempt(() => database?.close());
    }
    await attempt(() => current?.finish());
    report.passed = !failure;
    await writeFile(path.join(root, 'report.json'), filterEvidenceJson(report, secrets));
    await writeFile(path.join(root, 'provenance.json'), filterEvidenceJson({ inputSha256: sha(inputBytes), photoSha256: sha(photoBytes),
      nativeInput: current?.preparation, sourceBindings: report.sourceBindings,
      actualNativeHttp: Boolean(report.nativeInitialReads && report.nativeContinuedReads),
      productionPostgresRuntime: Boolean(report.nodeAfterDelete && report.freshNodeReads),
      fullInstanceVerified: false, completeLibraryVerified: false, phaseAcceptance: false }, secrets));
    if (native || runtime || preparationClient && preparationClient.socket.readyState !== WebSocket.CLOSED) safeToRemove = false;
    if (safeToRemove) await attempt(() => output.publishAndClose());
    else {
      await mkdir(destination);
      await writeFile(path.join(destination, 'report.json'), filterEvidenceJson({ ...report, privateRootRetained: true }, secrets));
      failure ??= new Error('The owned runtime did not release its private exchange root.');
    }
  }
  if (failure) throw output.publicError(failure);
});
