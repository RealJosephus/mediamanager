import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import {
  createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString,
} from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

test('cross-source watch events are atomic, idempotent and isolated by receiver and source edition', {
  skip: !postgresTestConnectionString,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cross-source-watch-'));
  const database = await createPostgresTestDatabase(null, 'cross_watch');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { force: true, recursive: true }); } }
  });
  runtime = await createTestRuntime({
    database, programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config'),
    configuration: { IsStartupWizardCompleted: true }, serverId: 'watch-state-test',
  });
  const listener = runtime.networkHost.listeners.find(entry => entry.scheme === 'http');
  assert.ok(listener);
  const server = `http://127.0.0.1:${listener.port}`;
  async function login(name: string) {
    const user = await runtime!.users.createUser({ Name: name, Password: 'reader-password' });
    const response = await fetch(server + '/Users/AuthenticateByName', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `MediaBrowser Client="Watch test", Device="Isolated", DeviceId="${name}", Version="1"`,
    }, body: JSON.stringify({ Username: name, Pw: 'reader-password' }), signal: t.signal });
    assert.equal(response.status, 200);
    return { id: user.Id, token: String((await response.json()).AccessToken) };
  }
  const other = await login('Other'), viewer = await login('Viewer');
  const adminKey = (await runtime.apiKeys.create('No personal watch state')).AccessToken;
  function ingest(events: object[], token = viewer.token) {
    return fetch(server + '/Users/Me/ExternalWatchHistory', { method: 'POST',
      headers: { 'X-Emby-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(events), signal: t.signal });
  }
  async function states(search = '', token = viewer.token) {
    const response = await fetch(server + '/Users/Me/ExternalWatchHistory?' + search, {
      headers: { 'X-Emby-Token': token }, signal: t.signal,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const base = { eventId: 'edition-one', originServerId: 'source', originProfileId: 'alice', originItemId: 'video',
    domain: 'movie', editionKey: 'director', providerIds: { imdb: 'tt1392190', tmdb: '76341' },
    updatedAt: 2000, played: false, positionSeconds: 240, durationSeconds: 3600 };
  assert.equal((await ingest([base], adminKey)).status, 403);
  const parallel = await Promise.all([ingest([base]), ingest([base])]);
  const confirmations = await Promise.all(parallel.map(async response => {
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }));
  assert.deepEqual(confirmations.map(reply => reply.Inserted).sort(), [0, 1]);
  assert.ok(confirmations.every(reply => reply.Accepted === 1));
  const additions = [
    { ...base, eventId: 'watch-from-an-earlier-device', updatedAt: 1000, positionSeconds: 10 },
    { ...base, eventId: 'favorite-toggle', kind: 'favorite', updatedAt: 3000, positionSeconds: 0, favorite: true },
    { ...base, eventId: 'second-edit', editionKey: 'theatrical', positionSeconds: 60 },
    { ...base, eventId: 'other-source-account', originProfileId: 'bob', positionSeconds: 35 },
  ];
  assert.equal((await ingest(additions)).status, 200);
  assert.equal((await ingest([{ ...base, eventId: 'rejected-with-batch', editionKey: 'special' }, { ...base, positionSeconds: 2 }])).status, 409);
  const records = (await states('Domain=movie&Imdb=tt1392190')).Items;
  assert.equal(records.length, 3);
  assert.equal(records[0].favorite.value, true);
  assert.equal(records[0].playback.positionSeconds, 240);
  assert.equal(records.find((item: typeof records[number]) => item.editionKey === 'theatrical').playback.positionSeconds, 60);
  assert.equal(records.find((item: typeof records[number]) => item.originProfileId === 'bob').playback.positionSeconds, 35);
  assert.equal((await states('Domain=movie&Imdb=tt1392190&Tmdb=180')).Items.length, 0);
  assert.equal((await states('Limit=1')).NextStartIndex, 1);
  assert.deepEqual((await states('', other.token)).Items, []);
  assert.deepEqual(await database.rows('UserData', { where: { UserId: viewer.id } }), []);
  await runtime.users.deleteUser(viewer.id);
  const control = await database.client.query(`SELECT key FROM ${q(database.controlSchema)}.state WHERE key LIKE $1`,
    [`clientWatch:v1:${idKey(viewer.id)}:%`]);
  assert.deepEqual(control.rows, []);
});
