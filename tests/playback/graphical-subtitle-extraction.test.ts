import { fixtureString } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test, { type TestContext } from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import assert from 'node:assert/strict';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { ExtractionService } from '../../src/playback/extraction.js';
import { isTextSubtitleStream } from '../../src/library/media-streams.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { negotiateSource } from '../../src/playback/profile.js';
import { decodeSubtitle, convertSubtitle } from '../../src/playback/subtitles.js';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/graphical-subtitle-reference.json' with { type: 'json' };
import ssaNative from './fixtures/graphical-ssa-native.json' with { type: 'json' };

const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const files = () => Object.fromEntries(reference.sources.map(entry => ['/' + entry.name, Buffer.from(entry.media, 'base64')] as const));

function probe(bytes: Uint8Array<ArrayBufferLike> | Buffer<ArrayBuffer>) {
  return new Promise((resolve, reject) => {
    const child = spawn(validationExecutable('ffprobe'), [
      '-v', 'error', '-show_packets', '-show_streams', '-show_data_hash', 'sha256',
      '-show_entries', 'stream=codec_name,width,height:packet=pts,dts,duration,size,flags,data_hash',
      '-of', 'json', '-i', 'pipe:0',
    ], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Uint8Array<ArrayBufferLike>[] = [], stderr: Uint8Array<ArrayBufferLike>[] = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', code => code === 0
      ? resolve(JSON.parse(Buffer.concat(stdout).toString('utf8')))
      : reject(new Error(`ffprobe exited ${code}: ${Buffer.concat(stderr)}`)));
    child.stdin.end(bytes);
  });
}

function packetProjection(value: { streams: { codec_name: unknown; width: unknown; height: unknown; disposition: { default: unknown; }; tags: { language?: unknown; }; }[]; packets: { pts: number; dts: number; duration?: number; size: string; flags: string; data_hash: string; }[]; }) {
  return {
    streams: value.streams.map((stream) => ({
      codec_name: stream.codec_name,
      width: stream.width,
      height: stream.height,
      default: stream.disposition.default,
      language: stream.tags?.language,
    })),
    packets: value.packets.map((packet) => ({
      pts: packet.pts,
      dts: packet.dts,
      duration: packet.duration,
      size: packet.size,
      flags: packet.flags,
      data_hash: packet.data_hash,
    })),
  };
}

test('actual PGS, VobSub and S_TEXT/SSA containers match the frozen extraction oracle', async t => {
  const fixtureFiles = files();
  const fixture = await extractionFixture((fixtureFiles as { '/dual-avc.m2ts': NonSharedBuffer; '/dual-avc.en.srt': Buffer<ArrayBuffer>; '/bitmap.mkv': NonSharedBuffer; '/dual-avc.pgs.mks': NonSharedBuffer; '/hdr.mkv': NonSharedBuffer; '/dual-avc.audio.mka': NonSharedBuffer; }));
  const service = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(), mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding') });
  t.after(async () => { await service.close(); await fixture.close(); });

  for (const expected of reference.outputs) {
    const entry = reference.sources.find(value => value.name === expected.source);
    const stream = entry!.source.MediaStreams.find(value => value.Index === expected.index);
    const result = await service.subtitle(entry!.source, stream!, '/' + entry!.name);
    assert.equal(result.format, expected.format, `${entry!.name}: native format casing`);
    if (expected.format === 'ass') {
      const original = Buffer.from(ssaNative.text, 'utf8');
      assert.equal(digest(original), expected.native.sha256, 'The original upstream SSA bytes match the sealed native extraction.');
      const lines = (bytes: Uint8Array<ArrayBufferLike> | Buffer<ArrayBuffer>) => bytes.toString('latin1').replace(/\r?\n/gu, '\n');
      assert.equal(lines(result.bytes), lines(original), 'ASS line terminators may differ; every other byte stays exact.');
    } else if (expected.comparison === 'bytes') {
      assert.equal(result.bytes.length, expected.native.byteLength, `${entry!.name}: byte length`);
      assert.equal(digest(result.bytes), expected.native.sha256, `${entry!.name}: frozen DLL bytes`);
    } else {
      const actualPackets = packetProjection((await probe(result.bytes) as Parameters<typeof packetProjection>[0]));
      const nativePackets = packetProjection(expected.packetProjection!);
      assert.deepEqual(actualPackets, nativePackets, `${entry!.name}: codec metadata, timestamps and graphical packet bytes`);
    }
  }

  const ssa = reference.sources.find(value => value.name === 'ssa.mks');
  assert.notEqual(Buffer.from(ssa!.media, 'base64').indexOf(Buffer.from('S_TEXT/SSA')), -1, 'The fixture must retain the legacy Matroska SSA CodecID.');
  const extracted = await service.subtitle(ssa!.source, ssa!.source.MediaStreams[0], '/ssa.mks');
  assert.equal(convertSubtitle(decodeSubtitle(extracted.bytes), extracted.format!, 'vtt'),
    'WEBVTT\r\n\r\n00:00:01.180 --> 00:00:06.850\r\nLike an angel with pity on nobody');
});

test('VobSub ranges are reproducible across uncached remuxes and never share mutable output', async t => {
  const entry = reference.sources.find(value => value.name === 'vobsub.mks')!;
  const fixture = await extractionFixture({ '/vobsub.mks': Buffer.from(entry.media, 'base64') }, { reliableVersion: false });
  let processes = 0;
  const extraction = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(),
    mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'),
    onProcess: () => processes++ });
  t.after(async () => { await extraction.close(); await fixture.close(); });
  const read = (range?: string, ifRange?: string) => extraction.subtitle(entry.source, entry.source.MediaStreams[0], '/vobsub.mks',
    { graphicalRead: { range, ifRange } });
  const first = await read();
  const tag = first.representation?.tag;
  assert.ok(tag);
  const head = await read('bytes=0-63', tag);
  const tail = await read('bytes=64-', tag);
  assert.equal(processes, 3);
  assert.equal(head.representation?.tag, tag);
  assert.equal(tail.representation?.tag, tag);
  assert.equal(head.bytes.length, 64);
  assert.deepEqual(Buffer.concat([head.bytes, tail.bytes]), first.bytes);
  head.bytes.fill(0);
  assert.equal(Buffer.from(first.bytes).readUInt32BE(), 0x1a45dfa3);
});

function vobSubFiles() {
  const media = Buffer.from(reference.sources.find(entry => entry.name === 'vobsub.mks')!.media, 'base64');
  const packets = execFileSync(validationExecutable('ffmpeg'), ['-nostdin', '-v', 'error', '-i', 'pipe:0', '-map', '0:s:0',
    '-c:s', 'copy', '-packetsize', '2048', '-f', 'vob', 'pipe:1'], { input: media, windowsHide: true });
  const index = (seconds: number) => Buffer.from('# VobSub index file, v7 (do not modify this line!)\r\n'
    + 'size: 720x480\r\npalette: 000000,ffffff,c0c0c0,808080,404040,ff0000,00ff00,0000ff,ffff00,ff00ff,00ffff,800000,008000,000080,808000,800080\r\n'
    + 'id: en, index: 0\r\ntimestamp: 00:00:0' + seconds + ':500, filepos: 000000000\r\n');
  return { index, packets };
}

test('paired VobSub extraction retains the index clock and keys cached ranges on both private inputs', async t => {
  const { index, packets } = vobSubFiles();
  const fixture = await extractionFixture({ '/other.idx': index(2), '/other.sub': packets });
  const args: string[][] = [];
  const extraction = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(),
    mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'),
    onProcess: process => args.push(process.args) });
  t.after(async () => { await extraction.close(); await fixture.close(); });
  const stream = { Type: 'Subtitle', Codec: 'dvdsub', Index: 9, Path: 'Z:\\Extraction\\other.idx', IsExternal: true };
  const source = { Id: '1'.repeat(32), MediaStreams: [{ Type: 'Video', Index: 0 }, stream] };
  const read = (range?: string) => extraction.subtitle(source, stream, '/other.idx', { companionPath: '/other.sub', graphicalRead: { range } });
  const check = async (ms: number) => {
    const result = await read();
    const actual = packetProjection(await probe(result.bytes) as Parameters<typeof packetProjection>[0]);
    assert.equal(result.format, 'mks');
    assert.deepEqual(actual.streams.map(track => track.codec_name), ['dvd_subtitle']);
    assert.deepEqual(actual.packets.map(packet => [packet.pts, packet.data_hash]), [[ms,
      reference.outputs.find(entry => entry.source === 'vobsub.mks')!.packetProjection!.packets[0].data_hash]]);
    return result;
  };
  const original = await check(2500);
  const partial = await read('bytes=10-29');
  assert.deepEqual(partial.bytes, original.bytes.subarray(10, 30));
  assert.equal(partial.representation?.tag, original.representation?.tag);
  assert.equal(args.length, 1);
  fixture.replace('/other.sub', Buffer.from(packets));
  await check(2500);
  assert.equal(args.length, 2);
  fixture.replace('/other.idx', index(5));
  assert.notEqual((await check(5500)).representation?.tag, original.representation?.tag);
  assert.equal(args.length, 3);
  assert.ok(args.every(command => command.includes('[private source]') && command.includes('copy') && command.includes('0:0')));
  for (const path of ['/other.idx', '/other.sub']) {
    const reads = fixture.requests.filter(request => request.method === 'GET' && request.path === path);
    assert.ok(reads.length >= 3 && reads.every(request => request.ifMatch));
  }
});

async function subtitleServer(t: TestContext, playback: ReturnType<typeof createTestPlaybackService>, id: string) {
  const server = http.createServer(async (request, response: http.ServerResponse<http.IncomingMessage>) => {
    try {
      const pathname = new URL(request.url!, 'http://127.0.0.1').pathname;
      const format = /\/Stream\.([^/]+)$/u.exec(pathname)?.[1] ?? pathname.slice(1);
      const index = /\/Subtitles\/(\d+)\//u.exec(pathname)?.[1];
      const result = await playback.subtitle(id, id, index === undefined ? undefined : Number(index), format);
      await result.send(request, response);
    } catch (error) {
      const status = failureProperty(error, 'status');
      response.statusCode = typeof status === 'number' ? status : 500;
      response.setHeader('Content-Type', 'text/plain');
      response.end('Error processing request.');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<Error | undefined>(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${listeningPort(server)}`;
}

test('a preserved SUB reference advertises a verified VobSub pair and rechecks its index on delivery', async t => {
  const { index, packets } = vobSubFiles();
  const fixture = await extractionFixture({ '/other.SuB': packets, '/different.idx': index(3) }, { enumerate: true });
  const extraction = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(),
    mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding') });
  t.after(async () => { await extraction.close(); await fixture.close(); });
  const id = '1'.repeat(32);
  const item = { Id: id, MediaType: 'Video', Path: 'Z:\\Extraction\\feature.mkv' };
  const stream = { Type: 'Subtitle', Codec: 'dvd_subtitle', Index: 9, Path: 'Z:\\Extraction\\other.SuB', IsExternal: true };
  assert.equal(isTextSubtitleStream(stream), false);
  assert.equal(isTextSubtitleStream({ ...stream, Codec: 'microdvd' }), true);
  const playback = createTestPlaybackService({
    library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>['library']>>({
      async getItemRecord() { return item; },
      async getMediaSources() {
        return [{ Id: id, Path: item.Path, Container: 'mkv', Protocol: 'File', VideoType: 'VideoFile',
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { ...stream }], MediaAttachments: [] }];
      },
    }),
    vfs: fixture.vfs, identityMap: fixture.identityMap, extraction,
  });
  const origin = await subtitleServer(t, playback, id);
  const info = async () => {
    const result = await playback.info(id, testDouble<Parameters<typeof playback.info>[1]>({
      posted: true, user: { Policy: { EnableMediaPlayback: true } }, auth: { Token: 'isolated-test-token', DeviceId: 'player' },
      DeviceProfile: { SubtitleProfiles: [{ Format: 'dvdsub', Method: 'External' }] },
    }));
    const row = result.MediaSources[0].MediaStreams![1]!;
    assert.equal(row.Path, stream.Path);
    assert.equal(row.Index, 9);
    return row;
  };
  assert.equal(fixtureValue(await info(), 'DeliveryMethod'), 'Encode');
  fixture.replace('/other.IdX', index(4));
  const delivery = await info();
  assert.equal(fixtureValue(delivery, 'DeliveryMethod'), 'External');
  const url = origin + fixtureString(delivery, 'DeliveryUrl');
  assert.match(url, /\/Subtitles\/9\/0\/Stream\.dvdsub\?/u);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = packetProjection(await probe(bytes) as Parameters<typeof packetProjection>[0]);
  assert.deepEqual(actual.packets.map(packet => [packet.pts, packet.data_hash]), [[4500,
    reference.outputs.find(entry => entry.source === 'vobsub.mks')!.packetProjection!.packets[0].data_hash]]);
  const range = await fetch(url, { headers: { Range: 'bytes=10-29' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(10, 30));
  fixture.replace('/other.IDX', index(5));
  assert.equal((await fetch(url)).status, 404);
  assert.equal(fixtureValue(await info(), 'DeliveryMethod'), 'Encode');
  assert.ok(!fixture.requests.some(request => request.path === '/different.idx'));
});

test('VobSub codec links and explicit MKS serve the extracted Matroska subtitle packets', async t => {
  const entry = reference.sources.find(value => value.name === 'vobsub.mks');
  const freshSource = () => {
    const source = structuredClone(entry!.source);
    assert.ok(Reflect.deleteProperty(source.MediaStreams[0], 'Index'));
    return source;
  };
  const source = freshSource();
  const profile = { SubtitleProfiles: [{ Format: 'dvdsub', Container: 'mks', Method: 'External' }] };
  negotiateSource(source, { Id: source.Id, MediaType: 'Video' }, profile, { AccessToken: 'isolated-test-token' });
  const delivery = source.MediaStreams[0];
  assert.equal(fixtureValue(delivery, "DeliveryMethod"), 'External');
  assert.equal(delivery.Codec, 'DVDSUB');
  assert.match((fixtureValue(delivery, "DeliveryUrl") as string), /\/Stream\.dvdsub\?ApiKey=isolated-test-token$/u);
  const fixture = await extractionFixture({ '/vobsub.mks': Buffer.from(entry!.media, 'base64') });
  const extraction = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(), mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding') });
  const playback = createTestPlaybackService({
    library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>['library']>>({
      async getItemRecord() { return { Id: source.Id, MediaType: 'Video', Path: source.Path }; },
      async getMediaSources() { return [freshSource()]; },
    }),
    vfs: fixture.vfs,
    identityMap: fixture.identityMap,
    extraction,
  });
  t.after(async () => { await extraction.close(); await fixture.close(); });
  const origin = await subtitleServer(t, playback, source.Id);

  const expected = packetProjection(reference.outputs.find(value => value.source === 'vobsub.mks')!.packetProjection!);
  const deliveryUrl = fixtureString(delivery, 'DeliveryUrl');
  for (const route of [deliveryUrl, deliveryUrl.replace('/Stream.dvdsub', '/Stream.mks'), '/vobsub']) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'video/x-matroska');
    assert.deepEqual(packetProjection((await probe(Buffer.from(await response.arrayBuffer())) as Parameters<typeof packetProjection>[0])), expected);
  }
});
