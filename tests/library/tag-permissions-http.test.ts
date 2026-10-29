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
let fixture: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['fixture'], inputs: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['inputs'], nativeHttp: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeHttp'], nativeStages: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeStages'], nativeServerId: Awaited<ReturnType<typeof loadCurrentFilterScenario>>['nativeServerId'], keyById: Map<string, unknown>, triples: Array<typeof nativeHttp.records>, scenario: unknown;

// Register teardown before Native initialization; hold this file's owner until
// the protected initialization and every candidate callback have really settled.
before(async context => {
  if (!enabled) return;
  await resource.run(async () => {
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('tag-permissions'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 48);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.deepEqual(nativeStages.before.database.foreignKeyCheck, []);

    keyById = new Map(fixture.items.map((item: { id: unknown; key: unknown; }) => [idKey(item.id), item.key] as const));
    for (const item of fixture.items) {
      const native = nativeStages.before.database.baseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(item.id));
      assert.ok(native, item.key);
      assert.equal(native.Tags, item.tagsText ?? '', item.key);
      if (item.presentationUniqueKey) assert.equal(native.PresentationUniqueKey, item.presentationUniqueKey, item.key);
    }
    for (const link of fixture.itemValueLinks) {
      const item = fixture.items.find((entry: { key: unknown; }) => entry.key === link.itemKey);
      const value = fixture.itemValues.find((entry: { key: unknown; }) => entry.key === link.valueKey);
      assert.ok(nativeStages.before.database.itemValuesMap.some((row: { ItemId: unknown; ItemValueId: unknown }) =>
        idKey(row.ItemId) === idKey(item!.id) && idKey(row.ItemValueId) === idKey(value!.id)),
      `${link.itemKey} -> ${link.valueKey}`);
    }
    assert.equal(nativeStages.before.database.itemValuesMap.some((row: { ItemId: unknown }) =>
      idKey(row.ItemId) === idKey(fixture.items.find((item: { key: string; }) => item.key === 'nested')!.id)), false,
    'Nested folder must have display-only tags, not a repository tag relation.');
    triples = Array.from({ length: nativeHttp.records.length / 3 }, (_, index) => {
      const triple = nativeHttp.records.slice(index * 3, index * 3 + 3);
      assert.deepEqual(triple.map((record) => record.endpoint), ['items', 'legacy', 'detail']);
      assert.ok(triple.every((record) => record.name === triple[0].name));
      assert.ok(triple.every((record) => JSON.stringify(record.allowedTags) === JSON.stringify(triple[0].allowedTags)
        && JSON.stringify(record.blockedTags) === JSON.stringify(triple[0].blockedTags)));
      return triple;
    });
    scenario = { ...fixture, cases: triples.map(([items, , detail]) => ({
      name: items.name, query: 'IncludeItemTypes=Movie', scope: ['alpha', 'beta', 'gamma'],
      omitParentId: true, recursive: null, assertOrder: true,
      policy: { AllowedTags: items.allowedTags, BlockedTags: items.blockedTags },
      detailKey: keyById.get(idKey(fixtureField(detail, "detailId"))), detailExpectedStatus: detail.response.status,
      endpoints: ['items', 'legacy', 'detail'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test(`${dialect}: inherited tags and policy updates match 48 current Native list and direct HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, 'tag-permissions', inputs),
    dialect, fixture: (scenario as import('../../tools/compat/item-filter-fixture.ts').FilterFixture), connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'tag-permissions', fields: 'SortName,Tags', captureStartIndex: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "tag-permissions", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "tag-permissions", nativeServerId });
  assert.equal(actual.httpCases, 48);
  assert.equal(actual.cases.length, 16);
  for (const [caseIndex, triple] of triples.entries()) {
    for (const [endpointIndex, native] of triple.entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = native.response.bodyJson as { Id: unknown; Name?: unknown; Tags?: unknown; TotalRecordCount: unknown; StartIndex: unknown; Items: Array<{ Id: unknown; }> };
      assert.equal(observed.status, fixtureValue(native, "response", "status"), (native.name as string | Error | undefined));
      assert.equal(observed.contentType, fixtureValue(native, "response", "contentType"), (native.name as string | Error | undefined));
      if (native.endpoint === 'detail') {
        assert.equal(observed.key, expected?.Id ? keyById.get(idKey(expected.Id)) : null, (native.name as string | Error | undefined));
        assert.equal(observed.name, expected?.Name ?? null, (native.name as string | Error | undefined));
        assert.deepEqual(observed.tags, expected?.Tags ?? null, (native.name as string | Error | undefined));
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
  await writeCurrentFilterCandidateEvidence('tag-permissions', actual, { scenarioName: 'tag-permissions' });
}, { signal: context.signal }));

