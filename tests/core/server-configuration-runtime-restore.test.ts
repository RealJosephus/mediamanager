import { pluginActivationPath, pluginGuid } from '../../src/plugins/repository.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { BinaryLike } from 'node:crypto';
import type { BoundListener } from '../../src/network/host.js';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { inspect } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { serializeConfiguration } from '../../src/core/configuration-file.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { guideChannelId } from '../../src/library/live-tv-guide-channel.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { nativeGuid } from '../../src/users/native.js';
import { configurationJson } from './fixtures/configuration/observations.mts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['postgres'];
const enabled = { skip: !postgresTestConnectionString, timeout: 180000 };
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const bytesValue = (bytes: Buffer) => ({ bytes: bytes.length, sha256: sha(bytes), base64: bytes.toString('base64') });
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

function errorValue(input: unknown, diagnostic = false, seen = new WeakSet<object>()): unknown {
  if (input === null || typeof input !== 'object') return input;
  if (seen.has(input)) return '[Circular]';
  seen.add(input);
  try {
    if (Array.isArray(input)) return input.map(value => errorValue(value, diagnostic, seen));
    const names = input instanceof Error ? Object.getOwnPropertyNames(input) : Object.keys(input);
    const value = Object.fromEntries(names.filter(name => diagnostic || !(input instanceof Error && ['name', 'stack'].includes(name)))
      .map(name => [name, errorValue(Reflect.get(input, name), diagnostic, seen)]));
    if (diagnostic && input instanceof Error) value.name = input.name;
    return value;
  } finally { seen.delete(input); }
}

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type ByteReceipt = ReturnType<typeof bytesValue>;
type ServerSettings = Record<string, unknown> & { PreviousVersionStr: string };
type InstanceStatus = { type: string; available: boolean };
interface StorageConfiguration {
  instances: { id: string; type: string; config: { root: string; writable?: boolean } }[];
  mounts: unknown[];
  prefixes: unknown[];
}
interface WireBodies {
  '/System/Configuration': ServerSettings;
  '/System/Info': { Id: string; InternalMetadataPath: string; ItemsByNamePath: string; CachePath: string; ProgramDataPath: string };
  '/Storage/Status': { application: { ready: boolean; error?: string }; instances: InstanceStatus[] };
  '/Storage/Configuration': StorageConfiguration;
  '/Plugins': { Id: string; Status: string }[];
}
type ResponseBody<Route extends string, Method extends string> =
  Route extends '/System/Configuration' ? Method extends 'POST' ? null : ServerSettings :
  Route extends keyof WireBodies ? WireBodies[Route] :
  Route extends `/Items/${string}/File` ? null : { Name: string };
interface RequestObservation {
  index: number;
  generation: number;
  route: string;
  method: string;
  boundaryId?: number;
  open: boolean;
}
interface Boundary {
  id: number;
  label: string;
  generation: number;
  open: boolean;
  failure?: unknown;
  diagnostic?: unknown;
  storageStatusRequest?: number;
}
interface OperationOwner { generation?: number; kind?: string; requestId?: number; boundaryId?: number }
interface CallOptions<Method extends string> { method?: Method; body?: unknown; binary?: boolean }
interface ScenarioState {
  root: string;
  programDataPath: string;
  generation: number;
  phase: string;
  runtime?: Runtime;
  database?: PostgresDatabase;
  token?: string;
  userId?: string;
  userName?: string;
  serverId?: string;
  userRows?: import('../../src/users/user-contracts.js').UserRow[];
  keyRows?: PostgresRow[];
  media?: { id: string; filename: string; bytes: Buffer; rows: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow[] };
  open(): Promise<void>;
  close(): Promise<void>;
  principals(): Promise<void>;
  seedMedia(): Promise<void>;
  originals(): Promise<void>;
  protect(filename: string, purpose: string): Promise<Buffer>;
  assertProtected(): Promise<void>;
  call<Route extends string, Method extends string = 'GET'>(route: Route, options?: CallOptions<Method>):
    Promise<RequestObservation & { status: number; contentType: string | null; text?: string; bytes: Buffer; body: ResponseBody<Route, Method> }>;
  snapshot(label: string, metadataPath: string, cachePath: string, version: string, expectedConfiguration?: ServerSettings): Promise<ServerSettings>;
  exercise(label: string, metadataPath: string, cachePath: string, width: number): Promise<void>;
  unavailable(boundary: Boundary): Promise<void>;
  missingStorage<T>(label: string, operation: () => T): Promise<T>;
}
interface BackendSnapshot {
  namespaces: { name: string; oid: string | null }[];
  observedBackends: { pid: number; started: string }[];
}

async function scenario(label: string, run: (state: ScenarioState) => Promise<void>) {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'configuration-runtime-restore-' + label + '-'));
  assertValidationOutputChild(root);
  const context = new AsyncLocalStorage<OperationOwner>();
  const diagnostics: unknown[] = [], stages: unknown[] = [], effects: unknown[] = [];
  const boundaries: Boundary[] = [], requests: RequestObservation[] = [];
  const closures: Array<{ generation: number; completed: boolean; error?: unknown }> = [];
  const pendingRequests = new Set<RequestObservation>(), protectedFiles = new Map<string, { bytes: Buffer; purpose: string }>();
  const state: ScenarioState = { open, close, call, principals, protect, assertProtected, seedMedia, originals, snapshot, exercise, unavailable, missingStorage,
    root, programDataPath: path.join(root, 'data'), generation: 0, phase: 'prepare', runtime: undefined, database: undefined };
  const report: { [field: string]: unknown; fileReads: unknown[]; originals: unknown[] } = { schemaVersion: 1, scope: label, actualPostgres: true, requests, boundaries, diagnostics, stages, closures, effects,
    fileReads: [], originals: [],
    phaseAcceptance: false, releaseAcceptance: false };
  let failed = false, failure;
  const cleanupErrors: unknown[] = [];
  const onError = (error: unknown) => {
    const owner = context.getStore() ?? {}, request = owner.requestId === undefined ? undefined : requests[owner.requestId], boundary = owner.boundaryId === undefined ? undefined : boundaries[owner.boundaryId];
    diagnostics.push({ generation: state.generation, phase: state.phase, owner: { ...owner },
      requestOpen: request?.open === true, boundaryOpen: boundary?.open === true,
      failure: errorValue(error), diagnostic: errorValue(error, true) });
  };
  async function open() {
    state.generation++; state.phase = 'opening';
    if (!state.database) state.database = await createPostgresTestDatabase(null, 'config_restore');
    else state.database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: state.database!.schemaName });
    const inherited = context.getStore();
    await context.run({ ...inherited, kind: 'open', generation: state.generation }, async () => {
      const settings = await readInstanceConfiguration(root, { onError });
      state.runtime = await createRuntime({ ...settings, database: state.database!, onError });
      await state.runtime!.start();
      for (const { server } of state.runtime!.networkHost.listeners) server.prependListener('request', incoming => {
        const matching = [...pendingRequests].filter(request => request.generation === state.generation
          && request.method === incoming.method && request.route === incoming.url);
        const request = matching.length === 1 ? matching[0] : null;
        context.enterWith(request ? { kind: 'http', generation: request.generation, requestId: request.index,
          boundaryId: request.boundaryId } : { kind: 'unclassified-http', generation: state.generation });
      });
    });
    state.phase = 'running';
  }
  async function close() {
    const runtime = state.runtime; if (!runtime) return;
    state.phase = 'closing'; const observation: (typeof closures)[number] = { generation: state.generation, completed: false }; closures.push(observation);
    try {
      await context.run({ kind: 'close', generation: state.generation }, () => runtime.close());
      observation.completed = true;
    } catch (error) { observation.error = errorValue(error, true); throw error; }
    finally { state.runtime = undefined; state.phase = 'closed'; }
  }
  async function call<Route extends string, Method extends string = 'GET'>(route: Route, options: CallOptions<Method> = {}) {
    const { method = 'GET', body, binary = false } = options;
    const observation: RequestObservation = { index: requests.length, generation: state.generation, route, method,
      boundaryId: context.getStore()?.boundaryId, open: true }; requests.push(observation); pendingRequests.add(observation);
    try {
      const response = await fetch(`http://127.0.0.1:${state.runtime!.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}${route}`, { method,
        headers: { Accept: 'application/json', 'X-Emby-Token': state.token!,
          ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: configurationJson(body) }) });
      const bytes = Buffer.from(await response.arrayBuffer()), text = binary ? undefined : bytes.toString('utf8');
      let value: ReturnType<typeof parseLosslessJson> | undefined = null; if (!binary && text !== '') try { value = parseLosslessJson(text!); } catch { value = text; }
      const received = Object.assign(observation, { status: response.status, contentType: response.headers.get('content-type'),
        ...(binary ? { payload: bytesValue(bytes) } : { text, body: value }) });
      return { ...received, bytes, body: value as ResponseBody<Route, Method> };
    } finally { observation.open = false; pendingRequests.delete(observation); }
  }
  async function principals() {
    state.token = (await state.runtime!.apiKeys.create('Configuration restart ' + label)).AccessToken;
    const user = await state.runtime!.users.createUser({ Name: 'Configuration restart ' + label });
    state.userId = user.Id; state.userName = user.Name;
    state.userRows = await state.database!.rows('Users', { where: { Id: nativeGuid(user.Id) } });
    state.keyRows = await state.database!.rows('ApiKeys', { columns: ['Name', 'DateCreated'], where: { AccessToken: state.token } });
    assert.equal(state.userRows.length, 1); assert.equal(state.keyRows.length, 1);
    report.principals = { userId: user.Id, userName: user.Name, userRows: state.userRows, apiKeyRows: state.keyRows };
  }
  async function protect(filename: string, purpose: string) {
    const bytes = await fs.readFile(filename); protectedFiles.set(filename, { bytes, purpose }); return bytes;
  }
  async function assertProtected() {
    for (const [filename, expected] of protectedFiles) {
      const bytes = await fs.readFile(filename);
      report.fileReads.push({ generation: state.generation, phase: state.phase, filename, purpose: expected.purpose, actual: bytesValue(bytes) });
      assert.deepEqual(bytes, expected.bytes, expected.purpose + ': ' + filename);
    }
  }
  async function seedMedia() {
    const id = nativeGuid(randomUUID()), filename = path.join(state.programDataPath, 'media', 'original.mkv');
    const bytes = Buffer.from('Original isolated media bytes\0survive configuration and storage recovery.\n');
    await state.runtime!.fileSystem.mkdir(path.dirname(filename), { recursive: true }); await state.runtime!.fileSystem.writeFile(filename, bytes);
    await state.database!.insert('BaseItems', postgresTestRow('BaseItems', { Id: id,
      Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Original recovery movie', CleanName: 'original recovery movie', SortName: 'original recovery movie',
      Path: filename, IsMovie: true, MediaType: 'Video', RunTimeTicks: 100000000n,
      Data: '{"VideoType":"VideoFile","Container":"mkv","SourceType":"Library"}' }));
    state.media = { id, filename, bytes, rows: await state.database!.rows('BaseItems', { where: { Id: id } }) };
    report.media = { id, filename, ...bytesValue(bytes), rows: state.media!.rows };
    await state.protect(filename, 'Original media');
  }
  async function originals() {
    await state.assertProtected();
    const actual = { generation: state.generation,
      users: await state.database!.rows('Users', { where: { Id: nativeGuid(state.userId) } }),
      apiKeys: await state.database!.rows('ApiKeys', { columns: ['Name', 'DateCreated'], where: { AccessToken: state.token } }),
      media: await state.database!.rows('BaseItems', { where: { Id: state.media!.id } }) };
    report.originals.push(actual);
    assert.deepEqual(actual.users, state.userRows); assert.deepEqual(actual.apiKeys, state.keyRows); assert.deepEqual(actual.media, state.media!.rows);
    const user = await state.call('/Users/' + state.userId); assert.equal(user.status, 200); assert.equal(user.body.Name, state.userName);
    const media = await state.call('/Items/' + state.media!.id + '/File', { binary: true });
    assert.equal(media.status, 200); assert.deepEqual(media.bytes, state.media!.bytes);
  }
  async function snapshot(label: string, metadataPath: string, cachePath: string, version: string, expectedConfiguration?: ServerSettings) {
    const configuration = await state.call('/System/Configuration'), info = await state.call('/System/Info');
    assert.equal(configuration.status, 200); assert.match(configuration.contentType!, /application\/json/u);
    assert.equal(info.status, 200); assert.equal(info.body.InternalMetadataPath, metadataPath); assert.equal(info.body.ItemsByNamePath, metadataPath);
    assert.equal(info.body.CachePath, cachePath); assert.equal(info.body.ProgramDataPath, state.programDataPath);
    assert.equal(Object.hasOwn(configuration.body, 'PreviousVersion'), false); assert.equal(configuration.body.PreviousVersionStr, version);
    if (expectedConfiguration) assert.deepEqual(configuration.body, expectedConfiguration);
    const system = await fs.readFile(path.join(root, 'config/system.xml'));
    stages.push({ label, generation: state.generation, schema: state.database!.schemaName, configurationRequest: configuration.index,
      systemInfoRequest: info.index, systemXml: bytesValue(system), serverId: info.body.Id });
    if (state.serverId) assert.equal(info.body.Id, state.serverId); else state.serverId = info.body.Id;
    return configuration.body;
  }
  async function exercise(label: string, metadataPath: string, cachePath: string, width: number) {
    const studio = await state.runtime!.library.getStudio('Restart studio ' + label);
    assert.equal(path.relative(metadataPath, studio.Path!).split(path.sep)[0], 'Studio');
    assert.equal((await state.runtime!.fileSystem.stat(studio.Path!)).isDirectory(), true);
    const witness = path.join(studio.Path!, 'restart-proof.txt');
    await state.runtime!.fileSystem.writeFile(witness, 'Metadata storage after ' + label);
    await state.protect(witness, 'Metadata write ' + label);
    const source = path.join(state.programDataPath, 'data', 'cache-source-' + label + '.png');
    const original = await fs.readFile(new URL('../images/fixtures/processor/grid.png', import.meta.url));
    await state.runtime!.fileSystem.writeFile(source, original); await state.protect(source, 'Image source ' + label);
    const processed = await state.runtime!.imageProcessor.process({ image: { Path: source,
      DateModified: '2024-01-01T00:00:00Z', Width: 20, Height: 12 }, Width: width, Quality: 80, SupportedOutputFormats: ['Png'],
      assets: new MetadataImageAssets({ fileSystem: state.runtime!.fileSystem, stateRoots: [state.programDataPath] }) });
    assert.equal(processed.original, false); assert.equal(path.relative(cachePath, processed.path!).split(path.sep)[0], 'images');
    assert.deepEqual(await state.runtime!.fileSystem.readFile(processed.path!), processed.bytes);
    assert.deepEqual(processed.bytes.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
    await state.protect(processed.path!, 'Image cache ' + label);
    effects.push({ label, generation: state.generation, metadataDirectory: studio.Path!, metadataFile: witness,
      imageSource: source, source: bytesValue(original), imageCache: processed.path!, cached: bytesValue(processed.bytes) });
  }
  async function unavailable(boundary: Boundary) {
    let failure; try { await state.runtime!.fileSystem.lstat(state.programDataPath); } catch (error) { failure = error; }
    assert.ok(failure, 'Required application storage must actually reject while local is disabled.');
    assert.ok(['ENOTSUP', 'not-supported', 'unmapped-path'].includes(failureProperty(failure, 'code') as string));
    boundary.failure = errorValue(failure); boundary.diagnostic = errorValue(failure, true);
    const status = await state.call('/Storage/Status'); assert.equal(status.status, 200);
    assert.equal(status.body.application.ready, false); assert.equal(status.body.application.error, failureProperty(failure, 'message'));
    assert.ok(status.body.instances.some(instance => instance.type === 'local' && !instance.available));
    boundary.storageStatusRequest = status.index;
  }
  async function missingStorage<T>(label: string, operation: () => T) {
    const boundary = { id: boundaries.length, label, generation: state.generation, open: true }; boundaries.push(boundary);
    try { return await context.run({ kind: 'unavailable-operation', boundaryId: boundary.id }, async () => {
      const result = await operation(); boundary.generation = state.generation; await state.unavailable(boundary); return result;
    }); } finally { boundary.open = false; }
  }
  try {
    await fs.mkdir(path.join(root, 'config'));
    await fs.writeFile(path.join(root, 'config/system.xml'), serializeConfiguration('server', { ...defaultConfiguration('server'),
      IsStartupWizardCompleted: true, ServerName: 'Configuration restart ' + label }));
    await fs.writeFile(path.join(root, 'config/network.xml'), serializeConfiguration('network', { ...defaultConfiguration('network'), InternalHttpPort: 0, LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnablePublishedServerUriByRequest: true }));
    await run(state);
  } catch (error) { failed = true; failure = error; }
  const attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { cleanupErrors.push(error); } };
  await attempt(() => state.close());
  await attempt(() => state.assertProtected());
  await attempt(() => dropPostgresTestDatabase(state.database));
  report.retainedFiles = [...protectedFiles].map(([filename, value]) => ({ filename, purpose: value.purpose, ...bytesValue(value.bytes) }));
  await attempt(async () => {
    assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('configuration-runtime-restore-'));
    assert.equal(path.relative(path.toNamespacedPath(root), path.toNamespacedPath(await fs.realpath(root))), '');
    await fs.rm(root, { recursive: true, force: true });
  });
  report.failed = failed; report.failure = errorValue(failure, true); report.cleanupErrors = cleanupErrors.map(error => errorValue(error, true));
  report.failureInspection = failed ? inspect(failure, { depth: null }) : undefined;
  report.serialization = 'JSON omits own undefined object fields and represents undefined array entries as null; presence and values are compared in process.';
  report.completed = !failed && cleanupErrors.length === 0;
  await attempt(() => fs.writeFile(path.join(output, path.basename(root) + '.json'), configurationJson(report), { flag: 'wx' }));
  context.disable();
  if (failed && cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], 'Runtime restoration and cleanup failed.', { cause: failure });
  if (failed) throw failure;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Runtime restoration cleanup failed.', { cause: cleanupErrors[0] });
}

test('postgres: a mapped metadata path from another OS survives a configuration save and cold restart', enabled, async () => {
  await scenario('mapped-metadata', async state => {
    const windows = process.platform !== 'win32', api = windows ? path.win32 : path.posix;
    const identity = windows ? 'Z:\\MediaManager\\Metadata' : '/srv/mediamanager/metadata';
    const volume = path.join(state.root, 'artwork-volume');
    await fs.mkdir(volume);
    await state.open(); await state.principals();
    const storage = await state.call('/Storage/Configuration');
    assert.equal(storage.status, 200);
    storage.body.instances.push({ id: 'foreign-artwork', type: 'local', config: { root: volume, writable: true } });
    storage.body.mounts.push({ instanceId: 'foreign-artwork', path: '/foreign-artwork',
      capabilities: { create: true, replace: true, delete: true, mkdir: true, atomicReplace: true } });
    storage.body.prefixes.push({ identityRoot: identity, accessRoot: '/foreign-artwork', purpose: 'metadata',
      style: windows ? 'windows' : 'posix', returnAccess: 'Mapped artwork volume' });
    assert.equal((await state.call('/Storage/Configuration', { method: 'POST', body: storage.body })).status, 200);
    const config = await state.call('/System/Configuration');
    assert.equal((await state.call('/System/Configuration', { method: 'POST', body: { ...config.body, MetadataPath: identity } })).status, 204);
    const witness = api.join(identity, 'witness.txt');
    await state.runtime!.fileSystem.writeFile(witness, 'before restart');
    await state.close(); await state.open();
    assert.equal((await state.call('/System/Info')).body.InternalMetadataPath, identity);
    const coldStorage = (await state.call('/Storage/Configuration')).body;
    assert.ok(!coldStorage.instances.some(instance => instance.type === 'local' && instance.config.root === path.resolve(identity)));
    assert.equal(await state.runtime!.fileSystem.readFile(witness, 'utf8'), 'before restart');
    await state.runtime!.fileSystem.writeFile(witness, 'after restart');
    assert.equal(await fs.readFile(path.join(volume, 'witness.txt'), 'utf8'), 'after restart');
  });
});

test('postgres: saved paths and version survive a real cold runtime and cleared cache resets only after another cold start', enabled, async () => {
  await scenario('paths', async state => {
    const metadata = path.join(state.programDataPath, 'selected-metadata'), cache = path.join(state.programDataPath, 'selected-cache');
    const defaultMetadata = path.join(state.programDataPath, 'metadata'), defaultCache = path.join(state.programDataPath, 'cache');
    await state.open(); await state.principals(); await state.seedMedia();
    await state.runtime!.fileSystem.mkdir(metadata, { recursive: true }); await state.runtime!.fileSystem.mkdir(cache, { recursive: true });
    const current = await state.call('/System/Configuration'); assert.equal(current.status, 200);
    const saved = await state.call('/System/Configuration', { method: 'POST', body: { ...current.body,
      MetadataPath: metadata, CachePath: cache, PreviousVersion: '4.5.6', PreviousVersionStr: '4.5.6', ServerName: 'Saved cold configuration' } });
    assert.equal(saved.status, 204); assert.equal(saved.text, '');
    const selected = await state.snapshot('selected-warm', metadata, cache, '4.5.6');
    await state.exercise('selected-warm', metadata, cache, 8); await state.originals();
    await state.close(); await state.open();
    await state.snapshot('selected-cold', metadata, cache, '4.5.6', selected);
    await state.exercise('selected-cold', metadata, cache, 9); await state.originals();
    const cleared = await state.call('/System/Configuration', { method: 'POST', body: { ...selected, MetadataPath: '', CachePath: null } });
    assert.equal(cleared.status, 204); assert.equal(cleared.text, '');
    const empty = await state.snapshot('cleared-warm', defaultMetadata, cache, '4.5.6');
    assert.equal(empty.MetadataPath, ''); assert.equal(Object.hasOwn(empty, 'CachePath'), false);
    await state.exercise('cleared-warm', defaultMetadata, cache, 10); await state.originals();
    await state.close(); await state.open();
    await state.snapshot('cleared-cold', defaultMetadata, defaultCache, '4.5.6', empty);
    await state.exercise('cleared-cold', defaultMetadata, defaultCache, 11); await state.originals();
    assert.match(await fs.readFile(path.join(defaultCache, 'CACHEDIR.TAG'), 'utf8'), /^Signature: 8a477f597d28d172789f06886806bc55\n/u);
    await state.close();
  });
});

test('postgres: a persisted disabled local plugin permits cold management and real storage recovery retries configuration initialization', enabled, async t => {
  await scenario('recovery', async state => {
    const metadata = path.join(state.programDataPath, 'recovered-metadata'), cache = path.join(state.programDataPath, 'recovered-cache');
    await state.open(); await state.principals(); await state.seedMedia();
    await state.runtime!.fileSystem.mkdir(metadata, { recursive: true }); await state.runtime!.fileSystem.mkdir(cache, { recursive: true });
    const current = await state.call('/System/Configuration'); assert.equal(current.status, 200);
    const saved = await state.call('/System/Configuration', { method: 'POST', body: { ...current.body,
      MetadataPath: metadata, CachePath: cache, PreviousVersion: '7.8.9', PreviousVersionStr: '7.8.9' } });
    assert.equal(saved.status, 204); const configuration = await state.snapshot('enabled-warm', metadata, cache, '7.8.9');
    const beforeStorage = await state.call('/Storage/Configuration'); assert.equal(beforeStorage.status, 200);
    const marker = await fs.readFile(path.join(cache, '.jellyfin-cache')), tag = await fs.readFile(path.join(cache, 'CACHEDIR.TAG'));
    const channelId = 'storage-recovery-channel', sourcePath = path.join(state.programDataPath, 'media', 'recording-source.ts');
    const footage = Buffer.alloc(3760, 0x47);
    await state.runtime!.fileSystem.writeFile(sourcePath, footage);
    await state.database!.insert('BaseItems', postgresTestRow('BaseItems', {
      Id: guideChannelId('Emby', channelId), Type: 'MediaBrowser.Controller.LiveTv.LiveTvChannel',
      Name: 'Storage recovery channel', ExternalId: channelId, MediaType: 'Video', Data: '{}',
    }));
    await state.missingStorage('persist-disable-local', async () => {
      const disabled = await state.call(pluginActivationPath('local', state.runtime!.plugins.get('local').version, false), { method: 'POST' });
      assert.equal(disabled.status, 204); assert.equal(state.runtime!.plugins.get('local').enabled, false);
    });
    // These are owned fixture paths. Removing the empty metadata directory and
    // cache markers requires recovery to perform actual initialization IO.
    await fs.rmdir(metadata);
    await state.close();
    await state.missingStorage('cold-open-disabled-local', async () => {
      await state.open();
      const plugins = await state.call('/Plugins');
      assert.equal(plugins.status, 200);
      assert.equal(plugins.body.find(plugin => plugin.Id === pluginGuid('local'))?.Status, 'Disabled');
      const storage = await state.call('/Storage/Configuration'); assert.equal(storage.status, 200); assert.deepEqual(storage.body, beforeStorage.body);
      await state.snapshot('disabled-cold-management', metadata, cache, '7.8.9', configuration);
    });
    assert.deepEqual(await fs.readFile(state.media!.filename), state.media!.bytes);
    await assert.rejects(fs.stat(metadata), missing);
    assert.deepEqual(await fs.readFile(path.join(cache, '.jellyfin-cache')), marker);
    assert.deepEqual(await fs.readFile(path.join(cache, 'CACHEDIR.TAG')), tag);
    let opened = 0;
    t.mock.method(state.runtime!.liveTvMediaSources!, 'getMediaSources', async (item: { Id: string }) => {
      assert.equal(item.Id.replaceAll('-', ''), guideChannelId('Emby', channelId));
      opened++;
      return [{ Protocol: 'File', Container: 'ts', Path: sourcePath }];
    });
    const timers = state.runtime!.liveTvTimers;
    const now = Date.now();
    assert.equal(await timers.createTimer({ ServiceName: 'Emby', Name: 'Recording after storage recovery', ExternalChannelId: channelId,
      Status: 'New', StartDate: new Date(now).toISOString(), EndDate: new Date(now + 300000).toISOString(),
      PrePaddingSeconds: 0, PostPaddingSeconds: 0 }), true);
    assert.equal((await timers.readRecordingTimers())[0].Status, 'New');
    assert.equal(opened, 0);
    await fs.unlink(path.join(cache, '.jellyfin-cache')); await fs.unlink(path.join(cache, 'CACHEDIR.TAG'));
    const enabled = await state.call(pluginActivationPath('local', state.runtime!.plugins.get('local').version, true), { method: 'POST' });
    assert.equal(enabled.status, 204); assert.equal(state.runtime!.plugins.get('local').enabled, true);
    const status = await state.call('/Storage/Status'); assert.equal(status.status, 200); assert.equal(status.body.application.ready, true);
    assert.equal(Object.hasOwn(status.body.application, 'error'), false);
    assert.ok(status.body.instances.some(instance => instance.type === 'local' && instance.available));
    assert.ok(status.body.instances.filter(instance => instance.type === 'local').every(instance => instance.available));
    assert.equal((await state.runtime!.fileSystem.stat(metadata)).isDirectory(), true);
    for (const directory of [path.join(state.programDataPath, 'root'), path.join(state.programDataPath, 'data/playlists'),
      path.join(state.programDataPath, 'data/metadata-spool')]) assert.equal((await state.runtime!.fileSystem.stat(directory)).isDirectory(), true);
    assert.deepEqual(await fs.readFile(path.join(cache, '.jellyfin-cache')), marker);
    assert.deepEqual(await fs.readFile(path.join(cache, 'CACHEDIR.TAG')), tag);
    await state.snapshot('enabled-recovered', metadata, cache, '7.8.9', configuration);
    await state.exercise('enabled-recovered', metadata, cache, 8); await state.originals();
    const deadline = Date.now() + 15000;
    let recording = (await timers.readRecordingTimers())[0];
    while (recording.Status !== 'Completed' && Date.now() < deadline) {
      await delay(50, undefined, { signal: t.signal });
      [recording] = await timers.readRecordingTimers();
    }
    assert.equal(recording.Status, 'Completed');
    assert.equal(opened, 1);
    assert.deepEqual(await fs.readFile(recording.RecordingPath!), footage);
    await state.close();
  });
});

test('postgres: restoration fixture preserves rejection presence after real Local, HTTP and database work and releases its owners', enabled, async t => {
  const reasons = [
    { label: 'false', reason: false }, { label: 'zero', reason: 0 }, { label: 'empty-string', reason: '' },
    { label: 'null', reason: null }, { label: 'undefined', reason: undefined },
    { label: 'structured-error', reason: Object.assign(new Error('Fixture operation rejected.', {
      cause: { name: 'Business cause', stack: 'Retained business stack', value: undefined },
    }), { code: 'fixture-code', status: 409, statusCode: 503, errors: [false, 0, '', null, undefined,
      new Error('Nested rejection.', { cause: undefined })] }) },
    { label: 'business-object', reason: { name: 'Business failure', stack: 'Retained business stack',
      message: 'Fixture business rejection.', code: 0, status: 422, statusCode: 502, cause: undefined,
      errors: [false, 0, '', null, undefined] } },
    { label: 'undefined-with-cleanup-zero', reason: undefined, cleanupZero: true },
  ];
  const hasCause = (value: unknown) => value !== null && typeof value === 'object' && Object.hasOwn(value, 'cause');
  const rejection = (reason: unknown) => ({ type: typeof reason, functional: errorValue(reason), diagnostic: errorValue(reason, true),
    ownCause: hasCause(reason), inspection: inspect(reason, { depth: null }) });
  const schemasSql = 'SELECT name,to_regnamespace(name)::oid::text AS oid FROM unnest($1::text[]) AS owned(name) ORDER BY name COLLATE "C"';
  const backendsSql = 'SELECT pid,extract(epoch FROM backend_start)::text AS started FROM pg_stat_activity WHERE pid=ANY($1::integer[]) ORDER BY pid';
  for (const entry of reasons) await t.test(entry.label, async t => {
    const report: {
      [field: string]: unknown;
      initialBackends?: { native: number; relations: number };
      before?: BackendSnapshot;
      after?: BackendSnapshot;
      witness?: { filename: string; local: ByteReceipt; disk: ByteReceipt };
      listeners?: Array<{ scheme: string; port?: number; listening: boolean; connections: number }>;
    } = { schemaVersion: 1, scope: entry.label, actualPostgres: true, expected: rejection(entry.reason),
      cleanupZero: entry.cleanupZero === true,
      serialization: 'JSON omits own undefined object fields and represents undefined array entries as null; typed values, own cause presence and ordered errors are compared in process. Inspections retain undefined diagnostically.' };
    let state!: ScenarioState, database!: PostgresDatabase, runtime!: Runtime;
    let servers!: Pick<BoundListener, 'scheme' | 'port' | 'server'>[];
    const observedPids = new Set<number>();
    t.after(async () => {
      if (state) await fs.writeFile(path.join(path.dirname(state.root), path.basename(state.root) + '.consumer.json'),
        configurationJson(report), { flag: 'wx' });
    });
    const outcome = await scenario('rejection-' + entry.label, async current => {
      state = current;
      await state.open(); database = state.database!; runtime = state.runtime!;
      const track = (client: pg.PoolClient) => observedPids.add((client as pg.PoolClient & { processID: number }).processID);
      database.pool.on('acquire', track); runtime.linkedChildren.relationDatabase.pool.on('acquire', track);
      report.initialBackends = {
        native: (await database.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid,
        relations: (await runtime.linkedChildren.relationDatabase.client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      };
      for (const pid of Object.values(report.initialBackends)) observedPids.add(pid);
      await state.principals(); await state.seedMedia();
      const filename = path.join(state.programDataPath, 'data', 'fixture-rejection.bin');
      const bytes = Buffer.from('Actual Local bytes before ' + entry.label + '\0資料\n');
      await runtime.fileSystem.writeFile(filename, bytes);
      const local = await runtime.fileSystem.readFile(filename), disk = await state.protect(filename, 'Fixture rejection witness');
      assert.deepEqual(local, bytes); assert.deepEqual(disk, bytes);
      report.witness = { filename, local: bytesValue(local), disk: bytesValue(disk) };
      await state.originals();
      servers = runtime.networkHost.listeners.map(({ scheme, port, server }) => ({ scheme, port, server }));
      const namespaces = [database.schemaName, database.controlSchema, runtime.linkedChildren.schemaName];
      report.before = await database.withConnection(async session => ({
        namespaces: (await session.client.query<BackendSnapshot["namespaces"][number]>(schemasSql, [namespaces])).rows,
        observedBackends: (await session.client.query<BackendSnapshot["observedBackends"][number]>(backendsSql, [[...observedPids]])).rows,
      }));
      for (const namespace of report.before!.namespaces) assert.match(namespace.oid!, /^\d+$/u);
      for (const pid of Object.values(report.initialBackends)) assert.ok(report.before!.observedBackends.some(backend => backend.pid === pid));
      if (entry.cleanupZero) {
        const close = state.close;
        state.close = async () => { await close(); throw 0; };
      }
      throw entry.reason;
    }).then(value => ({ failed: false, value, reason: undefined }), (reason: unknown) => ({ failed: true, reason }));
    report.outcome = { failed: outcome.failed, rejection: rejection(outcome.reason) };
    assert.equal(outcome.failed, true, 'A caught rejection must remain a rejection even when its reason is falsy.');
    const expected = entry.cleanupZero ? new AggregateError([entry.reason, 0],
      'Runtime restoration and cleanup failed.', { cause: entry.reason }) : entry.reason;
    assert.equal(typeof outcome.reason, typeof expected);
    assert.equal(hasCause(outcome.reason), hasCause(expected));
    assert.deepEqual(errorValue(outcome.reason), errorValue(expected));
    report.listeners = [];
    for (const { scheme, port, server } of servers) {
      const connections = await new Promise<number>((resolve, reject) => server.getConnections((error, count) => error ? reject(error) : resolve(count)));
      report.listeners.push({ scheme, port, listening: server.listening, connections });
      assert.equal(server.listening, false); assert.equal(connections, 0);
    }
    await assert.rejects(database.rows('Users'), error => {
      report.closedDatabaseRead = rejection(error); return /closed|not open/iu.test(failureProperty(error, 'message') as string);
    });
    const audit = new pg.Client({ connectionString: postgresTestConnectionString });
    try {
      await audit.connect();
      report.after = {
        namespaces: (await audit.query<BackendSnapshot["namespaces"][number]>(schemasSql, [report.before!.namespaces.map(value => value.name)])).rows,
        observedBackends: (await audit.query<BackendSnapshot["observedBackends"][number]>(backendsSql, [report.before!.observedBackends.map(value => value.pid)])).rows,
      };
      for (const namespace of report.after.namespaces) assert.equal(namespace.oid, null);
      // A new backend may reuse an integer PID; compare the observed backend lifetime.
      assert.deepEqual(report.after.observedBackends.filter(current => report.before!.observedBackends.some(previous =>
        previous.pid === current.pid && previous.started === current.started)), []);
    } finally { await audit.end(); }
    await assert.rejects(fs.stat(state.root), error => { report.removedDirectory = rejection(error); return failureProperty(error, 'code') === 'ENOENT'; });
    const fixtureFilename = path.join(path.dirname(state.root), path.basename(state.root) + '.json');
    const fixtureBytes = await fs.readFile(fixtureFilename), fixture = parseLosslessJson(fixtureBytes.toString('utf8')) as { failed: boolean; completed: boolean; retainedFiles: Array<ByteReceipt & { filename: string }> };
    report.fixture = { filename: fixtureFilename, ...bytesValue(fixtureBytes) };
    assert.equal(fixture.failed, true); assert.equal(fixture.completed, false);
    const retained = fixture.retainedFiles.find(value => value.filename === report.witness!.filename);
    assert.deepEqual({ bytes: retained!.bytes, sha256: retained!.sha256, base64: retained!.base64 }, report.witness!.disk);
  });
});
