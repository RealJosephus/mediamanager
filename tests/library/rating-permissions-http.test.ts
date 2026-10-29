import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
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
let fixture: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['fixture'], inputs: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['inputs'], nativeHttp: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeHttp'], nativeStages: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeStages'], nativeServerId: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeServerId'], keyById: Map<unknown, unknown>, triples: Array<typeof nativeHttp.records>, scenario: unknown;

// Register teardown before Native initialization; hold this file's owner until
// the protected initialization and every candidate callback have really settled.
before(async context => {
  if (!enabled) return;
  await resource.run(async () => {
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('rating-permissions'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 36);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.deepEqual(nativeStages.before.database.foreignKeyCheck, []);

    keyById = new Map(fixture.items.map((item: { id: unknown; key: unknown }) => [idKey(item.id), item.key] as const));
    for (const item of fixture.items) {
      const native = nativeStages.before.database.baseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(item.id));
      assert.ok(native, item.key);
      assert.equal(native.CustomRating, item.customRating ?? null, item.key);
      assert.equal(native.InheritedParentalRatingValue, item.inheritedParentalRatingValue ?? null, item.key);
      assert.equal(native.InheritedParentalRatingSubValue, item.inheritedParentalRatingSubValue ?? null, item.key);
      if (item.presentationUniqueKey) assert.equal(native.PresentationUniqueKey, item.presentationUniqueKey, item.key);
    }
    triples = Array.from({ length: nativeHttp.records.length / 3 }, (_, index) => {
      const triple = nativeHttp.records.slice(index * 3, index * 3 + 3);
      assert.deepEqual(triple.map((record) => record.endpoint), ['items', 'legacy', 'detail']);
      assert.ok(triple.every((record) => record.name === triple[0].name));
      assert.ok(triple.every((record) => record.maxRating === triple[0].maxRating
        && JSON.stringify(record.blockUnrated) === JSON.stringify(triple[0].blockUnrated)));
      return triple;
    });
    scenario = { ...fixture, cases: triples.map(([items, , detail]) => ({
      name: items.name, query: 'IncludeItemTypes=Movie', scope: ['alpha', 'beta', 'gamma'],
      omitParentId: true, recursive: null, assertOrder: true,
      policy: { AllowedTags: [], BlockedTags: [], MaxParentalRating: items.maxRating,
        MaxParentalSubRating: items.maxRating == null ? null : 0, BlockUnratedItems: items.blockUnrated },
      detailKey: keyById.get(idKey(fixtureField(detail, "detailId"))), detailExpectedStatus: detail.response.status,
      endpoints: ['items', 'legacy', 'detail'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test(`${dialect}: inherited ratings and policy updates match 36 current Native list and direct HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, 'rating-permissions', inputs),
    dialect, fixture: (scenario as import('../../tools/compat/item-filter-fixture.ts').FilterFixture), connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'rating-permissions', fields: 'SortName', captureStartIndex: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "rating-permissions", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "rating-permissions", nativeServerId });
  assert.equal(actual.httpCases, 36);
  assert.equal(actual.cases.length, 12);
  for (const [caseIndex, triple] of triples.entries()) {
    for (const [endpointIndex, native] of triple.entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = native.response.bodyJson as { Id: unknown; Name?: unknown; TotalRecordCount: unknown; StartIndex: unknown; Items: Array<{ Id: unknown; }> };
      assert.equal(observed.status, fixtureValue(native, "response", "status"), (native.name as string | Error | undefined));
      assert.equal(observed.contentType, fixtureValue(native, "response", "contentType"), (native.name as string | Error | undefined));
      if (native.endpoint === 'detail') {
        assert.equal(observed.key, expected?.Id ? keyById.get(idKey(expected.Id)) : null, (native.name as string | Error | undefined));
        assert.equal(observed.name, expected?.Name ?? null, (native.name as string | Error | undefined));
      } else {
        assert.equal(observed.totalRecordCount, expected.TotalRecordCount, (native.name as string | Error | undefined));
        assert.equal(observed.startIndex, expected.StartIndex, (native.name as string | Error | undefined));
        assert.deepEqual(observed.orderedKeys,
          expected.Items.map((item) => keyById.get(idKey(item.Id)) ?? `unknown:${item.Id}`), (native.name as string | Error | undefined));
      }
    }
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.cleanup, {
    runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true,
    programDataDirectoryRemoved: true,
  });
  await writeCurrentFilterCandidateEvidence('rating-permissions', actual, { scenarioName: 'rating-permissions' });
}, { signal: context.signal }));

