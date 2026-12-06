import { fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { StorageAdapter } from '../../src/storage/contracts.js';
import type { NegotiationStream } from '../../src/playback/profile.js';
import type { ExtractionProcessEvent } from '../../src/playback/extraction.js';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { SubtitleCache } from '../../src/playback/subtitle-cache.js';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import assert from 'node:assert/strict';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ExtractionService, buildExtractionArguments, subtitleInputIndex } from '../../src/playback/extraction.js';
import { ProbeReadBridge } from '../../src/storage/probe-bridge.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { negotiateSource } from '../../src/playback/profile.js';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/extraction-reference.json' with { type: 'json' };
import profileInput from './fixtures/oracle-input.json' with { type: 'json' };
import profileOracle from './fixtures/oracle-output.json' with { type: 'json' };

const files = () => Object.fromEntries(reference.sources.map(value => ['/' + value.name, Buffer.from(value.media, 'base64')] as const));
const source = reference.sources[0].source;
const subtitle = source.MediaStreams.find(value => value.Type === 'Subtitle');
function assertExtractionBytes(bytes: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer | SharedArrayBuffer>, expected: undefined | { source: string; type: string; index: number; format: string; bytes: string; } | { source: string; type: string; index: number; bytes: string; format?: undefined; }) {
  const normalize = expected!.type === 'subtitle' && expected!.format === 'ass'
    // FFmpeg's ASS records may use LF or CRLF. The one-byte encoding preserves
    // the BOM, styles, dialogue, timing and every other byte during comparison.
    ? (value: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer | SharedArrayBuffer>) => Buffer.from(value.toString('latin1').replace(/\r?\n/gu, '\r\n'), 'latin1')
    : (value: Buffer<ArrayBuffer> | Uint8Array<ArrayBuffer | SharedArrayBuffer> | Buffer<ArrayBuffer>) => value;
  assert.deepEqual(normalize(bytes), normalize(Buffer.from(expected!.bytes, 'base64')),
    `${expected!.source}:${expected!.index}`);
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(10); }
  assert.fail('The expected extraction state was not reached.');
}
async function setup<Options extends object = {}>(t: import('node:test').TestContext, options: Options = {} as Options, fixtureOptions: { reliableVersion?: boolean } = {}) {
  const fixture = await extractionFixture(files(), fixtureOptions);
  const processes: Array<string[]> = [];
  const service = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(), mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'), onProcess: entry => processes.push(entry.args), ...options });
  t.after(async () => { await service.close(); await fixture.close(); });
  return { fixture, service, processes, count: () => processes.filter(args => !args.includes('-version')).length };
}

test('real HTTP container extraction preserves native subtitle content and attachment bytes without audio or video outputs', async t => {
  const { fixture, service, processes } = await setup(t);
  for (const expected of reference.outputs) {
    const entry = requireFixture(reference.sources.find(value => value.name === expected.source), expected.source);
    let result;
    if (expected.type === 'subtitle') {
      const stream = requireFixture(entry.source.MediaStreams.find(value => value.Index === expected.index), 'reference subtitle');
      result = await service.subtitle(entry.source, stream, '/' + entry.name);
    } else {
      assert.equal(expected.type, 'attachment');
      const attachment = requireFixture(entry.source.MediaAttachments.find(value => value.Index === expected.index), 'reference attachment');
      result = await service.attachment(entry.source, attachment, '/' + entry.name);
    }
    assertExtractionBytes(result.bytes, expected);
    assert.equal(result.format, expected.format);
    assert.equal(result.consistency, 'versioned');
  }
  const attachment = source.MediaAttachments[0];
  assert.match(attachment.FileName, /^\.\.\//);
  assert.equal((await service.attachment(source, attachment, '/media.mkv')).bytes.toString('base64'), reference.attachment);
  for (const args of processes.filter(args => !args.includes('-version'))) {
    assert.equal(args.includes(attachment.FileName), false);
    assert.equal(args.includes('[private source]'), true);
    assert.deepEqual(args.slice(args.indexOf('-protocol_whitelist'), args.indexOf('-protocol_whitelist') + 2), ['-protocol_whitelist', 'http,tcp']);
    if (args.includes('-map')) {
      assert.deepEqual(args.slice(args.indexOf('-c:s'), args.indexOf('-c:s') + 2), ['-c:s', 'copy']);
      assert.equal(args.includes('-vn') && args.includes('-an'), true);
    } else assert.equal(args.some((value) => value.startsWith('-dump_attachment:')), true);
  }
  assert.equal(fixture.requests.filter(value => value.method === 'GET').every(value => value.range === 'bytes=0-' && value.ifMatch && !value.authorization), true);
});

test('private VFS input supports seeking and binds every read to its leased version', async t => {
  const { fixture } = await setup(t);
  const bridge = new ProbeReadBridge(fixture.vfs);
  t.after(() => bridge.close());
  const lease = await bridge.lease('/media.mkv');
  t.after(() => lease.release());
  const response = await fetch(lease.url, { headers: { Range: 'bytes=31-47' } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), files()['/media.mkv'].subarray(31, 48));
  fixture.replace('/media.mkv', files()['/media.mkv']);
  assert.equal((await fetch(lease.url, { headers: { Range: 'bytes=100-' } })).status, 412);
  assert.equal((await fetch(lease.url, { method: 'HEAD' })).status, 412);
});

test('ISO-classified file sources use the existing raw HTTP subtitle and attachment extraction', async t => {
  const { fixture, service, processes } = await setup(t);
  // The fork passes ISO bytes through its HTTP proxy. A known demuxable input
  // isolates that transport contract from disc filesystem classification.
  fixture.replace('/media.iso', files()['/media.mkv']);
  const iso = { ...source, VideoType: 'Iso', IsoType: 'BluRay', Path: 'Z:\\Extraction\\media.iso' };
  const expected = reference.outputs.find(value => value.source === 'media.mkv' && value.type === 'subtitle' && value.index === subtitle!.Index);
  assertExtractionBytes((await service.subtitle(iso, subtitle!, '/media.iso')).bytes, expected);
  assert.equal((await service.attachment(iso, source.MediaAttachments[0], '/media.iso')).bytes.toString('base64'), reference.attachment);
  assert.ok(fixture.requests.some(request => request.path === '/media.iso' && request.method === 'GET'));
  assert.equal(processes.filter(args => !args.includes('-version')).every(args => args.includes('[private source]')), true);
});

test('disc subtitle extraction joins selected VFS objects and keys its cache by all their versions', async t => {
  const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry);
  registry.registerType('memory', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('media', 'memory', {});
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: {} });
  const { service, count, processes } = await setup(t, { vfs });
  t.after(() => registry.close());
  await adapter.mkdir!('/VIDEO_TS');
  // Split known demuxable bytes to isolate the ordered concat transport.
  const bytes = files()['/media.mkv'], split = Math.floor(bytes.length / 2);
  await adapter.write!('/VIDEO_TS/VIDEO_TS.VOB', Buffer.from('excluded menu'));
  await adapter.write!('/VIDEO_TS/VTS_01_1.VOB', bytes.subarray(0, split));
  const last = '/VIDEO_TS/VTS_02_1.VOB', tail = bytes.subarray(split);
  await adapter.write!(last, tail);
  const expected = reference.outputs.find(value => value.source === 'media.mkv' && value.type === 'subtitle' && value.index === subtitle!.Index);
  const dvd = { ...source, VideoType: 'Dvd' };
  for (let index = 0; index < 2; index++) {
    const result = await service.subtitle(dvd, subtitle!, '/media');
    assertExtractionBytes(result.bytes, expected);
    assert.equal(result.consistency, 'versioned');
  }
  assert.equal(count(), 1);
  await adapter.write!(last, tail);
  assertExtractionBytes((await service.subtitle(dvd, subtitle!, '/media')).bytes, expected);
  assert.equal(count(), 2);
  for (const args of processes.filter(args => !args.includes('-version'))) {
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'concat,http,tcp');
    assert.equal(args[args.indexOf('-i') + 1], '[private source]');
  }
});

test('concurrent readers share extraction while individual cancellation preserves the other result', async t => {
  const { fixture, service, count } = await setup(t);
  fixture.setDelay(200);
  const controller = new AbortController();
  const first = service.subtitle(source, subtitle!, '/media.mkv', { signal: controller.signal });
  const firstCheck = assert.rejects(first, { code: 'cancelled' });
  const second = service.subtitle(source, subtitle!, '/media.mkv');
  await until(() => fixture.requests.some(value => value.method === 'GET'));
  controller.abort();
  await firstCheck;
  const result = await second;
  assert.equal(result.bytes.toString('base64'), reference.outputs[0].bytes);
  assert.equal(count(), 1);
  result.bytes.fill(0);
  assert.equal((await service.subtitle(source, subtitle!, '/media.mkv')).bytes.toString('base64'), reference.outputs[0].bytes);
  assert.equal(count(), 1, 'The cache must return independent buffers.');
});

test('cancelling all readers closes the upstream and permits an immediate independent retry', async t => {
  const { fixture, service, count } = await setup(t);
  fixture.setDelay(1000);
  const controller = new AbortController();
  const pending = service.subtitle(source, subtitle!, '/media.mkv', { signal: controller.signal });
  const checked = assert.rejects(pending, { code: 'cancelled' });
  await until(() => fixture.requests.some(value => value.method === 'GET'));
  controller.abort(); await checked;
  fixture.setDelay(0);
  assert.equal((await service.subtitle(source, subtitle!, '/media.mkv')).bytes.toString('base64'), reference.outputs[0].bytes);
  await until(() => fixture.closedReads > 0);
  assert.equal(count(), 2);
});

test('strong source versions isolate cache entries and detect mutation during extraction', async t => {
  const { fixture, service, count } = await setup(t);
  await service.subtitle(source, subtitle!, '/media.mkv');
  const original = files()['/media.mkv'];
  const changed = Buffer.from(original);
  const offset = changed.lastIndexOf(Buffer.from('Second'));
  assert.ok(offset > 0); changed.write('Update', offset);
  fixture.replace('/media.mkv', changed);
  assert.match((await service.subtitle(source, subtitle!, '/media.mkv')).bytes.toString(), /Update/);
  assert.equal(count(), 2);
  fixture.setDelay(200);
  fixture.replace('/media.mkv', original);
  const before = fixture.requests.filter(value => value.method === 'GET').length;
  const pending = service.subtitle(source, subtitle!, '/media.mkv');
  const checked = assert.rejects(pending, { code: 'version-changed' });
  await until(() => fixture.requests.filter(value => value.method === 'GET').length > before);
  fixture.replace('/media.mkv', changed);
  await checked;
  fixture.setDelay(0);
  assert.match((await service.subtitle(source, subtitle!, '/media.mkv')).bytes.toString(), /Update/);
  assert.equal(count(), 4, 'Changed content must never populate an older version cache entry.');
});

test('unversioned adapters are explicitly uncached and unsupported branches start no process', async t => {
  const { service, count } = await setup(t, {}, { reliableVersion: false });
  for (let i = 0; i < 2; i++) assert.equal((await service.subtitle(source, subtitle!, '/media.mkv')).consistency, 'unversioned');
  assert.equal(count(), 2);
  assert.equal(service.supportsSubtitle(source, source.MediaStreams.find(stream => stream.Codec === 'ass')!, 'vtt'), true);
  assert.equal(service.supportsSubtitle(source, { ...subtitle, Codec: 'ssa' }, 'webvtt'), true);
  assert.equal(service.supportsSubtitle(source, { ...subtitle, Codec: 'pgssub' }, 'vtt'), false);
  assert.equal(service.supportsSubtitle(source, { ...subtitle, Codec: 'dvdsub' }, 'vtt'), false);
  assert.equal(service.supportsSubtitle(source, { ...subtitle, Codec: 'mov_text', IsTextSubtitleStream: true }, 'vtt'), true);
  await assert.rejects(service.subtitle(source, { ...subtitle, Codec: 'dvbsub', IsTextSubtitleStream: false }, '/media.mkv'), { code: 'not-supported' });
  await assert.rejects(service.attachment(source, { Index: 0, Codec: 'mjpeg' }, '/media.mkv'), { code: 'not-found' });
  await assert.rejects(service.attachment({ ...source, VideoType: 'BluRay' }, source.MediaAttachments[0], '/media.mkv'), { code: 'not-supported' });
  assert.equal(count(), 2);
});

test('unindexed subtitles retain the native zero index even when another track already uses it', () => {
  const entry = profileInput.profiles.find(value => value.name === 'embedded subtitle External');
  const candidate: Omit<NonNullable<typeof entry>['source'], 'MediaStreams'> & { MediaStreams: NegotiationStream[] } = structuredClone(entry!.source);
  const [video, audio, subtitle] = candidate.MediaStreams;
  video.Index = 3;
  audio.Index = 0;
  subtitle.Index = null;
  const second = { ...subtitle };
  delete second.Index;
  candidate.MediaStreams.push(second, { ...subtitle, Index: 2 });
  const play = () => negotiateSource(candidate, { Id: candidate.Id, MediaType: entry!.mediaType }, entry!.profile,
    { ...entry!.options, CanExtractSubtitle: () => true, SubtitleStreamIndex: 0 });
  for (let i = 0; i < 2; i++) {
    play();
    assert.deepEqual(candidate.MediaStreams.map(track => track.Index), [3, 0, 0, 0, 2]);
    assert.equal(candidate.DefaultSubtitleStreamIndex, 0);
    for (const track of candidate.MediaStreams.slice(2)) {
      assert.equal(fixtureValue(track, "SupportsDirectPlay"), true);
      assert.ok(fixtureString(track, 'DeliveryUrl').includes('/Subtitles/' + track.Index + '/0/'));
    }
  }
});

test('embedded External negotiation matches the native DLL only after its extraction capability is available', async t => {
  const { service } = await setup(t);
  const entry = profileInput.profiles.find(value => value.name === 'embedded subtitle External');
  const expected = profileOracle.profiles.find(value => value.name === entry!.name)!.result;
  const candidate = structuredClone(entry!.source);
  const actual = negotiateSource(candidate, { Id: candidate.Id, MediaType: entry!.mediaType }, entry!.profile,
    { ...entry!.options, CanExtractSubtitle: (stream, format) => service.supportsSubtitle(candidate, stream, format) });
  assert.equal(actual.SupportsDirectPlay, expected.SupportsDirectPlay);
  assert.equal(actual.DefaultSubtitleStreamIndex, expected.SubtitleStreamIndex);
  assert.equal(fixtureValue(actual.MediaStreams.find(value => value.Index === expected.SubtitleStreamIndex), "DeliveryMethod"), 'External');
  assert.equal(service.supportsSubtitle(source, { Codec: 'dvdsub' }, 'dvdsub'), false, 'An MKS packet-copy output must not be advertised as an IDX/SUB pair.');
  assert.equal(service.supportsSubtitle(source, { Codec: 'dvdsub' }, 'mks'), true);
  const sami = { Type: 'Subtitle', Codec: 'sami', IsExternal: true, Path: 'Z:\\Extraction\\original.sami' };
  assert.equal(service.supportsSubtitle(source, sami, 'vtt'), true);
  assert.equal(service.supportsSubtitle(source, { ...sami, Path: 'https://example.invalid/original.sami' }, 'vtt'), true);
  assert.equal(service.supportsSubtitle(source, { ...sami, Path: 'relative.sami' }, 'vtt'), false);
});

test('extraction enforces output limits, timeout and shutdown cancellation', async t => {
  let encoding = defaultConfiguration('encoding');
  const { fixture, service } = await setup(t, { maxOutputBytes: 8, getEncodingOptions: () => encoding });
  await assert.rejects(service.subtitle(source, subtitle!, '/media.mkv'), { code: 'invalid-response' });
  (service as WritableTestDouble<typeof service>).maxOutputBytes = 1024 * 1024;
  for (const minutes of [-1, -2]) {
    encoding = { ...encoding, SubtitleExtractionTimeoutMinutes: minutes };
    await assert.rejects(service.subtitle(source, subtitle!, '/media.mkv'), { code: 'invalid-subtitle-timeout' });
  }
  encoding = { ...encoding, SubtitleExtractionTimeoutMinutes: 0 };
  fixture.setDelay(1000);
  await assert.rejects(service.subtitle(source, subtitle!, '/media.mkv'), { code: 'subtitle-timeout' });
  encoding = { ...encoding, SubtitleExtractionTimeoutMinutes: 30 };
  const before = fixture.requests.filter(value => value.method === 'GET').length;
  const pending = service.subtitle(source, subtitle!, '/media.mkv');
  const checked = assert.rejects(pending, { code: 'cancelled' });
  await until(() => fixture.requests.filter(value => value.method === 'GET').length > before);
  await service.close(); await checked;
  await assert.rejects(service.subtitle(source, subtitle!, '/media.mkv'), { code: 'closed' });
});

test('stream indexes follow native input-path grouping and process arguments reject arbitrary inputs', () => {
  const internal = { Index: 7, Type: 'Subtitle', Codec: 'subrip' };
  const external = { Index: 9, Type: 'Subtitle', Codec: 'ass', Path: 'Z:\\Extraction\\subtitles.mks', IsExternal: true };
  const mixed = { MediaStreams: [{ Index: 0, Type: 'Audio', Path: 'external.aac' }, { Index: 1, Type: 'Audio' }, internal,
    { Index: 8, Type: 'Subtitle', Path: external.Path }, external] };
  assert.equal(subtitleInputIndex(mixed, internal), 1);
  assert.equal(subtitleInputIndex(mixed, external), 1);
  const disc = { VideoType: 'BluRay', MediaStreams: [
    { Type: 'Audio', Codec: 'TrueHD', Index: 3 }, { Type: 'Audio', Codec: 'atmos', Index: 4 },
    { Type: 'Audio', Codec: 'truehd', Index: 5, IsExternal: true, Path: 'external.mka' },
    { Type: 'Audio', Codec: 'truehd', Index: 8 }, internal, external,
  ] };
  assert.equal(subtitleInputIndex(disc, internal), 5);
  assert.equal(subtitleInputIndex(disc, external), 0);
  assert.throws(() => buildExtractionArguments('file:///private.mkv', { kind: 'subtitle', index: 0, muxer: 'srt' }), TypeError);
  assert.throws(() => buildExtractionArguments('concat:http://127.0.0.1:123/' + 'a'.repeat(64) + '|file:///private.mkv',
    { kind: 'subtitle', index: 0, muxer: 'srt' }), TypeError);
  assert.throws(() => buildExtractionArguments('http://127.0.0.1:123/' + 'a'.repeat(64), { kind: 'subtitle', index: -1, muxer: 'srt' }), TypeError);
  assert.throws(() => buildExtractionArguments('http://127.0.0.1:123/' + 'a'.repeat(64), { kind: 'subtitle', index: 0, muxer: 'mpegts' }), TypeError);
  const directory = path.join(path.resolve(tmpdir()), 'mediamanager-subtitle-arguments'), output = path.join(directory, 'converted.srt');
  const url = 'http://127.0.0.1:123/' + 'a'.repeat(64) + '.sami', operation = { kind: 'text-subtitle' as const, index: 0, muxer: 'srt', encoding: 'utf-8', directory, output };
  const args = buildExtractionArguments(url, operation);
  assert.deepEqual(args.slice(args.indexOf('-c:s'), args.indexOf('-c:s') + 2), ['-c:s', 'srt']);
  assert.ok(args.includes('-an') && args.includes('-vn') && args.includes('-dn'));
  assert.equal(args.at(-1), output);
  assert.equal(args[args.indexOf('-i') + 1], url);
  for (const changed of [{ muxer: 'ass' }, { encoding: 'utf-8 -c:v h264' }, { output: path.join(tmpdir(), 'unowned.srt') }, { kind: 'audio' }])
    assert.throws(() => buildExtractionArguments(url, (({ ...operation, ...changed }) as unknown as NonNullable<Parameters<typeof buildExtractionArguments>[1]>)), TypeError);
});

test('SAMI source reads retain a falsy rejection before their actual handle-close failure without starting a media tool', async t => {
  const fixture = await extractionFixture({ '/source.sami': Buffer.from('<SAMI><BODY><SYNC Start=1000><P>Ordinary text</P></SYNC></BODY></SAMI>') });
  const secondary = new Error('The actual source handle closed with a secondary error.'), processes: ExtractionProcessEvent [] = [];
  const adapter: Pick<StorageAdapter, 'openRead'> = fixture.adapter;
  const originalRead = adapter.openRead.bind(adapter); let read = false, closed = false;
  adapter.openRead = async (...arguments_) => {
    const handle = await originalRead(...arguments_);
    return { ...handle, stream: (async function* () { for await (const _chunk of handle.stream) { read = true; throw false; } })(),
      async close() { await handle.close(); closed = true; throw secondary; } };
  };
  const service = new ExtractionService({ vfs: fixture.vfs, subtitleCache: fixture.createSubtitleCache(), mediaEncoder: await createTestMediaEncoder(t),
    getEncodingOptions: () => defaultConfiguration('encoding'), onProcess: value => processes.push(value) });
  t.after(async () => { await service.close(); await fixture.close(); });
  const stream = { Type: 'Subtitle', Index: 0, IsExternal: true, IsTextSubtitleStream: true, Codec: 'sami', Path: 'Z:\\Extraction\\source.sami' };
  const source = { Id: 'f8900000-0000-0000-0000-000000000110', MediaStreams: [stream] };
  await assert.rejects(service.subtitle(source, stream, '/source.sami'), error => {
    assert.equal(failureProperty(error, 'cause'), false); assert.deepEqual(failureProperty(error, 'errors'), [false, secondary]); return true;
  });
  assert.ok(read && closed, 'The actual HTTP/VFS body was read and its owned handle closed.');
  assert.deepEqual(processes, []); assert.ok(fixture.requests.some(request => request.method === 'GET'));
});

test('the warm subtitle must match the source that exists after a concurrent replacement', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-subtitle-revision-'));
  const storage = await localStateStorage(root);
  const { fileSystem } = storage;
  const sourceFile = path.join(root, 'track.sami');
  const sami = (text: string) => '<SAMI>\n<HEAD>\n<TITLE>Subtitles</TITLE>\n</HEAD>\n<BODY>\n<SYNC Start=0><P>' + text
    + '\n<SYNC Start=1200><P>&nbsp;\n</BODY>\n</SAMI>\n';
  const stream = { Path: sourceFile, Type: 'Subtitle', Codec: 'sami', Index: 2, IsExternal: true, IsTextSubtitleStream: true };
  const source = { Id: '12345678-1234-4123-8123-123456789abc', MediaStreams: [stream] };
  const cache = new SubtitleCache({ fileSystem, dataPath: root });
  const cachedFile = cache.paths(source.Id, stream.Index).filename;
  const write = fileSystem.writeFile.bind(fileSystem);
  let replaced = false;
  t.mock.method(fileSystem, 'writeFile', async (filename: string, ...args: Parameters<typeof write> extends [unknown, ...infer Rest] ? Rest : never) => {
    await write(filename, ...args);
    if (filename === cachedFile && !replaced) {
      replaced = true;
      await writeFile(sourceFile, sami('New replacement subtitle'));
    }
  });
  let extraction: InstanceType<typeof ExtractionService> | undefined;
  try {
    await writeFile(sourceFile, sami('Original cue'));
    const mediaEncoder = await createTestMediaEncoder(t);
    extraction = new ExtractionService({ vfs: fileSystem.vfs, mediaEncoder, subtitleCache: cache,
      getEncodingOptions: () => defaultConfiguration('encoding') });
    const request = () => extraction!.subtitle(source, stream, fileSystem.accessPath(sourceFile), { signal: t.signal });
    try { await request(); } catch (error) { if (failureProperty(error, 'code') !== 'version-changed') throw error; }
    assert.equal(replaced, true);
    assert.match(await readFile(sourceFile, 'utf8'), /New replacement subtitle/);
    const warm = await request();
    assert.match(warm.bytes.toString('utf8'), /New replacement subtitle/);
  } finally {
    await extraction?.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});
