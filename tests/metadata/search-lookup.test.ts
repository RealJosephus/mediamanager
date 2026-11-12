import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureObject } from '../helpers/required-fixture.ts';
import { createHash } from 'node:crypto';
import { setupChildrenFixture } from './children-fixture.ts';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { recordCurrentOracleOnce } from '../helpers/current-oracle.ts';

export const requiredValidationServices = ['postgres', 'dotnet', 'jellyfinDll'];
const current = () => recordCurrentOracleOnce({ owner: import.meta.url, label: 'metadata-search-lookup',
  project: 'tests/metadata/fixtures/metadata-search-lookup/Oracle.csproj',
  input: 'tests/metadata/fixtures/metadata-search-lookup/input.json' });
const nativeType = (type: string) => `MediaBrowser.Controller.Entities.${type === 'Movie' ? 'Movies' : 'TV'}.${type}`;
const targetId = 'E1000000-0000-0000-0000-000000000001';
const overviewFor = (info: { SeriesProviderIds: unknown; ProviderIds: unknown; Name: unknown; Year: unknown; IsAutomated: unknown; }) => {
  const providerIds = info.SeriesProviderIds ?? info.ProviderIds;
  const ids = providerIds == null ? undefined : fixtureObject(providerIds);
  const key = Object.keys(ids ?? {}).find(name => name.toLowerCase() === 'tmdb');
  return `${info.Name ?? '<null>'}|${info.Year ?? '<null>'}|${info.IsAutomated}|${(key == null ? undefined : ids?.[key]) ?? '<none>'}`;
};

test('refresh merges differently cased local provider IDs before calling the remote provider', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const fixture = await setupChildrenFixture(t);
  await fixture.adapter.mkdir!('/aggregate');
  await fixture.adapter.write!('/aggregate/Case.mkv', Buffer.from('Controlled movie.'));
  const Id = await fixture.seed({ target: 'movie', items: [{ key: 'movie', type: 'Movie', Id: targetId, Path: 'Z:\\ChildrenMetadata\\Case.mkv',
    ProviderIds: { Tmdb: '11', Imdb: 'invalid' } }] });
  const order: string[] = [];
  let observed;
  fixture.registry.register({ id: 'case-lookup', name: 'Case lookup', providers: [
    { id: 'local', name: 'Local', kind: 'local', itemTypes: ['Movie'], getMetadata() {
      order.push('local');
      const item = newNativeItemEntity(nativeType('Movie'));
      item.ProviderIds = { TMDB: '22', IMDB: 'tt123', Tvdb: '42' };
      return { HasMetadata: true, Item: item };
    } },
    { id: 'remote', name: 'Remote', kind: 'remote', itemTypes: ['Movie'], getMetadata(lookup: import('../../src/metadata/refresh-host.js').RefreshItem | import('../../src/metadata/refresh-host.js').MetadataLookup) {
      order.push('remote');
      observed = structuredClone(lookup.ProviderIds);
      return { HasMetadata: false };
    } },
  ] });
  const result = await fixture.host.refresh(Id!, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
  assert.equal(result.Failures, 0);
  assert.deepEqual(order, ['local', 'remote']);
  assert.deepEqual(observed, { Tmdb: '11', Imdb: 'tt123', Tvdb: '42' });
});

test('metadata lookup oracle records current native provider consumer projections', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 180000,
}, async () => {
  const { inputBytes, input, native } = await current();
  assert.equal(native.inputSha256, createHash('sha256').update(inputBytes).digest('hex'));
  assert.equal(input.length, 15);
  assert.deepEqual(native.results.map((entry: { name: unknown }) => entry.name), input.map((entry: { name: unknown }) => entry.name));
  assert.ok(native.results.every((entry: { lookups: string | unknown[]; Overview: string; }) => entry.lookups.length === 1 && entry.Overview === overviewFor((entry.lookups[0] as { SeriesProviderIds: unknown; ProviderIds: unknown; Name: unknown; Year: unknown; IsAutomated: unknown; }))));
});

test('PostgreSQL metadata refresh sends current native identify and automated lookup inputs and persists provider results', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 240000,
}, async t => {
  const { input, native } = await current();
  const fixture = await setupChildrenFixture(t);
  for (const scenario of input) await t.test(scenario.name, async () => {
    const Id = await fixture.seed({ target: 'target', items: [{ key: 'target', Id: targetId, type: scenario.type,
      Name: 'Stored title', ProductionYear: 2001, IsInMixedFolder: true,
      IndexNumber: scenario.type === 'Season' ? 2 : scenario.type === 'Episode' ? 3 : null,
      ParentIndexNumber: scenario.type === 'Episode' ? 2 : null,
      ProviderIds: { Tmdb: '11', Custom: 'old' } }] });
    const lookups: Array<{ Name: {} | null; Year: {} | null; ProviderIds: unknown; SeriesProviderIds: {} | null; IsAutomated: unknown; }> = [];
    const plugin = fixture.registry.register({ id: scenario.name, name: scenario.name, providers: [{
      id: 'controlled-lookup', name: 'Controlled lookup', kind: 'remote', itemTypes: [scenario.type],
      getMetadata: async (info) => {
        const capture = { Name: info.Name ?? null, Year: info.Year ?? null, ProviderIds: structuredClone(info.ProviderIds),
          SeriesProviderIds: ['Season', 'Episode'].includes(scenario.type) ? structuredClone(info.SeriesProviderIds ?? {}) : null,
          IsAutomated: info.IsAutomated };
        lookups.push(capture);
        const item = newNativeItemEntity(nativeType(scenario.type));
        item.Overview = overviewFor(capture);
        return { HasMetadata: true, Item: item };
      }
    }] });
    const options = { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None', ForceSave: true,
      ...Object.hasOwn(scenario, 'automated') ? { IsAutomated: scenario.automated } : {},
      ...Object.hasOwn(scenario, 'search') ? { SearchResult: structuredClone(scenario.search) } : {} };
    const initialOptions = structuredClone(options);
    let result: Awaited<ReturnType<typeof fixture.host.refresh>>;
    try { result = await fixture.host.refresh(Id!, options); }
    finally { fixture.registry.unregister(plugin.id); }
    const expected = native.results.find((entry: { name: unknown }) => entry.name === scenario.name);
    assert.deepEqual(lookups, expected.lookups);
    assert.equal(result.Failures, 0);
    assert.equal(result.Item!.Overview, expected.Overview);
    const saved = (await fixture.database.rows('BaseItems', { where: { Id } }))[0];
    assert.equal(saved.Overview, expected.Overview);
    assert.equal(saved.Name, 'Stored title');
    assert.equal(saved.ProductionYear, 2001);
    assert.deepEqual(Object.fromEntries((await fixture.database.rows('BaseItemProviders', { where: { ItemId: Id } }))
      .map(entry => [entry.ProviderId, entry.ProviderValue] as const)), { Tmdb: '11', Custom: 'old' });
    assert.deepEqual(options, initialOptions);
  });
});
