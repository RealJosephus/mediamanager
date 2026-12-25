import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createBookComicPlugin } from '../../plugins/book-metadata/book-comic-provider.js';
import { comicLanguage, parseComicInfoXml, readComicInfo } from '../../plugins/book-metadata/comic-info-reader.js';
import { readComicBookInfo } from '../../plugins/book-metadata/comic-book-info-reader.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { captureCurrentComic, input, recordCandidate } from './fixtures/book-comic-current/capture.mts';

let native: { assets: Array<{ scope: unknown; path: string }>; results: Array<{ name: string; provider: string; source?: { path: string };
  error: unknown;
  result: { HasMetadata: boolean; };
  changeError: unknown;
  changed: unknown;
}>; languages: Array<{ value: string }> };
before(async () => { ({ native } = await captureCurrentComic()); });
const stamp = '2026-10-01T00:00:00.0000000Z', sourceRoot = 'Z:\\IndependentComics';
const errorDetails = (error: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }) => ({ name: error.name, message: error.message, code: error.code, status: error.status, stack: error.stack });

function project(result: { HasMetadata: boolean;
  Item?: unknown;
  item?: unknown;
  People?: unknown;
  people?: unknown;
}) {
  if (!result?.HasMetadata) return { HasMetadata: false };
  const item = result.Item ?? result.item;
  return { HasMetadata: true,
    item: { Name: fixtureValue(item, "Name"), SeriesName: fixtureValue(item, "SeriesName"), IndexNumber: fixtureValue(item, "IndexNumber"), Overview: fixtureValue(item, "Overview"),
      ProductionYear: fixtureValue(item, "ProductionYear"), OriginalTitle: fixtureValue(item, "OriginalTitle"), premiereDate: fixtureValue(item, "PremiereDate") ?? fixtureValue(item, "premiereDate") ?? null,
      Genres: fixtureValue(item, "Genres"), Studios: fixtureValue(item, "Studios"), Tags: fixtureValue(item, "Tags") },
    people: ((result.People ?? result.people) as Array<Record<string, unknown>>)?.map((person) => ({ Name: person.Name, type: person.Type ?? person.type,
      Role: person.Role ?? null, SortOrder: person.SortOrder ?? null, ImageUrl: person.ImageUrl ?? null, ProviderIds: person.ProviderIds })) ?? null };
}

async function fixture(t: import('node:test').TestContext) {
  const storage = new StorageRegistry(); storage.registerType('memory', () => new MemoryStorageAdapter());
  for (const name of ['media', 'metadata']) await storage.createInstance(name, 'memory', {});
  const vfs = new VirtualFileSystem(storage);
  for (const name of ['media', 'metadata']) vfs.mount({ path: '/' + name, instanceId: name,
    capabilities: { create: true, replace: true, mkdir: true, delete: true } });
  const identityMap = new IdentityAccessMap(), metadataIdentityMap = new IdentityAccessMap();
  identityMap.addPrefix({ identityRoot: sourceRoot, accessRoot: '/media', style: 'windows', returnAccess: 'original comic archive only' });
  metadataIdentityMap.addPrefix({ identityRoot: sourceRoot, accessRoot: '/metadata', style: 'windows', returnAccess: 'independent comic metadata only' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap: metadataIdentityMap });
  const imageAssets = new MetadataImageAssets({ vfs, identityMap: metadataIdentityMap });
  const spoolPath = await mkdtemp(path.join(os.tmpdir(), 'mm-comic-archive-'));
  const archives = new BookArchiveService({ vfs, identityMap, spoolPath });
  t.after(async () => { await archives.close(); assert.deepEqual(await readdir(spoolPath), []); await storage.close(); await rm(spoolPath, { recursive: true }); });
  return { vfs, identityMap, fileSystem, archives, spoolPath,
    async setup(sample: typeof input['metadataCases'][number], observed: { source?: { path: string }; name?: string; provider?: string; error?: unknown; result?: { HasMetadata: boolean; }; changeError?: unknown; changed?: unknown }) {
      const base = sample.name, filename = 'book' + (sample.extension ?? '.cbz'), identity = path.win32.join(sourceRoot, base, filename);
      for (const mount of ['media', 'metadata']) await vfs.mkdir('/' + mount + '/' + base);
      if (sample.directory) for (const mount of ['media', 'metadata']) await vfs.mkdir('/' + mount + '/' + base + '/' + filename);
      assert.ok(observed.source, 'Provider case must bind the actual original media source.');
      const original = observed.source.path;
      const actualAssets = native.assets.filter((row) => row.scope === sample.name && row.path.includes('metadata-cases'));
      for (const row of actualAssets) {
        const relative = path.relative(path.dirname(original), row.path).replaceAll('\\', '/');
        await vfs.write((row.path === original ? '/media/' : '/metadata/') + base + '/' + relative, await readFile(row.path), { overwrite: false, modified: stamp });
      }
      const fileSystemMetadata = async () => {
        if (sample.lookupFailure) throw Object.assign(new Error('Injected original-media lookup failure.'), { code: 'io' });
        try { return { exists: true, ...await vfs.stat(identityMap.resolve({ identityPath: identity, style: 'windows' })) }; }
        catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; return { exists: false, kind: 'directory' as const, modified: '0001-01-01T00:00:00.0000000Z' }; }
      };
      const fs = sample.sidecarLookupFailure ? { ...fileSystem, stat() { throw Object.assign(new Error('Injected metadata lookup failure.'), { code: 'io' }); } } : fileSystem;
      const logs: string[] = [], logger = Object.fromEntries(['debug', 'warn', 'error'].map(level => [level, () => logs.push(level === 'warn' ? 'Warning' : level[0].toUpperCase() + level.slice(1))] as const));
      const [provider] = createBookComicPlugin(testDouble<NonNullable<Parameters<typeof createBookComicPlugin>[0]>>({ fileSystem: fs, openArchive: archives.openArchive, logger })).providers;
      const item = { Id: sample.name, Path: identity, Name: 'Stored', DateLastSaved: '2026-09-30T23:59:59.9999999Z' };
      return { provider, item, context: { fileSystemMetadata, imageAssets, signal: sample.cancelled ? AbortSignal.abort() : undefined }, logs };
    } };
}

test('Comic consumers execute the designated source build independently with exact current archive inputs', async () => {
  const { report } = await captureCurrentComic();
  assert.equal(report.independentNativeCapturesAgree, true);
  assert.ok(report.captures.every((row: { record: { passed: unknown } }) => row.record.passed));
  assert.ok(report.sourceBindings.length > 0);
  assert.equal(native.results.length, input.metadataCases.length * 4);
  const observations = native.languages.map((sample) => {
    let language: string | null = null, error = null;
    try { language = comicLanguage(sample.value); }
    catch (caught) { error = errorDetails((caught as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    return { value: sample.value, native: sample, candidate: { language, error } };
  });
  await recordCandidate('language-diagnostics', 'conversions', { observations });
});

test('ComicInfo and ComicBookInfo readers preserve actual native field, error, namespace and encoding contracts', async t => {
  for (const sample of input.metadataCases) for (const provider of ['comment', 'external', 'internal']) {
    if (sample.cancelled || sample.lookupFailure || sample.sidecarLookupFailure || sample.directory || sample.missing) continue;
    if (provider !== 'external' && sample.extension && sample.extension.toLowerCase() !== '.cbz') continue;
    if (provider === 'internal' && sample.internalKey && sample.internalKey !== 'ComicInfo.xml') continue;
    if (provider === 'comment' && !sample.comment?.trim()) continue;
    const xml = provider === 'external' ? sample.xml ?? sample.genericXml : sample.internalXml ?? sample.xml;
    if (provider !== 'comment' && xml == null && !sample.xmlBase64) continue;
    await t.test(sample.name + ':' + provider, async () => {
      const expected = native.results.find((row) => row.name === sample.name && row.provider === provider);
      let result = { HasMetadata: false } as { HasMetadata: boolean } & { ResultLanguage?: unknown }, error = null;
      try {
        if (provider === 'comment') { try { result = readComicBookInfo(sample.comment!); } catch { /* native provider catches all JSON/reader errors */ } }
        else {
          const bytes = sample.xmlBase64 ? Buffer.from(sample.xmlBase64, 'base64') : sample.encoding === 'utf16le'
            ? Buffer.concat([Buffer.from([255, 254]), Buffer.from((xml as string), 'utf16le')]) : Buffer.from(xml!, sample.encoding === 'latin1' ? 'latin1' : 'utf8');
          let document: ReturnType<typeof parseComicInfoXml> | undefined; try { document = parseComicInfoXml(bytes, { allowDtd: provider === 'internal', preserveWhitespace: provider !== 'internal' }); } catch { /* native XML load catches */ }
          if (document) result = readComicInfo(document);
        }
      } catch (caught) { error = errorDetails((caught as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
      await recordCandidate('readers', sample.name + '-' + provider, { error, result: project(result),
        languageDiagnostic: result?.ResultLanguage ?? null });
      assert.equal(Boolean(error), Boolean(expected!.error)); assert.deepEqual(project(result), project(expected!.result));
    });
  }
});

test('Comic provider reads real media ZIP and independent metadata VFS in native precedence, retaining failure and cancellation boundaries', async t => {
  const f = await fixture(t);
  for (const sample of input.metadataCases) await t.test(sample.name, async () => {
    const expected = native.results.find((row) => row.name === sample.name && row.provider === 'combined');
    assert.ok(expected);
    const row = await f.setup(sample, expected);
    let changed: boolean | null = null, changeError: ReturnType<typeof errorDetails> | null = null, error = null, result: import('../../plugins/book-metadata/opf-reader.js').BookMetadataResult | { HasMetadata: false; } | null = null;
    try { changed = await row.provider.hasChanged(row.item, row.context); } catch (caught) { changeError = errorDetails((caught as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    assert.equal(Boolean(changeError), Boolean(expected!.changeError)); assert.equal(changed, expected!.changed);
    row.logs.length = 0;
    try { result = await row.provider.getMetadata(row.item, row.context); } catch (caught) { error = errorDetails((caught as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; })); }
    await recordCandidate('providers', sample.name, { changed, changeError, error, result: project(result!),
      languageDiagnostic: observationVariants(result)?.ResultLanguage ?? null, logs: row.logs });
    assert.equal(Boolean(error), Boolean(expected!.error)); assert.deepEqual(project(result!), project(expected!.result));
    assert.deepEqual(await readdir(f.spoolPath), []);
    if (changed) { row.item.DateLastSaved = stamp; assert.equal(await row.provider.hasChanged(row.item, row.context), false); }
  });
});

test('Comic external XML opens its scoped metadata handle before cancellation and always closes it', async () => {
  const events: string[] = [], signal = AbortSignal.abort();
  const [provider] = createBookComicPlugin({ fileSystem: testDouble<NonNullable<NonNullable<Parameters<typeof createBookComicPlugin>[0]>["fileSystem"]>>({ async stat() { return { isFile: () => true, modified: stamp }; } }) }).providers;
  const result = await provider.getMetadata({ Path: 'Z:\\Comics\\book.cbr' }, { signal,
    fileSystemMetadata: async () => ({ exists: true, kind: 'file' as const }),
    imageAssets: { async openRead() { events.push('open'); return { stream: (async function* () { events.push('read'); yield Buffer.from('<ComicInfo/>'); })(), async close() { events.push('close'); } }; } } });
  assert.deepEqual(result, { HasMetadata: false }); assert.deepEqual(events, ['open', 'close']);
});
