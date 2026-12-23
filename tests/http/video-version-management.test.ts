import assert from 'node:assert/strict';
import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('version writes check the entire selection before merging and bind splits to group membership', async t => {
  const { database, filename, request, reader } = await createMetadataHttpFixture(t);
  const a = idKey(metadataMovieId);
  const bytes = await readFile(filename);
  async function add(id: string, name: string) {
    const file = path.join(path.dirname(filename), name + '.m2ts');
    await copyFile(filename, file);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: nativeGuid(id), ChannelId: nativeGuid('0'.repeat(32)),
      Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: name, SortName: name, CleanName: name,
      IsMovie: true, Path: file, MediaType: 'Video', PresentationUniqueKey: id, Data: '{"VideoType":"VideoFile"}',
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
    return file;
  }
  const b = '60810000000000000000000000000002', c = '60810000000000000000000000000003';
  const files = [filename, await add(b, 'Matinee'), await add(c, 'Concert')];
  async function tag(id: string) {
    const response = await request('/Items/' + id + '/MetadataEditor');
    assert.equal(response.status, 200);
    const value = response.headers.get('etag');
    assert.ok(value);
    return value;
  }
  async function sources(id: string) {
    const response = await request('/Items/' + id + '/PlaybackInfo', { token: reader });
    assert.equal(response.status, 200);
    return response.body.MediaSources.map((row: { Id: string }) => row.Id).sort();
  }

  const merge = '/Videos/MergeVersions?Ids=' + a + ',' + b;
  const split = '/Videos/' + b + '/AlternateSources';
  const emby = '/emby' + split + '/Delete';
  const method = 'POST';
  // The first PlaybackInfo request probes each unscanned file and commits
  // its metadata. A selection reviewed before that refresh must be stale.
  const beforeProbe = await tag(b);
  for (const id of [a, b, c]) assert.deepEqual(await sources(id), [id]);
  const first = await tag(a), second = await tag(b), third = await tag(c);
  assert.notEqual(beforeProbe, second);
  for (const other of [beforeProbe, third]) {
    assert.equal((await request(merge, { method, headers: { 'If-Match': first + ', ' + other } })).status, 412);
    assert.deepEqual(await sources(a), [a]);
    assert.deepEqual(await sources(b), [b]);
    assert.equal(await tag(a), first);
    assert.equal(await tag(b), second);
  }
  const headers = { 'If-Match': first + ', ' + second };
  const writes = await Promise.all([request(merge, { method, headers }), request(merge, { method, headers })]);
  assert.deepEqual(writes.map(row => row.status).sort(), [204, 412]);
  assert.deepEqual(await sources(a), [a, b]);
  const fromAlternate = await tag(b);
  assert.equal((await request('/Videos/MergeVersions?Ids=' + a + ',' + c, { method })).status, 204);
  assert.equal((await request(split, { method: 'DELETE', headers: { 'If-Match': fromAlternate } })).status, 412);
  assert.deepEqual(await sources(a), [a, b, c]);
  assert.equal((await request(emby, { method, token: null })).status, 401);
  assert.equal((await request(emby, { method, token: reader })).status, 403);
  assert.equal((await request(emby, { method })).status, 204);
  for (const id of [a, b, c]) assert.deepEqual(await sources(id), [id]);
  assert.equal((await request('/emby' + merge, { method })).status, 204);
  assert.deepEqual(await sources(a), [a, b]);
  assert.equal((await request(split, { method: 'DELETE', headers: { 'If-Match': await tag(b) } })).status, 204);
  for (const id of [a, b, c]) assert.deepEqual(await sources(id), [id]);
  for (const file of files) assert.deepEqual(await readFile(file), bytes);
});
