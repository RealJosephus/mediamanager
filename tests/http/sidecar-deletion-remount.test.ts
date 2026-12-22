import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a stream-only change invalidates reviewed subtitle operations without changing the item DTO', async t => {
  const { database, filename, request } = await createMetadataHttpFixture(t);
  const id = idKey(metadataMovieId), route = '/Videos/' + id + '/Subtitles', editor = '/Items/' + id + '/MetadataEditor';
  const original = await request(editor);
  assert.equal(original.status, 200);
  const tag = original.headers.get('etag');
  assert.ok(tag);
  const headers = { 'If-Match': tag };
  const movie = await readFile(filename), sidecar = path.join(path.dirname(filename), 'Initial.en.srt');
  await writeFile(sidecar, '1\n00:00:01,000 --> 00:00:02,000\nOpening line\n');
  const insert = (index: number, external: boolean) => database.insert('MediaStreamInfos', probeStreamRow(metadataMovieId, {
    Type: 'Subtitle', Index: index, Codec: 'subrip', Language: 'eng', IsExternal: external,
    Path: external ? sidecar : filename, IsTextSubtitleStream: true, SupportsExternalStream: true,
  }));
  await insert(2, false);
  await insert(3, true);
  const latest = await request(editor);
  assert.deepEqual(latest.body, original.body);
  const current = latest.headers.get('etag');
  assert.ok(current && current !== tag);
  assert.equal((await request(route + '/3', { method: 'DELETE', headers })).status, 412);
  assert.equal((await request(route, { method: 'POST', headers,
    body: { Format: 'srt', Language: 'es', Data: (await readFile(sidecar)).toString('base64') } })).status, 412);
  const search = '/Items/' + id + '/RemoteSearch/Subtitles/unknown_id';
  assert.equal((await request(search, { method: 'POST', headers })).status, 412);
  assert.equal((await request(search, { method: 'POST' })).status, 204);
  const fresh = { 'If-Match': current };
  assert.equal((await request(route + '/2', { method: 'DELETE', headers: fresh })).status, 400);
  assert.match(await readFile(sidecar, 'utf8'), /Opening line/u);
  assert.equal((await request(route + '/3', { method: 'DELETE', headers: fresh })).status, 204);
  await assert.rejects(readFile(sidecar), { code: 'ENOENT' });
  assert.deepEqual(await readFile(filename), movie);
});

test('a lyric descriptor invalidates stale uploads, provider downloads and deletion on one song', async t => {
  const { database, runtime, filename, request } = await createMetadataHttpFixture(t);
  const song = nativeGuid('60810000000000000000000000000056'), id = idKey(song);
  const audio = path.join(path.dirname(filename), 'evening.flac'), lyric = path.join(path.dirname(filename), 'evening.lrc');
  await copyFile(new URL('../playback/fixtures/flac-copy-current/assets/upstream/subset/60%20-%20mono%20audio.flac', import.meta.url), audio);
  const original = await readFile(audio);
  await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: song, Type: 'MediaBrowser.Controller.Entities.Audio.Audio',
    Name: 'Evening', CleanName: 'Evening', SortName: 'Evening', MediaType: 'Audio', Path: audio, PresentationUniqueKey: id,
    Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
  const route = '/Audio/' + id + '/Lyrics', editor = '/Items/' + id + '/MetadataEditor';
  const tag = (await request(editor)).headers.get('etag');
  assert.ok(tag);
  const headers = { 'If-Match': tag };
  await writeFile(lyric, '[00:01.00]First line\n');
  await database.insert('MediaStreamInfos', probeStreamRow(song, { Type: 'Lyric', Index: 3, Codec: 'lrc',
    Language: 'eng', IsExternal: true, Path: lyric }));
  const current = (await request(editor)).headers.get('etag');
  assert.ok(current && current !== tag);
  const token = (await runtime.apiKeys.create('lyric editor')).AccessToken;
  const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
  const upload = await fetch(origin + route + '?fileName=evening.lrc', { method: 'POST', signal: t.signal,
    headers: { ...headers, Authorization: 'MediaBrowser Token="' + token + '"', 'Content-Type': 'text/plain' },
    body: '[00:01.00]Stale lyrics\n' });
  assert.equal(upload.status, 412, await upload.text());
  assert.equal((await request('/Audio/' + id + '/RemoteSearch/Lyrics/missing', { method: 'POST', headers })).status, 412);
  assert.equal((await request(route, { method: 'DELETE', headers })).status, 412);
  assert.equal(await readFile(lyric, 'utf8'), '[00:01.00]First line\n');
  assert.equal((await request(route, { method: 'DELETE', headers: { 'If-Match': current } })).status, 204);
  await assert.rejects(readFile(lyric), { code: 'ENOENT' });
  assert.ok(original.equals(await readFile(audio)));
});

for (const type of ['Subtitle', 'Lyric']) {
  test(type + ' deletion keeps its original mount through reconfiguration', { timeout: 60000 }, async t => {
    const { database, filename, programDataPath, request, runtime } = await createMetadataHttpFixture(t);
    const originalRoot = path.dirname(filename), replacementRoot = path.join(programDataPath, 'replacement-volume');
    await mkdir(replacementRoot);
    let itemId = metadataMovieId, media = filename, sidecar = 'Initial.en.srt', route = '/Videos/' + idKey(itemId) + '/Subtitles/3';
    if (type === 'Lyric') {
      itemId = nativeGuid('60810000000000000000000000000055');
      route = '/Audio/' + idKey(itemId) + '/Lyrics';
      media = path.join(originalRoot, 'song.flac');
      sidecar = 'song.lrc';
      await copyFile(new URL('../playback/fixtures/flac-copy-current/assets/upstream/subset/60%20-%20mono%20audio.flac', import.meta.url), media);
      await database.insert('BaseItems', postgresTestRow('BaseItems', { Id: itemId, Type: 'MediaBrowser.Controller.Entities.Audio.Audio',
        Name: 'Song', CleanName: 'Song', SortName: 'Song', MediaType: 'Audio', Path: media, PresentationUniqueKey: idKey(itemId),
        Data: '{}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
    }
    await copyFile(media, path.join(replacementRoot, path.basename(media)));
    const originalFile = path.join(originalRoot, sidecar), replacementFile = path.join(replacementRoot, sidecar);
    await writeFile(originalFile, 'original content');
    await writeFile(replacementFile, 'independent content');
    await database.insert('MediaStreamInfos', probeStreamRow(itemId, { Type: type, Index: 3,
      Codec: path.extname(sidecar).slice(1), Language: 'eng', IsExternal: true, Path: originalFile,
      IsTextSubtitleStream: type === 'Subtitle', SupportsExternalStream: type === 'Subtitle' }));

    const { body: configuration } = await request('/Storage/Configuration');
    const mount = configuration.instances.find((instance: { id: string }) => instance.id === 'fixture-media');
    assert.ok(mount, 'The fixture media mount must exist.');
    mount.config.root = replacementRoot;
    const files = runtime.storage.mediaFileSystem, owner = files.vfs, access = files.accessPath(originalFile);
    const originalStat = owner.stat.bind(owner), checked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    t.signal.addEventListener('abort', () => resume.resolve(), { once: true });
    t.mock.method(owner, 'stat', async (location: string, options: Parameters<typeof originalStat>[1]) => {
      const result = await originalStat(location, options);
      if (location === access) {
        checked.resolve();
        await resume.promise;
      }
      return result;
    });
    const deletion = request(route, { method: 'DELETE' });
    try {
      await Promise.race([checked.promise, deletion.then(result => assert.fail('Deletion finished before stat: ' + result.status))]);
      const switched = await request('/Storage/Configuration', { method: 'POST', body: configuration });
      assert.equal(switched.status, 200, switched.bytes.toString());
    } finally { resume.resolve(); }
    const result = await deletion;
    assert.equal(result.status, 204, result.bytes.toString());
    assert.equal(await readFile(replacementFile, 'utf8'), 'independent content');
    await assert.rejects(readFile(originalFile), { code: 'ENOENT' });
  });
}
