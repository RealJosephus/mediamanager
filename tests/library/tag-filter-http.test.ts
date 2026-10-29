import { fixtureValue, fixtureObject, fixtureRows } from '../helpers/required-fixture.ts';



import { observationVariants } from '../helpers/observation-variants.ts';
import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { parseQuery } from '../../src/library/query.js';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { assertCompleteFilterHttpResponses, writeCompleteFilterHttpEvidence } from './full-filter-wire.ts';
import { seedNativeFilterInput } from './native-filter-input.ts';
import { loadCurrentFilterScenario, writeCurrentFilterCandidateEvidence } from './current-filter-http.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE
  && process.env.MEDIAMANAGER_JELLYFIN_DLL);
const resource = declareFileTestResource('native-filter-http-ports', { enabled });
let fixture: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['fixture'], inputs: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['inputs'], nativeHttp: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeHttp'], nativeStages: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeStages'], nativeServerId: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeServerId'], keyById: Map<string, unknown>, pairs: Array<{ items: (typeof nativeHttp.records)[number]; legacy: (typeof nativeHttp.records)[number] }>, scenario: import('../../tools/compat/item-filter-fixture.ts').FilterFixture;

// Register teardown before Native initialization; hold this file's owner until
// the protected initialization and every candidate callback have really settled.
before(async context => {
  if (!enabled) return;
  await resource.run(async () => {
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('tags'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 34);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.equal(nativeStages.before.database.foreignKeyCheck.length, 0);
    for (const item of fixture.items.filter((item: { type: string; }) => item.type === 'Movie')) {
      const native = nativeStages.before.database.baseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(item.id));
      assert.ok(native, item.key);
      assert.equal(native.Tags, item.tagsText, item.key);
      assert.equal(native.PresentationUniqueKey, item.presentationUniqueKey, item.key);
    }
    for (const value of fixture.itemValues) {
      const native = nativeStages.before.database.itemValues.find((row: { ItemValueId: unknown }) => idKey(row.ItemValueId) === idKey(value.id));
      assert.deepEqual([native?.Type, native?.Value, native?.CleanValue], [4, value.value, value.cleanValue], value.key);
    }
    const nativeLinks = nativeStages.before.database.itemValuesMap
      .filter((row: { ItemValueId: unknown }) => fixture.itemValues.some((value: { id: unknown; }) => idKey(value.id) === idKey(row.ItemValueId)))
      .map((row: { ItemId: unknown; ItemValueId: unknown }) => `${idKey(row.ItemId)}:${idKey(row.ItemValueId)}`).sort();
    const fixtureLinks = fixture.itemValueLinks.map((link: { itemKey: unknown; valueKey: unknown; }) => {
      const item = fixture.items.find((value: { key: unknown; }) => value.key === link.itemKey);
      const value = fixture.itemValues.find((entry: { key: unknown; }) => entry.key === link.valueKey);
      return `${idKey(item!.id)}:${idKey(value!.id)}`;
    }).sort();
    assert.deepEqual(nativeLinks, fixtureLinks);

    keyById = new Map(fixture.items.map((item: { id: unknown; key: unknown; }) => [idKey(item.id), item.key] as const));
    pairs = Array.from({ length: nativeHttp.records.length / 2 }, (_, index) => {
      const items = nativeHttp.records[index * 2];
      const legacy = nativeHttp.records[index * 2 + 1];
      assert.equal(fixtureValue(items, "endpoint"), 'items');
      assert.equal(fixtureValue(legacy, "endpoint"), 'legacy');
      assert.equal(fixtureValue(items, "name"), fixtureValue(legacy, "name"));
      assert.equal(fixtureValue(items, "query"), fixtureValue(legacy, "query"));
      return { items, legacy };
    });
    scenario = { ...fixture, cases: pairs.map(({ items }) => ({
      name: items.name, query: items.query, scope: ['alpha', 'beta'],
      omitParentId: true, recursive: null, assertOrder: true,
      endpoints: ['items', 'legacy'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test('pipe collection binders retain active empty repeated occurrences', () => {
  for (const key of ['Tags', 'OfficialRatings']) {
    const lower = key.toLowerCase();
    assert.deepEqual(parseQuery(new URLSearchParams(`${key}=`)), {});
    assert.deepEqual(parseQuery(new URLSearchParams(`${key}=&${key}=`)), { [lower]: ['', ''] });
    assert.deepEqual(parseQuery(new URLSearchParams(`${key}=Alpha&${key}=`)), { [lower]: ['Alpha', ''] });
  }
});

test(`${dialect}: 17 Tags binder and relationship cases match 34 current Native HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, 'tags', inputs),
    dialect, fixture: scenario, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'tag-filter', fields: 'Tags', captureStartIndex: true,
    captureOrder: true, captureTags: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "tag-filter", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "tag-filter", nativeServerId });
  assert.equal(actual.httpCases, fixtureValue(nativeHttp, "records", "length"));
  assert.equal(actual.cases.length, pairs.length);
  for (const [caseIndex, pair] of pairs.entries()) {
    for (const [endpointIndex, native] of [pair.items, pair.legacy].entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = fixtureObject(native.response.bodyJson);
      const items = fixtureRows(expected, 'Items');
      const orderedKeys = items.map(item => keyById.get(idKey(item.Id)) ?? `unknown:${item.Id}`);
      assert.equal(observed.status, native.response.status, native.name);
      assert.equal(observed.contentType, native.response.contentType, native.name);
      assert.equal(observed.totalRecordCount, expected.TotalRecordCount, native.name);
      assert.equal(observed.startIndex, expected.StartIndex, native.name);
      assert.deepEqual(observed.orderedKeys, orderedKeys, native.name);
      assert.deepEqual(observed.tags, items.map((item, index) => ({
        key: orderedKeys[index], values: item.Tags ?? null,
      })), native.name);
    }
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.cleanup, {
    runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true,
    programDataDirectoryRemoved: true,
  });
  await writeCurrentFilterCandidateEvidence('tags', actual, { scenarioName: 'tag-filter' });
}, { signal: context.signal }));

