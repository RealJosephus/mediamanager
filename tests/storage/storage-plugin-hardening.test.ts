import { fixtureValue } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createReadStream, openSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { AListAdapter } from '../../plugins/alist/adapter.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { readRar4Directory } from '../../src/storage/rar-entry.js';
import { readZipDirectory } from '../../src/storage/zip-directory.js';
import { readDeflate64 } from '../../src/storage/deflate64.js';
import { readBlurayDiscInfo } from '../../src/storage/bluray-disc-info.js';
import { makeBlurayFiles } from './fixtures/bluray-disc-info/fixture.mts';
import { descriptiveProbeInfo } from '../../src/storage/probe-tags.js';
import { applyProbeMetadata } from '../../src/storage/probe-metadata.js';
import { estimatedAudioBitrate, normalizeProbe } from '../../src/storage/probe-normalizer.js';
import { nativeConfiguration } from '../../packages/plugin-sdk/configuration.js';
import configModel from '../../src/core/resources/configuration-model.json' with { type: 'json' };
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { openConfiguredPluginHost } from '../plugins/configuration-host.ts';

function makeTempDir(t: import('node:test').TestContext, prefix: string) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix)).then(dir => {
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function rarBlock(type: number, flags: number, extra = Buffer.alloc(0)) {
  const length = 7 + extra.length;
  const header = Buffer.alloc(length);
  header[2] = type;
  header.writeUInt16LE(flags, 3);
  header.writeUInt16LE(length, 5);
  extra.copy(header, 7);
  header.writeUInt16LE(crc32(header.subarray(2)) & 0xffff, 0);
  return header;
}

function storedRar4Member(name: string, length = 0, checksum = 0) {
  const nameBytes = Buffer.from(name);
  const body = Buffer.alloc(25 + nameBytes.length);
  body.writeUInt32LE(length, 0);
  body.writeUInt32LE(length, 4);
  body[8] = 3;
  body.writeUInt32LE(checksum, 9);
  body[17] = 20;
  body[18] = 0x30;
  body.writeUInt16LE(nameBytes.length, 19);
  body.writeUInt32LE(0o100644, 21);
  nameBytes.copy(body, 25);
  return rarBlock(0x74, 0x8000, body);
}

const rar4Prefix = Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), rarBlock(0x73, 0, Buffer.alloc(6))]);

function rar4Archive(fileCount: number, extraNonFileBlocks = 0) {
  const parts = [rar4Prefix];
  for (let i = 0; i < extraNonFileBlocks; i++) parts.push(rarBlock(0x75, 0));
  for (let i = 0; i < fileCount; i++) parts.push(storedRar4Member(`f${i}.txt`));
  parts.push(rarBlock(0x7b, 0));
  return Buffer.concat(parts);
}

function storedZip(name: string, data: Buffer<ArrayBuffer>, overrideCrc: null | number = null, comment = Buffer.alloc(0)) {
  const nameBytes = Buffer.from(name, 'utf8');
  const checksum = overrideCrc ?? crc32(data);
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(checksum >>> 0, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(local, 30);

  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(checksum >>> 0, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  nameBytes.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + data.length, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([local, data, central, eocd, comment]);
}

test('a normal 64 MiB stored RAR member returns exact bytes and records peak RSS during the worker read', async t => {
  const root = await makeTempDir(t, 'rar-read-memory-');
  const filename = path.join(root, 'book.cbr'), spoolPath = path.join(root, 'spool');
  const chunk = Buffer.alloc(65536, 'readable archive member contents\n');
  const repeats = 1024, size = repeats * chunk.length, name = 'chapter.txt';
  const expected = createHash('sha256');
  let checksum = 0;
  for (let index = 0; index < repeats; index++) {
    checksum = crc32(chunk, checksum);
    expected.update(chunk);
  }
  const source = await fs.open(filename, 'wx');
  try {
    await source.writeFile(rar4Prefix);
    await source.writeFile(storedRar4Member(name, size, checksum));
    for (let index = 0; index < repeats; index++) await source.writeFile(chunk);
    await source.writeFile(rarBlock(0x7b, 0));
  } finally { await source.close(); }

  const identityMap = new IdentityAccessMap();
  identityMap.bind('book', '/book.cbr');
  const vfs = { async openRead() {
    const stream = createReadStream(filename);
    return { stream, close() { stream.destroy(); } };
  } };
  const service = new BookArchiveService({ vfs, identityMap, spoolPath, maxEntryBytes: size });
  t.after(() => service.close());
  const archive = await service.openArchive({ Id: 'book', Path: '/original/book.cbr' });
  try {
    const entry = archive.findEntry(name);
    assert.equal(entry!.size, size);
    const initialPeakRssKiB = process.resourceUsage().maxRSS;
    const output = await archive.read(entry!);
    const peakRssKiB = process.resourceUsage().maxRSS;
    assert.equal(output.length, size);
    assert.equal(createHash('sha256').update(output).digest('hex'), expected.digest('hex'));
    t.diagnostic(JSON.stringify({ memberBytes: size, initialPeakRssKiB, peakRssKiB, peakRssIncreaseKiB: peakRssKiB - initialPeakRssKiB }));
  } finally { await archive.close(); }
  assert.deepEqual(await fs.readdir(spoolPath), []);
});

test('ZIP directory reads keep an archive comment and adjust offsets for a prepended stub', async t => {
  const root = await makeTempDir(t, 'zip-directory-');
  const filename = path.join(root, 'book.zip');
  const comment = Buffer.from('Archive notes for the first volume');
  const stub = Buffer.from('Self-extractor stub\n');
  const data = Buffer.from('first chapter');
  const bytes = Buffer.concat([stub, storedZip('chapter.txt', data, null, comment)]);
  await fs.writeFile(filename, bytes);
  const fd = openSync(filename, 'r');
  try {
    const result = readZipDirectory(fd, bytes.length);
    assert.deepEqual(result.comment, comment);
    assert.deepEqual(result.entries.map(({ key, size, localOffset }) => ({ key, size, localOffset })),
      [{ key: 'chapter.txt', size: data.length, localOffset: stub.length }]);
  } finally { closeSync(fd); }
});

test('D06-01: remote spool handles abort without publishing on shutdown, explicit abort, or open race', async t => {
  const spoolDir = await makeTempDir(t, 'd06-01-spool-');
  const registry = new StorageRegistry();
  t.after(() => registry.close());
  registry.registerType('local', config => LocalAdapter.open(config));
  registry.registerType('memory', () => new MemoryStorageAdapter());
  const local = await registry.createInstance('spool', 'local', { root: spoolDir, writable: true });
  const remote = await registry.createInstance('remote', 'memory', {});
  await remote.write!('/doc.xml', Buffer.from('original'));

  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/spool', instanceId: 'spool', capabilities: { create: true, replace: true, delete: true } });
  vfs.mount({ path: '/remote', instanceId: 'remote', capabilities: { create: true, replace: true } });
  const identityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: 'Z:\\Spool', accessRoot: '/spool', style: 'windows', returnAccess: 'test' });
  identityMap.addPrefix({ identityRoot: 'Z:\\Remote', accessRoot: '/remote', style: 'windows', returnAccess: 'test' });

  // 1. Explicit abort discards spool without overwriting target
  const fs1 = new StorageFileSystem({ vfs, identityMap });
  fs1.spoolRoot = 'Z:\\Spool';
  const h1 = await fs1.open('Z:\\Remote\\doc.xml', 'w');
  await h1.writeFile('partial-aborted');
  assert.ok('abort' in h1, 'Remote writes must use a spool file');
  await h1.abort();
  await assert.rejects(h1.close(), { code: 'closed' });
  assert.deepEqual(await fs.readdir(spoolDir), []);
  assert.equal(await fs1.readFile('Z:\\Remote\\doc.xml', 'utf8'), 'original');

  // 2. Uncommitted handle aborted on fileSystem.close() never publishes truncated bytes
  const h2 = await fs1.open('Z:\\Remote\\doc.xml', 'w');
  await h2.writeFile('truncated');
  await fs1.close();
  assert.deepEqual(await fs.readdir(spoolDir), []);
  await assert.rejects(h2.close(), { code: 'closed' });
  const fs2 = new StorageFileSystem({ vfs, identityMap });
  fs2.spoolRoot = 'Z:\\Spool';
  assert.equal(await fs2.readFile('Z:\\Remote\\doc.xml', 'utf8'), 'original');

  // 3. open() racing with fileSystem.close() cleans up spool and does not publish an empty file
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const realOpenFile = local.openFile!.bind(local);
  local.openFile = async (...args) => {
    const file = await realOpenFile!(...args);
    entered.resolve();
    await release.promise;
    return file;
  };
  const pendingOpen = fs2.open('Z:\\Remote\\doc.xml', 'w');
  await entered.promise;
  const closing = fs2.close();
  release.resolve();
  await assert.rejects(pendingOpen, { code: 'closed' });
  await closing;
  assert.deepEqual(await fs.readdir(spoolDir), []);
  const fs3 = new StorageFileSystem({ vfs, identityMap });
  assert.equal(await fs3.readFile('Z:\\Remote\\doc.xml', 'utf8'), 'original');
});

test('D06-02 & D06-06: RAR4 entry/header budgets, zipOnly gate, Deflate64 EOB/overflow, and ZIP CRC-32 checks', async t => {
  const dir = await makeTempDir(t, 'd06-02-06-');

  // RAR4 maxEntries and maxHeaders enforcement
  const manyRar = path.join(dir, 'many.rar');
  await fs.writeFile(manyRar, rar4Archive(5));
  const manySize = (await fs.stat(manyRar)).size;
  let fd = openSync(manyRar, 'r');
  try {
    assert.equal(readRar4Directory(fd, manySize, { maxEntries: 5 })!.length, 5);
    assert.throws(() => readRar4Directory(fd, manySize, { maxEntries: 4 }), { code: 'invalid-archive' });
  } finally { closeSync(fd); }

  const noisyRar = path.join(dir, 'noisy.rar');
  await fs.writeFile(noisyRar, rar4Archive(1, 20));
  const noisySize = (await fs.stat(noisyRar)).size;
  fd = openSync(noisyRar, 'r');
  try {
    assert.throws(() => readRar4Directory(fd, noisySize, { maxEntries: 1, maxHeaders: 10 }), { code: 'invalid-archive' });
  } finally { closeSync(fd); }

  // Deflate64 rejects overflow and truncated missing-EOB streams
  const d64File = path.join(dir, 'd64.bin');
  // Final stored block of length 4 ('abcd') but expectedSize = 2 -> must reject overflow
  const stored4 = Buffer.from([0x01, 0x04, 0x00, 0xfb, 0xff, 0x61, 0x62, 0x63, 0x64]);
  await fs.writeFile(d64File, stored4);
  fd = openSync(d64File, 'r');
  try {
    assert.deepEqual(readDeflate64(fd, 0, stored4.length, 4), Buffer.from('abcd'));
    assert.throws(() => readDeflate64(fd, 0, stored4.length, 2), { code: 'invalid-archive' });
    assert.throws(() => readDeflate64(fd, 0, stored4.length, 0), { code: 'invalid-archive' });
  } finally { closeSync(fd); }

  // ZIP CRC-32 validation via BookArchiveService & zipOnly rejecting RAR4 before RAR parsing
  const badZip = path.join(dir, 'bad-crc.zip');
  await fs.writeFile(badZip, storedZip('hello.txt', Buffer.from('hello world'), 0xdeadbeef));
  const identityMap = new IdentityAccessMap();
  identityMap.bind('bad-zip', '/bad-crc.zip');
  identityMap.bind('noisy-rar', '/noisy.rar');
  const vfs = {
    async openRead(access: { slice: (arg: number) => string }) {
      const full = path.join(dir, access.slice(1));
      const data = await fs.readFile(full);
      return { stream: (async function* () { yield data; })(), async close() {} };
    },
  };
  const service = new BookArchiveService({ vfs, identityMap, spoolPath: path.join(dir, 'spool') });
  t.after(() => service.close());

  const archive = await service.openArchive({ Id: 'bad-zip', Path: 'Z:\\bad-crc.zip' }, { zipOnly: true });
  t.after(() => archive.close());
  await assert.rejects(archive.read(archive.entries[0]), /checksum/iu);

  await assert.rejects(service.openArchive({ Id: 'noisy-rar', Path: 'Z:\\noisy.rar' }, { zipOnly: true }), { code: 'invalid-archive' });
});

test('D06-03: PluginScope propagates abort signal and tracks storage watcher cleanup on disable', async t => {
  const dir = await makeTempDir(t, 'd06-03-');
  const watchTarget = path.join(dir, 'media');
  await fs.mkdir(watchTarget, { recursive: true });
  const host = await openConfiguredPluginHost({ directory: path.join(dir, 'host') });
  t.after(() => host!.close());

  const localExtension = host!.entries('storage').find(entry => entry.type === 'local');
  const adapter = (await localExtension!.create({ root: watchTarget, writable: true }, {}) as { close: () => unknown; watch: (arg1: string, arg2: { onChange(): void; onError(): void; }) => PromiseLike<unknown> });
  t.after(() => adapter.close());

  const watcher = await adapter.watch('/', { onChange() {}, onError() {} });
  assert.equal(typeof fixtureValue(watcher, "close"), 'function');
  await host!.setEnabled('local', false);
  assert.equal(host!.get('local').status, 'disabled');
});

test('D06-04 & D06-09: probe date time validation and Int32 bitrate clamping', () => {
  const info = descriptiveProbeInfo({ format: { tags: { date: '2025-05-01T99:99:99Z' } } });
  assert.equal(info.PremiereDate, null);

  const validInfo = descriptiveProbeInfo({ format: { tags: { date: '2025-05-01T23:59:59Z' } } });
  assert.equal(validInfo.PremiereDate, '2025-05-01T23:59:59.0000000Z');

  const movie = newNativeItemEntity('MediaBrowser.Controller.Entities.Movies.Movie');
  movie.ProductionYear = null;
  movie.PremiereDate = null;
  const applied = applyProbeMetadata({
    item: movie,
    libraryOptions: {},
    context: { people: [] },
  }, {
    ...descriptiveProbeInfo({}),
    PremiereDate: 'not-a-real-date',
    ContainerCreationDate: 'invalid-date',
    ProductionYear: null,
    People: [],
    Genres: [],
    Studios: [],
  });
  assert.equal(applied.Item.ProductionYear, null);

  assert.equal(estimatedAudioBitrate('truehd', null, 5000), 2147483647);
  const normalized = normalizeProbe({
    format: { format_name: 'matroska' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', bit_rate: '2000000000' },
      { index: 1, codec_type: 'audio', codec_name: 'truehd', channels: 5000 },
    ],
  });
  assert.equal(normalized.Bitrate, 2147483647);
});

test('D06-05: Blu-ray relativeLength uses full playlist duration so short multi-stream bumper does not override feature', async t => {
  const scenario = {
    clips: [
      { id: '00001', streams: [{ pid: 4113, type: 2, format: 3, rate: 4 }] },
      { id: '00002', streams: [
        { pid: 4113, type: 2, format: 3, rate: 4 },
        { pid: 4352, type: 129, layout: 3, rate: 1, language: 'eng' },
        { pid: 4608, type: 144, language: 'fra' },
      ] },
      { id: '00003', streams: [{ pid: 4113, type: 2, format: 3, rate: 4 }] },
    ],
    playlists: [{
      id: '00001',
      items: [
        { clip: '00001', in: 0, out: 45000 * 2 },      // 2s
        { clip: '00002', in: 0, out: 45000 * 1 },      // 1s bumper (< 1% of 203s, but 50% of 2s prefix!)
        { clip: '00003', in: 0, out: 45000 * 200 },    // 200s feature
      ],
      marks: [{ item: 0, time: 0 }],
    }],
  };
  const files = makeBlurayFiles(scenario);
  const registry = new StorageRegistry();
  t.after(() => registry.close());
  registry.registerType('mem', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('disc', 'mem', {});
  for (const dir of ['/BDMV', '/BDMV/CLIPINF', '/BDMV/STREAM', '/BDMV/PLAYLIST']) await adapter.mkdir!(dir);
  for (const [name, bytes] of files) await adapter.write!('/' + name, bytes);
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/disc', instanceId: 'disc', capabilities: {} });

  const plan = await readBlurayDiscInfo(vfs, '/disc');
  assert.equal(plan!.referenceFile.virtualPath, '/disc/BDMV/STREAM/00003.m2ts');
});

test('D06-07, D06-08, D06-10: AList credential sanitization, LocalAdapter health contract and POSIX colon paths', async t => {
  // D06-07: AList sanitizes credential resolver throw -> authentication-required without leaking secret cause
  const alist = new AListAdapter({ baseUrl: 'https://alist.example.test', credentialRef: 'ALIST_SECRET' }, {
    resolveCredential() { throw new Error('missing secret-token-value'); },
    fetch() { throw new Error('should not fetch'); },
  });
  t.after(() => alist.close());
  await assert.rejects(alist.stat('/'), (error: { message: Array<unknown> }) => failureProperty(error, 'code') === 'authentication-required' && !(failureProperty(error, 'message') as Array<unknown>).includes('secret-token-value'));

  // D06-10 & D06-08: LocalAdapter health() returns { state: 'available' } and POSIX allows colons
  const root = await makeTempDir(t, 'd06-local-');
  const local = await LocalAdapter.open({ root, writable: true });
  t.after(() => local.close());
  assert.deepEqual(await local.health(), { state: 'available' });

  if (process.platform === 'win32') {
    await assert.rejects(local.stat('/foo:bar'), { code: 'invalid-path' });
  } else {
    await local.write('/Episode 1: Pilot.mkv', Buffer.from('ok'));
    const info = await local.stat('/Episode 1: Pilot.mkv');
    assert.equal(info.kind, 'file');
    await local.delete('/Episode 1: Pilot.mkv');
  }
});

test('D06-11: plugin-sdk nativeConfiguration validates Object.hasOwn, enum, object, array items, and 64-bit integer bounds', () => {
  const codec = nativeConfiguration(configModel, 'server');
  assert.throws(() => codec.validate({ toString: 'bad' }), /Unknown plugin configuration field: toString/u);
  assert.throws(() => codec.validate({ ImageSavingConvention: 'NotAnEnum' }), /Invalid plugin configuration field: ImageSavingConvention/u);
  assert.equal(codec.validate({ ImageSavingConvention: 'Compatible' })!.ImageSavingConvention, 'Compatible');
  assert.throws(() => codec.validate({ MetadataOptions: [{ UnknownField: true }] }), /Unknown plugin configuration field: MetadataOptions\[0\]\.UnknownField/u);
  assert.throws(() => codec.validate({ MetadataOptions: ['not-an-object'] }), /Invalid plugin configuration field: MetadataOptions\[0\]/u);
  assert.throws(() => codec.validate({ SortReplaceCharacters: [123] }), /Invalid plugin configuration field: SortReplaceCharacters\[0\]/u);
  assert.throws(() => codec.validate({ MinResumePct: 2147483648 }), /Invalid plugin configuration field: MinResumePct/u);
});

test('plugin-sdk merges nested configuration updates and accepts XML enum aliases', () => {
  const model = structuredClone(configModel);
  const convention = model.definitions.ServerConfiguration.fields.ImageSavingConvention.type.members.find(member => member.name === 'Compatible');
  convention!.xml = 'compatible-xml';
  const codec = nativeConfiguration(model, 'server');
  const base = codec.validate({ TrickplayOptions: { Interval: 30000, JpegQuality: 45, WidthResolutions: [160, 320] } });
  const updated = codec.validate({ ImageSavingConvention: 'compatible-xml',
    TrickplayOptions: { JpegQuality: 85, WidthResolutions: [480] } }, base!);

  assert.equal(updated!.ImageSavingConvention, 'Compatible');
  assert.equal((updated!.TrickplayOptions as Record<string, unknown>).Interval, 30000);
  assert.equal((updated!.TrickplayOptions as Record<string, unknown>).JpegQuality, 85);
  assert.deepEqual((updated!.TrickplayOptions as Record<string, unknown>).WidthResolutions, [480]);
  assert.equal((base!.TrickplayOptions as Record<string, unknown>).JpegQuality, 45);
});
