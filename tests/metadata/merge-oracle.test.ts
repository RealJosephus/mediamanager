import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { testDouble } from '../helpers/test-double.ts';
import { mergeMetadata, type MetadataMergeResult } from '../../src/metadata/merge.js';

const input: typeof import('./fixtures/merge-input.json') = JSON.parse(readFileSync(new URL('./fixtures/merge-input.json', import.meta.url), 'utf8'));
const oracle: typeof import('./fixtures/merge-oracle.json') = JSON.parse(readFileSync(new URL('./fixtures/merge-oracle.json', import.meta.url), 'utf8'));
const fieldsByType: Record<string, string[]> = { Movie: ['CollectionName'], Series: ['AirTime', 'Status', 'AirDays', 'DisplayOrder'], Episode: ['AirsBeforeSeasonNumber', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'IndexNumberEnd'], Season: [] };
const specialized = new Set(Object.values(fieldsByType).flat());
type MergeFixture = (typeof input.cases)[number]['source' | 'target'];
const initialize = (value: MergeFixture, Type: string) => {
  const Item: Record<string, unknown> = { Type, Genres: [], Studios: [], Tags: [], ProductionLocations: [], ProviderIds: {},
    RemoteTrailers: [], LockedFields: [], IsLocked: false, ...structuredClone(value.Item) };
  // The frozen CLR oracle names the JsonIgnore alias. Candidate producers use
  // the sole serialized native property instead of recreating that alias.
  if (Type === 'Movie' && Object.hasOwn(Item, 'CollectionName')) {
    Item.TmdbCollectionName = Item.CollectionName;
    delete Item.CollectionName;
  }
  return {
    Item: testDouble<NonNullable<MetadataMergeResult['Item']>>(Item) as NonNullable<MetadataMergeResult['Item']> & Record<string, unknown>,
    People: value.People == null ? value.People : value.People.map(person => {
      const copy = structuredClone(person);
      if (!('ProviderIds' in copy) || copy.ProviderIds == null) return copy;
      const ProviderIds = Object.fromEntries(Object.entries(copy.ProviderIds).map(([name, value]) => {
        assert.ok(typeof value === 'string' || value === null);
        return [name, value] as const;
      }));
      return { ...copy, ProviderIds };
    }),
  };
};
function projectPeople(people: Array<{ Name: unknown; Role: unknown; Type: string; SortOrder: unknown; ImageUrl: unknown; ProviderIds: {}; }>) {
  return people?.map((person) => ({ Name: person.Name ?? null, Role: person.Role ?? null, Type: person.Type ?? 'Unknown', SortOrder: person.SortOrder ?? null, ImageUrl: person.ImageUrl ?? null, ProviderIds: person.ProviderIds ?? {} })) ?? null;
}
test('metadata merge projections match actual current Jellyfin services', async t => {
  for (const sample of input.cases) await t.test(sample.id, async () => {
    const target = initialize(sample.target, sample.type);
    await mergeMetadata(initialize(sample.source, sample.type), target, sample.options);
    const Item = Object.fromEntries(input.fields.map((key) => [key,
      specialized.has(key) && !fieldsByType[sample.type].includes(key) ? null
        : key === 'CollectionName' ? target.Item.TmdbCollectionName ?? null : target.Item[key] ?? null] as const));
    assert.deepEqual({ id: sample.id, Item, People: projectPeople((target.People as Array<{ Name: unknown; Role: unknown; Type: string; SortOrder: unknown; ImageUrl: unknown; ProviderIds: {}; }>)) }, oracle.find(result => result.id === sample.id));
  });
});
