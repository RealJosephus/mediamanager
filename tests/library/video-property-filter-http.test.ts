import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { createPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';

const input: typeof import('./fixtures/video-property-filters/input.json') = JSON.parse(await readFile(new URL('./fixtures/video-property-filters/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/video-property-filters/native.json') = JSON.parse(await readFile(new URL('./fixtures/video-property-filters/native.json', import.meta.url), 'utf8'));
const expectedByName = new Map(native.cases.map(entry => [entry.name, entry]));
const expectedHttpCases = native.cases.reduce((total, entry) => total + entry.endpoints.length, 0);

function expectedContract(entry: (typeof native.cases)[number]) {
  return {
    status: entry.status,
    contentType: entry.contentType,
    totalRecordCount: entry.totalRecordCount,
    keys: entry.keys,
    problem: entry.problem,
  };
}

function expectedStartIndex(query: string, status: number) {
  if (status !== 200) return null;
  const raw = new URLSearchParams(query).get('StartIndex');
  return raw == null ? 0 : Number(raw);
}

for (const dialect of ['postgres']) {
  test(`${dialect}: ${native.cases.length} Is3D/VideoTypes cases / ${expectedHttpCases} Items requests match frozen Jellyfin`, {
    skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
  }, async () => {
    const actual = await recordItemFilterCandidate({
      dialect,
      fixture: input,
      connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      scenarioName: 'video-property-filter',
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
      assert.equal(actualCase.parentKey, 'parentKey' in expected ? expected.parentKey : undefined, actualCase.name);
      assert.equal(actualCase.auth, expected.auth, actualCase.name);
      assert.deepEqual(actualCase.endpoints.map(entry => entry.endpoint), expected.endpoints, actualCase.name);
      for (const endpoint of actualCase.endpoints) {
        assert.ok('keys' in endpoint.contract, endpoint.endpoint);
        const { startIndex, orderedKeys, orderedIds, ...contract } = endpoint.contract;
        assert.deepEqual(contract, expectedContract(expected), `${dialect}:${actualCase.name}:${endpoint.endpoint}`);
        assert.equal(startIndex, expectedStartIndex(actualCase.query, expected.status),
          `${dialect}:${actualCase.name}:${endpoint.endpoint}:startIndex`);
        assert.deepEqual([...orderedIds].sort(), expected.ids,
          `${dialect}:${actualCase.name}:${endpoint.endpoint}:ids`);
        assert.equal(orderedKeys.length, expected.keys.length,
          `${dialect}:${actualCase.name}:${endpoint.endpoint}:orderedKeys`);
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

test('container filters can match markers in raw descendant data imported from SQLite', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'video_filter_bytes');
  const folderId = '11111111-1111-1111-1111-111111111111', videoId = '22222222-2222-2222-2222-222222222222';
  const data = Buffer.concat([
    Buffer.from('{"Overview":"'), Buffer.from([0xff]), Buffer.from('","Video3DFormat":"HalfSideBySide","IsPlaceHolder":true}'),
  ]);
  await database.transaction(async db => {
    await db.insert('BaseItems', postgresTestRow('BaseItems', { Id: folderId, Type: 'MediaBrowser.Controller.Entities.Folder',
      Name: 'Folder', IsFolder: true, Data: '{}' }));
    await db.insert('BaseItems', postgresTestRow('BaseItems', { Id: videoId, ParentId: folderId,
      Type: 'MediaBrowser.Controller.Entities.Video', Name: 'Video', Data: '{}' }));
    // Load the preserved bytes without asking the runtime to hydrate the imported row.
    await db.client.query('UPDATE "BaseItems" SET "Data" = $1 WHERE "Id" = $2', [data, Buffer.from(videoId)]);
    await db.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: videoId, ParentItemId: folderId }));
  });
  const page = await queryPostgresItemPage(database, { ids: [folderId], is3d: true, isplaceholder: true });
  assert.deepEqual(page.rows.map(row => row.Id), [folderId]);
  assert.equal(page.total, 1);
});
