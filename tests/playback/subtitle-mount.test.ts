import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { SubtitleCache } from '../../src/playback/subtitle-cache.js';
import { negotiateSource, subtitleProfile, type NegotiationStream } from '../../src/playback/profile.js';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { idKey } from '../../src/library/records.js';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

const profile = (...formats: string[]) => ({ SubtitleProfiles: formats.map(Format => ({ Format, Method: 'External' })) });

test('SAMI document delivery is scoped to real external files and explicitly supported formats', () => {
  const source = { Container: 'mp4' };
  const stream = { Type: 'Subtitle', Codec: 'sami', IsExternal: true, SupportsExternalStream: true, Index: 3 };
  const formats = profile('vtt', 'sami', 'smi');
  for (const Path of ['/movie.en.SMI', 'Z:\\Media\\caption.sami', 'https://storage.invalid/demo.SaMi?rev=2']) {
    const sidecar = { ...stream, Path };
    assert.deepEqual(subtitleProfile(source, sidecar, formats), { Method: 'External', Format: 'smi' });
    assert.deepEqual(subtitleProfile(source, sidecar, profile('sami', 'vtt'), source.Container,
      { CanExtractSubtitle: () => true }), { Method: 'External', Format: 'vtt' });
    assert.equal(subtitleProfile(source, sidecar, profile('sami')).Method, 'Encode');
  }
  for (const invalid of [{ ...stream, IsExternal: false }, { ...stream, Path: '/other.mks' },
    { ...stream, Path: '/caption.smi', Codec: 'subrip' }]) {
    assert.equal(subtitleProfile(source, invalid, profile('smi')).Method, 'Encode');
  }
});

test('SAMI profiles retain both language classes through the authenticated playback URL', async t => {
  const { database, filename, request } = await createMetadataHttpFixture(t);
  const id = idKey(metadataMovieId);
  const body = '<SAMI><HEAD><STYLE>.ENCC {lang:en} .FRCC {lang:fr}</STYLE></HEAD><BODY>\r\n'
    + '<SYNC Start=1000><P Class=ENCC>Opening<P Class=FRCC>Ouverture\r\n'
    + '<SYNC Start=3000><P Class=ENCC>&nbsp;<P Class=FRCC>Encore\r\n</BODY></SAMI>';
  for (const [index, extension] of ['smi', 'sami'].entries()) {
    const Path = path.join(path.dirname(filename), 'movie.en.' + extension);
    await writeFile(Path, body);
    const stream = { Type: 'Subtitle', Index: index, Codec: 'sami', Language: 'eng', IsExternal: true,
      IsTextSubtitleStream: true, SupportsExternalStream: true, Path };
    await database.insert('MediaStreamInfos', probeStreamRow(metadataMovieId, stream));
    const streams: NegotiationStream[] = [stream];
    negotiateSource({ Id: id, Container: 'mpegts', MediaStreams: streams, MediaAttachments: [] },
      { Id: id, MediaType: 'Video' }, profile('srt', 'sami', 'smi'));
    const url = streams[0].DeliveryUrl;
    assert.ok(url?.endsWith('/Subtitles/' + index + '/0/Stream.smi'));
    const response = await request(url!);
    assert.equal(response.status, 200);
    assert.equal(response.bytes.toString(), body);
    assert.equal((await request(url!, { token: null })).status, 401);
    const declared = body.replace('<HEAD>', '<HEAD><META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=windows-1252">')
      .replace('Ouverture', 'D\u00e9but');
    for (const encoded of [Buffer.from(declared, 'latin1'), Buffer.from('\uFEFF' + declared, 'utf16le')]) {
      await writeFile(Path, encoded);
      const normalized = await request(url!);
      assert.equal(normalized.status, 200);
      assert.equal(normalized.bytes.toString(), declared.replace('windows-1252', 'utf-8'));
      assert.deepEqual(await readFile(Path), encoded);
    }
  }
});

test('external SAMI subtitle text follows the selected Local volume', async t => {
  const { database, filename, programDataPath, request, runtime } = await createMetadataHttpFixture(t);
  const oldRoot = path.dirname(filename), newRoot = path.join(programDataPath, 'second-volume');
  await mkdir(newRoot);
  const file = 'movie.en.sami', stamp = new Date('2025-01-02T03:04:05Z');
  for (const [root, line] of [[oldRoot, 'First cut'], [newRoot, 'Other cut']]) {
    const sami = '<SAMI><HEAD><TITLE>Captions</TITLE></HEAD><BODY>\n'
      + '<SYNC Start=1000><P Class=ENCC>' + line + '\n<SYNC Start=3000><P Class=ENCC>&nbsp;\n</BODY></SAMI>';
    await writeFile(path.join(root, file), sami);
    await utimes(path.join(root, file), stamp, stamp);
  }
  const row = probeStreamRow(metadataMovieId, { Type: 'Subtitle', Index: 0, Codec: 'sami', Language: 'eng',
    IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true, Path: path.join(oldRoot, file) });
  await database.insert('MediaStreamInfos', row);
  const id = idKey(metadataMovieId), route = '/Videos/' + id + '/' + id + '/Subtitles/0/Stream.srt';
  async function subtitle() {
    const reply = await request(route + '?startPositionTicks=0&endPositionTicks=0&copyTimestamps=true');
    assert.equal(reply.status, 200, reply.bytes.toString());
    return reply.bytes.toString();
  }
  const before = await subtitle();
  assert.match(before, /First cut/);
  const storage = await request('/Storage/Configuration');
  assert.equal(storage.status, 200);
  storage.body.instances.find((value: { id: string }) => value.id === 'fixture-media').config.root = newRoot;
  const changed = await request('/Storage/Configuration', { method: 'POST', body: storage.body });
  assert.ok(changed.status >= 200 && changed.status < 300, changed.bytes.toString());
  const active = await runtime.storage.mediaFileSystem.readFile(path.join(oldRoot, file));
  assert.deepEqual(active, await readFile(path.join(newRoot, file)));
  assert.match(active.toString(), /Other cut/);
  const afterRemount = await subtitle();
  assert.match(afterRemount, /Other cut/);
  assert.doesNotMatch(afterRemount, /First cut/);
  storage.body.instances.find((value: { id: string }) => value.id === 'fixture-media').config.root = oldRoot;
  const returned = await request('/Storage/Configuration', { method: 'POST', body: storage.body });
  assert.ok(returned.status >= 200 && returned.status < 300, returned.bytes.toString());
  assert.equal(await subtitle(), before);
  // Simulate a native v2 pair which has never been read on the new mount.
  assert.ok(runtime.extraction);
  const cache = runtime.extraction.subtitleCache;
  assert.ok(cache instanceof SubtitleCache);
  const paths = cache.paths(id, 0);
  await unlink(paths.metadata + '.storage');
  storage.body.instances.find((value: { id: string }) => value.id === 'fixture-media').config.root = newRoot;
  assert.equal((await request('/Storage/Configuration', { method: 'POST', body: storage.body })).status, changed.status);
  assert.match(await subtitle(), /Other cut/);
});
