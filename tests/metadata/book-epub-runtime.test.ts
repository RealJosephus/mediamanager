import { fixtureObject, fixtureRows } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryLike } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { createBookEpubPlugin, type BookArchiveLoader } from '../../plugins/book-metadata/book-epub-provider.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { dateTicks } from '../../src/library/records.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const inputFile = new URL('./fixtures/book-epub-runtime/input.json', import.meta.url);
const inputBytes = await readFile(inputFile), input: typeof import('./fixtures/book-epub-runtime/input.json') = JSON.parse(inputBytes.toString('utf8'));
assert.equal(input.timeZone, 'Asia/Taipei');
assert.equal(input.timeZoneOffsetMinutes, 480);
// This test file runs in its own Node test process. The parent strict runner's
// environment and the other files' clocks remain separate inputs.
process.env.TZ = input.timeZone;
const timeZoneControl = { requested: input.timeZone, effective: Intl.DateTimeFormat().resolvedOptions().timeZone,
  instant: input.timeZoneInstant, offsetMinutes: 0 - new Date(input.timeZoneInstant).getTimezoneOffset() };
assert.equal(timeZoneControl.offsetMinutes, input.timeZoneOffsetMinutes);
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const root = new URL('.', inputFile);
const identity = (filename: string) => 'Z:\\Books\\' + filename.replaceAll('/', '\\');
const book = (filename: string) => Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Book'), { Path: identity(filename) });
const errorDetails = (error: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => ({ name: error.name, message: error.message, code: error.code, status: error.status, stack: error.stack });
const outcome = ({ error, coverError, metadataLogs, imageLogs, ...value }: Record<string, unknown>) => ({ ...value,
  failed: error != null, coverFailed: coverError != null });
const fields = ['Name', 'ForcedSortName', 'Overview', 'Studios', 'ProviderIds', 'Genres', 'IndexNumber', 'SeriesName', 'ProductionYear'];
const wireStrings = (value: unknown): unknown => typeof value === 'string' ? value.toWellFormed()
  : Array.isArray(value) ? value.map(wireStrings)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, part]) => [key, wireStrings(part)] as const)) : value;
function projection(result: unknown, candidate = false) {
  if (!result) return null;
  const data = fixtureObject(result);
  const itemName = candidate ? 'Item' : 'item', peopleName = candidate ? 'People' : 'people';
  const item = data[itemName] == null ? null : fixtureObject(data, itemName);
  return wireStrings({ HasMetadata: data.HasMetadata, ResultLanguage: data.ResultLanguage ?? null,
    item: item ? Object.fromEntries(fields.map(field => [field, item[field] ?? null] as const)) : null,
    premiereTicks: item ? candidate ? item.PremiereDate ? dateTicks(item.PremiereDate).toString() : null : item.premiereTicks : null,
    rating: item ? candidate ? item.CommunityRating ?? null : item.communityRatingDouble : null,
    people: data[peopleName] == null ? null : fixtureRows(data, peopleName).map(person => ({
      Name: person.Name, type: candidate ? person.Type : person.type, Role: person.Role ?? null, ProviderIds: person.ProviderIds ?? {},
    })) });
}
const coverMimes: Readonly<Record<string, string | undefined>> = { Png: 'image/png', Jpg: 'image/jpeg', Gif: 'image/gif', Bmp: 'image/bmp' };
let nativeRun;
function actualNativeRun() {
  return nativeRun ??= (async () => {
    const output = path.join(validationOutputRoot(), 'book-epub-runtime-' + randomUUID());
    await mkdir(output);
    const recording = await recordOracle({ project: 'tests/metadata/fixtures/book-epub-runtime/Oracle.csproj',
      output: path.join(output, 'native'), args: [fileURLToPath(inputFile), '{output}/assets', '{output}/native.json'] });
    const native = JSON.parse(await readFile(path.join(output, 'native/native.json'), 'utf8'));
    assert.equal(recording.passed, true); assert.equal(native.actualExecution, true);
    assert.equal(native.inputSha256, digest(inputBytes));
    assert.equal(recording.timezone, input.timeZone);
    assert.equal(native.timeZoneControl.requested, input.timeZone);
    assert.equal(native.timeZoneControl.instant, timeZoneControl.instant);
    assert.equal(native.timeZoneControl.offsetMinutes, timeZoneControl.offsetMinutes);
    assert.equal(native.assemblies.find((value: { FullName: string }) => value.FullName.startsWith('jellyfin,')).sha256, recording.jellyfinDll!.sha256);
    assert.deepEqual(native.results.map((value: { name: unknown }) => value.name), input.epubs.map(value => value.name));
    await writeFile(path.join(output, 'candidate-timezone.json'), JSON.stringify(timeZoneControl, null, 2) + '\n', { flag: 'wx' });
    return { native, output };
  })();
}

async function setup(t: import('node:test').TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'book-epub-runtime-'));
  const registry = new StorageRegistry();
  registry.registerType('memory', () => new MemoryStorageAdapter());
  let archives: InstanceType<typeof BookArchiveService>;
  t.after(async () => {
    try { await archives?.close(); }
    finally { try { await registry.close(); } finally { await rm(directory, { recursive: true, force: true }); } }
  });
  const media = await registry.createInstance('media', 'memory', {}), metadata = await registry.createInstance('metadata', 'memory', {});
  const vfs = new VirtualFileSystem(registry), mediaMap = new IdentityAccessMap();
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: {} });
  vfs.mount({ path: '/metadata', instanceId: 'metadata', capabilities: {} });
  mediaMap.addPrefix({ identityRoot: 'Z:\\Books', accessRoot: '/media', style: 'windows', returnAccess: 'Independent original EPUB media.' });
  archives = new BookArchiveService({ vfs, identityMap: mediaMap, spoolPath: directory });
  await media.mkdir!('/epub'); await metadata.mkdir!('/epub');
  for (const entry of input.assets) {
    const bytes = await readFile(new URL('assets/' + entry.path, root));
    assert.equal(bytes.length, entry.length); assert.equal(digest(bytes), entry.sha256);
    await media.write!('/' + entry.path, bytes);
    await metadata.write!('/' + entry.path, Buffer.from('Independent metadata backend decoy.'));
  }
  await media.mkdir!('/epub/directory.epub');
  return { directory, archives, context: (item: { Path: undefined | null | string }) => ({ fileSystemMetadata: async () => ({
    ...await vfs.stat(mediaMap.resolve({ identityPath: item.Path, style: 'windows' })), exists: true }) }) };
}

test('EPUB executes all original provider cases against the current same-platform native build', async () => {
  const { native } = await actualNativeRun();
  assert.equal(native.results.length, 38); assert.equal(input.assets.length, 37);
  const positive = native.results.find((value: { name: string }) => value.name === 'standard-slashes');
  assert.equal(positive.result.HasMetadata, true); assert.equal(positive.hasCover, true);
});

test('EPUB metadata, cover bytes, errors and archive release match actual same-platform providers', async t => {
  const { native, output } = await actualNativeRun(), fixture = await setup(t);
  for (const sample of input.epubs) await t.test(sample.name, async () => {
    const item = book(sample.path), signal = sample.cancelled ? AbortSignal.abort() : undefined;
    const metadataLogs: unknown[] = [], imageLogs: unknown[] = []; let logs = metadataLogs;
    const [provider, cover] = createBookEpubPlugin({ openArchive: fixture.archives.openArchive,
      logger: { error: (cause: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => logs.push(errorDetails(cause)) } }).providers;
    let result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | { HasMetadata: boolean; Item: null; People: null; ResultLanguage: null; } | null = null, error = null, image: null | { bytes: Buffer<ArrayBufferLike>; mimeType: string; } = null, coverError: ReturnType<typeof errorDetails> | null = null;
    try { result = await provider.getMetadata(item, { ...fixture.context(item), signal }); } catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    logs = imageLogs;
    const coverRequest = { type: 'Primary', signal };
    try { image = await cover.getImage(item, coverRequest); } catch (cause) { coverError = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const observed = { name: sample.name, result: projection(result, true), error, coverError, hasCover: coverError ? null : Boolean(image),
      coverSha: image ? digest(image.bytes) : null, coverMime: image?.mimeType ?? null, metadataLogs, imageLogs };
    await writeFile(path.join(output, 'candidate-' + sample.name + '.json'), JSON.stringify(observed, null, 2) + '\n', { flag: 'wx' });
    const expected = native.results.find((entry: { name: string }) => entry.name === sample.name);
    assert.deepEqual(outcome(observed), outcome({ name: sample.name, result: projection(expected.result), error: expected.error,
      coverError: expected.coverError, hasCover: expected.hasCover, coverSha: expected.coverSha,
      coverMime: expected.coverFormat == null ? null : coverMimes[expected.coverFormat],
      metadataLogs: expected.metadataLogs, imageLogs: expected.imageLogs }));
    assert.deepEqual(await readdir(fixture.directory), [], 'every operation releases its owned archive spool');
  });
});

test('EPUB controlled cancellation and read failures retain the actual prefix and close archives', async t => {
  const container = Buffer.from('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfile full-path="OPS/package.opf"/></container>');
  const valid = Buffer.from('<package xmlns="http://www.idpf.org/2007/opf"><metadata/></package>');
  for (const mode of ['cancelled missing container', 'cancelled valid XML', 'cancelled invalid XML', 'ordinary read failure', 'cover cancelled before open']) await t.test(mode, async () => {
    let opened = 0, closed = 0, reads = 0;
    const entries = mode === 'cancelled missing container' ? [] : [
      { key: 'META-INF/container.xml', size: container.length, isDirectory: false },
      { key: 'OPS/package.opf', size: valid.length, isDirectory: false },
    ];
    const signal = mode.startsWith('cancelled') || mode === 'cover cancelled before open' ? AbortSignal.abort() : undefined;
    const openArchive: BookArchiveLoader = async (_item, options) => {
      opened++; assert.equal(options?.signal, undefined); assert.equal(options?.zipOnly, true);
      return { entries, comment: Buffer.alloc(0), findEntry: name => entries.find(entry => entry.key === name) ?? null,
        async read(entry, options = {}) {
        reads++; assert.equal(options.signal, undefined);
        if (mode === 'ordinary read failure') throw new Error('Controlled archive read failure.');
        return entry === entries[0] ? container : mode === 'cancelled invalid XML' ? Buffer.from('<broken>') : valid;
      }, async close() { closed++; return 0; } };
    };
    const [provider, cover] = createBookEpubPlugin({ openArchive }).providers, item = book('controlled.epub');
    if (mode === 'cover cancelled before open') {
      await assert.rejects(cover.getImage(item, { signal }), error => failureProperty(error, 'name') === 'AbortError'); assert.equal(opened, 0); return;
    }
    const work = provider.getMetadata(item, { signal, fileSystemMetadata: async () => ({ kind: 'file' }) });
    if (mode === 'cancelled missing container') assert.equal((await work).HasMetadata, false);
    else await assert.rejects(work, error => mode === 'cancelled valid XML' ? failureProperty(error, 'name') === 'AbortError'
      : mode === 'cancelled invalid XML' ? failureProperty(error, 'code') === 'invalid-book-xml' : failureProperty(error, 'message') === 'Controlled archive read failure.');
    assert.equal(opened, 1); assert.equal(closed, 1);
    assert.equal(reads, mode === 'cancelled missing container' ? 0 : mode === 'ordinary read failure' ? 1 : 2);
  });
});
