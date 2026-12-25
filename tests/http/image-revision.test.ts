import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { listeningPort } from '../helpers/listening-port.ts';
import { ids, row, setupItemLibrary } from './library-media-fixture.ts';

const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000 };
const png = (background: string) => sharp({ create: { background, width: 96, height: 64, channels: 3 } })
  .png({ compressionLevel: 0 }).toBuffer();
const path = '/Items/' + ids.movie + '/Images';

async function images(t: import('node:test').TestContext, localImageProvider = false) {
  const fixture = await setupItemLibrary(t, { max: 1, localImageProvider });
  const { origin, login } = fixture;
  const call = (path: string, method = 'GET', tag?: string, image?: Buffer, token = login.AccessToken) => fetch(origin + path, {
    method, headers: { Authorization: 'MediaBrowser Client="Image manager", Token="' + token + '"',
      ...tag && { 'If-Match': tag }, ...image && { 'Content-Type': 'image/png' } },
    body: image?.toString('base64'),
  });
  const review = async () => {
    const response = await call(path + '?EnableImageRevision=true');
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag && /^"[a-f0-9]{64}"$/u.test(tag));
    return { tag, entries: await response.json() as { ImageType: string; ImageIndex?: number; Path: string }[] };
  };
  return { ...fixture, call, review };
}

test('the image collection revision protects positions, replacement bytes and permissions without changing native responses', options, async t => {
  const { call, review, readerLogin, key, adapter } = await images(t);
  const a = await png('red'), b = await png('blue'), c = await png('green');
  assert.equal(a.length, b.length);
  const primary = path + '/Primary', backdrop = path + '/Backdrop';
  const empty = await review();
  assert.deepEqual(empty.entries, []);
  const hidden = path.replace(ids.movie, ids.hidden);
  assert.equal((await call(hidden, 'GET', empty.tag)).status, 404);
  assert.equal((await call(hidden, 'GET', empty.tag, undefined, key.AccessToken)).status, 412);
  assert.equal((await call(primary, 'POST', empty.tag, a, readerLogin.AccessToken)).status, 403);
  assert.equal((await call(primary, 'POST', 'W/' + empty.tag, a)).status, 412);
  assert.equal((await call(primary, 'POST', empty.tag, a)).status, 204);
  const first = await review();
  assert.notEqual(first.tag, empty.tag);
  assert.equal(first.entries.length, 1);
  assert.equal(first.entries[0].ImageType, 'Primary');
  const publicView = await call('/emby' + path);
  assert.equal(publicView.headers.get('etag'), null);
  assert.deepEqual(await publicView.json(), first.entries);
  const native = await call(path);
  assert.equal(native.headers.get('etag'), null);
  assert.deepEqual(await native.json(), first.entries);
  assert.equal((await call(path + '?EnableImageRevision=true', 'GET', undefined, undefined, readerLogin.AccessToken)).headers.get('etag'), null);
  assert.equal((await call(path, 'GET', first.tag)).status, 200);
  assert.equal((await call(primary, 'DELETE', empty.tag)).status, 412);
  assert.equal((await call(primary, 'POST', empty.tag, b)).status, 412);
  const read = async (target: string) => {
    const response = await call(target + '?format=Png');
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  assert.deepEqual(await read(primary), a);

  // The backend can replace an asset without touching its database row.
  const local = first.entries[0].Path;
  assert.ok(local.startsWith('Z:\\EditMedia\\'));
  await adapter.write!('/' + local.slice(local.lastIndexOf('\\') + 1), b);
  assert.equal((await call(primary, 'DELETE', first.tag)).status, 412);
  const outside = await review();
  assert.notEqual(outside.tag, first.tag);
  assert.equal((await call(backdrop, 'POST', outside.tag, a)).status, 204);
  const second = await review();
  assert.equal((await call(backdrop, 'POST', second.tag, c)).status, 204);
  const pair = await review();
  assert.deepEqual(pair.entries.filter(entry => entry.ImageType === 'Backdrop').map(entry => entry.ImageIndex), [0, 1]);
  const swap = backdrop + '/0/Index?newIndex=1';
  assert.equal((await call(swap, 'POST', second.tag)).status, 412);
  assert.equal((await call(swap, 'POST', pair.tag)).status, 204);
  assert.deepEqual(await read(backdrop + '/0'), c);
  assert.deepEqual(await read(backdrop + '/1'), a);
  assert.equal((await call(backdrop + '/1/Delete', 'POST', pair.tag)).status, 412);
  const swapped = await review();
  assert.notEqual(swapped.tag, pair.tag);
  assert.equal((await call(backdrop + '/1', 'DELETE', swapped.tag)).status, 204);
  assert.equal((await call(backdrop + '/1')).status, 404);
  assert.deepEqual(await read(backdrop + '/0'), c);
  assert.equal((await call(primary, 'DELETE')).status, 204);
  assert.deepEqual((await review()).entries.map(entry => entry.ImageType), ['Backdrop']);
});

test('a writable gallery keeps original photo bytes separate from removable artwork', options, async t => {
  const { database, runtime, adapter, call, readerLogin } = await images(t);
  const original = await png('green'), cover = await png('red');
  const Path = 'Z:\\EditMedia\\Harbor.png', Id = ids.direct;
  await adapter.write!('/Harbor.png', original);
  await database.insert('BaseItems', row('direct', 'Photo', { Path, ParentId: ids.folder, TopParentId: ids.folder,
    MediaType: 'Photo', Width: 96, Height: 64, IsInMixedFolder: true, DateCreated: '2021-01-02 00:00:00' }));
  await database.insert('BaseItemImageInfos', { Id: ids.linked, ItemId: Id, ImageType: 0, Path,
    Width: 96, Height: 64, Blurhash: null, DateModified: '2021-01-02 00:00:00' });
  const listing = '/Items/' + Id + '/Images', primary = listing + '/Primary';
  const review = async () => {
    const response = await call(listing + '?EnableImageRevision=true');
    assert.equal(response.status, 200);
    const tag = response.headers.get('etag');
    assert.ok(tag);
    return { tag, entries: await response.json() as { Path: string }[] };
  };
  const before = await review();
  assert.equal(before.entries[0].Path, Path);
  assert.equal((await call(primary, 'DELETE', before.tag, undefined, readerLogin.AccessToken)).status, 403);
  assert.equal((await call(primary, 'DELETE', '"stale"')).status, 412);
  assert.equal((await call(primary, 'DELETE', before.tag)).status, 409);
  assert.equal((await call('/emby' + primary + '/0/Delete', 'POST')).status, 409);
  assert.deepEqual(await review(), before);
  assert.equal((await call(primary, 'POST', before.tag, cover)).status, 204);
  const after = await review();
  assert.notEqual(after.tag, before.tag);
  assert.notEqual(after.entries[0].Path, Path);
  const stored = await runtime.images.load(Id);
  assert.equal(stored.images.length, 1);
  const artwork = stored.images[0].Path;
  assert.ok(artwork && artwork !== Path);
  assert.deepEqual(await stored.imageAssets.read(artwork), cover);
  // Jellyfin auto-orients a Photo with unknown orientation, even when
  // serving a separate Primary. Compare its entire decoded image over HTTP.
  const rendered = await call(primary + '?format=Png');
  assert.equal(rendered.status, 200);
  assert.equal(rendered.headers.get('content-type')?.split(';')[0], 'image/png');
  const pixels = (bytes: Buffer) => sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual(await pixels(Buffer.from(await rendered.arrayBuffer())), await pixels(cover));
  const source = await call('/Items/' + Id + '/File');
  assert.equal(source.status, 200);
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), original);
  assert.equal((await call(primary, 'DELETE', after.tag)).status, 204);
  assert.deepEqual((await review()).entries, []);
  await assert.rejects(stored.imageAssets.read(artwork), { code: 'not-found' });
  const file = await call('/Items/' + Id + '/File');
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), original);
});

test('a remote download checks the image review before fetching and again under the write lock', options, async t => {
  const { call, review, runtime } = await images(t, true);
  const held = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const first = await png('blue'), second = await png('green');
  let count = 0;
  const source = createServer((request, response) => {
    const bytes = request.url === '/poster.png' ? first : second;
    count++;
    held.resolve();
    void finish.promise.then(() => {
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length });
      response.end(bytes);
    });
  });
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    finish.resolve();
    source.closeAllConnections();
    return new Promise<void>(resolve => source.close(() => resolve()));
  });
  const endpoint = path.replace('/Images', '/RemoteImages/Download?type=Primary&imageUrl=')
    + encodeURIComponent('http://127.0.0.1:' + listeningPort(source) + '/poster.png');
  const original = await review();
  assert.equal((await call(endpoint, 'POST', '"old"')).status, 412);
  assert.equal(count, 0);
  const pending = call(endpoint, 'POST', original.tag);
  try {
    await Promise.race([held.promise, pending.then(response => assert.fail('Unexpected early response ' + response.status))]);
    // The metadata producer has its own update queue and can commit during the fetch.
    await runtime.library.store.transaction(async db => {
      assert.equal(await db.update('BaseItems', { Id: ids.movie }, { DateLastSaved: '2021-01-03 00:00:00' }), 1n);
    });
  } finally { finish.resolve(); }
  assert.equal((await pending).status, 412);
  const next = await review();
  assert.deepEqual(next.entries, []);
  assert.notEqual(next.tag, original.tag);
  assert.equal((await call(endpoint, 'POST', next.tag)).status, 204);
  // The rejected save leaves the remote bytes in the URL cache. Reusing the
  // download must still require the new review and publish those exact bytes.
  const read = async () => {
    const response = await call(path + '/Primary?format=Png');
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  assert.equal(count, 1);
  assert.deepEqual(await read(), first);
  const approved = await review();
  const another = endpoint.replace('poster.png', 'another.png');
  assert.equal((await call(another, 'POST', next.tag)).status, 412);
  assert.equal(count, 1);
  assert.equal((await call(another, 'POST', approved.tag)).status, 204);
  assert.equal(count, 2);
  assert.deepEqual(await read(), second);
  assert.deepEqual((await review()).entries.map(entry => entry.ImageType), ['Primary']);
});
