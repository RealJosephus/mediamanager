import { requireFixture, fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createMetadataHttpFixture, existingTmdbId, identifiedTmdbId, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('identification validates the reviewed revision inside the per-item refresh queue', { timeout: 120000 }, async t => {
  const { request, upstream, reader } = await createMetadataHttpFixture(t);
  const id = idKey(metadataMovieId);
  const editor = '/Items/' + id + '/MetadataEditor';
  const target = '/Items/RemoteSearch/Apply/' + id + '?replaceAllImages=false';
  const revision = (await request(editor)).headers.get('etag');
  assert.ok(revision);
  const apply = (tag: string, token?: string) => request(target, { method: 'POST', token, headers: { 'If-Match': tag },
    body: { Name: 'Identified feature', ProviderIds: { Tmdb: String(identifiedTmdbId) }, SearchProviderName: 'TheMovieDb' } });
  assert.equal((await apply('invalid', reader)).status, 403);
  assert.equal((await apply('invalid')).status, 400);
  assert.equal((await apply('"not-current"')).status, 412);
  const calls = () => upstream.requests.filter(entry => entry.path === '/3/movie/' + identifiedTmdbId).length;
  assert.equal(calls(), 0);
  const results = await Promise.all([apply(revision), apply(revision)]);
  assert.deepEqual(results.map(result => result.status).sort(), [204, 412]);
  assert.ok(calls() > 0);
  const after = calls();
  assert.notEqual((await request(editor)).headers.get('etag'), revision);
  assert.equal((await apply(revision)).status, 412);
  assert.equal(calls(), after);
  const item = (await request('/Items/' + id, { token: reader })).body;
  assert.equal(item.Name, 'Identified feature');
  assert.equal(item.ProviderIds.Tmdb, String(identifiedTmdbId));
});

test('removing a favorite survives identifying the movie back to its original TMDB entry', async t => {
  const { database, runtime, request, reader } = await createMetadataHttpFixture(t);
  const id = idKey(metadataMovieId), favorite = '/UserFavoriteItems/' + id;
  const identify = async (tmdb: unknown, name: string) => {
    const response = await request('/Items/RemoteSearch/Apply/' + id + '?replaceAllImages=false', { method: 'POST',
      body: { Name: name, ProviderIds: { Tmdb: String(tmdb) }, SearchProviderName: 'TheMovieDb' } });
    assert.equal(response.status, 204, response.bytes.toString());
    const item = await request('/Items/' + id, { token: reader });
    assert.equal(item.status, 200);
    assert.equal(item.body.ProviderIds.Tmdb, String(tmdb));
    return item.body.UserData;
  };
  const marked = await request(favorite, { method: 'POST', token: reader });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.IsFavorite, true);
  const [original] = await database.rows('UserData', { where: { ItemId: metadataMovieId, CustomDataKey: String(existingTmdbId) } });
  const retention = '2027-02-14 00:00:00';
  const originalKey = { ItemId: original.ItemId, UserId: original.UserId, CustomDataKey: original.CustomDataKey };
  await database.update('UserData', originalKey, { RetentionDate: retention });
  const other = await runtime.users.createUser({ Name: 'Another reader' });
  const otherKey = { ...originalKey, UserId: nativeGuid(other.Id) };
  await database.insert('UserData', { ...original, ...otherKey });

  assert.equal((await identify(identifiedTmdbId, 'Identified feature')).IsFavorite, true);
  const removed = await request(favorite, { method: 'DELETE', token: reader });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.IsFavorite, false);
  const rows = await database.rows('UserData', { where: { ItemId: original.ItemId, UserId: original.UserId } });
  assert.deepEqual(new Set(rows.map(row => row.CustomDataKey)),
    new Set([String(existingTmdbId), String(identifiedTmdbId), 'tt9876543', metadataMovieId.toLowerCase()]));
  assert.ok(rows.every(row => !row.IsFavorite));
  assert.equal(rows.find(row => row.CustomDataKey === original.CustomDataKey)!.RetentionDate, retention);
  assert.equal((await database.rows('UserData', { where: otherKey }))[0].IsFavorite, true);
  assert.equal((await identify(existingTmdbId, 'Existing feature')).IsFavorite, false);
  const read = await request('/UserItems/' + id + '/UserData', { token: reader });
  assert.equal(read.status, 200);
  assert.equal(read.body.IsFavorite, false);
});

test('item lookup follows the public identify contract through runtime TMDB, metadata refresh and PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 120000,
}, async t => {
  const { database, runtime, upstream, request, reader, errors } = await createMetadataHttpFixture(t);
  const id = idKey(metadataMovieId), result = { requests: {} as { [key: string]: { status: number; body: unknown; contentType: null | string } } };
  t.after(() => writeFile(path.join(validationOutputRoot(), 'item-lookup-' + randomUUID() + '.json'),
    JSON.stringify({ ...result, upstream: upstream.requests, errors: errors.map(error => ({ name: failureProperty(error, 'name'), code: failureProperty(error, 'code'),
      message: failureProperty(error, 'message') })) }, null, 2)));
  const probe = async (name: string, route: string, options?: Parameters<typeof request>[1]) => {
    const response = await request(route, options);
    result.requests[name] = { status: response.status, body: response.body ?? response.bytes.toString(), contentType: response.contentType };
    return response;
  };
  const externalIds = `/Items/${id}/ExternalIdInfos`;
  const empty = '00000000000000000000000000000000';
  assert.equal((await probe('anonymous external identities', externalIds, { token: null })).status, 401);
  assert.equal((await probe('ordinary external identities', externalIds, { token: reader })).status, 403);
  const ids = await probe('external identities', externalIds);
  assert.equal(ids.status, 200);
  assert.deepEqual(ids.body, [{ Name: 'IMDb', Key: 'Imdb' }, { Name: 'TheMovieDb', Key: 'Tmdb', Type: 'Movie' },
    { Name: 'TheMovieDb', Key: 'TmdbCollection', Type: 'BoxSet' }]);
  assert.equal((await probe('empty external identity item', externalIds.replace(id, empty))).status, 400);
  const search = <Value>(type: string, body: Value, token?: string) => probe(`search ${type}`, `/Items/RemoteSearch/${type}`, { method: 'POST', body, token });
  const body = { SearchInfo: { Name: 'Title to identify', Year: '2021' }, ItemId: id, SearchProviderName: 'themoviedb' };
  const movie = await search('Movie', body, reader);
  assert.equal(movie.status, 200);
  assert.equal(movie.body.length, 1);
  assert.deepEqual(movie.body[0], { Name: 'Identified feature', ProviderIds: { Tmdb: String(identifiedTmdbId) },
    ProductionYear: 2021, PremiereDate: '2021-02-03T00:00:00.000Z', ImageUrl: upstream.origin + '/images/original/preferred.png',
    SearchProviderName: 'TheMovieDb', Overview: 'Identification changed this synopsis.', Artists: [] });
  const camel = await probe('camel-case search result', '/Items/RemoteSearch/Movie', { method: 'POST', body, token: reader,
    accept: 'application/json; profile="CamelCase"' });
  assert.equal(camel.status, 200);
  assert.deepEqual(camel.body[0].providerIds, { Tmdb: String(identifiedTmdbId) });
  const sampleSearch = { SearchInfo: { Name: 'web search sample' }, IncludeDisabledProviders: true };
  for (const [type, name, providerId] of [['Series', 'Identified series', '703'], ['BoxSet', 'Identified collection', '704'],
    ['Person', 'Identified person', '705']] satisfies [unknown, unknown, unknown][]) {
    if (type === 'Person') assert.equal((await search(type, sampleSearch, reader)).status, 403);
    const response = await search(type, sampleSearch);
    assert.equal(response.status, 200);
    assert.equal(response.body[0].Name, name);
    assert.deepEqual(response.body[0].ProviderIds, { Tmdb: providerId });
  }
  for (const type of ['Trailer', 'MusicVideo', 'MusicArtist', 'MusicAlbum', 'Book']) {
    const response = await search(type, sampleSearch);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, [], `No scoped remote provider is configured for ${type}`);
  }
  const invalid = await probe('malformed search year', '/Items/RemoteSearch/Movie', { method: 'POST', body: { SearchInfo: { Year: 'invalid' } } });
  assert.equal(invalid.status, 400);
  const applyPath = `/Items/RemoteSearch/Apply/${id}?replaceAllImages=false`;
  const selected = movie.body[0];
  assert.equal((await probe('ordinary apply', applyPath, { method: 'POST', body: selected, token: reader })).status, 403);
  assert.equal((await probe('apply empty item', applyPath.replace(id, empty), { method: 'POST', body: selected })).status, 400);
  assert.equal((await probe('apply missing item', applyPath.replace(id, '73a50000000000000000000000000000'), { method: 'POST', body: selected })).status, 404);
  const response = await probe('apply selected movie', applyPath, { method: 'POST', body: selected });
  assert.equal(response.status, 204, errors.map(error => failureProperty(error, 'message')).join('\n') || response.bytes.toString());
  const rows = await database.rows('BaseItemProviders', { where: { ItemId: metadataMovieId } });
  const committed = await probe('applied item readback', `/Items/${id}`, { token: reader });
  assert.equal(committed.status, 200);
  (result as typeof result & { applied: unknown }).applied = { name: committed.body.Name, overview: committed.body.Overview, providerIds: committed.body.ProviderIds,
    persistentProviderIds: Object.fromEntries(rows.map(({ ProviderId, ProviderValue }) => [ProviderId, ProviderValue] as const)) };
  assert.deepEqual(fixtureValue(result, "applied"), { name: 'Identified feature', overview: 'Identification changed this synopsis.',
    providerIds: { Tmdb: '702', Imdb: 'tt9876543' }, persistentProviderIds: { Tmdb: '702', Imdb: 'tt9876543' } });
  assert.equal((await runtime.library.getItemRecord(id)).ProductionYear, 2021);
  assert.ok(upstream.requests.some(entry => entry.path === '/3/search/movie' && entry.query.language === 'fr'));
  assert.ok(upstream.requests.some(entry => entry.path === '/3/movie/' + identifiedTmdbId));

  const scopedProvider = 'Context-bound fixture';
  (runtime.metadata!.registry as { register: (arg1: unknown) => unknown }).register({ id: 'item-lookup-context', name: scopedProvider, providers: [{
    id: 'item-lookup-context-movie', name: scopedProvider, kind: 'remote', itemTypes: ['Movie'],
    supports: (item: { Id: unknown }) => idKey(item.Id) === id,
    search: async () => [{ Name: 'Scoped movie result' }],
  }] });
  const scopedBody = { ...body, SearchProviderName: scopedProvider };
  const scopedSearch = (name: string, token?: string, itemId = id) => probe(name, '/Items/RemoteSearch/Movie',
    { method: 'POST', body: { ...scopedBody, ItemId: itemId }, token });
  const visible = await scopedSearch('remote lookup with visible context', reader);
  assert.equal(visible.status, 200);
  assert.equal(visible.body[0].Name, 'Scoped movie result');
  const readerRecord = requireFixture(await runtime.users.getUser((await request('/Users/Me', { token: reader })).body.Id), 'persisted test user');
  await database.update('BaseItems', { Id: metadataMovieId }, { Tags: 'Fixture restricted tag' });
  await runtime.users.updatePolicy(readerRecord.Id, { ...readerRecord.Policy, BlockedTags: ['Fixture restricted tag'] });
  assert.equal((await request('/Items/' + id, { token: reader })).status, 404);
  const hidden = await scopedSearch('remote lookup with restricted context', reader);
  const missing = await scopedSearch('remote lookup with missing context', reader, '60810000000000000000000000000009');
  assert.equal(hidden.status, 200);
  assert.equal(missing.status, 200);
  assert.deepEqual(hidden.body, []);
  assert.deepEqual(hidden.body, missing.body);
  assert.deepEqual((await scopedSearch('admin remote lookup with full context')).body, visible.body);
});
