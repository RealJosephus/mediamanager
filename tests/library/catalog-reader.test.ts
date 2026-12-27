import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainStore } from '../../src/database/domain-store.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { catalogReader } from '../../src/library/catalog-reader.js';
import { wireGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a library observer reads ordered catalog pages and committed changes without paths or user fields', {
  timeout: 60000, skip: !postgresTestConnectionString,
}, async t => {
  const database = await createPostgresTestDatabase(t, 'observer_catalog');
  const read = catalogReader(new DomainStore<PostgresDatabase>(database));
  const ids = ['A', 'B', 'C', 'D'].map(letter => letter.repeat(8) + '-0000-0000-0000-000000000001');
  const [first, parent, second, third] = ids as [string, string, string, string];
  for (const id of [parent, third, first, second]) {
    const folder = id === parent;
    await database.insert('BaseItems', postgresTestRow('BaseItems', {
      Id: id, Type: 'MediaBrowser.Controller.Entities.' + (folder ? 'Folder' : 'Movies.Movie'),
      ParentId: folder ? null : parent, Name: folder ? 'Films' : 'Film ' + id[0],
      OriginalTitle: folder ? null : 'Original ' + id[0], ProductionYear: folder ? null : 2025,
      IsFolder: folder, MediaType: folder ? 'Unknown' : 'Video',
      Path: '/private/film.mkv', Data: '{"Overview":"not sent"}',
    }));
  }
  for (const [ProviderId, ProviderValue] of [['Imdb', 'tt1200'], ['__proto__', 'plain-id']] as const) {
    await database.insert('BaseItemProviders', { ItemId: first, ProviderId, ProviderValue });
  }
  const page = await read({ types: ['Movie'], limit: 2 }, t.signal);
  assert.equal(page.nextAfterId, wireGuid(second));
  assert.deepEqual(page.items.map(row => row.id), [first, second].map(wireGuid));
  assert.deepEqual(page.items[0], {
    id: wireGuid(first), parentId: wireGuid(parent), type: 'Movie', name: 'Film A', originalTitle: 'Original A',
    productionYear: 2025, providerIds: { Imdb: 'tt1200', ['__proto__']: 'plain-id' },
  });
  assert.ok(Object.isFrozen(page) && Object.isFrozen(page.items) && Object.isFrozen(page.items[0]) &&
    Object.isFrozen(page.items[0]?.providerIds));
  const last = await read({ types: ['Movie'], limit: 2, afterId: page.nextAfterId! }, t.signal);
  assert.equal(last.nextAfterId, null);
  assert.deepEqual(last.items.map(row => row.id), [wireGuid(third)]);
  assert.deepEqual((await read({}, t.signal)).items.map(row => row.id), ids.map(wireGuid));
  const root = await read({ ids: [parent] }, t.signal);
  assert.equal(root.items[0]?.parentId, null);
  assert.equal(root.items[0]?.productionYear, null);
  await database.update('BaseItems', { Id: second }, { Name: 'Edited title' });
  await database.delete('BaseItems', { Id: third });
  const changed = await read({ ids: [third, wireGuid(second), second, parent], types: ['Movie'] }, t.signal);
  assert.deepEqual(changed.items.map(item => [item.id, item.name]), [[wireGuid(second), 'Edited title']]);
  assert.equal(changed.nextAfterId, null);
  await assert.rejects(read({ limit: 129 }, t.signal), /page size/);
  await assert.rejects(read({ types: [] }, t.signal), /item types/);
  await assert.rejects(read({ ids: [] }, t.signal), /item IDs/);
  await assert.rejects(read({ ids: Array(129).fill(first) }, t.signal), /item IDs/);
  await assert.rejects(read({ afterId: 'invalid' }, t.signal), /GUID/);
  await assert.rejects(read({}, AbortSignal.abort()), { name: 'AbortError' });
});
