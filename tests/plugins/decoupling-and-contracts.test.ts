import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FilePluginStateStore } from '../../src/plugins/plugin-state-store.js';
import { buildPluginCapabilities, type PluginFileSystem } from '../../src/plugins/plugin-context.js';
import { pluginTaskInput } from '../../src/plugins/extension-inputs.js';
import { PluginHost } from '../../src/plugins/host.js';
import { configuredTunerOrigins } from '../../src/core/live-tv-configuration-store.js';
import { LiveTvSourcesService } from '../../src/library/live-tv-sources-service.js';
import { availableLibraryOptions } from '../../src/library/available-library-options.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { validateLiveTvChannelImage } from '../../src/plugins/live-tv-contract.js';
import { validateSubtitleExtension, type SubtitleExtension, type SubtitleResponse, type SubtitleSearchRequest, type SubtitleSearchResult } from '@mediamanager/plugin-sdk/subtitles/contract';
import { activate as activateSegments, scanSegments } from '../../plugins/skip-segments/index.js';
import { testDouble } from '../helpers/test-double.ts';
import { fixturePackage, pluginFixture } from './fixture.ts';
import type { PluginCapabilities, PluginLibraryRepositoryCapability, PluginStateStore } from '@mediamanager/plugin-sdk/plugin-context';

test('a replaced package drains its writes and cannot modify state through a retired store', { timeout: 30000 }, async t => {
  const stores: PluginStateStore[] = [];
  const fixture = await pluginFixture(t, { options: { fixture: { opened: (store: PluginStateStore) => stores.push(store) } } });
  const source = await fixturePackage(fixture.root);
  await fs.writeFile(path.join(source, 'index.js'), [
    'export function activate({ stateStore, options }) { options.opened(stateStore); }',
  ].join('\n'));
  await fixture.host.install(source);
  const first = stores[0];
  assert.ok(Object.isFrozen(first));
  const { get, set, keys, prune, delete: remove } = first;
  const pending = Array.from({ length: 16 }, (_, index) => set(String(index), 'before'));
  const keep = new Set(['2', '11']);
  const pruned = prune(keep);
  keep.clear();
  await fixture.host.clearCache('fixture');
  assert.notEqual(stores[1], first);
  assert.deepEqual(await stores[1].keys(), ['2', '11']);
  await Promise.all(pending);
  assert.equal(await pruned, 14);
  await stores[1].set('11', 'after');
  for (const operation of [() => get('11'), keys, () => prune(new Set()), () => remove('11'), () => set('2', 'stale')]) {
    await assert.rejects(operation(), { name: 'AbortError' });
  }
  await fixture.host.uninstall('fixture');
  await assert.rejects(stores[1].set('new', 'stale'), { name: 'AbortError' });
  await fixture.host.install(source);
  await fixture.host.setEnabled('fixture', true);
  assert.equal(await stores[2].get('11'), 'after');
  assert.equal(await stores[2].get('2'), 'before');
  assert.deepEqual(await stores[2].keys(), ['2', '11']);
  await fixture.reopen();
  await assert.rejects(stores[2].get('11'), { name: 'AbortError' });
  assert.equal(await stores[3].get('11'), 'after');
});

test('FilePluginStateStore persists atomically, prunes removed keys, and rejects invalid formats', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-plugin-state-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new FilePluginStateStore(dir);
  assert.equal(await store.get('missing'), undefined);
  await store.set('item-a', 'sig-1');
  await store.set('item-b', 'sig-2');
  assert.deepEqual([...(await store.keys())].sort(), ['item-a', 'item-b']);

  const reopened = new FilePluginStateStore(dir);
  assert.equal(await reopened.get('item-a'), 'sig-1');
  assert.equal(await reopened.prune(new Set(['item-a'])), 1);
  assert.deepEqual(await reopened.keys(), ['item-a']);
  assert.equal(await reopened.delete('item-a'), true);
  assert.equal(await reopened.delete('item-a'), false);

  await fs.writeFile(path.join(dir, 'plugin-state.v1.json'), JSON.stringify({ version: 2, entries: {} }));
  const invalid = new FilePluginStateStore(dir);
  await assert.rejects(invalid.get('item-a'), /Invalid plugin state store format/u);
});

test('scheduled plugins receive task options without the library scanner or the localization service', () => {
  const localization = { secrets: ['private'], text(key: string) { return this.secrets.length + key; } };
  const options = pluginTaskInput({ scanner: { runCompleteScan() {} }, dataPath: '/data', localization });
  assert.ok(!('scanner' in options));
  assert.ok(!('store' in options));
  assert.ok(!('secrets' in options.localization!));
  assert.equal(options.localization!.text!('name'), '1name');
  assert.equal(options.dataPath, '/data');
  assert.ok(Object.isFrozen(options.localization));
});

test('destructured file operations follow mount replacements and keep the live receiver', async () => {
  class Mount {
    #generation: number;
    constructor(generation: number) { this.#generation = generation; }
    async open(path: string) { return { generation: this.#generation, path }; }
    resolve() { return String(this.#generation); }
  }
  let current = new Mount(1);
  const service = new Proxy({}, { get(_target, key) {
    const operation = Reflect.get(current, key);
    return typeof operation === 'function' ? operation.bind(current) : operation;
  } });
  const { fileSystem, metadataFiles } = buildPluginCapabilities({
    fileSystem: service, metadataVfs: service, metadataIdentityMap: service,
  });
  const { open } = fileSystem!;
  const { resolve } = metadataFiles!.identityMap!;
  const direct = buildPluginCapabilities({ fileSystem: current }).fileSystem!;
  assert.deepEqual(await direct.open('bound', 'wx'), { generation: 1, path: 'bound' });
  assert.deepEqual(await open('before', 'wx'), { generation: 1, path: 'before' });
  current = new Mount(2);
  assert.deepEqual(await open('after', 'wx'), { generation: 2, path: 'after' });
  assert.equal(resolve({ identityPath: '/movie', style: 'posix' }), '2');
});

test('buildPluginCapabilities exposes narrowed domain contracts and excludes raw host internals', () => {
  const raw = {
    store: { run() { throw new Error('raw store must not leak'); } },
    authentication: { secret: true },
    sessions: { internal: true },
    apiKeys: { secret: true },
    backups: { internal: true },
    liveTvCountries: { internal: true },
    configuration: { PreferredMetadataLanguage: 'ja', CertificatePassword: 'secret-password' },
    serverVersion: '1.0.0',
    metadata: { store: { database: {} }, registry: { register() {} }, refreshSeasonWithLiveSeries() {} },
    userData: { userExists: async () => true, readTransient: async () => ({}), mutate: async () => {} },
  };
  const capabilities = buildPluginCapabilities(raw) as Record<string, unknown>;
  assert.equal('store' in capabilities, false);
  assert.equal('authentication' in capabilities, false);
  assert.equal('sessions' in capabilities, false);
  assert.equal('apiKeys' in capabilities, false);
  assert.equal('backups' in capabilities, false);
  assert.equal('liveTvCountries' in capabilities, false);
  assert.equal(capabilities.serverVersion, '1.0.0');
  assert.equal(capabilities.metadataEnabled, true);
  assert.deepEqual(Object.keys(Object(capabilities.metadata)), ['refreshSeasonWithLiveSeries']);
  assert.ok(Object.isFrozen(capabilities.metadata));
  assert.equal('metadataVfs' in capabilities, false, 'V2-2: metadataVfs should be converged into metadataFiles');
  assert.equal('metadataIdentityMap' in capabilities, false, 'V2-2: metadataIdentityMap should be converged into metadataFiles');
  assert.equal('spoolRoot' in capabilities, false, 'V2-2: spoolRoot should be converged into metadataFiles');
  assert.deepEqual(capabilities.configuration, { PreferredMetadataLanguage: 'ja' });
  assert.equal(typeof (capabilities.users as { exists?: unknown })?.exists, 'function');
  const withFiles = buildPluginCapabilities({ metadataVfs: { stat: async () => ({}) }, metadataIdentityMap: { resolve: () => '/' }, spoolRoot: '/spool' });
  assert.equal(typeof withFiles.metadataFiles?.vfs.stat, 'function');
  assert.equal(withFiles.metadataFiles?.spoolRoot, '/spool');
});

test('domain capabilities keep their receivers but drop nested stores, adapters and session handles', async () => {
  let releases = 0, closed = 0;
  const byId = new Map([['item', { Id: 'item' }]]);
  const sensitive = { store: {}, configuration: { secret: true }, database: {}, sessions: {}, close() { closed++; } };
  class Catalog {
    #count = 9n;
    store = sensitive;
    options = sensitive;
    async countSeasonEpisodes() { return this.#count; }
    async queryProviderItemsBatch() {
      return { ...sensitive, state: { ...sensitive, byId, async dispose() { releases++; } }, candidateIds: ['item'], total: 1 };
    }
  }
  const catalog = new Catalog();
  const storage = { ...sensitive, resolve() { return { adapter: sensitive }; }, stat() { return { size: 12 }; } };
  const tuner = { Id: 'one', Type: 'network', Url: null, TunerCount: 1 };
  const api = buildPluginCapabilities({
    library: catalog, fileSystem: { ...storage, vfs: storage }, metadataVfs: storage,
    metadataIdentityMap: { ...sensitive, resolve: () => '/media' },
    userData: sensitive,
    mediaSegments: { ...sensitive, async providerEnabled() { return true; } },
    mediaAnalysis: { ...sensitive, async readFingerprint() { return [1]; } },
    liveTvSources: { ...sensitive, async clearListingsCache() {} },
    liveTv: { ...sensitive, admitRead() { return { ...sensitive, release() { releases++; },
      async getConfiguration() { return { TunerHosts: [tuner], ListingProviders: [{ Password: 'private' }] }; } }; } },
  });
  const batch = await api.library!.queryProviderItemsBatch!({ types: ['Movie'] });
  assert.deepEqual(batch.candidateIds, ['item']);
  assert.deepEqual(batch.state.byId, byId);
  assert.notEqual(batch.state.byId, byId);
  const access = api.liveTv!.admitRead();
  for (const projected of [api.fileSystem!, api.metadataFiles!.vfs, api.metadataFiles!.identityMap!,
    api.mediaAnalysis!, api.mediaSegments!, api.library!, api.userData!, api.liveTv!, api.liveTvSources!, access, batch.state]) {
    assert.ok(Object.isFrozen(projected));
    for (const key of ['store', 'database', 'sessions', 'configuration', 'options', 'vfs', 'close']) {
      assert.ok(!(key in projected), 'Unexpected capability ' + key);
    }
  }
  assert.ok(!('resolve' in api.fileSystem!));
  assert.ok(!('resolve' in api.metadataFiles!.vfs));
  assert.equal(await api.library!.countSeasonEpisodes!(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Season')), 9n);
  assert.equal(await api.mediaSegments!.providerEnabled('one', 'name'), true);
  assert.deepEqual(await access.getConfiguration(), { TunerHosts: [tuner] });
  assert.notEqual((await access.getConfiguration())!.TunerHosts![0], tuner);
  access.release(); access.release();
  await assert.rejects(access.getConfiguration(), /released/);
  await Promise.all([batch.state.dispose(), batch.state.dispose()]);
  assert.equal(releases, 2);
  assert.equal(closed, 0);
});

test('provider batches and recursive validation belong to the plugin that opened them', { timeout: 30000 }, async t => {
  const active: PluginLibraryRepositoryCapability[] = [], maintenance: PluginCapabilities[] = [];
  const fixture = await pluginFixture(t, { options: { fixture: {
    ready: (catalog: PluginLibraryRepositoryCapability) => active.push(catalog),
    cleanup: (api: PluginCapabilities) => maintenance.push(api),
  } } });
  const source = await fixturePackage(fixture.root);
  await fs.writeFile(path.join(source, 'index.js'), [
    'export function activate(context) { context.onReady(api => context.options.ready(api.library)); }',
    'export function clearCache(context, api) { context.options.cleanup(api); }',
  ].join('\n'));
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Series');
  const releases: string[] = [], progress: number[] = [];
  const pending = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), interrupted = Promise.withResolvers<void>();
  const batch = (id: string) => ({ total: 1, candidateIds: [id], state: {
    byId: new Map([[id, item]]), async dispose() { releases.push(id); },
  } });
  const library: PluginLibraryRepositoryCapability = {
    async queryProviderItemsBatch({ types }) { return batch(types[0]); },
    async queryProviderSeriesMaintenanceBatch({ enabledLibraryKeys }) {
      pending.resolve();
      await finish.promise;
      return batch(enabledLibraryKeys[0]);
    },
    async countSeasonEpisodes() { return 7n; },
    async validateChildren(target, options) {
      assert.equal(target, item);
      assert.equal('allowRemoveRoot' in options, false);
      assert.equal('collectionType' in options, false);
      options.reportProgress(30);
      assert.ok(options.signal);
      await new Promise<void>(resolve => options.signal!.addEventListener('abort', () => resolve(), { once: true }));
      interrupted.resolve();
      assert.throws(() => options.reportProgress(90), { name: 'AbortError' });
    },
  };
  await fixture.host.connect({ library });
  await fixture.host.install(source);
  const { queryProviderItemsBatch: items, queryProviderSeriesMaintenanceBatch: series, validateChildren, countSeasonEpisodes } = active[0];
  assert.ok(items && series && validateChildren && countSeasonEpisodes);
  const closed = await items({ types: ['Movie'] }), abandoned = await items({ types: ['Episode'] });
  await Promise.all([closed.state.dispose(), closed.state.dispose()]);
  assert.deepEqual(releases, ['Movie']);
  const options = { MetadataRefreshMode: 'Default', ImageRefreshMode: 'ValidationOnly', IsAutomated: true, recursive: true,
    reportProgress(value: number) { progress.push(value); }, allowRemoveRoot: true, collectionType: 'movies' } as const;
  const caller = new AbortController();
  const cancelled = assert.rejects(Promise.resolve(validateChildren(item, { ...options, signal: caller.signal })), { name: 'AbortError' });
  const keys = ['Series'];
  const late = assert.rejects(series({ providerId: 'Example', enabledLibraryKeys: keys }), { name: 'AbortError' });
  await pending.promise;
  keys[0] = 'Changed';
  const replacement = fixture.host.clearCache('fixture');
  try {
    await interrupted.promise;
    assert.equal(caller.signal.aborted, false);
    assert.deepEqual(progress, [30]);
    assert.equal(active.length, 1);
    assert.equal(maintenance.length, 0);
    await assert.rejects(items({ types: ['Movie'] }), { name: 'AbortError' });
    await assert.rejects(countSeasonEpisodes(item), { name: 'AbortError' });
    await assert.rejects(Promise.resolve(validateChildren(item, options)), { name: 'AbortError' });
  } finally { finish.resolve(); }
  await Promise.all([late, cancelled, replacement]);
  await abandoned.state.dispose();
  assert.deepEqual(releases.sort(), ['Episode', 'Movie', 'Series']);
  assert.equal('library' in maintenance[0], false);
  assert.equal(await active[1].countSeasonEpisodes!(item), 7n);
  const last = await active[1].queryProviderItemsBatch!({ types: ['Season'] });
  await fixture.host.uninstall('fixture');
  await last.state.dispose();
  assert.deepEqual(releases, ['Episode', 'Movie', 'Series', 'Season']);
});

test('the global segment scan and the provider schedule serialize access to the analysis cache', async () => {
  type Context = Parameters<typeof activateSegments>[0];
  const ready = Promise.withResolvers<Parameters<Context['onReady']>[0]>();
  const recorded = new Map<string, object>();
  await activateSegments(testDouble<Context>({
    onReady: callback => ready.resolve(callback),
    register: async (kind: string, extension: object) => { recorded.set(kind, extension); },
    stateStore: { keys: async () => [] }, logger: { warn() {} },
  }));
  let active = 0, peak = 0, scans = 0;
  await (await ready.promise)(testDouble<Parameters<Parameters<Context['onReady']>[0]>[0]>({
    mediaSegments: {
      hasPublishedProvider: async () => false,
      countAnalyzableItems: async () => { scans++; peak = Math.max(peak, ++active); return 0; },
      listAnalyzableItems: async () => { active--; return []; },
    },
  }));
  const provider = recorded.get('mediaSegment'), task = recorded.get('task');
  assert.ok(provider && 'extractMissing' in provider && typeof provider.extractMissing === 'function');
  assert.ok(task && 'create' in task && typeof task.create === 'function');
  const worker = task.create({});
  const operation = { signal: new AbortController().signal, reportProgress() {} };
  try {
    await Promise.all([provider.extractMissing(operation), worker.run(operation)]);
    assert.equal(scans, 2);
    assert.equal(peak, 1);
    await assert.rejects(provider.extractMissing({ ...operation, signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(scans, 2);
  } finally { await worker.close(); }
});

test('skip-segments uses stateStore without PG and blocks hyphenless zero SeasonId from cross-series peer lookup', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-skip-seg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stateStore = new FilePluginStateStore(dir);
  await stateStore.set('deadbeef000000000000000000000000', 'stale-sig');

  let peerLookups = 0;
  let fingerprintCalls = 0;
  const episodeId = '11111111-1111-1111-1111-111111111111';
  const items = [{
    Id: episodeId,
    Type: 'MediaBrowser.Controller.Entities.TV.Episode',
    Path: '/media/show/ep1.mkv',
    SeasonId: '00000000000000000000000000000000',
    IndexNumber: 1,
    RunTimeTicks: 1800_0000000n,
    DateModified: '2026-01-01T00:00:00Z',
    IsVirtualItem: false,
  }];
  const mediaSegments = testDouble<Parameters<typeof scanSegments>[0]['mediaSegments']>({
    providerEnabled: async () => true,
    heldTypes: async () => new Set<number>(),
    saveMissing: async () => {},
    hasPublishedProvider: async () => false,
    countAnalyzableItems: async () => items.length,
    listAnalyzableItems: async (_types, options) => options?.afterId ? [] : items,
    listItemChapters: async () => [],
    listSeasonPeerItems: async () => { peerLookups++; return []; },
    existingItemIds: async ids => new Set(ids.filter(id => id.replaceAll('-', '').toLowerCase() === episodeId.replaceAll('-', ''))),
  });
  const mediaAnalysis = {
    readFingerprint: async () => { fingerprintCalls++; return new Uint32Array(0); },
  };
  await scanSegments(
    { stateStore, mediaSegments, mediaAnalysis, onAnalysisError: error => { throw error; } },
    { signal: new AbortController().signal, reportProgress() {} },
  );
  assert.equal(peerLookups, 0, 'Hyphenless zero SeasonId must not query cross-series season peers.');
  assert.equal(fingerprintCalls, 0);
  assert.equal(await stateStore.get('deadbeef000000000000000000000000'), undefined, 'Stale cache key must be pruned.');
  assert.equal(typeof await stateStore.get(episodeId.replaceAll('-', '')), 'string');
});

test('LiveTvSourcesService delegates country discovery and tuner cache deletion to active plugins', async () => {
  let deletedCacheId: string | undefined;
  let activeListings: Array<{ type: string; name: string; getCountries?(): Promise<Buffer> }> = [];
  const config = {
    TunerHosts: [{ Id: '11111111111111111111111111111111', Type: 'custom-tuner', Url: 'http://tuner.test', TunerCount: 1 }],
    ListingProviders: [],
  };
  type SourcesOptions = Required<NonNullable<ConstructorParameters<typeof LiveTvSourcesService>[0]>>;
  const liveTv = testDouble<SourcesOptions['liveTv']>({
    admitRead: () => ({ getConfiguration: async () => structuredClone(config), release() {} }),
    admitMutation: () => ({
      getConfiguration: async () => structuredClone(config),
      saveConfiguration: async (next: unknown) => { Object.assign(config, next); },
      release() {},
    }),
  });
  const plugins = testDouble<SourcesOptions['plugins']>({
    entries: (kind: string) => {
      if (kind === 'listings') return activeListings;
      if (kind === 'tuner') return [{ type: 'custom-tuner', name: 'Custom', deleteHostCache: async (id: string) => { deletedCacheId = id; } }];
      return [];
    },
  });
  const sources = new LiveTvSourcesService({
    liveTv,
    plugins,
    refreshGuide: async () => {},
  });

  assert.equal('fileSystem' in sources, false);
  assert.equal('cachePath' in sources, false);
  await assert.rejects(sources.getCountries('SchedulesDirect'), { status: 503 });
  activeListings = [{ type: 'other', name: 'Another provider', getCountries: async () => Buffer.from('{"CA":[]}') }];
  await assert.rejects(sources.getCountries('SchedulesDirect'), { status: 503 });
  activeListings.push({ type: 'schedulesdirect', name: 'Schedules Direct', getCountries: async () => Buffer.from('{"US":[]}') });
  assert.equal((await sources.getCountries('SchedulesDirect')).toString('utf8'), '{"US":[]}');
  assert.equal((await sources.getCountries('Other')).toString('utf8'), '{"CA":[]}');

  await sources.deleteTunerHost('11111111111111111111111111111111');
  assert.equal(deletedCacheId, '11111111111111111111111111111111');
  await sources.close();
});

test('configuredTunerOrigins and availableLibraryOptions delegate policy to provider declarations', async () => {
  const origins = configuredTunerOrigins(
    { TunerHosts: [{ Id: 'h1', Type: 'custom-iptv', Url: 'http://public.example/list.m3u', TunerCount: 1 }] },
    'h1',
    hostType => hostType === 'custom-iptv' ? ['http://192.168.1.50:8080'] : [],
  );
  assert.deepEqual(origins, ['http://public.example', 'http://192.168.1.50:8080']);

  const options = await availableLibraryOptions({
    metadata: {
      registry: {
        discover: opts => opts?.kind === 'remote'
          ? [{ name: 'CustomProvider', defaultEnabledFor: (type, providerKind) => providerKind === 'metadata' && type === 'Movie' },
            { name: 'MusicBrainz' }]
          : opts?.kind === 'image' ? [{ name: 'Screen Grabber' }, { name: 'Image Extractor' },
            { name: 'CustomImage', imageSource: 'dynamic', defaultEnabledFor: (type, kind) => type === 'Movie' && kind === 'image' }] : [],
      },
    },
  }, { collectionType: 'movies', newLibrary: true });
  assert.deepEqual(options.TypeOptions[0].MetadataFetchers, [{ Name: 'CustomProvider', DefaultEnabled: true },
    { Name: 'MusicBrainz', DefaultEnabled: false }]);
  assert.deepEqual(options.TypeOptions[0].ImageFetchers, [{ Name: 'Screen Grabber', DefaultEnabled: false },
    { Name: 'Image Extractor', DefaultEnabled: false }, { Name: 'CustomImage', DefaultEnabled: true }]);
});

test('subtitle SDK exports contract types and Live TV channel image validator rejects undefined', () => {
  const request: SubtitleSearchRequest = {
    ContentType: 'Movie',
    ProviderIds: {},
    IsPerfectMatch: false,
    IsAutomated: false,
  };
  const result: SubtitleSearchResult = { id: 'sub-1', Format: 'srt' };
  const response: SubtitleResponse = { bytes: Uint8Array.of(65), format: 'srt', language: 'en' };
  const provider: SubtitleExtension = {
    name: 'TestSub',
    supportedMediaTypes: ['Movie'],
    search: async () => [result],
    getSubtitles: async () => response,
  };
  validateSubtitleExtension(provider);
  assert.equal(request.ContentType, 'Movie');
  assert.equal(validateLiveTvChannelImage(null), null);
  assert.throws(() => validateLiveTvChannelImage(undefined), TypeError);
});

test('disabling a storage plugin closes active openRead handles acquired before deactivation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-plugin-handle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'pkg');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@test/handle-close',
    version: '0.1.0',
    type: 'module',
    mediamanager: { id: 'handle-close', name: 'Handle Close', entry: 'index.js' },
  }));
  await fs.writeFile(path.join(pkg, 'index.js'), `
    export async function activate(context) {
      await context.register('storage', {
        type: 'handle-test',
        create: async () => ({
          openRead: async () => ({
            stream: (async function* () {})(),
            close: async () => { context.options.onClosed(); },
          }),
          close: async () => {},
        }),
      });
    }
  `);
  let closed = 0;
  const host = await PluginHost.open({
    directory: path.join(root, 'host'),
    preinstalled: false,
    options: { 'handle-close': { onClosed: () => { closed++; } } },
  });
  t.after(() => host.close());
  await host.install(pkg);
  const storage = host.entries('storage')[0];
  const adapter = await storage.create({}, { signal: t.signal });
  const handle = await (adapter as { openRead(target: string): Promise<{ close(): Promise<void> }> }).openRead('/test.mkv');
  assert.equal(closed, 0);
  await host.setEnabled('handle-close', false);
  assert.equal(closed, 1, 'Disabling a storage plugin must close tracked openRead handles.');
  await handle.close();
  assert.equal(closed, 1, 'Repeated handle.close() must be idempotent.');
});

test('a standard package retains only mapped directory operations and shutdown joins abandoned leases', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-plugin-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'pkg');
  await fs.mkdir(pkg);
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@test/directory-user', version: '1.0.0', type: 'module',
    mediamanager: { id: 'directory-user', name: 'Directory user', entry: 'index.js' },
  }));
  await fs.writeFile(path.join(pkg, 'index.js'), `
    export function activate(context) {
      context.onReady(({ fileSystem }) => context.options.open(fileSystem));
    }
    export function clearCache(context, capabilities) {
      if (capabilities.fileSystem.retainDirectory) throw new Error('Inactive maintenance received a directory lease.');
    }
  `);
  const opened = Promise.withResolvers<PluginFileSystem>();
  const host = await PluginHost.open({ directory: path.join(root, 'host'), preinstalled: false,
    options: { 'directory-user': { open: opened.resolve } } });
  t.after(() => host.close());
  const releases: string[] = [];
  const fileSystem = {
    retainDirectory(path: string) {
      return { fileSystem: { vfs: {}, accessPath: () => path, close() {}, resolve() {} },
        async close() { releases.push(path); } };
    },
  };
  await host.install(pkg);
  await host.connect({ fileSystem });
  const files = await opened.promise;
  const held = files.retainDirectory!('/spool');
  assert.equal(held.fileSystem.accessPath('/spool'), '/spool');
  for (const key of ['vfs', 'close', 'resolve', 'identityMap']) assert.ok(!(key in held.fileSystem));
  const done = files.retainDirectory!('/explicit');
  await Promise.all([done.close(), done.close()]);
  assert.deepEqual(releases, ['/explicit']);
  await host.setEnabled('directory-user', false);
  assert.deepEqual(releases, ['/explicit', '/spool']);
  await held.close();
  assert.deepEqual(releases, ['/explicit', '/spool']);
  assert.throws(() => files.retainDirectory!('/expired'), { name: 'AbortError' });
  await host.clearCache('directory-user');
});

test('PLG-4/CI-08: repeated enable, disable, clearCache, and uninstall release callbacks, entries, and state-store failure leaves prior file intact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-plugin-lifecycle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'pkg');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@test/lifecycle-clean',
    version: '1.0.0',
    type: 'module',
    mediamanager: { id: 'lifecycle-clean', name: 'Lifecycle Clean', entry: 'index.js' },
  }));
  await fs.writeFile(path.join(pkg, 'index.js'), `
    import { writeFile } from 'node:fs/promises';
    import path from 'node:path';
    export async function activate(context) {
      context.options.events.push('activate');
      context.own(() => { context.options.events.push('dispose'); });
      context.onReady(async () => {
        context.options.events.push('ready');
        await writeFile(path.join(context.cachePath, 'marker.txt'), 'cached');
      });
      await context.register('route', { method: 'GET', path: '/LifecycleClean/Ping', handle: () => ({ ok: true }) });
    }
    export async function clearCache(context) {
      context.options.events.push('clearCache');
    }
  `);
  const events: string[] = [];
  const host = await PluginHost.open({
    directory: path.join(root, 'host'),
    preinstalled: false,
    options: { 'lifecycle-clean': { events } },
  });
  t.after(() => host.close());
  await host.install(pkg);
  await host.connect({});
  assert.equal(host.entries('route').length, 1);
  assert.deepEqual(events, ['activate', 'ready']);

  // Repeated disable -> enable -> clearCache cycles must dispose and re-register cleanly without accumulating handlers.
  await host.setEnabled('lifecycle-clean', false);
  assert.equal(host.entries('route').length, 0);
  await host.setEnabled('lifecycle-clean', true);
  assert.equal(host.entries('route').length, 1);
  await host.clearCache('lifecycle-clean');
  assert.equal(host.entries('route').length, 1);
  await host.uninstall('lifecycle-clean');
  assert.equal(host.entries('route').length, 0);
  assert.deepEqual(events, [
    'activate', 'ready',
    'dispose',
    'activate', 'ready',
    'dispose', 'clearCache', 'activate', 'ready',
    'dispose',
  ]);

  // FilePluginStateStore failure paths: non-directory parent fails cleanly and leaves existing state intact on rename error.
  const blocker = path.join(root, 'not-a-dir');
  await fs.writeFile(blocker, 'file');
  const blockedStore = new FilePluginStateStore(blocker);
  await assert.rejects(blockedStore.set('k', 'v'));

  const stateDir = path.join(root, 'state');
  const store = new FilePluginStateStore(stateDir);
  await store.set('stable', 'v1');
  // Place a directory at plugin-state.v1.json so rename fails; verify temp file is removed and store retains v1.
  await fs.rm(path.join(stateDir, 'plugin-state.v1.json'));
  await fs.mkdir(path.join(stateDir, 'plugin-state.v1.json'));
  await assert.rejects(store.set('stable', 'v2'));
  assert.equal(await store.get('stable'), 'v1');
  const leftovers = (await fs.readdir(stateDir)).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'Failed state persistence must clean up temporary staging files.');
});
