import { testDouble } from '../helpers/test-double.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { MetadataLookup, RefreshProvider } from '../../src/metadata/refresh-host.js';
import type { MetadataExtension } from '../../src/metadata/registry.js';
import type { EpisodeNamingContext, NumberedEpisode } from '../../src/metadata/episode-naming.js';
import type { BeforeRefreshContext, BeforeRefreshItem } from '../../src/metadata/before-refresh.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { observeComparison } from '../comparison-observations.ts';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolveEpisodePath, fillMissingEpisodeNumbersFromPath } from '../../src/metadata/episode-naming.js';
import { beforeMetadataRefresh } from '../../src/metadata/before-refresh.js';
import { beforeEpisodeMetadataRefresh } from '../../src/metadata/episode-before-refresh.js';
import { attachMetadataSortCache } from '../../src/metadata/sort-cache.js';
import { ProbeService } from '../../src/library/probe-service.js';
import { decorateFixtureContext, setupChildrenFixture } from './children-fixture.ts';
import { dateTicks } from '../../src/library/records.js';
import { persistMetadata } from '../../src/metadata/persistence.js';

const root = new URL('./fixtures/episode-before-refresh/', import.meta.url);
const input: typeof import('./fixtures/episode-before-refresh/input.json') = JSON.parse(await readFile(new URL('input.json', root), 'utf8'));
const native: typeof import('./fixtures/episode-before-refresh/native.json') = JSON.parse(await readFile(new URL('native.json', root), 'utf8'));
const expectedFor = (scenario: { name: string }) => native.results.find(entry => entry.name === scenario.name);
const fields = ['Name', 'SeriesName', 'IndexNumber', 'IndexNumberEnd', 'ParentIndexNumber', 'PremiereDate', 'ProductionYear', 'SortName'];
type Scenario = typeof input[number];
type SceneDefinition = NonNullable<Scenario['items']>[number];
type HookItem = BeforeRefreshItem & NumberedEpisode;
type HookContext = BeforeRefreshContext & EpisodeNamingContext<HookItem> & { libraryOptions: { EnableEmbeddedEpisodeInfos?: boolean } };
const nullableDate = (value: unknown) => value == null ? null : dateTicks(value);
const capture = <Item>(item: Item) => Object.fromEntries(fields.map(field => {
  const value = fixtureValue(item, field);
  return [field, field === 'PremiereDate' ? nullableDate(value) : value ?? null] as const;
}));
const definition = (entry: SceneDefinition) => ({
  ...structuredClone(entry), Type: entry.type, IsFileProtocol: Boolean(entry.Path) && !/^https?:/u.test(entry.Path ?? '')
});
const unusedProbeOperation = (): never => { throw new Error('Episode fixture unexpectedly accessed a different probe operation.'); };

test('episode comparison rejects changed numbering and range projections', () => {
  const scenario = input.find(entry => entry.name.startsWith('resolve 7:') && entry.absolute == null);
  const result = resolveEpisodePath(scenario!.path, scenario), expected = expectedFor(scenario!)!.result;
  assert.deepEqual(result, expected);
  for (const field of (['EpisodeNumber', 'EndingEpisodeNumber', 'SeasonNumber'] as const)) assert.throws(() => {
    assert.deepEqual(result, { ...expected, [field]: expected![field]! + 1 });
  }, assert.AssertionError);
  assert.notDeepEqual(capture({ PremiereDate: null }), capture({ PremiereDate: '0001-01-01T00:00:00Z' }));
});

test('episode recording binds the real parser, native patterns and hook source', async t => {
  const provenance: typeof import('./fixtures/episode-before-refresh/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', root), 'utf8'));
  for (const [key, filename] of Object.entries({ input: 'input.json', native: 'native.json', oracle: 'Program.cs', project: 'Oracle.csproj' })) {
    assert.equal(createHash('sha256').update(await readFile(new URL(filename, root))).digest('hex'), fixtureValue(provenance, "files", key, "sha256"));
  }
  const patterns = await readFile(new URL('../../src/metadata/episode-patterns.json', import.meta.url));
  assert.equal(createHash('sha256').update(patterns).digest('hex'), provenance.files.patterns.sha256);
  const zones = await readFile(new URL('../../src/metadata/calendar-timezones.json', import.meta.url));
  assert.equal(createHash('sha256').update(zones).digest('hex'), provenance.files.calendarTimeZones.sha256);
  const fixed = (JSON.parse(zones.toString('utf8')) as typeof import('../../src/metadata/calendar-timezones.json')).timeZones;
  assert.ok(fixed.some((zone) => zone.ianaId === native.timezone.ianaId && zone.offsetMinutes === native.timezone.offsetMinutes));
  t.diagnostic(JSON.stringify({ nativeTimeZone: native.timezone,
    currentTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  assert.equal(createHash('sha256').update(await readFile(new URL('../Directory.Build.props', import.meta.url))).digest('hex'), provenance.files.buildProperties.sha256);
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(native.results.length, input.length); assert.equal(input.length, 490);
  assert.equal(new Set(native.results.map(entry => entry.name)).size, input.length);
  assert.deepEqual(native.results.filter(entry => entry.exception).map(entry => entry.name), [
    'missing generic parent throws in fill',
    'refresh cancellation after first save',
    'refresh cancellation leaves existing record'
  ]);
  assert.ok(native.results.filter(entry => entry.name.startsWith('embedded Library')).every(entry => entry.result!.probeCalls === 1));
});

for (const scenario of input.filter(entry => entry.mode === 'resolve')) test(`native episode parser: ${scenario.name}`, t => {
  const expected = expectedFor(scenario);
  if (expected!.exception) return assert.throws(() => resolveEpisodePath(scenario.path, scenario), error => {
    observeComparison(t, scenario.name + ' path failure', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }, expected!.exception);
    return true;
  });
  assert.deepEqual(resolveEpisodePath(scenario.path, scenario), expected!.result);
});

async function hook(item: HookItem, loaded: HookContext, scenario: Scenario, counters: { probeCalls: number }) {
  const errors: Array<{ name: unknown; message: unknown; nativeException: unknown }> = [] as { name: unknown; message: unknown; nativeException: unknown; }[], requests: Array<{ MediaType: string; ExtractChapters: boolean; Path: unknown; canBeCanceled: boolean }> = [] as Array<{ MediaType: string; ExtractChapters: false; Path: string | null | undefined; canBeCanceled: false; }>;
  const changed = beforeMetadataRefresh(item, loaded);
  const update = await beforeEpisodeMetadataRefresh(item, loaded, {
    replaceAllMetadata: scenario.replace,
    logger: { error: error => {
      errors.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), nativeException: failureProperty(error, 'nativeException') });
    } },
    probe: { readMediaInfo: async () => {
      counters.probeCalls++;
      requests.push({ MediaType: 'Video', ExtractChapters: false, Path: item.Path, canBeCanceled: false });
      if (observationVariants(scenario).probeFailure) throw new Error('Injected embedded information failure');
      return structuredClone(observationVariants(scenario).mediaInfo ?? {});
    } }
  });
  return { changed: changed || update, errors, requests };
}

for (const scenario of input.filter(entry => ['hook', 'fill'].includes(entry.mode))) test(`native episode ${scenario.mode}: ${scenario.name}`, async t => {
  const items = requireFixture(scenario.items, scenario.name).map(definition);
  const item = attachMetadataSortCache(requireFixture(items.find(entry => entry.Id === scenario.target), scenario.name));
  const parent = items.find(entry => entry.Id === item.parent), series = items.find(entry => entry.type === 'Series'), season = parent?.type === 'Season' ? parent : undefined;
  const loaded = { parent, series, season, libraryOptions: { EnableEmbeddedEpisodeInfos: scenario.embedded } };
  const expected = expectedFor(scenario); void fixtureValue(item, 'SortName');
  if (expected!.exception) {
    const before = capture(item);
    assert.throws(() => fillMissingEpisodeNumbersFromPath(item, loaded, scenario.replace!), error => {
      observeComparison(t, scenario.name + ' fill error', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') }, expected!.exception);
      return true;
    });
    assert.deepEqual(capture(item), before);
    return;
  }
  const counters = { probeCalls: 0 };
  const result = scenario.mode === 'fill' ? { changed: fillMissingEpisodeNumbersFromPath(item, loaded, scenario.replace!), errors: [], requests: [] }
    : await hook(item, loaded, scenario, counters);
  assert.deepEqual(capture(item), capture(expected!.result!.item!));
  assert.equal(result.changed, expected!.result!.changed);
  observeComparison(t, scenario.name + ' logged errors', result.errors, expected!.result!.errors);
  assert.deepEqual(result.requests, expected!.result!.requests);
  assert.equal(counters.probeCalls, expected!.result!.probeCalls);
});

for (const dialect of ['postgres']) {
  const options = {};
  test(`${dialect}: episode hooks persist native numbered and date projections`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    for (const scenario of input.filter(entry => ['hook', 'fill'].includes(entry.mode) && !expectedFor(entry)!.exception
      && !entry.name.includes('Channel') && !entry.name.includes('remote protocol'))) await t.test(scenario.name, async () => {
      const items = scenario.items!.map(entry => ({ ...entry, key: entry.Id,
        ...entry.parent ? { parent: entry.parent } : {}, ...entry.Id === scenario.target ? { MediaType: 'Video' } : {} }));
      const Id = await fixture.seed({ target: scenario.target, items }), loaded = await fixture.loadContext(Id!);
      loaded.libraryOptions.EnableEmbeddedEpisodeInfos = scenario.embedded;
      const expected = expectedFor(scenario)!.result, counters = { probeCalls: 0 };
      void loaded.item.SortName;
      const changed = scenario.mode === 'fill' ? fillMissingEpisodeNumbersFromPath(loaded.item, loaded, scenario.replace)
        : (await hook(loaded.item, loaded, scenario, counters)).changed;
      assert.equal(changed, expected!.changed); assert.deepEqual(capture(loaded.item), capture(expected!.item!));
      await fixture.host.updates.update(loaded, { Item: loaded.item }, 2);
      const saved = await fixture.loadContext(Id!);
      assert.deepEqual(capture({ ...saved.item, SortName: saved.snapshot!.SortName }), capture(expected!.item!));
      assert.equal(nullableDate(saved.snapshot!.PremiereDate), nullableDate(expected!.mappedDates!.PremiereDate));
    });
  });

  test(`${dialect}: native mapper preserves nullable minimum and exact nonminimum dates`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    for (const scenario of input.filter(entry => entry.mode === 'map')) await t.test(scenario.name, async () => {
      const Id = await fixture.seed({ target: scenario.target, items: scenario.items!.map(entry => ({ ...entry, key: entry.Id })) });
      const loaded = await fixture.loadContext(Id!);
      await persistMetadata(fixture.store, loaded, { Item: loaded.item });
      const row = (await fixture.database.rows('BaseItems', { where: { Id } }))[0], expected = expectedFor(scenario);
      assert.equal(expected!.exception, null);
      for (const [field, value] of Object.entries((expected!.result as Record<string, unknown>))) assert.equal(nullableDate(row[(field as keyof typeof row)]), nullableDate((value as string)), field);
    });
  });

  test(`${dialect}: actual native EpisodeMetadataService gates, saves and cancellation match`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    let active: Awaited<ReturnType<typeof fixture.loadContext>>['item'], currentScenario: { embedded?: boolean; mediaInfo?: { ParentIndexNumber: number; IndexNumber: number; ShowName: string; } | { ParentIndexNumber: null; IndexNumber: null; ShowName: string; } }, probeCalls: number;
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).loadContext = decorateFixtureContext(fixture.loadContext, loaded => {
      active = loaded.item;
      loaded.libraryOptions.EnableEmbeddedEpisodeInfos = currentScenario.embedded;
    });
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).probe = { supportsMetadata: () => false, hasChanged: unusedProbeOperation, refreshMetadata: unusedProbeOperation, readMediaInfo: async () => { probeCalls++; return structuredClone(requireFixture(currentScenario.mediaInfo, 'embedded episode info')); } };
    for (const scenario of input.filter(entry => entry.mode === 'refresh')) await t.test(scenario.name, async () => {
      currentScenario = scenario; probeCalls = 0;
      const Id = await fixture.seed({ target: scenario.target, items: scenario.items!.map(entry => ({ ...entry, key: entry.Id,
        ...entry.Id === scenario.target ? { MediaType: 'Video' } : {} })) });
      const original = (await fixture.database.rows('BaseItems', { where: { Id } }))[0];
      const calls: Array<{ item: { [k: string]: {} | null; }; updateReason: unknown }> = [] as Array<{ item: { [k: string]: string | bigint | null; }; updateReason: unknown; }>, lookups: Array<{ IndexNumber: unknown; IndexNumberEnd: unknown; ParentIndexNumber: unknown; PremiereDate: null | bigint; Year: unknown }> = []; let reattachments = 0;
      const report = ({ Item, UpdateReason }: { Item?: unknown; UpdateReason?: unknown }) => calls.push({ item: capture(Item), updateReason: UpdateReason });
      const reattach = () => reattachments++;
      fixture.host.updates.on('ItemUpdated', report); fixture.host.updates.on('UserDataReattached', reattach);
      const plugin = fixture.registry.register<MetadataExtension<RefreshProvider>>({ id: scenario.name, name: scenario.name, providers: scenario.noProvider ? [] : [{
        id: 'empty', name: 'Controlled empty episode lookup', kind: 'remote', itemTypes: ['Episode'], hasChanged: async () => scenario.providerChanged ?? true,
        getMetadata: async (info) => {
          lookups.push({ IndexNumber: info.IndexNumber ?? null, IndexNumberEnd: info.IndexNumberEnd ?? null,
            ParentIndexNumber: info.ParentIndexNumber ?? null, PremiereDate: nullableDate(info.PremiereDate), Year: info.Year ?? null });
          if (scenario.cancel) throw new DOMException('Injected cancellation after episode hooks', 'AbortError');
          return { HasMetadata: false };
        }
      }] });
      let result: Awaited<ReturnType<typeof fixture.host.refresh>> | undefined;
      try {
        const promise = fixture.host.refresh(Id!, { MetadataRefreshMode: scenario.metadataMode, ImageRefreshMode: 'None',
          ForceSave: scenario.force ?? false, ReplaceAllMetadata: scenario.replace ?? false });
        if (scenario.cancel) await assert.rejects(promise, error => failureProperty(error, 'name') === 'AbortError');
        else result = await promise;
      } finally { plugin.enabled = false; fixture.host.updates.off('ItemUpdated', report); fixture.host.updates.off('UserDataReattached', reattach); }
      const expected = expectedFor(scenario)!.result;
      assert.deepEqual(calls, expected!.calls!.map(call => ({ ...call, item: capture(call.item) })));
      assert.deepEqual(lookups, expected!.lookups!.map(info => ({ ...info, PremiereDate: nullableDate(info.PremiereDate) })));
      assert.equal(reattachments, expected!.reattachments); assert.equal(probeCalls, expected!.probeCalls);
      if (result) assert.equal(result.UpdateType, expected!.updateType);
      assert.deepEqual(capture(active), capture(expected!.item!));
      assert.equal(dateTicks(active.DateLastRefreshed) !== dateTicks(observationVariants(scenario.items!.find(entry => entry.Id === scenario.target))!.DateLastRefreshed), expected!.stampChanged);
      const saved = await fixture.loadContext(Id!);
      if (expected!.calls!.length) assert.deepEqual(capture({ ...saved.item, SortName: saved.snapshot!.SortName }), capture(expected!.calls!.at(-1)!.item));
      else assert.deepEqual(saved.snapshot, original);
    });
  });

  for (const replace of [false, true]) test(`${dialect}: provider lookups observe episode hooks after the first save, replace=${replace}`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    const scenario = input.find(entry => entry.name === 'embedded Library force=' + replace);
    const items = scenario!.items!.map(entry => ({ ...entry, key: entry.Id, ...entry.Id === scenario!.target ? { MediaType: 'Video', DateLastRefreshed: '0001-01-01T00:00:00.0000000Z' } : {} }));
    const Id = await fixture.seed({ target: scenario!.target, items });
    const calls: ReturnType<typeof capture>[] = [], lookups: Array<{ IndexNumber: unknown; ParentIndexNumber: unknown }> = []; fixture.host.updates.on('ItemUpdated', ({ Item }) => calls.push(capture(Item)));
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).loadContext = decorateFixtureContext(fixture.loadContext, loaded => {
      loaded.libraryOptions.EnableEmbeddedEpisodeInfos = true;
    });
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).probe = { supportsMetadata: () => false, hasChanged: unusedProbeOperation, refreshMetadata: unusedProbeOperation, readMediaInfo: async () => structuredClone(scenario!.mediaInfo)! };
    fixture.registry.register({ id: 'episode-empty-lookup', name: 'Episode empty lookup', providers: [{ id: 'empty', name: 'Empty episode lookup', kind: 'remote', itemTypes: ['Episode'],
      getMetadata: async (info) => { lookups.push({ IndexNumber: info.IndexNumber, ParentIndexNumber: info.ParentIndexNumber }); return { HasMetadata: false }; }
    }] });
    await fixture.host.refresh(Id!, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None', ReplaceAllMetadata: replace });
    assert.equal(calls.length, 2); assert.equal(calls[0].IndexNumber, 9); assert.equal(calls[0].ParentIndexNumber, 9);
    assert.deepEqual(lookups, [{ IndexNumber: replace ? 2 : 5, ParentIndexNumber: replace ? 1 : 4 }]);
    const saved = await fixture.loadContext(Id!);
    assert.equal(saved.item.IndexNumber, lookups[0].IndexNumber); assert.equal(saved.item.ParentIndexNumber, lookups[0].ParentIndexNumber);
    assert.equal(saved.item.SeriesName, 'Embedded series');
  });

  for (const probeReplacesFields of [false, true]) test(`${dialect}: probe reload ${probeReplacesFields ? 'keeps committed' : 'retains unsaved'} episode end, date and embedded series changes`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    const scenario = input.find(entry => entry.name === 'embedded date clears numbers');
    const Id = await fixture.seed({ target: scenario!.target, items: scenario!.items!.map(entry => ({ ...entry, key: entry.Id,
      ...entry.Id === scenario!.target ? { MediaType: 'Video', IndexNumberEnd: 3 } : {} })) });
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).loadContext = decorateFixtureContext(fixture.loadContext, loaded => {
      loaded.libraryOptions.EnableEmbeddedEpisodeInfos = true;
    });
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).probe = { supportsMetadata: () => true, hasChanged: unusedProbeOperation, readMediaInfo: async () => structuredClone(scenario!.mediaInfo)!,
      refreshMetadata: async (_loaded) => {
        const row = (await fixture.database.rows('BaseItems', { where: { Id } }))[0];
        await fixture.database.update('BaseItems', { Id }, { Size: 42n, ...probeReplacesFields ? {
          PremiereDate: '2025-02-03 00:00:00', SeriesName: 'New committed series',
          Data: JSON.stringify({ ...JSON.parse(row.Data!), IndexNumberEnd: 8 })
        } : {} }); return { changed: true, UpdateType: 2 };
      } };
    const lookups: MetadataLookup[] = [];
    fixture.registry.register({ id: 'episode-probe-lookup', name: 'Episode probe lookup', providers: [{ id: 'empty', name: 'Empty episode lookup', kind: 'remote', itemTypes: ['Episode'],
      getMetadata: async (info) => { lookups.push(info); return { HasMetadata: false }; }
    }] });
    await fixture.host.refresh(Id!, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
    const saved = await fixture.loadContext(Id!), expected = { ...expectedFor(scenario!)!.result!.item, ...probeReplacesFields ? {
      PremiereDate: '2025-02-03 00:00:00', SeriesName: 'New committed series', IndexNumberEnd: 8
    } : {} };
    for (const field of ['IndexNumber', 'IndexNumberEnd', 'ParentIndexNumber', 'SeriesName', 'PremiereDate', 'ProductionYear']) {
      if (field === 'PremiereDate') assert.equal(dateTicks(saved.item[field]), dateTicks(expected[field]));
      else assert.equal(saved.item[field] ?? null, fixtureValue(expected, field));
    }
    assert.equal(lookups[0].IndexNumber, null); assert.equal(lookups[0].IndexNumberEnd, expected.IndexNumberEnd);
    assert.equal(dateTicks(lookups[0].PremiereDate), dateTicks(expected.PremiereDate)); assert.equal(saved.snapshot!.Size, 42n);
  });

  test(`${dialect}: embedded info reads leave the native database untouched and drain on close`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    const scenario = input.find(entry => entry.name === 'embedded Library force=false');
    const Id = await fixture.seed({ target: scenario!.target, items: scenario!.items!.map(entry => ({ ...entry, key: entry.Id, ...entry.Id === scenario!.target ? { MediaType: 'Video' } : {} })) });
    let block = false, started: (value?: unknown) => void, captured: { virtualPath: string; extractChapters: boolean | undefined; signal: AbortSignal | undefined };
    const began = new Promise(resolve => { started = resolve; });
    const service = new ProbeService({ store: fixture.store, vfs: fixture.vfs, identityMap: fixture.identityMap, mediaEncoder: await createTestMediaEncoder(t),
      probe: async (_bridge, virtualPath, settings) => {
        captured = { virtualPath, extractChapters: settings!.extractChapters, signal: settings!.signal };
        if (block) { started(); await new Promise<never>((_resolve, reject) => settings!.signal!.addEventListener('abort', () => reject(settings!.signal!.reason), { once: true })); }
        return testDouble<NonNullable<import('../../src/storage/ffprobe.js').ProbeResult>>({ raw: { streams: [], format: { tags: { season_number: '4', episode_sort: '5', show_name: 'Embedded series' } } } });
      } });
    t.after(() => service.close());
    const loaded = await fixture.loadContext(Id!), before = await fixture.database.rows('BaseItems');
    const info = await service.readMediaInfo(loaded);
    assert.equal(info.ParentIndexNumber, 4); assert.equal(info.IndexNumber, 5); assert.equal(info.ShowName, 'Embedded series');
    assert.equal(captured!.extractChapters, false); assert.equal(captured!.virtualPath, '/fixture/aggregate/Series/Season 7/Show S01E02.mkv');
    assert.deepEqual(await fixture.database.rows('BaseItems'), before); assert.deepEqual(await fixture.database.rows('MediaStreamInfos'), []);
    block = true;
    const pending = service.readMediaInfo(loaded); const rejected = assert.rejects(pending, error => failureProperty(error, 'name') === 'AbortError');
    await began; await service.close(); await rejected;
    await assert.rejects(service.readMediaInfo(loaded), error => failureProperty(error, 'name') === 'AbortError');
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
  });

  for (const first of [false, true]) test(`${dialect}: request cancellation waits for embedded reads and retains ${first ? 'the first save' : 'the old record'}`, { ...options, timeout: 10000 }, async t => {
    const fixture = await setupChildrenFixture(t);
    const scenario = input.find(entry => entry.name === 'embedded Library force=false');
    const Id = await fixture.seed({ target: scenario!.target, items: scenario!.items!.map(entry => ({ ...entry, key: entry.Id,
      ...entry.Id === scenario!.target ? { MediaType: 'Video', DateLastRefreshed: first ? '0001-01-01T00:00:00Z' : '2025-01-01T00:00:00Z' } : {} })) });
    const before = (await fixture.database.rows('BaseItems', { where: { Id } }))[0];
    let release!: (value?: unknown) => void | undefined, started: (value?: unknown) => void; const began = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).loadContext = decorateFixtureContext(fixture.loadContext, loaded => {
      loaded.libraryOptions.EnableEmbeddedEpisodeInfos = true;
    });
    (fixture.host as WritableTestDouble<NonNullable<typeof fixture.host>>).probe = { supportsMetadata: () => false, hasChanged: unusedProbeOperation, refreshMetadata: unusedProbeOperation, readMediaInfo: async () => { started(); await blocked; return requireFixture(scenario!.mediaInfo, 'cancellable embedded episode info'); } };
    fixture.registry.register({ id: 'cancellation-hook', name: 'Cancellation hook', providers: [{
      id: 'empty', name: 'Empty episode lookup', kind: 'remote', itemTypes: ['Episode'], getMetadata: async () => ({ HasMetadata: false })
    }] });
    const controller = new AbortController(); let settled = false; const calls: ReturnType<typeof capture>[] = [];
    fixture.host.updates.on('ItemUpdated', ({ Item }) => calls.push(capture(Item)));
    const pending = fixture.host.refresh(Id!, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None', signal: controller.signal });
    pending.then(() => { settled = true; }, () => { settled = true; });
    const rejected = assert.rejects(pending, error => failureProperty(error, 'name') === 'AbortError');
    await began; controller.abort(); await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false); release(); await rejected;
    const saved = await fixture.loadContext(Id!);
    assert.equal(calls.length, first ? 1 : 0);
    if (first) { assert.equal(saved.item.IndexNumber, 9); assert.equal(saved.item.ParentIndexNumber, 9); assert.equal(saved.item.SeriesName, 'Physical series'); }
    else assert.deepEqual(saved.snapshot, before);
  });
}
