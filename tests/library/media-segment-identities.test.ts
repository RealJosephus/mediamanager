import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainStore } from '../../src/database/domain-store.js';
import type { PostgresQueryArguments } from '../../src/database/postgres-contracts.js';
import { MediaSegmentService, mediaSegmentProviderId, type SegmentLibrary } from '../../src/library/media-segment-service.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

test('media segment reads and saves retain the persisted spelling of logical GUIDs', {
  skip: !postgresTestConnectionString,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'segment_ids');
  const store = new DomainStore(database);
  const Id = 'a0c60000000000000000000000000001';
  const provider = 'Test provider';
  const item = await database.insert('BaseItems', postgresTestRow('BaseItems', {
    Id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Path: '/library/movie.mkv', RunTimeTicks: 100n,
    DateModified: '2026-12-04 00:00:00',
  }));
  const segmentId = 'a0c60000000000000000000000000002';
  const storedProvider = nativeGuid(mediaSegmentProviderId(provider));
  await database.insert('MediaSegments', { Id: segmentId, ItemId: Id, SegmentProviderId: storedProvider,
    Type: 5, StartTicks: 1n, EndTicks: 2n });
  const library: SegmentLibrary = { options: {}, withItemRecord: async (_, _options, operation) => operation(item), getCollectionFolders: async () => [] };
  const segments = new MediaSegmentService({ store, library, providers: () => [{ name: provider }] });
  assert.equal(await segments.hasPublishedProvider(provider), true);
  assert.deepEqual(await segments.heldTypes(nativeGuid(Id)), new Set([5]));
  // Retire an extractor after PostgreSQL accepted the final row but before
  // publication. The same id must be available to the next activation.
  const retiring = new AbortController();
  let inserted = 0;
  database.queryHook = async <Row extends object>(...args: PostgresQueryArguments) => {
    const [query] = args;
    const result = await database.client.query<Row>(...args);
    if ((typeof query === 'string' ? query : query.text).startsWith('INSERT INTO "MediaSegments"')) {
      inserted++;
      retiring.abort();
    }
    return result;
  };
  try {
    await assert.rejects(segments.saveMissing({ ...item, Id: nativeGuid(Id) }, provider, [
      { Id: 'a0c60000000000000000000000000003', Type: 4, StartTicks: 90n, EndTicks: 100n },
    ], retiring.signal), { name: 'AbortError' });
  } finally { database.queryHook = null; }
  assert.equal(inserted, 1);
  assert.deepEqual(await segments.heldTypes(nativeGuid(Id)), new Set([5]));
  await segments.saveMissing({ ...item, Id: nativeGuid(Id) }, provider, [
    { Id: 'a0c60000000000000000000000000003', Type: 4, StartTicks: 90n, EndTicks: 100n },
  ]);
  const result = await segments.read(nativeGuid(Id), {
    async consume(header, pages) {
      const items = [];
      for await (const page of pages) items.push(...page);
      return { header, items };
    },
  });
  assert.equal(result.header.TotalRecordCount, 2);
  assert.deepEqual(result.items.map(segment => [segment.ItemId, segment.Type]), [[wireGuid(Id), 'Intro'], [wireGuid(Id), 'Outro']]);
  assert.ok((await database.rows('MediaSegments')).every(segment => segment.ItemId === Id));
});
