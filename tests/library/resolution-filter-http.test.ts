import { fixtureValue } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { observationVariants } from '../helpers/observation-variants.ts';
import { recordResolutionFilterCandidate } from './item-filter-http-scenario.ts';

const input: typeof import('./fixtures/resolution-filters/input.json') = JSON.parse(await readFile(new URL('./fixtures/resolution-filters/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/resolution-filters/native.json') = JSON.parse(await readFile(new URL('./fixtures/resolution-filters/native.json', import.meta.url), 'utf8'));
const expectedByName = new Map(native.cases.map(entry => [entry.name, entry] as const));
const expectedHttpCases = native.cases.reduce((total, entry) => total + entry.endpoints.length, 0);

function expectedContract(entry: {
  status: unknown;
  contentType: unknown;
  totalRecordCount: unknown;
  keys: unknown;
  problem: unknown;
}) {
  return {
    status: entry.status,
    contentType: entry.contentType,
    totalRecordCount: entry.totalRecordCount,
    keys: entry.keys,
    problem: entry.problem,
  };
}

function expectedStartIndex(query: string | Record<string, string> | string[][] | URLSearchParams | undefined, status: number) {
  if (status !== 200) return null;
  const raw = new URLSearchParams(query).get('StartIndex');
  return raw == null ? 0 : Number(raw);
}

for (const dialect of ['postgres'] as const) {
  test(`${dialect}: ${native.cases.length} candidate cases / ${expectedHttpCases} Items requests match frozen Jellyfin v3`, {
    skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
  }, async () => {
    const actual = await recordResolutionFilterCandidate({
      dialect,
      fixture: input,
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      captureStartIndex: true,
      captureOrder: true,
    });
    assert.equal(actual.cases.length, native.cases.length);
    assert.equal(actual.httpCases, expectedHttpCases);
    for (const actualCase of actual.cases) {
      const expected = expectedByName.get(actualCase.name);
      assert.ok(expected, actualCase.name);
      assert.equal(actualCase.query, expected.query, actualCase.name);
      assert.deepEqual(actualCase.scope, expected.scope, actualCase.name);
      assert.equal(actualCase.parentKey, fixtureValue(expected, "parentKey"), actualCase.name);
      assert.equal(actualCase.auth, expected.auth, actualCase.name);
      assert.deepEqual(actualCase.endpoints.map(entry => entry.endpoint), expected.endpoints, actualCase.name);
      for (const endpoint of actualCase.endpoints) {
        const { startIndex, orderedKeys, orderedIds, ...contract } = observationVariants(endpoint.contract);
        assert.deepEqual(contract, expectedContract(expected), `${dialect}:${actualCase.name}:${endpoint.endpoint}`);
        assert.equal(startIndex, expectedStartIndex(actualCase.query, expected.status),
          `${dialect}:${actualCase.name}:${endpoint.endpoint}:startIndex`);
        assert.equal(orderedKeys?.length, expected.keys.length, `${dialect}:${actualCase.name}:${endpoint.endpoint}:orderedKeys`);
        assert.equal(orderedIds?.length, expected.keys.length, `${dialect}:${actualCase.name}:${endpoint.endpoint}:orderedIds`);
      }
    }
    assert.deepEqual(actual.afterReads, actual.beforeReads, `${dialect}: media tables changed during HTTP reads`);
    assert.deepEqual(actual.cleanup, {
      runtimeClosed: true,
      databaseClosed: true,
      portReleased: true,
      postgresSchemasRemoved: dialect === 'postgres' ? true : null,
      programDataDirectoryRemoved: true,
    });
  });
}
