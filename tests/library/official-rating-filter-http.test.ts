import { fixtureRows } from '../helpers/required-fixture.ts';
import type { FilterFixture } from '../../tools/compat/item-filter-fixture.ts';
import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { assertCompleteFilterHttpResponses, writeCompleteFilterHttpEvidence } from './full-filter-wire.ts';
import { seedNativeFilterInput } from './native-filter-input.ts';
import { loadCurrentFilterScenario, writeCurrentFilterCandidateEvidence } from './current-filter-http.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE
  && process.env.MEDIAMANAGER_JELLYFIN_DLL);
const resource = declareFileTestResource('native-filter-http-ports', { enabled });
let fixture: typeof import('./fixtures/official-rating-filters/input.json'), inputs: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['inputs'], nativeHttp: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeHttp'], nativeStages: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeStages'], nativeServerId: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeServerId'], keyById: Map<string, string>, pairs: Array<{ items: (typeof nativeHttp.records)[number]; legacy: (typeof nativeHttp.records)[number] }>, scenario: FilterFixture;

// Register teardown before Native initialization; hold this file's owner until
// the protected initialization and every candidate callback have really settled.
before(async context => {
  if (!enabled) return;
  await resource.run(async () => {
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('official-ratings'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 34);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.equal(nativeStages.before.database.foreignKeyCheck.length, 0);
    for (const item of fixture.items.filter((item: { type: string; }) => item.type === 'Movie')) {
      const native = nativeStages.before.database.baseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(item.id));
      assert.ok(native, item.key);
      assert.equal(native.OfficialRating, item.officialRating, item.key);
      assert.equal(native.PresentationUniqueKey, item.presentationUniqueKey, item.key);
    }
    assert.deepEqual(nativeStages.before.database.ancestorIds
      .filter((row: { ItemId: unknown }) => idKey(row.ItemId) === idKey(fixture.items.find((item: { key: string; }) => item.key === 'empty')!.id))
      .map((row: { ParentItemId: unknown }) => idKey(row.ParentItemId)).sort(),
    fixture.items.filter((item: { key: string; }) => ['aggregateRoot', 'physicalRoot'].includes(item.key)).map((item: { id: unknown; }) => idKey(item.id)).sort());

    keyById = new Map(fixture.items.map(item => [idKey(item.id), item.key] as const));
    pairs = Array.from({ length: (fixtureValue(nativeHttp, "records", "length") as number) / 2 }, (_, index) => {
      const items = nativeHttp.records[index * 2];
      const legacy = nativeHttp.records[index * 2 + 1];
      assert.equal(items.endpoint, 'items');
      assert.equal(legacy.endpoint, 'legacy');
      assert.equal(items.name, legacy.name);
      assert.equal(items.query, legacy.query);
      assert.deepEqual(items.scopeIds, legacy.scopeIds);
      return { items, legacy };
    });
    scenario = { ...fixture, cases: pairs.map(({ items }) => ({
      name: items.name, query: items.query,
      scope: requireFixture(items.scopeIds, items.name + ' official rating scope').map((id: unknown) => {
        const key = keyById.get(idKey(id));
        assert.ok(key, `Unknown native scope id: ${id}`);
        return key;
      }),
      omitParentId: true, recursive: null, assertOrder: true,
      endpoints: ['items', 'legacy'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test(`${dialect}: 17 OfficialRatings binder and descendant cases match 34 current Native HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, 'official-ratings', inputs),
    dialect, fixture: scenario, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'official-rating-filter', fields: 'SortName', captureStartIndex: true,
    captureOrder: true, captureOfficialRatings: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "official-rating-filter", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "official-rating-filter", nativeServerId });
  assert.equal(actual.httpCases, fixtureValue(nativeHttp, "records", "length"));
  assert.equal(actual.cases.length, pairs.length);
  for (const [caseIndex, pair] of pairs.entries()) {
    for (const [endpointIndex, native] of [pair.items, pair.legacy].entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = native.response.bodyJson;
      const orderedKeys = fixtureRows(expected, "Items").map((item) => keyById.get(idKey(item.Id)) ?? `unknown:${item.Id}`);
      assert.equal(observed.status, native.response.status, native.name);
      assert.equal(observed.contentType, native.response.contentType, native.name);
      assert.equal(observed.totalRecordCount, fixtureValue(expected, "TotalRecordCount"), native.name);
      assert.equal(observed.startIndex, fixtureValue(expected, "StartIndex"), native.name);
      assert.deepEqual(observed.orderedKeys, orderedKeys, native.name);
      assert.deepEqual(observed.officialRatings, fixtureRows(expected, "Items").map((item, index) => ({
        key: orderedKeys[index], value: item.OfficialRating ?? null,
      })), native.name);
    }
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.cleanup, {
    runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true,
    programDataDirectoryRemoved: true,
  });
  await writeCurrentFilterCandidateEvidence('official-ratings', actual, { scenarioName: 'official-rating-filter' });
}, { signal: context.signal }));

