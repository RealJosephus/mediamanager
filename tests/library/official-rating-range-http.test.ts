import { fixtureObject, fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';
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
let fixture: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['fixture'], inputs: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['inputs'], nativeHttp: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeHttp'], nativeStages: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeStages'], nativeServerId: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeServerId'], keyById: Map<unknown, unknown>, pairs: Array<{ items: (typeof nativeHttp.records)[number]; legacy: (typeof nativeHttp.records)[number] }>, scenario: unknown;

// Register teardown before Native initialization; hold this file's owner until
// the protected initialization and every candidate callback have really settled.
before(async context => {
  if (!enabled) return;
  await resource.run(async () => {
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('official-rating-range'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 40);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.equal(nativeStages.before.database.foreignKeyCheck.length, 0);
    for (const item of fixture.items.filter((item: { type: string }) => item.type === 'Movie')) {
      const native = nativeStages.before.database.baseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(item.id));
      assert.ok(native, item.key);
      assert.equal(native.OfficialRating, item.officialRating, item.key);
      assert.equal(native.InheritedParentalRatingValue, item.inheritedParentalRatingValue, item.key);
      assert.equal(native.InheritedParentalRatingSubValue, item.inheritedParentalRatingSubValue, item.key);
      assert.equal(native.PresentationUniqueKey, item.presentationUniqueKey, item.key);
    }

    keyById = new Map(fixture.items.map((item: { id: unknown; key: unknown }) => [idKey(item.id), item.key] as const));
    pairs = Array.from({ length: nativeHttp.records.length / 2 }, (_, index) => {
      const items = nativeHttp.records[index * 2];
      const legacy = nativeHttp.records[index * 2 + 1];
      assert.equal(items.endpoint, 'items');
      assert.equal(legacy.endpoint, 'legacy');
      assert.equal(items.name, legacy.name);
      assert.equal(items.query, legacy.query);
      assert.deepEqual(items.blockUnrated, legacy.blockUnrated);
      return { items, legacy };
    });
    const movieKeys = fixture.items.filter((item: { type: string }) => item.type === 'Movie').map((item: { key: unknown }) => item.key);
    scenario = { ...fixture, cases: pairs.map(({ items }) => ({
      name: items.name,
      query: items.query,
      scope: movieKeys,
      policy: {
        MaxParentalRating: null,
        MaxParentalSubRating: null,
        BlockUnratedItems: items.blockUnrated,
        AllowedTags: [],
        BlockedTags: [],
      },
      omitParentId: true,
      recursive: null,
      assertOrder: true,
      endpoints: ['items', 'legacy'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test(`${dialect}: 20 official-rating range and HasParentalRating cases match 40 current Native HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, 'official-rating-range', inputs),
    dialect,
    fixture: (scenario as import('../../tools/compat/item-filter-fixture.ts').FilterFixture),
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'official-rating-range',
    fields: 'SortName',
    captureStartIndex: true,
    captureOrder: true,
    captureOfficialRatings: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "official-rating-range", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "official-rating-range", nativeServerId });
  assert.equal(actual.httpCases, fixtureValue(nativeHttp, "records", "length"));
  assert.equal(actual.cases.length, pairs.length);
  for (const [caseIndex, pair] of pairs.entries()) {
    for (const [endpointIndex, native] of [pair.items, pair.legacy].entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = fixtureObject(native.response.bodyJson), items = fixtureRows(expected, 'Items');
      const orderedKeys = items.map(item => keyById.get(idKey(item.Id)) ?? `unknown:${item.Id}`);
      assert.equal(observed.status, native.response.status, native.name);
      assert.equal(observed.contentType, native.response.contentType, native.name);
      assert.equal(observed.totalRecordCount, expected.TotalRecordCount, native.name);
      assert.equal(observed.startIndex, expected.StartIndex, native.name);
      assert.deepEqual(observed.orderedKeys, orderedKeys, native.name);
      assert.deepEqual(observed.officialRatings, items.map((item, index) => ({
        key: orderedKeys[index], value: item.OfficialRating ?? null,
      })), native.name);
    }
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.cleanup, {
    runtimeClosed: true,
    databaseClosed: true,
    portReleased: true,
    postgresSchemasRemoved: true,
    programDataDirectoryRemoved: true,
  });
  await writeCurrentFilterCandidateEvidence('official-rating-range', actual, { scenarioName: 'official-rating-range' });
}, { signal: context.signal }));

