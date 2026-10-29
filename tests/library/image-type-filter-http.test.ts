import { fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';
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
    ({ fixture, inputs, nativeHttp, nativeStages, nativeServerId } = await loadCurrentFilterScenario('image-type'));
    assert.equal(fixtureValue(nativeHttp, "records", "length"), 40);
    assert.deepEqual(nativeStages.before.database, nativeStages.afterReads.database);
    assert.deepEqual(nativeStages.afterReads.database, nativeStages.afterShutdown.database);
    assert.equal(nativeStages.before.database.foreignKeyCheck.length, 0);

    keyById = new Map(fixture.items.map((item: { id: unknown; key: unknown }) => [idKey(item.id), item.key] as const));
    for (const image of fixture.images) {
      const itemId = fixture.items.find((item: { key: unknown }) => item.key === image.itemKey).id;
      const native = nativeStages.before.database.imageInfos.find((row: { Id: unknown }) => idKey(row.Id) === idKey(image.id));
      assert.ok(native, image.id);
      assert.equal(idKey(native.ItemId), idKey(itemId), image.id);
      assert.equal(native.ImageType, image.imageType, image.id);
    }

    pairs = Array.from({ length: nativeHttp.records.length / 2 }, (_, index) => {
      const items = nativeHttp.records[index * 2];
      const legacy = nativeHttp.records[index * 2 + 1];
      assert.equal(items.endpoint, 'items');
      assert.equal(legacy.endpoint, 'legacy');
      assert.equal(items.name, legacy.name);
      assert.equal(items.query, legacy.query);
      assert.deepEqual(items.scope, legacy.scope);
      return { items, legacy };
    });
    scenario = { ...fixture, cases: pairs.map(({ items }) => ({
      name: items.name,
      query: items.query,
      scope: items.scope,
      omitParentId: true,
      recursive: null,
      assertOrder: true,
      endpoints: ['items', 'legacy'],
    })) };
  }, { signal: context.signal });
});
const dialect = 'postgres';

test(`${dialect}: 20 image-type filter cases match 40 current Native HTTP responses`, {
  skip: !enabled,
}, async context => resource.run(async () => {
  const actual = await recordItemFilterCandidate({
    captureResponseBodies: true,
    prepareScenario: (context) => seedNativeFilterInput(context, "image-type", inputs),
    dialect,
    fixture: (scenario as import('../../tools/compat/item-filter-fixture.ts').FilterFixture),
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'image-type-filter',
    fields: 'SortName',
    captureStartIndex: true,
    captureOrder: true,
  });
  assertCompleteFilterHttpResponses(actual, nativeHttp, { scenarioName: "image-type-filter", nativeServerId });
  await writeCompleteFilterHttpEvidence(actual, nativeHttp, { scenarioName: "image-type-filter", nativeServerId });
  assert.equal(actual.httpCases, fixtureValue(nativeHttp, "records", "length"));
  assert.equal(actual.cases.length, pairs.length);
  for (const [caseIndex, pair] of pairs.entries()) {
    for (const [endpointIndex, native] of [pair.items, pair.legacy].entries()) {
      const observed = observationVariants(actual.cases[caseIndex].endpoints[endpointIndex].contract);
      const expected = native.response.bodyJson;
      const orderedKeys = fixtureRows(expected, 'Items').map((item) => keyById.get(idKey(item.Id)) ?? `unknown:${item.Id}`);
      assert.equal(observed.status, native.response.status, native.name);
      assert.equal(observed.contentType, native.response.contentType, native.name);
      assert.equal(observed.totalRecordCount, fixtureValue(expected ?? {}, 'TotalRecordCount'), native.name);
      assert.equal(observed.startIndex, fixtureValue(expected ?? {}, 'StartIndex'), native.name);
      assert.deepEqual(observed.orderedKeys, orderedKeys, native.name);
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
  await writeCurrentFilterCandidateEvidence('image-type', actual, { scenarioName: 'image-type-filter' });
}, { signal: context.signal }));

