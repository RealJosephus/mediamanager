import { fixtureObject, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { MetadataImageProvider } from '../../src/metadata/remote-image-catalog.js';
import { testDouble } from '../helpers/test-double.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { StorageRequest } from '../../src/storage/contracts.js';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { parseOpfDocument, readOpfMetadata } from '../../plugins/book-metadata/opf-reader.js';
import { createBookOpfPlugin } from '../../plugins/book-metadata/book-opf-provider.js';
import { createBookEpubPlugin } from '../../plugins/book-metadata/book-epub-provider.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { dateTicks } from '../../src/library/records.js';
import { formatUtcTicks } from '../../src/syncplay/time.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';

import { manifest, fixtureRoot, captureCurrentNative, recordCandidate, hash } from './fixtures/book-opf-current/capture.mts';

const root = new URL('assets/main/', fixtureRoot), edgeRoot = new URL('assets/edges/', fixtureRoot);
const scalarRoot = new URL('assets/scalars/', fixtureRoot), resourceRoot = new URL('assets/resources/', fixtureRoot);
const input = manifest.groups.main.input, edgeInput = manifest.groups.edges.input;
const scalarInput = manifest.groups.scalars.input, resourceInput = manifest.groups.resources.input;
let native: { readerResults: Array<{ name: string ; result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult; error: unknown; }>; providerResults: Array<{ fileTimes: Array<{ path: unknown; ticks: unknown }>; name: string ;
  requestedModifiedTicks: unknown;
  selected: null | string;
  modifiedTicks: null | string;
  changed: boolean;
  error: unknown;
  result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult;
}>; epubResults: Array<{ name: string ;
  error: unknown;
  result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult;
  coverError: unknown;
  hasCover: unknown;
  coverSha: ReturnType<typeof hash>;
  coverFormat: unknown;
}>; archiveResults: Array<{ name: string ; queries: Array<{ key: string | null; error: unknown }>; entries: Array<{ FullName: string | null; Length: number; }>; }>; assetFiles: Array<{ path: string | URL }> }, edgeNative: { readerResults: Array<{ name: string ; error: unknown; result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult; }>; assetFiles: { length: unknown } }, scalarNative: { readerResults: Array<{ name: string ; error: unknown; result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult; }>; assetFiles: { length: unknown } }, resourceNative: { results: Array<{ name: string ; error: unknown; length: unknown; sha: unknown; }>; assetFiles: { length: unknown } }, nativeCapture: Awaited<ReturnType<typeof captureCurrentNative>>;
before(async () => {
  nativeCapture = await captureCurrentNative();
  ({ main: native, edges: edgeNative, scalars: scalarNative, resources: resourceNative } = nativeCapture.native.groups);
}, { timeout: 720000 });
const saved = '2026-10-01T01:02:03.0000000Z';
const identity = (filename: string) => 'Z:\\Books\\' + filename.replaceAll('/', '\\');
const book = (filename: string) => Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Book'), { Path: identity(filename), DateLastSaved: saved });
const errorDetails = (error: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => ({ name: error.name, message: error.message, code: error.code, status: error.status, stack: error.stack });
const fields = ['Name', 'ForcedSortName', 'Overview', 'Studios', 'ProviderIds', 'Genres', 'IndexNumber', 'SeriesName', 'ProductionYear'];
function wireStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (Array.isArray(value)) return value.map(wireStrings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, wireStrings(part)] as const));
  }
  return value;
}

function projection(result: { HasMetadata: boolean; Item?: object | null; People?: readonly object[] | null; ResultLanguage?: string | null } | null,
  actual = false) {
  if (!result) return null;
  const item = actual ? result.Item : fixtureValue(result, 'item');
  const premiere = item ? fixtureValue(item, 'PremiereDate') : undefined;
  const people = (actual ? result.People : fixtureValue(result, 'people')) as readonly object[] | null | undefined;
  return wireStrings({ HasMetadata: result.HasMetadata, ResultLanguage: result.ResultLanguage ?? null,
    item: item ? Object.fromEntries(fields.map(field => [field, fixtureValue(item, field) ?? null] as const)) : null,
    premiereTicks: item ? actual ? premiere ? dateTicks(premiere).toString() : null : fixtureValue(item, 'premiereTicks') : null,
    rating: item ? actual ? fixtureValue(item, 'CommunityRating') ?? null : fixtureValue(item, 'communityRatingDouble') : null,
    people: people?.map(person => {
      const row = fixtureObject(person);
      return { Name: row.Name, type: actual ? row.Type : row.type, Role: row.Role ?? null, ProviderIds: row.ProviderIds ?? {} };
    }) ?? null });
}

test('OPF EPUB binds two current native executions, designated sources, assemblies and every input byte', () => {
  assert.equal(nativeCapture.report.independentNativeCapturesAgree, true);
  assert.equal(nativeCapture.report.captures.length, 2);
  assert.equal(nativeCapture.report.sourceBindings.length, manifest.sourcePaths.length);
  assert.deepEqual([native.readerResults.length, native.providerResults.length, native.epubResults.length, native.archiveResults.length], [68, 13, 39, 5]);
  assert.equal(nativeCapture.native.timeZoneControl.offsetMinutes, 480);
});

test('OPF raw XML fields, encoding, typed values, partial failures and cancellation match the actual reader', async t => {
  for (const sample of input.readers) await t.test(sample.name, async () => {
    let result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | null = null, error = null; const logs: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }[];
    try { result = readOpfMetadata(parseOpfDocument(await readFile(new URL(sample.file, root))), {
      signal: sample.cancelled ? AbortSignal.abort() : undefined, logger: { error: (cause: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => logs.push(errorDetails(cause)) } }); }
    catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const expected = native.readerResults.find((entry) => entry.name === sample.name);
    await recordCandidate('main', 'readers', { name: sample.name, result: projection(result!, true), error, logs });
    assert.deepEqual(projection(result!, true), projection(expected!.result));
    assert.equal(Boolean(error), Boolean(expected!.error));
  });
});

test('additional OPF XML observations bind both current native executions and original input bytes', () => {
  assert.equal(edgeNative.readerResults.length, 12);
  assert.equal(edgeNative.assetFiles.length, manifest.groups.edges.assets.length);
});

test('OPF XML entity markup, DTD attributes, namespaces and deeper documents match actual XmlDocument consumers', async t => {
  for (const sample of edgeInput.readers) await t.test(sample.name, async () => {
    let result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | null = null, error = null; const logs: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }[];
    try { result = readOpfMetadata(parseOpfDocument(await readFile(new URL(sample.file, edgeRoot))), {
      logger: { error: (cause: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => logs.push(errorDetails(cause)) } }); }
    catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const expected = edgeNative.readerResults.find((entry) => entry.name === sample.name);
    await recordCandidate('edges', 'readers', { name: sample.name, result: projection(result!, true), error, logs });
    assert.equal(Boolean(error), Boolean(expected!.error)); assert.deepEqual(projection(result!, true), projection(expected!.result));
  });
});

test('OPF scalar edge observations bind both current native executions and original input bytes', () => {
  assert.equal(scalarNative.readerResults.length, 2);
  assert.equal(scalarNative.assetFiles.length, manifest.groups.scalars.assets.length);
});

test('OPF initials whitespace and longer encoding declarations match actual native metadata', async t => {
  for (const sample of scalarInput.readers) await t.test(sample.name, async () => {
    const result = readOpfMetadata(parseOpfDocument(await readFile(new URL(sample.file, scalarRoot))));
    const expected = scalarNative.readerResults.find((entry) => entry.name === sample.name);
    await recordCandidate('scalars', 'readers', { name: sample.name, result: projection(result, true), error: null, logs: [] });
    assert.equal(expected!.error, null); assert.deepEqual(projection(result, true), projection(expected!.result));
  });
});

test('OPF resource observations bind both current native executions and exact decompressed input bytes', () => {
  assert.equal(resourceNative.results.length, 9);
  assert.equal(resourceNative.assetFiles.length, manifest.groups.resources.assets.length);
});

test('OPF entity expansion remains bounded while valid deeper and larger documents retain native metadata', async t => {
  for (const sample of resourceInput.cases) await t.test(sample.name, async () => {
    const bytes = gunzipSync(await readFile(new URL(sample.file + '.gz', resourceRoot)));
    let error = null, length: number | null = null, sha: string | null = null;
    try { const item = readOpfMetadata(parseOpfDocument(bytes)).Item; length = item.Name!.length; sha = hash(item.Name); }
    catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const expected = resourceNative.results.find((entry) => entry.name === sample.name);
    await recordCandidate('resources', 'readers', { name: sample.name, error, length, sha });
    assert.deepEqual({ failed: Boolean(error), length, sha }, { failed: Boolean(expected!.error), length: expected!.length, sha: expected!.sha });
  });
});

async function setup(t: import('node:test').TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'book-opf-epub-'));
  const registry = new StorageRegistry(); registry.registerType('memory', () => new MemoryStorageAdapter());
  let archives: InstanceType<typeof BookArchiveService>;
  t.after(async () => {
    try { await archives?.close(); }
    finally { try { await registry.close(); } finally { await rm(directory, { recursive: true, force: true }); } }
  });
  const media = await registry.createInstance('media', 'memory', {}), metadata = await registry.createInstance('metadata', 'memory', {});
  const vfs = new VirtualFileSystem(registry), mediaMap = new IdentityAccessMap(), metadataMap = new IdentityAccessMap();
  vfs.mount({ path: '/media', instanceId: 'media', capabilities: {} }); vfs.mount({ path: '/metadata', instanceId: 'metadata', capabilities: {} });
  for (const [mapping, accessRoot] of [[mediaMap, '/media'], [metadataMap, '/metadata']] satisfies [unknown, unknown][]) mapping.addPrefix({ identityRoot: 'Z:\\Books', accessRoot,
    style: 'windows', returnAccess: 'Independent isolated Book source and metadata instances.' });
  archives = new BookArchiveService({ vfs, identityMap: mediaMap, spoolPath: directory });
  const directories = new Set<string>(['/']);
  const observedTimes = new Map(native.providerResults.flatMap((sample) => sample.fileTimes.map((entry) => [entry.path, entry.ticks])));
  for (const entry of native.assetFiles) {
    const bytes = await readFile(new URL(entry.path, root));
    let parent = '';
    for (const segment of path.posix.dirname((entry.path as string)).split('/').filter(segment => segment !== '.')) {
      parent += '/' + segment;
      if (directories.has(parent)) continue;
      for (const adapter of [media, metadata]) await adapter.mkdir!(parent);
      directories.add(parent);
    }
    for (const adapter of [media, metadata]) {
      const ticks = observedTimes.get(entry.path);
      await adapter.write!('/' + entry.path, bytes, { modified: ticks ? formatUtcTicks(BigInt((ticks as string | number | bigint | boolean))) : saved });
    }
  }
  await media.mkdir!('/epub/directory.epub');
  const fileSystem = new StorageFileSystem({ vfs, identityMap: metadataMap });
  const context = (item: { Path: string }) => ({ async fileSystemMetadata() {
    try { return { ...await vfs.stat(mediaMap.resolve({ identityPath: item.Path, style: 'windows' })), exists: true }; }
    catch (error) {
      if (failureProperty(error, 'code') !== 'not-found') throw error;
      return { exists: false, kind: path.win32.extname(item.Path) ? 'directory' as const : 'file' as const };
    }
  } });
  return { directory, registry, media, metadata, vfs, mediaMap, metadataMap, fileSystem, archives, context };
}

test('OPF sidecar selection and exact timestamp changes match actual native filesystem observations', async t => {
  const fixture = await setup(t);
  for (const sample of input.opf) await t.test(sample.name, async () => {
    const item = book(sample.path), logs: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }[], context = fixture.context(item), statTrace: Array<{ filename: string; file: boolean; ticks: null | string }> = [] as Array<{ filename: string; file: boolean; ticks: string | null; }>;
    const fileSystem = { async stat(filename: string, options: StorageRequest & { bigint?: boolean; } & { bigint: true; }) {
      const info = await fixture.fileSystem.stat(filename, options);
      statTrace.push({ filename, file: info.isFile(), ticks: info.mtimeNs == null ? null : (621355968000000000n + info.mtimeNs / 100n).toString() });
      return info;
    }, async readFile(filename: string) {
      if (sample.locked) throw Object.assign(new Error('Controlled locked file read failure.'), { code: 'io' });
      return fixture.fileSystem.readFile(filename);
    } };
    const provider = createBookOpfPlugin({ fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof createBookOpfPlugin>[0]>["fileSystem"]>>(fileSystem), logger: { error: (cause: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => logs.push(errorDetails(cause)) } }).providers[0];
    const changed = await provider.hasChanged(item, testDouble<NonNullable<Parameters<typeof provider.hasChanged>[1]>>(context));
    let result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | { HasMetadata: boolean; Item: null; People: null; ResultLanguage: null; } | null = null, error = null;
    try { result = await provider.getMetadata(item, testDouble<NonNullable<Parameters<typeof provider.getMetadata>[1]>>({ ...context, signal: sample.cancelled ? AbortSignal.abort() : undefined })); }
    catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const expected = native.providerResults.find((entry) => entry.name === sample.name);
    const selected = statTrace.find(entry => entry.file);
    await recordCandidate('main', 'providers', { name: sample.name, result: projection(result, true), error, logs, changed, statTrace,
      selected: selected ? path.win32.basename(selected.filename) : null, modifiedTicks: selected?.ticks ?? null, requestedModifiedTicks: expected!.requestedModifiedTicks });
    assert.equal(selected ? path.win32.basename(selected.filename) : null, expected!.selected);
    assert.equal(selected?.ticks ?? null, expected!.modifiedTicks);
    assert.equal(changed, expected!.changed); assert.equal(Boolean(error), Boolean(expected!.error));
    assert.deepEqual(projection(result, true), projection(expected!.result));
  });
});

test('EPUB metadata and dynamic covers use the production archive reader over actual native ZIP assets', async t => {
  const fixture = await setup(t), [provider, cover] = createBookEpubPlugin({ openArchive: fixture.archives.openArchive }).providers;
  for (const sample of input.epubs) await t.test(sample.name, async () => {
    const item = book(sample.path), signal = sample.cancelled ? AbortSignal.abort() : undefined;
    let result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | { HasMetadata: boolean; Item: null; People: null; ResultLanguage: null; } | null = null, error = null, image: null | { bytes: Buffer<ArrayBufferLike>; mimeType: string; } = null, imageError: ReturnType<typeof errorDetails> | null = null;
    try { result = await provider.getMetadata(item, testDouble<NonNullable<Parameters<typeof provider.getMetadata>[1]>>({ ...fixture.context(item), signal })); } catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    try { image = await cover.getImage(item, testDouble<NonNullable<Parameters<typeof cover.getImage>[1]>>({ type: 'Primary', signal })); } catch (cause) { imageError = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    const expected = (native.epubResults.find((entry) => entry.name === sample.name) as (undefined | { name: string; error: unknown; result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult; coverError: unknown; hasCover: unknown; coverSha: ReturnType<typeof hash>; coverFormat: unknown; }) & { coverFormat: string });
    const spool = await readdir(fixture.directory);
    await recordCandidate('main', 'epubs', { name: sample.name, result: projection(result, true), error, coverError: imageError,
      hasCover: imageError ? null : Boolean(image), coverSha: image ? hash(image.bytes) : null, coverMime: image?.mimeType ?? null, spool });
    assert.equal(Boolean(error), Boolean(expected!.error)); assert.deepEqual(projection(result, true), projection(expected!.result));
    assert.equal(Boolean(imageError), Boolean(expected!.coverError)); assert.equal(imageError ? null : Boolean(image), expected!.hasCover);
    if (image) {
      assert.equal(hash(image.bytes), expected!.coverSha);
      assert.equal(image.mimeType, { Png: 'image/png', Jpg: 'image/jpeg', Gif: 'image/gif', Bmp: 'image/bmp' }[expected!.coverFormat]);
    }
    assert.deepEqual(await readdir(fixture.directory), [], 'each archive lease removes its operation-owned spool');
  });
});

test('raw ZIP names, Unicode extra fields and duplicate lookup follow actual native entry observations', async t => {
  const fixture = await setup(t);
  for (const sample of input.archives) await t.test(sample.name, async () => {
    const archive = await fixture.archives.openArchive(book(sample.file), { zipOnly: true });
    try {
      const expected = native.archiveResults.find((entry) => entry.name === sample.name), queries: Array<{ key: unknown; found: boolean; sha: null | string; error: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown;  found?: boolean; sha?: null | string; error?: null | { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }; } }> = [];
      for (const query of expected!.queries) {
        const entry = archive.findEntry(query.key); let sha: string | null = null, error = null;
        if (entry) try { sha = hash(await archive.read(entry)); } catch (cause) { error = errorDetails((cause as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
        queries.push({ key: query.key, found: Boolean(entry), sha, error });
      }
      const entries = archive.entries.map(entry => ({ FullName: entry.key, Length: Number(entry.size) }));
      await recordCandidate('main', 'archives', { name: sample.name, entries, queries });
      assert.deepEqual(entries, expected!.entries);
      const outcomes = (values: Array<{ error: unknown }>) => values.map((value) => ({ ...value, error: Boolean(value.error) }));
      assert.deepEqual(outcomes(queries), outcomes(expected!.queries));
    } finally { await archive.close(); }
  });
});

test('Book local provider declarations preserve configured order without forced metadata or fabricated monitors', () => {
  const registry = new MetadataRegistry<MetadataImageProvider>();
  const unused = (): never => { throw new Error('Provider discovery must not read media or metadata.'); };
  registry.register(createBookOpfPlugin({ fileSystem: { stat: unused, readFile: unused } }));
  registry.register(createBookEpubPlugin({ openArchive: unused }));
  const local = (registry.discover({ item: book('book.epub'), kind: 'local', libraryOptions: { LocalMetadataReaderOrder: ['EPUB Metadata', 'Open Packaging Format'] } }) as (import('../../src/metadata/registry.js').MetadataProvider[]) & Array<{ hasChanged: unknown }>);
  assert.deepEqual(local.map(provider => provider.name), ['EPUB Metadata', 'Open Packaging Format']);
  assert.equal(local[0].hasChanged, undefined); assert.equal(typeof local[1].hasChanged, 'function');
  assert.ok(local.every(provider => !provider.forced));
  const cover = registry.discover({ item: book('book.epub'), kind: 'image' })[0];
  assert.equal(cover.imageSource, 'dynamic'); assert.deepEqual(cover.imageTypes, ['Primary']);
});

test('embedded EPUB reads original media while OPF sidecars read the independent metadata backend', async t => {
  const fixture = await setup(t), name = 'standard-slashes';
  const filename = input.epubs.find(entry => entry.name === name)!.path;
  await fixture.metadata.write!('/' + filename, Buffer.from('Different metadata backend object.'));
  const item = book(filename), expected = native.epubResults.find((entry) => entry.name === name);
  assert.equal(expected!.result.HasMetadata, true); assert.equal(expected!.hasCover, true);
  const [provider, cover] = createBookEpubPlugin({ openArchive: fixture.archives.openArchive }).providers;
  assert.deepEqual(projection(await provider.getMetadata(item, fixture.context(item)), true), projection(expected!.result));
  assert.equal(hash(requireFixture((await cover.getImage(item, {})), "fixture value").bytes), expected!.coverSha);
  const sidecar = 'opf/specific-first/book.opf';
  await fixture.media.write!('/' + sidecar, Buffer.from('<wrong-media-sidecar/>'));
  const opf = createBookOpfPlugin({ fileSystem: fixture.fileSystem }).providers[0], other = book('opf/specific-first/book.epub');
  assert.equal((await opf.getMetadata(other, fixture.context(other))).Item!.Name, 'Specific');
});

test('controlled EPUB archive seams preserve cancellation, failure prefixes and closure', async t => {
  const rich = await readFile(new URL('reader/rich.opf', root));
  const container = Buffer.from('<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfile full-path="OPS/package.opf"/></container>');
  for (const mode of ['cancelled missing container', 'cancelled valid XML', 'cancelled invalid XML', 'ordinary read failure', 'cover cancelled before open'] as const) await t.test(mode, async () => {
    let opened = 0, closed = 0, reads = 0;
    const entries = (mode === 'cancelled missing container' ? [] : ['META-INF/container.xml', 'OPS/package.opf'])
      .map(key => testDouble<import('../../src/storage/archive-contracts.js').ArchiveEntry>({ key }));
    const signal = mode.startsWith('cancelled') || mode === 'cover cancelled before open' ? AbortSignal.abort() : undefined;
    const openArchive: import('../../plugins/book-metadata/book-epub-provider.js').BookArchiveLoader = async (_item, options) => {
      opened++; assert.equal(options?.signal, undefined); assert.equal(options?.zipOnly, true);
      return { entries, comment: Buffer.alloc(0), findEntry: name => entries.find(entry => entry.key === name) ?? null, async read(entry, options = {}) {
        reads++; assert.equal(options.signal, undefined);
        if (mode === 'ordinary read failure') throw new Error('Controlled archive read failure.');
        return entry === entries[0] ? container : mode === 'cancelled invalid XML' ? Buffer.from('<broken>') : rich;
      }, async close() { return ++closed; } };
    };
    const [provider, cover] = createBookEpubPlugin({ openArchive }).providers;
    const item = book('controlled.epub');
    if (mode === 'cover cancelled before open') {
      await assert.rejects(cover.getImage(item, { signal }), error => failureProperty(error, 'name') === 'AbortError'); assert.equal(opened, 0); return;
    }
    const work = provider.getMetadata(item, { signal, fileSystemMetadata: async () => ({ kind: 'file' }) });
    if (mode === 'cancelled missing container') assert.equal((await work).HasMetadata, false);
    else await assert.rejects(work, error => mode === 'cancelled valid XML' ? failureProperty(error, 'name') === 'AbortError'
      : mode === 'cancelled invalid XML' ? failureProperty(error, 'code') === 'invalid-book-xml' : failureProperty(error, 'message') === 'Controlled archive read failure.');
    assert.equal(opened, 1); assert.equal(closed, 1); assert.equal(reads, mode === 'cancelled missing container' ? 0 : mode === 'ordinary read failure' ? 1 : 2);
  });
});
