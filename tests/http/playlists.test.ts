import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApplication } from '../helpers/application.ts';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { PlaylistAccessError } from '../../src/library/playlist-access.js';

const ids = {
  owner: '81000000000000000000000000000001',
  other: '81000000000000000000000000000002',
  playlist: '82000000000000000000000000000001',
  first: '83000000000000000000000000000001',
  second: '83000000000000000000000000000002'
};
const owner = { Id: nativeGuid(ids.owner), Policy: { IsAdministrator: false } };
const other = { Id: nativeGuid(ids.other), Policy: { IsAdministrator: false } };

interface PlaylistFixtureIdentity {
  IsAdministrator?: boolean;
  IsApiKey?: boolean;
  UserId?: string;
  User?: typeof owner | null;
}
async function fixture({ playlists, auth = {}, onError = () => {} }: {
  playlists?: unknown; auth?: PlaylistFixtureIdentity; onError?: () => void;
} = {}) {
  const authenticated = { IsAuthenticated: true, IsAdministrator: false, IsApiKey: false,
    UserId: ids.owner, User: owner, ...auth };
  const application = await createTestApplication({
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    authentication: {
      async authenticate() { return authenticated; },
      authorize(value) { if (!value.IsAuthenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 }); }
    },
    users: { async getUser(id: string) { return id === ids.owner ? owner : id === ids.other ? other : null; } },
    library: { async getDeletionItem(id) { return { item: { Id: id, Type: 'Playlist' }, canDelete: true }; } },
    playlists: playlists as NonNullable<Parameters<typeof createTestApplication>[0]>["playlists"],
    onError
  });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${listeningPort(application.server)}`;
  return {
    async request(route: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}) {
      const response = await fetch(origin + route, { method,
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      let data = text;
      try { data = JSON.parse(text); } catch { /* Native error responses can be plain text. */ }
      return { status: response.status, data };
    },
    close: () => new Promise<Error | undefined>(resolve => application.server.close(resolve))
  };
}

test('playlist access decisions use native controller results and unrelated provider failures remain observable', async () => {
  let errors = 0;
  const application = await fixture({ onError: () => { errors++; }, playlists: {
    async getSnapshot() { throw new PlaylistAccessError('Playlist not found'); },
    getUser() { throw new PlaylistAccessError('User permissions not found'); },
    async removeUser() { throw new PlaylistAccessError('Forbidden'); },
    async getItems() { throw Object.assign(new Error('Private provider path'), { status: 404 }); },
  } });
  try {
    const path = '/Playlists/' + ids.playlist, share = path + '/Users/' + ids.other;
    assert.deepEqual(await application.request(path), { status: 404, data: 'Playlist not found' });
    assert.deepEqual(await application.request(share), { status: 404, data: 'User permissions not found' });
    assert.deepEqual(await application.request(share, { method: 'DELETE' }), { status: 403, data: '' });
    assert.equal(errors, 0);
    assert.deepEqual(await application.request(path + '/Items'), { status: 404, data: 'Error processing request.' });
    assert.equal(errors, 1);
  } finally { await application.close(); }
});

test('playlist HTTP contract binds creation parameters and every managed playlist operation', async () => {
  const calls: Array<unknown[]> = [];
  const readers = new Set<AbortSignal>();
  function read({ signal, ...options }: { signal: AbortSignal }) {
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.ok(!readers.has(signal));
    readers.add(signal);
    return options;
  }
  const playlists = {
    async create(input: unknown) { calls.push(['create', input]); return { Id: ids.playlist }; },
    async getSnapshot(id: unknown, options: { signal: AbortSignal }) {
      calls.push(['get', id, read(options)]);
      return { value: { Shares: [], OpenAccess: true, ItemIds: [ids.first] }, revision: 'v1' };
    },
    async update(id: unknown, options: unknown) { calls.push(['update', id, options]); },
    async getUsers(id: unknown, options: { signal: AbortSignal }) { calls.push(['users', id, read(options)]); return [{ UserId: ids.other, CanEdit: true }]; },
    async getUser(id: unknown, userId: unknown, options: { signal: AbortSignal }) { calls.push(['user', id, userId, read(options)]); return { UserId: userId, CanEdit: true }; },
    async updateUser(id: unknown, userId: unknown, options: unknown) { calls.push(['update-user', id, userId, options]); },
    async removeUser(id: unknown, userId: unknown, options: unknown) { calls.push(['remove-user', id, userId, options]); },
    async add(id: unknown, itemIds: unknown, options: unknown) { calls.push(['add', id, itemIds, options]); },
    async remove(id: unknown, entryIds: unknown, options: unknown) { calls.push(['remove', id, entryIds, options]); },
    async move(id: unknown, entryId: unknown, newIndex: unknown, options: unknown) { calls.push(['move', id, entryId, newIndex, options]); },
    async getItems(id: unknown, options: { signal: AbortSignal }) { calls.push(['items', id, read(options)]); return { Items: [], TotalRecordCount: 0, StartIndex: 1 }; },
    async delete(id: unknown, { user, isApiKey, channelAccess }: { user: unknown; isApiKey: unknown; channelAccess: unknown }) {
      assert.equal(channelAccess, undefined);
      calls.push(['delete', id, { user, isApiKey }]);
    }
  };
  const application = await fixture({ playlists });
  try {
    const created = await application.request(`/Playlists?name=Query%20Name&ids=bad,${ids.second},${ids.first}&mediaType=Audio`, {
      method: 'POST', body: { nAmE: 'Body Name', iDs: [ids.first, ids.second], mEdIaTyPe: 'Video' }
    });
    assert.deepEqual(created, { status: 200, data: { Id: ids.playlist } });
    assert.deepEqual(calls.shift(), ['create', { name: 'Query Name', ids: [ids.second, ids.first],
      user: owner, mediaType: 'Audio', users: [], isPublic: true }]);

    assert.deepEqual(await application.request(`/Playlists/${ids.playlist}`), {
      status: 200, data: { Shares: [], OpenAccess: true, ItemIds: [ids.first] }
    });
    assert.deepEqual(calls.shift(), ['get', ids.playlist, { user: owner }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}`, { method: 'POST', body: {
      nAmE: 'Renamed', iDs: [ids.first, ids.first], uSeRs: [{ uSeRiD: ids.other, cAnEdIt: true }], iSpUbLiC: false
    } })).status, 204);
    assert.deepEqual(calls.shift(), ['update', ids.playlist, { user: owner, name: 'Renamed', ids: [ids.first, ids.first],
      users: [{ UserId: ids.other, CanEdit: true }], isPublic: false }]);
    assert.equal((await application.request(`/Playlists/${ids.playlist}`, { method: 'POST',
      body: { Name: null, Ids: null, Users: null, IsPublic: null } })).status, 204);
    assert.deepEqual(calls.shift(), ['update', ids.playlist,
      { user: owner, name: null, ids: null, users: null, isPublic: null }]);

    assert.deepEqual(await application.request(`/Playlists/${ids.playlist}/Users`), {
      status: 200, data: [{ UserId: ids.other, CanEdit: true }]
    });
    assert.deepEqual(calls.shift(), ['users', ids.playlist, { user: owner }]);
    assert.deepEqual(await application.request(`/Playlists/${ids.playlist}/Users/${ids.other}`), {
      status: 200, data: { UserId: ids.other, CanEdit: true }
    });
    assert.deepEqual(calls.shift(), ['user', ids.playlist, ids.other, { user: owner }]);
    assert.equal((await application.request(`/Playlists/${ids.playlist}/Users/${ids.other}`, {
      method: 'POST', body: { CanEdit: null }
    })).status, 204);
    assert.deepEqual(calls.shift(), ['update-user', ids.playlist, ids.other, { user: owner, canEdit: null }]);
    assert.equal((await application.request(`/Playlists/${ids.playlist}/Users/${ids.other}`, {
      method: 'DELETE'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['remove-user', ids.playlist, ids.other, { user: owner }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items?ids=${ids.first},${ids.second}&position=1`,
      { method: 'POST' })).status, 204);
    assert.deepEqual(calls.shift(), ['add', ids.playlist, [ids.first, ids.second], { user: owner, position: 1 }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items?iDs=${ids.first},${ids.second}&Ids=%20${ids.first}%20`,
      { method: 'POST' })).status, 204);
    assert.deepEqual(calls.shift(), ['add', ids.playlist, [ids.first], { user: owner, position: undefined }]);

    const upperEntry = ids.first.toUpperCase();
    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items?entryIds=${upperEntry}`, {
      method: 'DELETE'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['remove', ids.playlist, [upperEntry], { user: owner, isApiKey: false }]);
    assert.equal((await application.request(`/emby/Playlists/${ids.playlist}/Items/Delete?EntryIds=${upperEntry}`, {
      method: 'POST'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['remove', ids.playlist, [upperEntry], { user: owner, isApiKey: false }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items?entryIds=%20a,b%20&EntryIds=&entryIds=%C2%A0c%C2%A0`,
      { method: 'DELETE' })).status, 204);
    assert.deepEqual(calls.shift(), ['remove', ids.playlist, ['a,b', '', 'c'], { user: owner, isApiKey: false }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items/${upperEntry}/Move/0`, {
      method: 'POST'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['move', ids.playlist, upperEntry, 0, { user: owner }]);

    const entry = 'p' + ids.second;
    assert.equal((await application.request(`/emby/Playlists/${ids.playlist}/Items/${entry}/Move/1`, {
      method: 'POST'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['move', ids.playlist, entry, 1, { user: owner, embyEntries: true }]);
    assert.equal((await application.request(`/emby/Playlists/${ids.playlist}/Items/Delete?EntryIds=${entry},${upperEntry}`, {
      method: 'POST'
    })).status, 204);
    assert.deepEqual(calls.shift(), ['remove', ids.playlist, [entry, upperEntry],
      { user: owner, isApiKey: false, embyEntries: true }]);

    const items = await application.request(`/Playlists/${ids.playlist}/Items?startIndex=1&limit=2&fields=Path&enableImages=false`);
    assert.deepEqual(items, { status: 200, data: { Items: [], TotalRecordCount: 0, StartIndex: 1 } });
    assert.deepEqual(calls.shift(), ['items', ids.playlist, { user: owner, startIndex: 1, limit: 2,
      dtoOptions: { fields: 'Path', enableImages: 'false' } }]);

    assert.equal((await application.request(`/Items/${ids.playlist}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(calls.shift(), ['delete', ids.playlist, { user: owner, isApiKey: false }]);
    assert.deepEqual(calls, []);
  } finally { await application.close(); }
});

test('playlist update binding preserves nullable members and rejects invalid DTO shapes', async () => {
  const calls: Array<unknown[]> = [];
  const playlists = {
    async update(id: unknown, options: unknown) { calls.push(['update', id, options]); },
    async updateUser(id: unknown, userId: unknown, options: unknown) { calls.push(['update-user', id, userId, options]); }
  };
  const application = await fixture({ playlists });
  try {
    for (const body of [{ Name: 1 }, { Ids: 1 }, { Users: {} }, { IsPublic: 'true' }]) {
      assert.equal((await application.request(`/Playlists/${ids.playlist}`, { method: 'POST', body })).status, 400);
    }
    assert.equal((await application.request(`/Playlists/${ids.playlist}`, { method: 'POST', body: {
      Ids: `not-a-guid,,${ids.second}`, Users: [{ UserId: null }]
    } })).status, 204);
    assert.deepEqual(calls.shift(), ['update', ids.playlist, { user: owner, name: undefined, ids: [ids.second],
      users: [{ UserId: '00000000000000000000000000000000', CanEdit: false }], isPublic: undefined }]);

    assert.equal((await application.request(`/Playlists/${ids.playlist}/Users/${ids.other}`, {
      method: 'POST', body: { CanEdit: 'true' }
    })).status, 400);
    assert.equal((await application.request(`/Playlists/${ids.playlist}/Users/${ids.other}`, {
      method: 'POST', body: {}
    })).status, 204);
    assert.deepEqual(calls.shift(), ['update-user', ids.playlist, ids.other, { user: owner, canEdit: undefined }]);
    assert.deepEqual(calls, []);
  } finally { await application.close(); }
});

test('playlist creation validates supplied DTOs and authorizes the selected owner', async () => {
  const calls: Array<{ user: { Id: unknown; }; }> = [] as { user: { Id: unknown; }; }[];
  const service = { async create(input: { user: { Id: unknown; }; }) { calls.push(input); return { Id: ids.playlist }; } };
  const application = await fixture({ playlists: service });
  try {
    assert.equal((await application.request('/Playlists', { method: 'POST', body: {} })).status, 400);
    assert.equal((await application.request('/Playlists', { method: 'POST', body: { Name: 'Escalate', UserId: ids.other } })).status, 403);
    assert.equal((await application.request('/Playlists?name=legacy&userId=' + ids.other, { method: 'POST' })).status, 403);
    assert.equal((await application.request('/Playlists?name=legacy', { method: 'POST', body: {} })).status, 400);
    assert.equal((await application.request('/Playlists?userId=' + ids.owner + '&ids=invalid&name=%20&mediaType=invalid',
      { method: 'POST', body: { Name: 'Fallback', UserId: ids.other, Ids: [ids.first], MediaType: 'Video' } })).status, 200);
    assert.deepEqual(calls.shift(), { name: 'Fallback', user: owner, ids: [ids.first], mediaType: 'Video', users: [], isPublic: true });
    for (const body of [undefined, null]) {
      assert.equal((await application.request('/Playlists?name=legacy&mediaType=2', { method: 'POST', body })).status, 200);
      assert.deepEqual(calls.shift(), { name: 'legacy', user: owner, ids: [], mediaType: 'Audio', users: [], isPublic: false });
    }
    assert.deepEqual([...calls], []);
  } finally { await application.close(); }

  const administrator = await fixture({ playlists: service,
    auth: { IsAdministrator: true, User: { ...owner, Policy: { IsAdministrator: true } } } });
  try {
    assert.equal((await administrator.request('/Playlists', { method: 'POST',
      body: { Name: 'Owned by another user', UserId: ids.other, IsPublic: false } })).status, 200);
    assert.equal(wireGuid(calls.at(-1)!.user.Id), ids.other);
  } finally { await administrator.close(); }

  const unavailable = await fixture();
  try {
    assert.equal((await unavailable.request(`/Playlists/${ids.playlist}`)).status, 501);
    assert.equal((await unavailable.request('/Playlists', { method: 'POST', body: { Name: 'Unavailable' } })).status, 501);
  } finally { await unavailable.close(); }
});

test('playlist API-key mutations retain the native no-user authorization branch', async () => {
  const calls: Array<unknown[]> = [];
  const playlists = {
    async remove(id: unknown, entryIds: unknown, options: unknown) { calls.push(['remove', id, entryIds, options]); },
    async delete(id: unknown, { user, isApiKey, channelAccess }: { user: unknown; isApiKey: unknown; channelAccess: unknown }) {
      assert.equal(channelAccess, undefined);
      calls.push(['delete', id, { user, isApiKey }]);
    }
  };
  const application = await fixture({ playlists,
    auth: { IsApiKey: true, IsAdministrator: true, UserId: '00000000000000000000000000000000', User: null } });
  try {
    assert.equal((await application.request(`/Playlists/${ids.playlist}/Items?entryIds=${ids.first}`, {
      method: 'DELETE'
    })).status, 204);
    assert.equal((await application.request(`/Items/${ids.playlist}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(calls, [
      ['remove', ids.playlist, [ids.first], { user: null, isApiKey: true }],
      ['delete', ids.playlist, { user: null, isApiKey: true }]
    ]);
  } finally { await application.close(); }
});
