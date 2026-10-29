import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';

const input: typeof import('./fixtures/stream-filters/input.json') = JSON.parse(await readFile(new URL('./fixtures/stream-filters/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/stream-filters/native.json') = JSON.parse(await readFile(new URL('./fixtures/stream-filters/native.json', import.meta.url), 'utf8'));
const expectedByName = new Map(native.cases.map(entry => [entry.name, entry]));
const expectedHttpCases = native.cases.reduce((total, entry) => total + entry.endpoints.length, 0);

function expectedContract(entry: (typeof native.cases)[number], endpoint: string) {
  const contract = entry.contracts.find(value => value.endpoint === endpoint);
  assert.ok(contract, `${entry.name}:${endpoint}`);
  const { endpoint: _endpoint, ...expected } = contract;
  return expected;
}

const itemById = new Map(input.items.map(item => [item.id.replaceAll('-', '').toLowerCase(), item]));

function expectedStartIndex(query: string, status: number) {
  if (status !== 200) return null;
  const raw = new URLSearchParams(query).get('StartIndex');
  return raw == null ? 0 : Number(raw);
}

for (const dialect of ['postgres']) {
  test(`${dialect}: ${native.cases.length} stream-filter cases / ${expectedHttpCases} Items requests match frozen Jellyfin`, {
    skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
  }, async () => {
    const actual = await recordItemFilterCandidate({
      dialect,
      fixture: input,
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      scenarioName: 'stream-filter',
      fields: 'MediaStreams',
      captureStartIndex: true,
      captureOrder: true,
      captureResponseBodies: true,
    });
    assert.equal(actual.cases.length, native.cases.length);
    assert.equal(actual.httpCases, expectedHttpCases);
    for (const actualCase of actual.cases) {
      const expected = expectedByName.get(actualCase.name);
      assert.ok(expected, actualCase.name);
      assert.equal(actualCase.query, expected.query, actualCase.name);
      assert.deepEqual(actualCase.scope, expected.scope, actualCase.name);
      assert.equal(actualCase.parentKey, expected.parentKey, actualCase.name);
      assert.equal(actualCase.auth, expected.auth, actualCase.name);
      assert.deepEqual(actualCase.endpoints.map(entry => entry.endpoint), expected.endpoints, actualCase.name);
      for (const endpoint of actualCase.endpoints) {
        assert.ok('keys' in endpoint.contract, endpoint.endpoint);
        const expectedEp = expectedContract(expected, endpoint.endpoint);
        const { startIndex, orderedKeys, orderedIds, ...contract } = endpoint.contract;
        assert.deepEqual(contract, expectedEp, `${dialect}:${actualCase.name}:${endpoint.endpoint}`);
        assert.equal(startIndex, expectedStartIndex(actualCase.query, expectedEp.status),
          `${dialect}:${actualCase.name}:${endpoint.endpoint}:startIndex`);
        assert.equal(orderedKeys.length, expectedEp.keys.length, `${dialect}:${actualCase.name}:${endpoint.endpoint}:orderedKeys`);
        assert.equal(orderedIds.length, expectedEp.keys.length, `${dialect}:${actualCase.name}:${endpoint.endpoint}:orderedIds`);
        if (expectedEp.status === 200) {
          assert.ok(Array.isArray(endpoint.response?.body?.Items), `${dialect}:${actualCase.name}:${endpoint.endpoint}:Items`);
          assert.equal(endpoint.response.body.Items.length, expectedEp.keys.length);
          for (const item of endpoint.response.body.Items) {
            if (item.Type === 'Movie') {
              assert.ok(Array.isArray(item.MediaStreams), `${dialect}:${actualCase.name}:${endpoint.endpoint}:${item.Id}:MediaStreams`);
              const seeded = itemById.get(String(item.Id).replaceAll('-', '').toLowerCase());
              if (seeded && Array.isArray(seeded.streams) && seeded.streams.length > 0) {
                assert.ok(item.MediaStreams.length >= seeded.streams.length,
                  `${dialect}:${actualCase.name}:${endpoint.endpoint}:${seeded.key}:streamCount`);
              }
            }
          }
        }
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
