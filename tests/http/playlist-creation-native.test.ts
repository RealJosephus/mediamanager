import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { unusedPort, portAvailable } from '../helpers/library-exchange-state.ts';
import { createWebServerFixture } from '../web/web-fixture.ts';

import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres', 'dotnet', 'jellyfinDll', 'nativeInstance', 'currentNativeSqlite'];

async function observations(origin: string, token: string, userId: string) {
  const rows: Array<{ Name: unknown; MediaType: unknown; OpenAccess: unknown; Shares: unknown; ItemIds: unknown }> = [];
  for (const [query, body] of [
    ['', { Name: 'Body only', MediaType: 'Audio' }],
    ['', { Name: 'Shared', MediaType: 'Audio', IsPublic: false,
      Users: [{ UserId: 'aa000000-bbbb-cccc-ddee-000000000033', CanEdit: true },
        { UserId: 'aa000000bbbbccccddee000000000044', CanEdit: false }] }],
    ['?name=Query%20only&mediaType=Audio', undefined],
    ['?name=Query%20wins&mediaType=Video', { Name: 'Body fallback', MediaType: 'Audio', IsPublic: false }],
    ['?name=%20&mediaType=invalid&ids=bad', { Name: 'Empty query fallback', MediaType: 'Video' }],
    ['?name=Null%20body&mediaType=Video', null],
  ] satisfies [unknown, unknown][]) {
    const initialHeaders = { Authorization: 'MediaBrowser Token="' + token + '"', Accept: 'application/json' };
    const headers: typeof initialHeaders & { [key: string]: string } = initialHeaders;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(origin + '/Playlists' + query, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const { Id } = await response.json();
    const item = await fetch(origin + '/Users/' + userId + '/Items/' + Id, { headers });
    const playlist = await fetch(origin + '/Playlists/' + Id, { headers });
    assert.equal(item.status, 200); assert.equal(playlist.status, 200);
    const { Name, MediaType } = await item.json();
    const { OpenAccess, Shares, ItemIds } = await playlist.json();
    if (Name === 'Shared') {
      const users = await fetch(origin + '/Playlists/' + Id + '/Users', { headers });
      assert.equal(users.status, 200);
      assert.deepEqual(await users.json(), Shares);
      assert.deepEqual(Shares, [{ UserId: 'aa000000bbbbccccddee000000000033', CanEdit: true },
        { UserId: 'aa000000bbbbccccddee000000000044', CanEdit: false }]);
    }
    rows.push({ Name, MediaType, OpenAccess, Shares, ItemIds });
  }
  return rows;
}

// A missing item isolates request binding from changes to the designated
// library. Valid bodies reach the controller and return 404, invalid ones
// fail earlier with the native model-state keys.
async function editBinding(request: (path: string, options: { method: string; body: unknown }) => Promise<Response>) {
  const results: Array<{ status: number; fields: string[] }> = [];
  for (const body of [
    { Video3DFormat: '' }, { Video3DFormat: 'MVC' }, { Video3DFormat: null },
    { Video3DFormat: ' ' }, { Video3DFormat: 'not-a-format' }, { LockedFields: [''] },
    { AirsBeforeSeasonNumber: '', CommunityRating: '7.5', Height: '0', Video3DFormat: '' },
  ]) {
    const response = await request('/Items/51f01010ce91440496508ae21180d8b8', { method: 'POST', body });
    const problem = response.status === 400 ? await response.json() : undefined;
    results.push({ status: response.status, fields: Object.keys(problem?.errors ?? {}).sort() });
  }
  return results;
}

test('item form binding and playlist creation match the designated server', { timeout: 300000 }, async t => {
  const current = await currentNativeReference();
  const parent = await mkdtemp(path.join(tmpdir(), 'playlist-creation-'));
  const clone = path.join(parent, 'instance'), port = await unusedPort(), origin = 'http://127.0.0.1:' + port;
  let reference: ReturnType<typeof current.start> | undefined, candidate: Awaited<ReturnType<typeof createWebServerFixture>> | undefined;
  try {
    await cp(current.sourceRoot, clone, { recursive: true });
    await mkdir(path.join(clone, 'log'), { recursive: true });
    await current.prepareClone(clone, port);
    reference = current.start({ referenceRoot: clone, outputRoot: parent, label: 'playlist', origin });
    await reference.ready();
    const native = await observations(origin, current.accessToken, current.userId);
    candidate = await createWebServerFixture({ signal: t.signal });
    const login = await fetch(candidate.origin + '/Users/AuthenticateByName', { method: 'POST',
      headers: { Authorization: 'MediaBrowser Client="Playlists", Device="Fixture", DeviceId="playlist-test", Version="1"', 'Content-Type': 'application/json' },
      body: JSON.stringify({ Username: candidate.username, Pw: candidate.password }) });
    assert.equal(login.status, 200);
    const account = await login.json();
    await t.test('nullable enums and required enum elements follow the native item update converter', async child => {
      const expected = await editBinding((path, { method, body }) => fetch(origin + path, { method,
        headers: { Authorization: 'MediaBrowser Token="' + current.accessToken + '"', 'Content-Type': 'application/json' },
        body: JSON.stringify(body) }));
      const observed = await editBinding(candidate!.administratorRequest);
      child.diagnostic(JSON.stringify({ expected, observed }));
      assert.deepEqual(expected.map(row => row.status), [404, 404, 404, 400, 400, 400, 404]);
      assert.deepEqual(observed, expected);
    });
    const actual = await observations(candidate.origin, account.AccessToken, account.User.Id);
    t.diagnostic(JSON.stringify({ native, actual }));
    assert.deepEqual(actual, native);
  } finally {
    try { await candidate?.close(); } finally {
      try {
        if (reference) {
          const stopped = await reference.stop(async () => (await fetch(origin + '/System/Shutdown', { method: 'POST',
            headers: { Authorization: 'MediaBrowser Token="' + current.accessToken + '"' } })).status, () => portAvailable(port));
          assert.ok(stopped.cleanShutdown && stopped.pidGone && stopped.portAvailable, JSON.stringify(stopped));
        }
      } finally { try { await current.finish(); } finally { await rm(parent, { recursive: true, force: true }); } }
    }
  }
});

test('effective playlist owner, shares and ordered item ids survive HTTP creation in PostgreSQL', async t => {
  const { database, request, reader } = await createMetadataHttpFixture(t);
  const owner = (await request('/Users/Me', { token: reader })).body.Id;
  const editor = (await request('/Users/New', { method: 'POST', body: { Name: 'Playlist editor' } })).body.Id;
  const movie = wireGuid(metadataMovieId), body = { Name: 'Body', Ids: [], UserId: editor, MediaType: 'Audio',
    Users: [{ UserId: editor, CanEdit: true }], IsPublic: false };
  const create = <Options extends object>(query: string, options: Options) => request('/Playlists?' + query, { method: 'POST', ...options });
  assert.equal((await create('name=Denied&userId=' + editor, { body: { ...body, UserId: owner }, token: reader })).status, 403);
  const mixed = await create('name=Mixed&userId=' + owner + '&mediaType=Video&ids=' + movie + ',invalid,' + movie,
    { body, token: reader });
  assert.equal(mixed.status, 200);
  const delegated = await create('name=%20&userId=' + owner + '&ids=invalid', { body: { ...body, Ids: [movie], Name: 'Fallback' } });
  assert.equal(delegated.status, 200);
  for (const [result, name, type, ids] of [[mixed, 'Mixed', 'Video', [movie, movie]], [delegated, 'Fallback', 'Audio', [movie]]] satisfies [unknown, unknown, unknown, unknown][]) {
    const id = nativeGuid(result.body.Id);
    const [row] = await database.rows('BaseItems', { where: { Id: id } });
    const links = await database.rows('LinkedChildren', { where: { ParentId: id }, orderBy: [{ column: 'SortOrder', direction: 'ASC' }] });
    assert.equal(row.Name, name); assert.equal(row.MediaType, type);
    assert.deepEqual(links.map(link => wireGuid(link.ChildId)), ids);
    const data = JSON.parse(row.Data!);
    assert.equal(wireGuid(data.OwnerUserId), owner);
    assert.equal(data.OpenAccess, false);
    assert.deepEqual(data.Shares.map((share: { UserId: unknown }) => ({ ...share, UserId: wireGuid(share.UserId) })), [{ UserId: editor, CanEdit: true }]);
    const persisted = await request('/Playlists/' + result.body.Id, { token: reader });
    assert.equal(persisted.status, 200); assert.deepEqual(persisted.body.ItemIds, ids);
  }
  const route = '/Playlists/' + delegated.body.Id + '/Items', parent = nativeGuid(delegated.body.Id);
  const members = async () => (await database.rows('LinkedChildren', { where: { ParentId: parent },
    orderBy: [{ column: 'SortOrder', direction: 'ASC' }] })).map(row => wireGuid(row.ChildId));
  assert.equal((await request(route + '?entryIds=%20' + movie + '%20', { method: 'DELETE', token: reader })).status, 204);
  assert.deepEqual(await members(), []);
  assert.equal((await request(route + '?ids=' + movie + ',outdated,' + movie, { method: 'POST', token: reader })).status, 204);
  assert.deepEqual(await members(), [movie, movie]);
});
