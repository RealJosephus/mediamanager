import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { trickplaySheet } from '../../src/playback/trickplay.js';
import { TrickplayGeneration } from '../../src/library/trickplay-generation.js';
import { ids, row, setupItemLibrary } from './library-media-fixture.ts';

const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };
const colors = [[232, 10, 4], [4, 230, 12], [4, 17, 222], [201, 202, 7], [217, 14, 220]];
const layout = { Width: 80, Height: 40, TileWidth: 2, TileHeight: 2, Interval: 1501, ThumbnailCount: 5, Bandwidth: 32000 };

function observe(t: import('node:test').TestContext, errors: unknown[]) {
  t.after(() => {
    for (const error of errors) if (error instanceof Error) {
      const code = Reflect.get(error, 'code');
      t.diagnostic(JSON.stringify({ name: error.name, code,
        frames: error.stack?.split('\n').filter(line => /^\s+at /u.test(line)).slice(0, 7) }));
    }
  });
}

function sheet(offset: number, width: number, height: number) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const n = offset + Math.floor(y / layout.Height) * layout.TileWidth + Math.floor(x / layout.Width);
    pixels.set(colors[n], (y * width + x) * 3);
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ chromaSubsampling: '4:4:4', quality: 98 }).toBuffer();
}

async function checkImage(response: Response, color: number[], width = layout.Width) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.match(response.headers.get('cache-control')!, /no-store/u);
  const { data, info } = await sharp(Buffer.from(await response.arrayBuffer())).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [width, width / 2]);
  const center = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  for (const [index, value] of color.entries()) assert.ok(Math.abs(value - data[center + index]) < 8, 'Wrong tile color');
}

interface Frame { PositionTicks: number; ImageTag: string }

test('Emby clients read the selected trickplay cells and signed CSS requests respect current access', options, async t => {
  const { runtime, origin, database, adapter, login, readerLogin, key, user, errors } =
    await setupItemLibrary(t, { localPreviews: true, max: 1 });
  observe(t, errors);
  const movie = ids.movie.replaceAll('-', '');
  const get = (path: string, token = login.AccessToken, client = 'Emby Web') => fetch(origin + '/emby' + path,
    { headers: { Authorization: `MediaBrowser Client="${client}", Device="Test", DeviceId="item-edit-device", Version="1", Token="${token}"` } });
  const path = '/Items/' + movie;
  const set = path + '/ThumbnailSet?MediaSourceId=' + ids.movie + '&Width=400';
  assert.equal((await fetch(origin + '/emby' + set)).status, 401);
  assert.equal((await get(set, undefined, 'Jellyfin Web')).status, 404);
  assert.deepEqual(await (await get(set)).json(), { Thumbnails: [] });
  assert.equal((await get('/Items/' + ids.hidden + '/ThumbnailSet')).status, 404);
  assert.equal((await get(path + '/ThumbnailSet?Width=0')).status, 400);

  await adapter.mkdir!('/movie.trickplay');
  const folder = '/movie.trickplay/80 - 2x2';
  await adapter.mkdir!(folder);
  await adapter.write!(folder + '/0.jpg', await sheet(0, 160, 80));
  await adapter.write!(folder + '/1.jpg', await sheet(4, 80, 40));
  await database.insert('TrickplayInfos', { ItemId: ids.movie, ...layout });
  await database.insert('TrickplayInfos', { ItemId: ids.movie, ...layout, Width: 40, Height: 20, ThumbnailCount: 2 });
  const target = await runtime.library.getItemRecord(movie);
  const folders = await runtime.library.getCollectionFolders(target);
  assert.deepEqual(folders.map(folder => folder.Id?.toLowerCase()), [ids.collection]);
  const sheetFile = await trickplaySheet(runtime.library, target, { ...layout, ItemId: ids.movie }, 0);
  assert.ok(sheetFile?.withMedia);
  assert.equal(sheetFile.path, 'Z:\\EditMedia\\movie.trickplay\\80 - 2x2\\0.jpg');
  assert.equal(runtime.previewMediaFiles.accessPath(sheetFile.path), '/media' + folder + '/0.jpg');
  const readTile = () => get('/Videos/' + movie + '/Trickplay/80/0.jpg', undefined, 'Jellyfin Web');
  const tile = await readTile();
  assert.equal(tile.status, 200);
  assert.deepEqual(Buffer.from(await tile.arrayBuffer()), await sheet(0, 160, 80));
  const item = await (await get(path)).json();
  assert.equal(item.HasThumbnailSet, true);
  assert.equal(Object.hasOwn(await (await get(path, undefined, 'Jellyfin Web')).json(), 'HasThumbnailSet'), false);
  assert.equal((await (await get(path + '/ThumbnailSet?Width=30')).json()).Thumbnails.length, 2);
  const response = await get(set);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control')!, /no-store/u);
  const { Thumbnails: frames, AspectRatio } = await response.json() as { Thumbnails: Frame[]; AspectRatio: number };
  assert.equal(AspectRatio, 2);
  assert.deepEqual(frames.map(frame => frame.PositionTicks), colors.map((_, n) => n * 15010000));
  assert.equal(new Set(frames.map(frame => frame.ImageTag)).size, 5);
  const image = (frame: Frame, source = movie, width = 800) => path + '/Images/Thumbnail?' + new URLSearchParams({
    MediaSourceId: source, PositionTicks: String(frame.PositionTicks), tag: frame.ImageTag, maxWidth: String(width), quality: '90',
  });
  const css = (frame: Frame, source?: string, width?: number) => origin + '/emby' + image(frame, source, width);
  await checkImage(await get(image(frames[1], movie, 48)), colors[1], 48);
  for (const [index, frame] of frames.entries()) {
    assert.ok(!frame.ImageTag.includes(login.AccessToken));
    await checkImage(await fetch(css(frame)), colors[index]);
  }
  await checkImage(await fetch(origin + image(frames[2])), colors[2]);
  const head = await fetch(css(frames[0]), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get('content-length')) > 0);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const first = frames[0];
  assert.equal((await fetch(css({ ...first, PositionTicks: frames[1].PositionTicks }))).status, 404);
  assert.equal((await fetch(css({ ...first, ImageTag: first.ImageTag + 'a' }))).status, 404);
  assert.equal((await fetch(css(first, ids.hidden))).status, 404);
  assert.equal((await get(image(first), readerLogin.AccessToken)).status, 404);
  assert.equal((await get(image(first), 'expired')).status, 404);

  const other = (await (await get(set, key.AccessToken)).json()).Thumbnails[0] as Frame;
  await checkImage(await fetch(css(other)), colors[0]);
  assert.equal((await get(image(other))).status, 404);
  await runtime.users.updatePolicy(user!.Id, { ...user!.Policy, EnableAllFolders: false, EnabledFolders: [] });
  assert.equal((await fetch(css(first))).status, 404);
  assert.equal((await get(set)).status, 404);
  await checkImage(await fetch(css(other)), colors[0]);
  await runtime.users.updatePolicy(user!.Id, { ...user!.Policy, EnableAllFolders: true });
  await checkImage(await fetch(css(first)), colors[0]);
  await adapter.delete!(folder + '/0.jpg');
  assert.equal((await readTile()).status, 404);
  assert.equal((await fetch(css(first))).status, 404);
  await runtime.authentication.logout(login.AccessToken);
  await adapter.write!(folder + '/0.jpg', await sheet(0, 160, 80));
  assert.equal((await fetch(css(first))).status, 404);
  await adapter.write!(folder + '/0.jpg', Buffer.from('not a JPEG'));
  assert.equal((await fetch(css(other))).status, 404);
  assert.deepEqual(errors, []);
});

test('discovery ignores inconsistent, incomplete and oversized preview grids without changing adjacent user files', options, async t => {
  const { runtime, database, adapter, errors } = await setupItemLibrary(t, { localPreviews: true, max: 1 });
  assert.ok(runtime.probe);
  const diagnostics: unknown[] = [];
  const generator = new TrickplayGeneration({ playback: runtime.playback, probe: runtime.probe, fileSystem: runtime.fileSystem,
    previewMediaFiles: runtime.previewMediaFiles, getConfiguration: () => runtime.configuration,
    onError: error => diagnostics.push(error) });
  t.after(() => generator.close());
  const valid = await sheet(0, 160, 80);
  const directory = '/movie.trickplay/';
  await adapter.mkdir!('/movie.trickplay');
  for (const [name, number, bytes] of [
    ['80 - 2x2', 0, valid], ['90 - 3x2', 1, valid], ['50 - 2x2', 0, valid],
    ['20000 - 1x1', 0, valid], ['100 - 2x2', 0, Buffer.from('not a JPEG')],
  ] as const) {
    await adapter.mkdir!(directory + name);
    await adapter.write!(directory + name + '/' + number + '.jpg', bytes);
  }
  const item = await runtime.library.getItemRecord(ids.movie);
  await generator.refresh({ ...item, RunTimeTicks: 400000000n },
    { libraryOptions: { EnableTrickplayImageExtraction: false, SaveTrickplayWithMedia: true } });
  const rows = await database.rows('TrickplayInfos', { where: { ItemId: ids.movie } });
  assert.deepEqual(rows.map(row => [row.Width, row.Height, row.TileWidth, row.TileHeight]), [[80, 40, 2, 2]]);
  assert.equal(diagnostics.length, 1);
  assert.match(String(diagnostics[0]), /image dimensions/i);
  const root = 'Z:\\EditMedia\\movie.trickplay';
  assert.equal((await runtime.previewMediaFiles.readdir(root)).length, 5);
  assert.deepEqual(await runtime.previewMediaFiles.readFile(root + '\\20000 - 1x1\\0.jpg'), valid);
  assert.deepEqual(errors, []);
});

test('moving a preview between program data and injected media preserves the sheet and its native HTTP identity', options, async t => {
  const { runtime, origin, database, adapter, login, errors } = await setupItemLibrary(t, { localPreviews: true, max: 1 });
  observe(t, errors);
  assert.ok(runtime.probe);
  const generator = new TrickplayGeneration({ playback: runtime.playback, probe: runtime.probe, fileSystem: runtime.fileSystem,
    previewMediaFiles: runtime.previewMediaFiles, getConfiguration: () => runtime.configuration });
  t.after(() => generator.close());
  const folders = runtime.library.options.libraryOptions;
  assert.ok(folders instanceof Map);
  const folder = folders.get(ids.collection.replaceAll('-', ''));
  assert.ok(folder);
  folder.EnableTrickplayImageExtraction = true;
  const bytes = await sheet(0, 160, 80);
  const dir = '/movie.trickplay/80 - 2x2';
  await adapter.mkdir!('/movie.trickplay');
  await adapter.mkdir!(dir);
  await adapter.write!(dir + '/0.jpg', bytes);
  const info = { ItemId: ids.movie, ...layout, ThumbnailCount: 4 };
  await database.insert('TrickplayInfos', info);
  const item = await runtime.library.getItemRecord(ids.movie);
  let from = runtime.previewMediaFiles;
  for (const withMedia of [false, true]) {
    const source = await trickplaySheet(runtime.library, item, info, 0);
    assert.ok(source);
    assert.deepEqual(await from.readFile(source.path), bytes);
    folder.SaveTrickplayWithMedia = withMedia;
    await generator.move(item);
    const target = await trickplaySheet(runtime.library, item, info, 0);
    assert.ok(target);
    assert.equal(target.withMedia, withMedia);
    await assert.rejects(from.readFile(source.path), { code: 'ENOENT' });
    from = withMedia ? runtime.previewMediaFiles : runtime.fileSystem;
    assert.deepEqual(await from.readFile(target.path), bytes);
    const response = await fetch(origin + '/Videos/' + ids.movie + '/Trickplay/80/0.jpg',
      { headers: { Authorization: 'MediaBrowser Client="Jellyfin Web", Token="' + login.AccessToken + '"' } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.deepEqual(errors, []);
});

test('Emby preview sets and images require a visible version of the requested item', options, async t => {
  const { origin, database, adapter, login, errors } = await setupItemLibrary(t, { localPreviews: true });
  observe(t, errors);
  const fixture = { Path: 'Z:\\EditMedia\\edition.mkv', ParentId: ids.folder, TopParentId: ids.folder, MediaType: 'Video' };
  await database.insert('BaseItems', row('direct', 'Movies.Movie', fixture));
  await database.insert('BaseItems', row('linked', 'Movies.Movie', { ...fixture, PrimaryVersionId: ids.movie, OwnerId: ids.movie }));
  await adapter.mkdir!('/edition.trickplay');
  await adapter.mkdir!('/edition.trickplay/80 - 2x2');
  await adapter.write!('/edition.trickplay/80 - 2x2/0.jpg', await sheet(0, 160, 80));
  for (const id of [ids.direct, ids.linked]) await database.insert('TrickplayInfos', { ItemId: id, ...layout, ThumbnailCount: 4 });
  const path = origin + '/emby/Items/' + ids.movie;
  const set = (id: string) => fetch(path + '/ThumbnailSet?MediaSourceId=' + id, {
    headers: { Authorization: 'MediaBrowser Client="Emby Web", Token="' + login.AccessToken + '"' },
  });
  assert.equal((await set(ids.direct)).status, 404);
  const response = await set(ids.linked);
  assert.equal(response.status, 200);
  const frame = (await response.json()).Thumbnails[1] as Frame;
  const url = path + '/Images/Thumbnail?Tag=' + frame.ImageTag + '&PositionTicks=' + frame.PositionTicks + '&MediaSourceId=';
  await checkImage(await fetch(url + ids.linked), colors[1]);
  assert.equal((await fetch(url + ids.movie)).status, 404);
  await database.update('BaseItems', { Id: ids.linked }, { Tags: 'secret' });
  assert.equal((await set(ids.linked)).status, 404);
  assert.equal((await fetch(url + ids.linked)).status, 404);
});
