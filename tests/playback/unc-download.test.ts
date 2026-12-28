import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

test('UNC downloads resolve either separator on the same mount and suggest only the basename', {
  skip: !postgresTestConnectionString,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'unc-download-'));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); } }
  });
  const media = path.join(root, 'media'), storageConfiguration = path.join(root, 'storage.json');
  const bytes = Buffer.from([0, 1, 128, 255]);
  await mkdir(media);
  await writeFile(path.join(media, 'clip.mkv'), bytes);
  await writeFile(storageConfiguration, JSON.stringify({
    instances: [{ id: 'films', type: 'local', config: { root: media, writable: false } }],
    mounts: [{ instanceId: 'films', path: '/films', root: '/', capabilities: {} }],
    prefixes: [{ style: 'windows', identityRoot: '\\\\nas\\Films', accessRoot: '/films', caseSensitive: false,
      returnAccess: 'Isolated UNC download fixture.' }],
  }));
  database = await createPostgresTestDatabase(null, 'unc_download');
  const origin = 'https://player.example';
  runtime = await createTestRuntime({ database, storageConfiguration, programDataPath: path.join(root, 'program'),
    configurationDirectoryPath: path.join(root, 'config'), configuration: { IsStartupWizardCompleted: true, CorsHosts: [origin] }, serverId: 'unc-download' });
  const token = (await runtime.apiKeys.create('UNC download')).AccessToken;
  const listener = runtime.networkHost.listeners.find(entry => entry.scheme === 'http');
  assert.ok(listener);
  const { port } = listener;
  const id = nativeGuid('60810000000000000000000000000001');
  const identity = '\\\\nas\\Films\\clip.mkv';
  await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    Name: 'Clip', MediaType: 'Video', Path: identity, SortName: 'clip', PresentationUniqueKey: idKey(id),
    DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
  for (const filename of [identity, '//nas/Films/clip.mkv']) {
    await database.update('BaseItems', { Id: id }, { Path: filename });
    const response = await fetch('http://127.0.0.1:' + port + '/Items/' + idKey(id) + '/Download', {
      headers: { 'X-Emby-Token': token }, signal: t.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, filename);
    assert.deepEqual(body, bytes);
    assert.equal(response.headers.get('content-disposition'), "attachment; filename=clip.mkv; filename*=UTF-8''clip.mkv");
  }
  for (const route of ['File', 'Download']) {
    const url = `http://127.0.0.1:${port}/Items/${idKey(id)}/${route}`;
    const head = (headers: Record<string, string>) => fetch(url, { method: 'HEAD', headers, signal: t.signal });
    const access = { Origin: origin, 'X-Emby-Token': token };
    const full = await head(access);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-length'), '4');
    assert.equal(full.headers.get('access-control-allow-origin'), origin);
    const exposed = full.headers.get('access-control-expose-headers')?.split(', ');
    assert.deepEqual(exposed?.slice(0, 4), ['Content-Range', 'Accept-Ranges', 'Content-Length', 'ETag']);
    for (const header of ['Date', 'Last-Modified', 'Content-Encoding', 'X-Stream-Stripped-Bytes', 'X-Stream-Raw-Bytes',
      'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks', 'X-Stream-Window-Range', 'X-Stream-Keep-Tracks']) {
      assert.ok(exposed?.includes(header), route + ' must expose ' + header);
    }
    assert.equal(new Set(exposed).size, exposed?.length);
    assert.equal(full.headers.has('x-stream-window-range'), false);
    assert.equal(full.headers.has('x-stream-keep-tracks'), false);
    assert.equal(full.headers.has('content-disposition'), route === 'Download');
    assert.equal((await full.arrayBuffer()).byteLength, 0);
    const etag = full.headers.get('etag');
    assert.match(etag ?? '', /^"[a-f0-9]{64}"$/u);
    const range = await head({ ...access, Range: 'bytes=1-2', 'If-Range': etag! });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), 'bytes 1-2/4');
    assert.equal(range.headers.get('content-length'), '2');
    assert.equal(range.headers.get('etag'), etag);
    assert.equal((await range.arrayBuffer()).byteLength, 0);
    const stale = await head({ ...access, Range: 'bytes=1-2', 'If-Range': '"stale"' });
    assert.equal(stale.status, 200);
    const outside = await head({ ...access, Range: 'bytes=4-' });
    assert.equal(outside.status, 416);
    assert.equal(outside.headers.get('content-range'), 'bytes */4');
    const deniedOrigin = await head({ ...access, Origin: 'https://other.example' });
    assert.equal(deniedOrigin.status, 200);
    assert.equal(deniedOrigin.headers.get('access-control-expose-headers'), null);
    assert.equal((await head({ Origin: origin })).status, 401);
  }
  const other = nativeGuid('60810000000000000000000000000002');
  await writeFile(path.join(media, 'other.mkv'), Buffer.from('another movie'));
  await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: other, Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    Name: 'Other', MediaType: 'Video', Path: path.win32.join(path.win32.dirname(identity), 'other.mkv'),
    SortName: 'other', PresentationUniqueKey: idKey(other), DateCreated: MIN_DATE, DateModified: MIN_DATE,
    DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
  const download = (item: string, version: string) => fetch('http://127.0.0.1:' + port + '/emby/Items/' + idKey(item)
    + '/Download?mediaSourceId=' + version, { headers: { 'X-Emby-Token': token }, signal: t.signal });
  assert.equal(await (await download(other, idKey(other))).text(), 'another movie');
  const unrelated = await download(id, other);
  assert.equal(unrelated.status, 404);
  assert.equal(unrelated.headers.get('content-disposition'), null);
});
