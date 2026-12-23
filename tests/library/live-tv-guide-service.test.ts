import { requireFixture } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';

import type { ChannelReadOptions } from '../../src/library/live-tv-guide-service.js';
import type { ResourceRoot, ResourceSnapshot } from '../../src/library/native-resource-graph.js';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, appendFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { LiveTvService } from '../../src/library/live-tv-service.js';
import { LiveTvGuideService } from '../../src/library/live-tv-guide-service.js';
import { LiveTvTunerService } from '../../src/library/live-tv-tuner-service.js';
import { LiveTvSourcesService } from '../../src/library/live-tv-sources-service.js';
import { PluginHost } from '../../src/plugins/host.js';
import { ItemDeletionService } from '../../src/library/item-deletion-service.js';
import { ExternalDataManager } from '../../src/library/external-data.js';
import { LinkedChildReferenceService } from '../../src/library/linked-child-reference-service.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { observeNativeResourceGraph } from '../../src/library/native-resource-graph.js';
import { guideChannelId } from '../../src/library/live-tv-guide-channel.js';
import { guideProgramId } from '../../src/library/live-tv-guide-program.js';
import { idKey, dateTicks } from '../../src/library/records.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { setupChildrenFixture, useIdentityPathReversalControl } from '../metadata/children-fixture.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { executionObservation } from '../../tools/validation/execution-diagnostics.ts';

export const requiredValidationServices = ['postgres'];
const enabled = process.env.MEDIAMANAGER_TEST_POSTGRES;
const channelType = 'MediaBrowser.Controller.LiveTv.LiveTvChannel';
const programType = 'MediaBrowser.Controller.LiveTv.LiveTvProgram';
const channel = (id: string) => ({ Id: id, Name: id, Number: id, ChannelType: 'TV', Tags: [], ImagePath: null, ImageUrl: null });
const program = (id: string, fields: { ImageUrl?: string; IsMovie?: boolean; IsKids?: boolean; Genres?: null } = {}) => ({ Id: id, Name: id, ShowId: null, SeriesId: null,
  StartDate: '2500-01-01T00:00:00.0000000Z', EndDate: '2500-01-01T01:00:00.0000000Z', Audio: null,
  CommunityRating: null, EpisodeTitle: null, IsSeries: false, IsLive: false, IsPremiere: false, IsNews: false, IsSports: false,
  IsKids: false, IsRepeat: false, IsMovie: false, IsHD: null, Genres: [], OfficialRating: null, Overview: null,
  ProductionYear: null, OriginalAirDate: null, EpisodeNumber: null, SeasonNumber: null, ImagePath: null, ImageUrl: null,
  ThumbImageUrl: null, LogoImageUrl: null, BackdropImageUrl: null, ProviderIds: {}, SeriesProviderIds: {}, Etag: 'ordinary', ...fields });

function observeClosePhase<Result>(phase: string, operation: () => Result) {
  if (!path.isAbsolute(process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT ?? '')) return operation();
  let observation: ReturnType<typeof executionObservation>;
  try {
    observation = executionObservation('guide.close-control.' + phase,
      { fixture: 'tests/library/live-tv-guide-service.test.ts' });
    void observation.record('started').catch(() => {});
  } catch { return operation(); }
  let result: ReturnType<typeof operation>;
  try { result = operation(); }
  catch (reason) {
    void observation.record('failed', { resultKind: 'threw' }).catch(() => {}); throw reason;
  }
  // Record actual settlement without yielding before synchronous admission or
  // replacing the original Promise/value/rejection used by the real owner.
  void Promise.resolve(result).then(
    () => observation.record('completed', { resultKind: 'returned' }),
    () => observation.record('failed', { resultKind: 'threw' }),
  ).catch(() => {});
  return result;
}

function observeCloseOwners(fixture: Awaited<ReturnType<typeof setup>>) {
  if (!path.isAbsolute(process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT ?? '')) return;
  const diagnosticRoot = process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT;
  const tokens = new Map();
  const token = (value: unknown) => {
    if (value === null || value === undefined) return null;
    if (!tokens.has(value)) tokens.set(value, tokens.size + 1);
    return tokens.get(value)!;
  };
  const root = (value: ResourceRoot ) => ({ token: token(value.token), entityId: token(value.entityId),
    resourceId: token(value.resourceId), references: value.references });
  const resource = (value: ResourceSnapshot ) => ({ id: token(value.id), entityId: token(value.entityId), state: value.state,
    revision: value.revision, preparedRevision: value.preparedRevision });
  let recorded = 0, tail = mkdir(diagnosticRoot!, { recursive: true }).catch(() => {});
  const graphObservation = observeNativeResourceGraph(fixture.linkedChildren.resourceGraph, value => {
    // This bounded record of actual acquisitions and callback settlement is
    // diagnostic only. No count, identity or stack is an acceptance condition.
    if (recorded === 512) return;
    const initialRecord = { schemaVersion: 1, pid: process.pid, sequence: ++recorded,
      stage: 'guide.resource-graph', at: new Date().toISOString(), event: value.event };
    const record: typeof initialRecord & {
      root?: ReturnType<typeof root>;
      resource?: ReturnType<typeof resource>;
      roots?: unknown;
      rootsCount?: undefined | number;
      resources?: unknown;
      resourcesCount?: undefined | number;
      source?: string;
      limitReached?: boolean;
    } = initialRecord;
    if (value.root) record.root = root(value.root);
    if (value.resource) record.resource = resource(value.resource);
    if (value.roots) { record.roots = value.roots.map(root); record.rootsCount = value.rootsCount; }
    if (value.resources) { record.resources = value.resources.map(resource); record.resourcesCount = value.resourcesCount; }
    if (value.source) record.source = value.source;
    if (recorded === 512) record.limitReached = true;
    const text = JSON.stringify(record) + '\n';
    tail = tail.then(() => appendFile(path.join(diagnosticRoot!, `process-${process.pid}-guide-resource-graph.jsonl`), text)).catch(() => {});
  });
  const observe = (owner: unknown, method: PropertyKey, phase: string, onResult?: (loaded: unknown) => void) => {
    if (!owner) return;
    try {
      const own = Object.getOwnPropertyDescriptor(owner, method);
      let descriptor = own;
      for (let prototype = Object.getPrototypeOf(owner); !descriptor && prototype; prototype = Object.getPrototypeOf(prototype)) {
        descriptor = Object.getOwnPropertyDescriptor(prototype, method);
      }
      // Observation must not invoke an accessor or replace an immutable method.
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.configurable
        || typeof descriptor.value !== 'function') return;
      const original = descriptor.value;
      const value = function (this: unknown, ...args: unknown[]) {
        const result = observeClosePhase(phase, () => Reflect.apply(original, this, args));
        if (onResult) void Promise.resolve(result).then(onResult, () => {}).catch(() => {});
        return result;
      };
      // Inherited methods must stay out of {...owner}: Guide batch options copy
      // enumerable dependencies and have their own close lifecycle.
      Object.defineProperty(owner, method, own ? { ...own, value }
        : { configurable: true, enumerable: false, writable: true, value });
    } catch { /* Optional observation cannot change the original owner path. */ }
  };
  for (const [owner, method, phase] of [
    [fixture.guide, 'close', 'guide'], [fixture.liveTv, 'close', 'configuration'],
    [fixture.host, 'close', 'metadata-host'], [fixture.library.itemCreation, 'close', 'item-creation'],
    [fixture.library, 'close', 'library'], [fixture.linkedChildren, 'flushReleases', 'relations-flush'],
    [fixture.linkedChildren, 'flushOwnedReleases', 'relations-owned-flush'],
    [fixture.linkedChildren.resourceGraph, 'close', 'resource-graph'],
    [fixture.linkedChildren, 'close', 'relations'], [fixture.storage, 'close', 'storage'],
    [fixture.store, 'close', 'domain-store'], [fixture.database, 'close', 'database'],
  ] satisfies [unknown, unknown, unknown][]) observe(owner, method, phase);
  observe(fixture.guide, 'loadContext', 'metadata-context-load',
    (loaded: unknown) => observe(loaded, 'dispose', 'metadata-context-dispose'));
  return graphObservation;
}

async function setup(t: import('node:test').TestContext, poolOptions?: { max: number; connectionTimeoutMillis: number; }) {
  let liveTv: InstanceType<typeof LiveTvService>, guide: InstanceType<typeof LiveTvGuideService>;
  t.after(async () => {
    const failures = [];
    for (const close of [() => guide?.close(), () => liveTv?.close()]) {
      try { await close(); } catch (reason) { failures.push(reason); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Guide fixture resources failed to close.', { cause: failures[0] });
  });
  const fixture = await setupChildrenFixture(t, poolOptions); useIdentityPathReversalControl(fixture);
  await fixture.seed({ target: 'root', items: [{ key: 'root', type: 'AggregateFolder', Id: 'a9800000000000000000000000000001', Name: 'Root', Path: null }] });
  liveTv = new LiveTvService({ configurationDirectoryPath: path.join(fixture.stateRoot, 'config'),
    fileSystem: {
      async stat(filename) {
        const value = await testFileSystem.stat(filename);
        return { isFile: () => value.isFile(), mode: 'mode' in value ? Number(value.mode) : undefined };
      },
      readFile: filename => testFileSystem.readFile(filename),
      mkdir: (directory, options) => testFileSystem.mkdir(directory, options),
      open: (filename, flags) => testFileSystem.open(filename, flags),
    } });
  const calls: Array<{ kind: string; id?: string; options?: unknown; notify?: undefined | boolean; cache?: unknown; start?: unknown; end?: unknown; forceSave?: boolean; count?: string; maxDate?: string | Date }> = [], errors: unknown[] = [], progress: number[] = [], configuration = await liveTv.getConfiguration();
  configuration!.GuideDays = 99;
  const updates = fixture.host.updates, itemCreation = fixture.library.itemCreation;
  const linkedChildReferences = new LinkedChildReferenceService({ ...fixture, itemCreation: requireFixture(itemCreation, "itemCreation"), updates });
  const externalData = new ExternalDataManager({ ...fixture, fileSystem: testFileSystem,
    dataPath: path.join(fixture.stateRoot, 'data'), metadataPath: path.join(fixture.stateRoot, 'metadata') });
  const deletion = new ItemDeletionService(testDouble<NonNullable<ConstructorParameters<typeof ItemDeletionService>[0]>>({ ...fixture, itemCreation, updates, linkedChildReferences, externalData, now: () => fixture.now }));
  const originalDelete = deletion.deleteItem.bind(deletion);
  deletion.deleteItem = async (item, options, parent, notify) => {
    calls.push({ kind: 'delete', id: idKey(item!.Id), options: { ...options }, notify });
    return originalDelete(item, options, parent, notify);
  };
  type GuideChannel = Omit<ReturnType<typeof channel>, 'Tags'> & { Tags: string[] | null };
  let channels: GuideChannel[] = [];
  let getPrograms: (id: string, options: { signal: AbortSignal }) => Promise<ReturnType<typeof program>[]> = async id => [program(id + '-program')];
  const provider = { name: 'Emby', async getChannels(options: { enableCache: unknown; signal: AbortSignal }) {
    calls.push({ kind: 'channels', cache: options.enableCache }); options.signal.throwIfAborted(); return structuredClone(channels);
  }, async getPrograms(id: string, start: string, end: string, options: { signal: AbortSignal }) {
    calls.push({ kind: 'programs', id, start, end }); options.signal.throwIfAborted(); return getPrograms(id, options);
  } };
  guide = new LiveTvGuideService(testDouble<NonNullable<ConstructorParameters<typeof LiveTvGuideService>[0]>>({ ...fixture, liveTv, itemCreation, itemDeletion: deletion, updates,
    services: () => [provider], recordingFolders: { async reconcile() { calls.push({ kind: 'folders' }); } },
    sources: { async scanForTunerDeviceChanges({ signal }) { signal.throwIfAborted(); calls.push({ kind: 'scan' }); } },
    metadataScanner: { async refreshLiveItem(item, options) {
      calls.push({ kind: 'metadata', id: idKey(item.Id), forceSave: options.ForceSave });
      return fixture.host.refreshLiveItem(item, options);
    } },
    images: { async preCache(view, maxDate) { calls.push({ kind: 'precache', count: String(await view.count()), maxDate }); } },
    metadataAssets: new MetadataImageAssets({ ...fixture, fileSystem: testFileSystem }),
    now: () => new Date('2500-01-01T12:00:00Z'), onError: error => errors.push(error) }));
  return { ...fixture, liveTv, guide, calls, errors, progress, configuration,
    setChannels: (value: typeof channels) => { channels = value; }, setPrograms: (value: typeof getPrograms) => { getPrograms = value; },
    refresh: (signal?: AbortSignal) => guide.refresh({ signal, reportProgress: value => progress.push(value) }) };
}

async function stale(fixture: Awaited<ReturnType<typeof setup>>, externalId = 'stale') {
  const parent = await fixture.library.getInternalLiveTvFolder(), item = newNativeItemEntity(channelType);
  Object.assign(item, { Id: guideChannelId('Emby', externalId), Name: externalId, ParentId: parent.Id, ExternalId: externalId, ServiceName: 'Emby' });
  await fixture.library.itemCreation!.createItems([item], parent, { creationIntent: 'library-save' });
  return item;
}

async function assertReleased(fixture: Awaited<ReturnType<typeof setup>>) {
  const result = await fixture.database.client.query(`SELECT (SELECT count(*) FROM ${q(fixture.linkedChildren.schemaName)}.item_states) AS states,
    (SELECT count(*) FROM ${q(fixture.linkedChildren.schemaName)}.item_cohorts) AS views`);
  assert.equal(BigInt((result.rows[0].states as Parameters<typeof BigInt>[0])), 0n); assert.equal(BigInt((result.rows[0].views as Parameters<typeof BigInt>[0])), 0n);
  await fixture.database.withConnection(async (session) => {
    const rows = (await session.client.query("SELECT relname FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname LIKE 'mm_guide_%'")).rows;
    assert.deepEqual(rows, []);
  });
}

test('guide persists the Schedules Direct artwork address without its session token', { skip: !enabled }, async t => {
  const fixture = await setup(t);
  fixture.setChannels([channel('one')]);
  const artwork = 'https://json.schedulesdirect.org/20141201/image/fixture.png';
  fixture.setPrograms(async () => [program('artwork', { ImageUrl: artwork + '?token=sample-session' })]);
  await fixture.refresh();
  assert.deepEqual(fixture.errors, []);
  const images = await fixture.database.rows('BaseItemImageInfos', { where: { ItemId: guideProgramId('artwork') } });
  assert.deepEqual(images.map(image => image.Path), [artwork]);
  await assertReleased(fixture);
});

test('only the current listings activation can skip a matching content hash in a guide refresh',
  { skip: !enabled, timeout: 90000 }, async t => {
    const fixture = await setup(t);
    const directory = path.join(fixture.stateRoot, 'guide-package');
    let prefix: string | undefined = 'station-v2:';
    const initial = program('bulletin');
    let current = { ...initial, Name: 'Morning bulletin', Etag: 'station-v2:a7' };
    const plugins = await PluginHost.open({ directory: path.join(fixture.stateRoot, 'plugins'), preinstalled: false,
      options: { station: { prefix: () => prefix, read: () => Object.freeze([Object.freeze(current)]) } } });
    const sources = new LiveTvSourcesService({ liveTv: fixture.liveTv, plugins, refreshGuide() { throw Error('Unexpected refresh'); } });
    t.after(async () => { try { await sources.close(); } finally { await plugins.close(); } });
    await mkdir(directory);
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@test/station', version: '1.0.0', type: 'module',
      mediamanager: { id: 'station', name: 'Station listings', entry: 'index.js' } }));
    await writeFile(path.join(directory, 'index.js'), `
      export async function activate(context) {
        await context.register('listings', {
          type:'station', name:'Station listings', programEtagPrefix: context.options.prefix(),
          validate(){}, getLineups(){return [];}, getChannels(){return [{ Id:'one' }];},
          getPrograms(){return context.options.read();}
        });
      }`);
    await plugins.install(directory);
    fixture.configuration!.ListingProviders = [{ Type: 'station', Id: 'account', EnableAllTuners: true, ChannelMappings: [] }];
    fixture.setChannels([channel('one')]);
    const guide = fixture.guide as WritableTestDouble<typeof fixture.guide>;
    const [service] = guide.services();
    guide.sources = sources;
    guide.services = () => [{ ...service, getPrograms(id, start, end, options) {
      return sources.getPrograms({ Id: id }, start, end, options);
    } }];
    const read = async () => {
      await fixture.refresh();
      assert.deepEqual(fixture.errors, []);
      const rows = await fixture.database.rows('BaseItems', { where: { Type: programType } });
      assert.equal(rows.length, 1);
      assert.equal(idKey(rows[0].Id), guideProgramId('bulletin_one'));
      assert.equal(current.Id, 'bulletin');
      assert.deepEqual(current.ProviderIds, {});
      return rows[0].Name;
    };
    assert.equal(await read(), 'Morning bulletin');
    const prior = await sources.getPrograms({ Id: 'one' }, current.StartDate, current.EndDate);
    assert.equal(sources.programEtagPrefix(prior), prefix);
    assert.equal(sources.programEtagPrefix([...prior]), undefined);
    current = { ...current, Name: 'Should be skipped', Etag: 'station-v2:A7' };
    assert.equal(await read(), 'Morning bulletin');
    current = { ...current, Name: 'Revised bulletin', Etag: 'station-v2:b8' };
    assert.equal(await read(), 'Revised bulletin');
    prefix = undefined;
    await plugins.setEnabled('station', false);
    await plugins.setEnabled('station', true);
    assert.equal(sources.programEtagPrefix(prior), undefined);
    current = { ...current, Name: 'Ordinary update' };
    assert.equal(await read(), 'Ordinary update');
    current = { ...current, Name: 'Unrelated feed', Etag: 'xmltv-sha256-v1:abc' };
    assert.equal(await read(), 'Unrelated feed');
    current = { ...current, Name: 'Unrelated update' };
    assert.equal(await read(), 'Unrelated update');
    await assertReleased(fixture);
  });

test('guide refresh materializes all channels before programs and uses real saves, channel refresh and retained deletion', { skip: !enabled, timeout: 180000 }, async t => {
  const fixture = await setup(t), removed = await stale(fixture);
  fixture.setChannels([channel('one'), channel('two')]);
  fixture.setPrograms(async (id: string) => {
    const saved = await fixture.database.rows('BaseItems', { where: { Type: channelType } });
    assert.ok(saved.some(row => idKey(row.Id) === guideChannelId('Emby', 'one')));
    assert.ok(saved.some(row => idKey(row.Id) === guideChannelId('Emby', 'two')));
    return [program(id + '-program', { IsMovie: id === 'one', IsKids: id === 'two' })];
  });
  await fixture.refresh(); assert.deepEqual(fixture.errors, []);
  assert.deepEqual(fixture.calls.slice(0, 3).map(value => value.kind), ['folders', 'scan', 'channels']);
  const programs = fixture.calls.filter(value => value.kind === 'programs'); assert.deepEqual(programs.map(value => value.id), ['one', 'two']);
  assert.ok(programs.every(value => dateTicks(value.end) - dateTicks(value.start) === 14n * 864000000000n));
  assert.deepEqual(fixture.calls.filter(value => value.kind === 'precache').map(value => value.count), ['1', '1']);
  assert.ok(fixture.calls.filter(value => value.kind === 'metadata').every(value => value.forceSave));
  const rows = await fixture.database.rows('BaseItems');
  assert.equal(rows.some(row => idKey(row.Id) === idKey(removed.Id)), false);
  assert.equal(rows.filter(row => row.Type === channelType).length, 2); assert.equal(rows.filter(row => row.Type === programType).length, 2);
  assert.ok((await fixture.library.itemCreation!.getItemById(guideChannelId('Emby', 'two')))!.Tags.includes('Kids'));
  assert.deepEqual(fixture.calls.find(value => value.kind === 'delete')!.options, { DeleteFileLocation: false, DeleteFromExternalProvider: false });
  assert.equal(fixture.calls.find(value => value.kind === 'delete')!.notify, false); assert.equal(fixture.progress.at(-1), 100);
  assert.equal(rows.some(row => row.Type === 'MediaBrowser.Controller.Entities.UserView'), true);
  fixture.calls.length = 0; fixture.setChannels([channel('one'), channel('two')].map(value => ({ ...value, Tags: null })));
  fixture.setPrograms(async (id: unknown) => [program(id + '-program')]);
  await fixture.refresh(); assert.deepEqual(fixture.errors, []);
  assert.ok((await fixture.library.itemCreation!.getItemById(guideChannelId('Emby', 'two')))!.Tags.includes('Kids'), 'A non-kids update does not remove the retained Kids tag.');
  await assertReleased(fixture);
});

test('a failed channel program batch keeps old global rows and never saves an earlier new program prefix', { skip: !enabled, timeout: 120000 }, async t => {
  const fixture = await setup(t), retained = await stale(fixture);
  fixture.setChannels([channel('broken'), channel('good')]);
  fixture.setPrograms(async (id: unknown) => id === 'broken' ? [program('must-not-save'), program('invalid', { Genres: null })] : [program('good-program')]);
  await fixture.refresh();
  assert.deepEqual(fixture.calls.filter(value => value.kind === 'programs').map(value => value.id), ['broken', 'good']);
  const rows = await fixture.database.rows('BaseItems');
  assert.ok(rows.some(row => idKey(row.Id) === idKey(retained.Id)));
  assert.equal(rows.some(row => idKey(row.Id) === guideProgramId('must-not-save')), false);
  assert.ok(rows.some(row => idKey(row.Id) === guideProgramId('good-program')));
  assert.deepEqual(fixture.calls.filter(value => value.kind === 'delete'), []); assert.equal(fixture.progress.at(-1), 100);
  await assertReleased(fixture);
});

test('an empty service removes stale channels and repeated empty SQL selections remain valid', { skip: !enabled, timeout: 120000 }, async t => {
  const fixture = await setup(t), removed = await stale(fixture);
  await fixture.refresh(); await fixture.refresh(); assert.deepEqual(fixture.errors, []);
  assert.equal((await fixture.database.rows('BaseItems')).some(row => idKey(row.Id) === idKey(removed.Id)), false);
  assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Type: channelType } }), []);
  assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Type: programType } }), []);
  assert.equal(fixture.progress.at(-1), 100); await assertReleased(fixture);
});

test('a single ordinary PG connection remains available while guide providers wait', { skip: !enabled, timeout: 30000 }, async t => {
  const fixture = await setup(t, { max: 1, connectionTimeoutMillis: 1000 });
  const retained = await stale(fixture);
  fixture.setChannels([channel('held')]);
  const [provider] = fixture.guide.services();
  const listing = Promise.withResolvers<void>(), programs = Promise.withResolvers<void>();
  const releaseListing = Promise.withResolvers<void>(), releasePrograms = Promise.withResolvers<void>();
  const controller = new AbortController();
  const foreground = () => fixture.store.run(async session => (await session.client.query('SELECT 1 AS ok')).rows[0].ok);
  let namespace: Awaited<Promise<unknown>>;
  (fixture.guide as WritableTestDouble<NonNullable<typeof fixture.guide>>).services = () => [{ ...provider, async getChannelListing(options: ChannelReadOptions ) {
    namespace = await fixture.store.run(async session =>
      (await session.client.query('SELECT pg_my_temp_schema() AS oid')).rows[0].oid);
    listing.resolve();
    await releaseListing.promise;
    return { channels: await provider.getChannels(options), complete: true };
  } }];
  fixture.setPrograms(async () => {
    programs.resolve();
    await releasePrograms.promise;
    return [program('late')];
  });

  assert.equal(await foreground(), 1);
  const refresh = fixture.refresh(controller.signal);
  const beforeFinished = (gate: PromiseWithResolvers<void>) => Promise.race([gate.promise, refresh.then(() => {
    throw new Error('Guide finished before reaching the controlled provider.');
  })]);
  try {
    await beforeFinished(listing);
    assert.ok((namespace as number) > 0);
    assert.equal(await foreground(), 1);
    releaseListing.resolve();
    await beforeFinished(programs);
    assert.equal(await foreground(), 1);
    controller.abort();
    releasePrograms.resolve();
    await assert.rejects(refresh, { name: 'AbortError' });
    assert.equal(await foreground(), 1);
    assert.notEqual(await fixture.library.itemCreation!.getItemById(retained.Id), null);
    assert.deepEqual(await fixture.database.rows('BaseItems', { where: { Type: programType } }), []);
    const leftover = await fixture.database.client.query(`SELECT relname FROM pg_class
      WHERE relnamespace=$1 AND relname LIKE 'mm_guide_%'`, [namespace]);
    assert.deepEqual(leftover.rows, []);
    await assertReleased(fixture);
  } finally {
    controller.abort(); releaseListing.resolve(); releasePrograms.resolve();
    await Promise.allSettled([refresh]);
  }
});

test('official M3U outages and unavailable tuner plugins preserve persisted guide rows until a complete listing', {
  skip: !enabled, timeout: 120000,
}, async t => {
  const fixture = await setup(t);
  const responses = new Map<string, string>();
  const server = createServer((request, response) => {
    const value = responses.get(request.url!);
    response.writeHead(value === undefined ? 503 : 200, {
      'Content-Type': value?.startsWith('<') ? 'text/html' : 'application/vnd.apple.mpegurl'
    }).end(value);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<Error | undefined>(resolve => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + listeningPort(server);
  const playlist = (name: string) => `#EXTM3U\n#EXTINF:-1,${name}\n${baseUrl}/${name}.ts\n`;
  let hosts = ['first'];
  const plugins = await PluginHost.open({ directory: path.join(fixture.stateRoot, 'm3u-plugins'), preinstalled: false,
    cachePath: path.join(fixture.stateRoot, 'm3u-cache'), onError: error => fixture.errors.push(error) });
  const getConfiguration = async () => ({ TunerHosts: hosts.map(name => ({ Id: name, Type: 'M3U', Url: baseUrl + '/' + name })) });
  const liveTv = { getConfiguration, admitRead: () => ({ getConfiguration, release() {} }) };
  const tuners = new LiveTvTunerService(testDouble<NonNullable<ConstructorParameters<typeof LiveTvTunerService>[0]>>({ plugins, liveTv: testDouble<import('../../src/core/live-tv-configuration-store.js').LiveTvConfigurationStore>(liveTv), sources: { async addProviderMetadata() {},
    getPrograms: async (channel: undefined | null | import('../../src/plugins/tuner-provider-types.js').LiveTvTunerChannel) => [program(channel!.Id + '-program')] }, onError: error => fixture.errors.push(error) }));
  t.after(async () => { try { await tuners.close(); } finally { await plugins.close(); } });
  await plugins.install(path.resolve('plugins/m3u'));
  await plugins.connect({ fileSystem: testFileSystem, liveTv });
  (fixture.guide as WritableTestDouble<NonNullable<typeof fixture.guide>>).services = () => [tuners];
  const items = (type: string) => fixture.database.rows('BaseItems', { where: { Type: type } });
  const ids = async (type: string) => (await items(type)).map(row => idKey(row.Id)).sort();

  responses.set('/first', playlist('retained'));
  await fixture.refresh();
  const before = await Promise.all([ids(channelType), ids(programType)]);
  assert.deepEqual(before.map(values => values.length), [1, 1]);
  responses.delete('/first');
  await fixture.refresh();
  assert.deepEqual(await Promise.all([ids(channelType), ids(programType)]), before);

  responses.set('/first', '<html><body>Scheduled maintenance</body></html>');
  await fixture.refresh();
  assert.deepEqual(await Promise.all([ids(channelType), ids(programType)]), before);
  assert.ok(fixture.errors.some(error => /valid channel playlist/u.test((failureProperty(error, 'message') as string))));

  hosts = ['first', 'second'];
  responses.set('/second', playlist('added'));
  await fixture.refresh();
  const partial = await Promise.all([ids(channelType), ids(programType)]);
  assert.deepEqual(partial.map(values => values.length), [2, 2]);
  assert.ok(partial.every((values, index) => values.includes(before[index][0])));
  assert.deepEqual(fixture.calls.filter(value => value.kind === 'delete'), []);

  // The official plugin fails its real connect check and leaves enumeration.
  await plugins.connect({ fileSystem: {}, liveTv });
  assert.equal(plugins.list().find(plugin => plugin.id === 'm3u')!.status, 'failed');
  assert.deepEqual(await tuners.getChannelListing(), { channels: [], complete: false });
  await fixture.refresh();
  assert.deepEqual(await Promise.all([ids(channelType), ids(programType)]), partial);
  assert.deepEqual(fixture.calls.filter(value => value.kind === 'delete'), []);

  await plugins.connect({ fileSystem: testFileSystem, liveTv });
  await plugins.setEnabled('m3u', true);
  for (const name of hosts) responses.set('/' + name, '#EXTM3U\n');
  await fixture.refresh();
  assert.deepEqual(await Promise.all([ids(channelType), ids(programType)]), [[], []]);

  responses.set('/first', playlist('restored'));
  await fixture.refresh();
  assert.deepEqual((await Promise.all([ids(channelType), ids(programType)])).map(values => values.length), [1, 1]);
  await plugins.setEnabled('m3u', false);
  hosts = [];
  await fixture.refresh();
  assert.deepEqual(await Promise.all([ids(channelType), ids(programType)]), [[], []]);
  assert.ok(fixture.errors.some(error => /HTTP 503/u.test((failureProperty(error, 'message') as string))));
  await assertReleased(fixture);
});

test('already canceled refresh preserves recording-folder coordination before the tuner scan cancellation', { skip: !enabled, timeout: 30000 }, async t => {
  const fixture = await setup(t), caller = new AbortController(); caller.abort();
  await assert.rejects(fixture.refresh(caller.signal), { name: 'AbortError' });
  assert.deepEqual(fixture.calls.map(value => value.kind), ['folders']); await assertReleased(fixture);
});

test('guide close aborts and drains late service work and releases its configuration admission before disposal', { skip: !enabled, timeout: 30000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const releaseCanceledTest = () => observeClosePhase('test-cancel-release', () => release.resolve());
  t.signal.addEventListener('abort', releaseCanceledTest, { once: true });
  let fixture: Awaited<ReturnType<typeof setup>>, signal: AbortSignal | undefined, pending: ReturnType<typeof fixture.refresh> | undefined, failed = false, failure: unknown;
  try {
    fixture = await observeClosePhase('setup', () => setup(t));
    const graphObservation = observeCloseOwners(fixture);
    t.after(() => graphObservation?.release());
    fixture.setChannels([channel('held')]);
    fixture.setPrograms(async (_id, options) => {
      signal = options.signal; entered.resolve();
      await observeClosePhase('held-service-release', () => release.promise); return [program('late')];
    });
    const refresh = observeClosePhase('refresh', () => fixture.refresh());
    pending = refresh;
    const settled = Promise.allSettled([refresh]);
    await observeClosePhase('service-entry', () => Promise.race([entered.promise,
      refresh.then(() => { throw new Error('Refresh completed before the controlled service boundary.'); })]));
    let drained = false; const closing = fixture.guide.close().then(() => { drained = true; });
    assert.equal(signal!.aborted, true); await assert.rejects(fixture.refresh(), { status: 503 });
    await new Promise<void>(resolve => setImmediate(resolve)); assert.equal(drained, false);
    const configurationClosing = fixture.liveTv.close(); release.resolve();
    const [result] = await observeClosePhase('refresh-settled', () => settled); assert.equal(result.status, 'rejected'); assert.equal(result.reason.name, 'AbortError');
    await closing; await configurationClosing; assert.equal(drained, true);
    assert.deepEqual(await observeClosePhase('program-rows', () => fixture.database.rows('BaseItems', { where: { Type: programType } })), []);
    await observeClosePhase('released-resources', () => assertReleased(fixture));
  } catch (reason) { failed = true; failure = reason; }
  finally {
    release.resolve();
    const errors = [];
    for (const close of [() => observeClosePhase('finally-refresh', () => Promise.allSettled([pending])), () => fixture?.guide.close()]) {
      try { await close(); } catch (reason) { errors.push(reason); }
    }
    t.signal.removeEventListener('abort', releaseCanceledTest);
    if (failed && errors.length) throw new AggregateError([failure, ...errors], 'Guide close control and cleanup failed.', { cause: failure });
    if (failed) throw failure;
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Guide close control cleanup failed.', { cause: errors[0] });
  }
});
