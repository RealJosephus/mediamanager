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
import { writeLocalFixtureStorage } from '../helpers/local-state-storage.ts';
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

test('native item, file and user data routes serve probed books and keep each account’s reading position', {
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
  await writeLocalFixtureStorage(storageConfiguration, root);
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
      Name: name, MediaType: 'Book', Path: path.join(media, name), SortName: name, PresentationUniqueKey: idKey(Id),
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
  for (const [name, id] of ids) {
    const refreshed = await runtime.metadata!.refresh(id, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None', signal: t.signal });
    const [persisted] = await database.rows('BaseItems', { where: { Id: nativeGuid(id) }, columns: ['RunTimeTicks'] });
    if (name !== 'protected.pdf') assert.ok(persisted?.RunTimeTicks, JSON.stringify(refreshed, (_key, value) => typeof value === 'bigint' ? String(value) : value));
  }
  function call(route: string, token: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (token) headers.set('X-Emby-Token', token);
    return fetch(server + route, { ...init, headers, signal: t.signal });
  }
  async function detail(name: string, user = reader) {
    const response = await call('/Users/' + user.id + '/Items/' + ids.get(name), user.token);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function progress(name: string, ticks: number, played?: boolean) {
    const response = await call('/UserItems/' + ids.get(name) + '/UserData', reader.token, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ PlaybackPositionTicks: ticks, Played: played }) });
    assert.equal(response.status, 200, await response.clone().text());
  }
  assert.ok(runtime.implementedRoutes.every(route => !/^[A-Z]+ \/MediaManager(?:\/|$)/i.test(route)));
  const comicId = ids.get('comic.cbz');
  assert.equal((await call('/Items/' + comicId + '/File', '')).status, 401);
  const comicDetail = await detail('comic.cbz');
  assert.equal(comicDetail.Type, 'Book');
  assert.equal(comicDetail.Path, path.join(media, 'comic.cbz'));
  assert.equal(comicDetail.RunTimeTicks, 40_000);
  const range = { Origin: playerOrigin, Range: 'bytes=0-63' };
  const ranged = await call('/Items/' + comicId + '/File', reader.token, { method: 'HEAD', headers: range });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-63/${comic.byteLength}`);
  assert.ok(ranged.headers.get('access-control-expose-headers')?.includes('ETag'));
  assert.equal((await ranged.arrayBuffer()).byteLength, 0);
  await progress('comic.cbz', 10_000);
  assert.equal((await detail('comic.cbz')).UserData.PlaybackPositionTicks, 10_000);
  assert.equal((await detail('comic.cbz', other)).UserData.PlaybackPositionTicks, 0);
  await progress('comic.cbz', 10_000, true);
  assert.equal((await detail('comic.cbz')).UserData.Played, true);
  assert.equal((await detail('manual.pdf')).RunTimeTicks, 30_000);
  await progress('manual.pdf', 20_000);
  assert.equal((await detail('manual.pdf')).UserData.PlaybackPositionTicks, 20_000);
  assert.equal((await detail('protected.pdf')).RunTimeTicks ?? null, null);
  const protectedRange = await call('/Items/' + ids.get('protected.pdf') + '/File', reader.token, { headers: range });
  assert.equal(protectedRange.status, 206);
  assert.deepEqual(Buffer.from(await protectedRange.arrayBuffer()), protectedPdf.subarray(0, 64));
  assert.equal((await detail('story.epub')).RunTimeTicks, 10_000_000);
  await progress('story.epub', 3_750_000);
  assert.equal((await detail('story.epub')).UserData.PlaybackPositionTicks, 3_750_000);
  assert.equal((await detail('story.epub')).UserData.Played, false);
});
