import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import test from 'node:test';
import { ZipFile } from 'yazl';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

async function zip(entries: readonly (readonly [string, Buffer])[]) {
  const archive = new ZipFile();
  for (const [name, bytes] of entries) archive.addBuffer(bytes, name, { compress: false });
  archive.end();
  const parts: Buffer[] = [];
  for await (const chunk of archive.outputStream) parts.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(parts);
}

test('book extension serves byte ranges and ordered comic pages while storing per-account resume progress in PostgreSQL', {
  skip: !postgresTestConnectionString,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'book-reading-'));
  const media = path.join(root, 'media'), storageConfiguration = path.join(root, 'storage.json');
  const database = await createPostgresTestDatabase(null, 'book_reading');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); } }
  });
  await mkdir(media);
  await writeFile(storageConfiguration, JSON.stringify({
    instances: [{ id: 'media', type: 'local', config: { root: media, writable: false } }],
    mounts: [{ instanceId: 'media', path: '/media', root: '/', capabilities: {} }],
    prefixes: [{ style: 'windows', identityRoot: '//nas/Books', accessRoot: '/media', caseSensitive: false,
      returnAccess: 'Isolated book fixtures.' }],
  }));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPSkAAAAASUVORK5CYII=', 'base64');
  const cover = Buffer.concat([image, Buffer.from('cover')]);
  const comic = await zip([['pages/10.png', image], ['__MACOSX/extra.png', image], ['pages/2.png', cover], ['ComicInfo.xml', Buffer.alloc(140_000)]]);
  const book = await zip([['mimetype', Buffer.from('application/epub+zip')], ['META-INF/container.xml', Buffer.from('<container/>')]]);
  const pdf = await PDFDocument.create();
  pdf.addPage(); pdf.addPage(); pdf.addPage();
  const protectedPdf = await readFile(new URL('./fixtures/password-protected.pdf', import.meta.url));
  let serial = 0;
  const ids = new Map<string, string>();
  for (const [name, bytes] of [['comic.cbz', comic], ['story.epub', book], ['manual.pdf', await pdf.save()],
    ['protected.pdf', protectedPdf]] as const) {
    const Id = nativeGuid(String(++serial).padStart(32, '9'));
    await writeFile(path.join(media, name), bytes);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.Book',
      Name: name, MediaType: 'Book', Path: '//nas/Books/' + name, SortName: name, PresentationUniqueKey: idKey(Id),
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
    ids.set(name, idKey(Id));
  }
  const playerOrigin = 'https://reader.example';
  runtime = await createTestRuntime({ database, storageConfiguration, programDataPath: path.join(root, 'program'),
    configurationDirectoryPath: path.join(root, 'config'), configuration: { IsStartupWizardCompleted: true, CorsHosts: [playerOrigin] }, serverId: 'book-reader' });
  const listener = runtime.networkHost.listeners.find(entry => entry.scheme === 'http');
  assert.ok(listener);
  const server = `http://127.0.0.1:${listener.port}`;
  async function login(name: string) {
    const user = await runtime!.users.createUser({ Name: name, Password: 'reader-password' });
    const response = await fetch(server + '/Users/AuthenticateByName', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `MediaBrowser Client="Book test", Device="Isolated", DeviceId="${name}", Version="1"`,
    }, body: JSON.stringify({ Username: name, Pw: 'reader-password' }), signal: t.signal });
    assert.equal(response.status, 200);
    const data = await response.json();
    return { token: String(data.AccessToken), id: user.Id };
  }
  const reader = await login('Reader'), other = await login('OtherReader');
  const apiKey = (await runtime.apiKeys.create('No personal reading state')).AccessToken;
  function call(name: string, suffix = '', init?: RequestInit, token = reader.token) {
    const headers = new Headers(init?.headers);
    if (token) headers.set('X-Emby-Token', token);
    return fetch(`${server}/MediaManager/Books/${ids.get(name)}${suffix}`, { ...init, headers, signal: t.signal });
  }
  async function manifest(name: string, token?: string) {
    const response = await call(name, '', undefined, token);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const progress = (name: string, body: object) => call(name, '/Progress', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await call('comic.cbz', '', undefined, '')).status, 401);
  assert.equal((await call('comic.cbz', '', undefined, apiKey)).status, 403);
  assert.deepEqual(await manifest('comic.cbz'), { Id: ids.get('comic.cbz'), Name: 'comic.cbz', Container: 'cbz', PageCount: 2,
    RunTimeTicks: 20_000, PlaybackPositionTicks: 0, Played: false });
  const ranged = await call('comic.cbz', '/File', { method: 'HEAD', headers: { Origin: playerOrigin, Range: 'bytes=0-63' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-63/${comic.byteLength}`);
  assert.ok(ranged.headers.get('access-control-expose-headers')?.includes('ETag'));
  assert.equal((await ranged.arrayBuffer()).byteLength, 0);
  const page = await call('comic.cbz', '/Pages/0');
  assert.equal(page.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await page.arrayBuffer()), cover);
  assert.equal((await call('comic.cbz', '/Pages/2')).status, 404);
  assert.equal((await progress('comic.cbz', { Page: 2 })).status, 422);
  assert.equal((await progress('comic.cbz', { Page: 1 })).status, 204);
  assert.equal((await manifest('comic.cbz')).PlaybackPositionTicks, 10_000);
  assert.equal((await manifest('comic.cbz', other.token)).PlaybackPositionTicks, 0);
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await progress('comic.cbz', { Page: 1, Finished: true })).status, 204);
  assert.equal((await manifest('comic.cbz')).Played, true);
  assert.equal((await runtime.userData.get(reader.id, ids.get('comic.cbz')!))?.PlayCount, 1);
  assert.equal((await manifest('manual.pdf')).PageCount, 3);
  assert.equal((await progress('manual.pdf', { Page: 2 })).status, 204);
  assert.equal((await manifest('manual.pdf')).PlaybackPositionTicks, 20_000);
  assert.deepEqual(await manifest('protected.pdf'), { Id: ids.get('protected.pdf'), Name: 'protected.pdf',
    Container: 'pdf', PlaybackPositionTicks: 0, Played: false });
  assert.equal((await progress('protected.pdf', { Page: 1 })).status, 422);
  const protectedRange = await call('protected.pdf', '/File', { headers: { Range: 'bytes=0-63' } });
  assert.equal(protectedRange.status, 206);
  assert.deepEqual(Buffer.from(await protectedRange.arrayBuffer()), protectedPdf.subarray(0, 64));
  assert.equal((await manifest('story.epub')).RunTimeTicks, 10_000_000);
  assert.equal((await progress('story.epub', { Fraction: 0.375 })).status, 204);
  assert.equal((await manifest('story.epub')).PlaybackPositionTicks, 3_750_000);
  assert.equal((await manifest('story.epub')).Played, false);
});
