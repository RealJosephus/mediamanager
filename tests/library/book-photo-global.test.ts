import { fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { matrix, assetUrls, digest, slash, currentBookPhoto, allTables, fileEvidence, recordCandidate, createBookPhotoCostObserver, storedComicZip } from './book-photo-global-current-fixture.ts';
import { executionObservation, observeExecutionPhase } from '../../tools/validation/execution-diagnostics.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const candidateFixture = 'tests/library/book-photo-global.test.ts';
const costs = createBookPhotoCostObserver(candidateFixture);
after(() => costs.close());
const diagnosticsEnabled = () => path.isAbsolute(process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT ?? '');
const observe = <Result>(phase: string, operation: () => Result) => costs.observe(phase, () => diagnosticsEnabled()
  ? observeExecutionPhase('book-photo.candidate.' + phase, operation, { fixture: candidateFixture, ownerFixture: candidateFixture }) : operation());

type BookPhotoRuntime = Awaited<ReturnType<typeof createTestRuntime>>;

function observeRuntimeMethods(runtime: Pick<BookPhotoRuntime, 'libraryScanHost' | 'metadataScanner' | 'metadata' | 'images'>) {
  if (!diagnosticsEnabled()) return;
  // These async operations/delegates retain their receiver and arguments.
  // Calls through earlier captured closures can bypass these properties;
  // nested/concurrent observations overlap and never establish zero work.
  for (const [owner, method, phase] of [
    [runtime.libraryScanHost, 'validateChildren', 'pipeline.validate-children'],
    [runtime.libraryScanHost, 'refreshMetadata', 'pipeline.refresh-metadata'],
    [runtime.metadataScanner, 'refreshLiveItem', 'pipeline.refresh-live-item'],
    [runtime.metadata, 'refresh', 'pipeline.metadata-refresh'],
    [runtime.metadata?.images, 'validate', 'pipeline.images.validate'],
    [runtime.metadata?.images, 'merge', 'pipeline.images.merge'],
    [runtime.metadata?.images, 'importLocalResult', 'pipeline.images.import-local'],
    [runtime.metadata?.images, 'refreshProviders', 'pipeline.images.refresh-providers'],
    [runtime.images, 'load', 'pipeline.image-load'],
  ] as const) try {
    if (!owner) continue;
    const original: unknown = Reflect.get(owner, method);
    if (typeof original === 'function') Reflect.set(owner, method, function (this: unknown, ...args: unknown[]) {
      if (!diagnosticsEnabled()) return Reflect.apply(original, this, args);
      return costs.observe(phase, () => {
        let observation: ReturnType<typeof executionObservation>;
        try {
          observation = executionObservation('book-photo.candidate.' + phase, { fixture: candidateFixture, ownerFixture: candidateFixture });
          void observation.record('started').catch(() => {});
        } catch { return Reflect.apply(original, this, args); }
        let result;
        try { result = Reflect.apply(original, this, args); }
        catch (error) {
          void observation.record('failed', { resultKind: 'threw' }).catch(() => {}); throw error;
        }
        // Preserve synchronous admission and forward the original value/rejection.
        void Promise.resolve(result).then(
          () => observation.record('completed', { resultKind: 'returned' }),
          () => observation.record('failed', { resultKind: 'threw' }),
        ).catch(() => {});
        return result;
      });
    });
  } catch { /* Optional observation cannot replace setup or scan behavior. */ }
}

test('Book/Photo current designated Native independently executes both complete fourteen-case sixty-one-step matrices', async () => {
  const { cases, report } = await currentBookPhoto();
  assert.equal(cases.length, 14);
  assert.equal(cases.reduce((count: number, value: { steps: string | unknown[]; }) => count + value.steps.length, 0), 61);
  assert.equal(report.nativeExecutionRecorded, true);
  assert.equal(report.independentRepeatMatched, true);
});

async function applyChanges(changes: Array<{ kind: string; path: string; asset: string; text: string; } | { kind: string; path: string; text: string; asset?: undefined; }> | Array<{ kind: string; path: string; }>, { media, metadata }: { media: string; metadata: string }) {
  const target = (relative: string) => { assert.ok(!path.isAbsolute(relative)); const resolved = path.resolve(media, relative);
    assert.ok(resolved.startsWith(media + path.sep)); return resolved; };
  const mutations: Array<{ kind: string; path: string; destination: string | null; startedAt: string; endedAt: string; exists: boolean; modified: null | string; sidecarModified: null | string; photoReplacementTiming: null | { previousModified: string; waitStartedAt: string; notBefore: string; } & { waitEndedAt?: string; }; sha256: null | string }> = [];
  for (const change of changes) {
    const startedAt = new Date().toISOString();
    const filename = target(change.path), sidecar = /\.(xml|opf)$/iu.test(change.path);
    let photoReplacementTiming: { previousModified: string; waitStartedAt: string; notBefore: string; } & { waitEndedAt?: string; } | null = null;
    if (change.kind === 'copy' && /\.(jpg|jpeg|png|tiff|cr2|webp|avif)$/iu.test(change.path)) {
      const previous = await stat(filename).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (previous?.isFile()) {
        const notBefore = previous.mtimeMs + 1100, deadline = performance.now() + 10_000;
        photoReplacementTiming = { previousModified: previous.mtime.toISOString(), waitStartedAt: new Date().toISOString(),
          notBefore: new Date(notBefore).toISOString() } as { previousModified: string; waitStartedAt: string; notBefore: string } & { waitEndedAt?: string };
        while (Date.now() < notBefore) {
          assert.ok(performance.now() < deadline, 'Real photo replacement time must become observable.');
          await delay(Math.min(100, Math.max(1, notBefore - Date.now())));
        }
        photoReplacementTiming.waitEndedAt = new Date().toISOString();
      }
    }
    if (change.kind === 'mkdir') await mkdir(filename, { recursive: true });
    else if (change.kind === 'remove-directory') await rm(filename, { recursive: true });
    else if (change.kind === 'remove-file') {
      await rm(filename); if (sidecar) await rm(path.join(metadata, change.path));
    } else if (change.kind === 'move-file') await rename(filename, target((fixtureValue(change, "destination") as string)));
    else {
      await mkdir(path.dirname(filename), { recursive: true });
      const asset = observationVariants(change).asset && matrix.assets.find(value => value.id === observationVariants(change).asset);
      const bytes = asset ? await readFile(assetUrls.get(observationVariants(change).asset!)!) : null;
      if (asset) { assert.equal(bytes!.length, asset.bytes); assert.equal(digest(bytes!), asset.sha256); }
      if (change.kind === 'copy') await writeFile(filename, bytes!);
      else if (change.kind === 'comic') await writeFile(filename, storedComicZip([
        ['ComicInfo.xml', Buffer.from(fixtureString(change, 'text'))], ['cover.png', requireFixture(bytes, 'comic cover bytes')]]));
      else if (change.kind === 'text') {
        if (sidecar) {
          const actual = path.join(metadata, change.path); await mkdir(path.dirname(actual), { recursive: true });
          await writeFile(actual, observationVariants(change).text!);
          await writeFile(filename, '<media-decoy>Wrong sidecar storage</media-decoy>');
        } else await writeFile(filename, observationVariants(change).text!);
      } else assert.fail('Undeclared mutation ' + change.kind);
    }
    const observed = change.kind === 'move-file' ? target((fixtureValue(change, "destination") as string)) : filename;
    const details = await stat(observed).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (photoReplacementTiming) assert.ok(details!.mtimeMs - Date.parse(photoReplacementTiming.previousModified) > 1000,
      'The actual photo overwrite must cross the public one-second change window.');
    const sidecarInfo = sidecar && details?.isFile() ? await stat(path.join(metadata, change.path)) : null;
    mutations.push({ kind: change.kind, path: change.path, destination: (fixtureValue(change, "destination") as string | null | undefined) ?? null, startedAt,
      endedAt: new Date().toISOString(), exists: details !== null, modified: details?.mtime.toISOString() ?? null,
      sidecarModified: sidecarInfo?.mtime.toISOString() ?? null, photoReplacementTiming,
      sha256: details?.isFile() ? digest(await readFile(observed)) : null });
  }
  return mutations;
}

async function snapshot(runtime: Pick<BookPhotoRuntime, 'images'>, database: PostgresDatabase, { identity, program, allowMissingImages = false }: { identity: string; program: string; allowMissingImages?: boolean }) {
  const tables = await allTables(database);
  const rows = tables.BaseItems, ancestors = tables.AncestorIds, images = tables.BaseItemImageInfos;
  const expand = (value: string) => typeof value === 'string' ? value.replace(/%MetadataPath%/giu, path.join(program, 'metadata'))
    .replace(/%AppDataPath%/giu, path.join(program, 'data')) : value;
  const normalize = (value: string | null | undefined) => typeof value !== 'string' ? null : slash(expand(value))
    .replace(slash(identity), '$MEDIA').replace(slash(program), '$PROGRAM');
  const ids = new Map(rows.map(row => [row.Id.toLowerCase(), normalize(row.Path) ?? '$NONPATH:' + row.Type + ':' + row.Name] as const));
  const projected: Array<{ path: null | string; type: unknown; name: unknown; isFolder: unknown; mediaType: unknown; parent: unknown; seriesName: unknown; index: unknown; overview: unknown; genres: unknown; width: unknown; height: unknown; images: unknown; ancestors: unknown }> = [];
  for (const row of rows.filter(value => value.Path != null && slash(value.Path).startsWith(slash(identity) + '/'))) {
    const itemImages: Array<{ kind: unknown; extension: string; location: string; width: unknown; height: unknown; blurHash: string; sha256: null | string; base64: unknown }> = [];
    const loaded = images.some(value => value.ItemId === row.Id) ? await runtime.images.load(row.Id) : null;
    for (const image of images.filter(value => value.ItemId === row.Id)) {
      const filename = expand(image.Path);
      const bytes = await requireFixture(loaded, 'persisted image context').imageAssets.read(filename).catch((error: unknown) => {
        const code = failureProperty(error, 'code');
        if (allowMissingImages && (code === 'not-found' || code === 'ENOENT')) return null;
        throw error;
      });
      itemImages.push({ kind: image.ImageType, extension: path.extname(filename),
        location: slash(filename).startsWith(slash(identity) + '/') ? 'local' : 'internal',
        width: image.Width, height: image.Height, blurHash: Buffer.from(image.Blurhash ?? '').toString('utf8'),
        sha256: bytes === null ? null : digest(bytes), base64: bytes?.toString('base64') ?? null });
    }
    projected.push({ path: normalize(row.Path), type: row.Type, name: row.Name, isFolder: row.IsFolder,
      mediaType: row.MediaType, parent: row.ParentId == null ? null : ids.get(row.ParentId.toLowerCase()) ?? null,
      seriesName: row.SeriesName, index: row.IndexNumber, overview: row.Overview, genres: row.Genres ?? '',
      width: row.Width ?? 0, height: row.Height ?? 0, images: itemImages,
      ancestors: ancestors.filter(value => value.ItemId === row.Id).map(value => ids.get(value.ParentItemId.toLowerCase()) ?? null).sort() });
  }
  return { tables, items: projected.sort((a, b) => a.path!.localeCompare(b.path!)) };
}

for (const sample of matrix.cases) test('fresh actual Book/Photo global pipeline: ' + sample.name, async t => {
  const { cases, repeatCases } = await currentBookPhoto();
  const expected = requireFixture(cases.find(value => value.name === sample.name), sample.name);
  const repeated = requireFixture(repeatCases.find(value => value.name === sample.name), sample.name + ' repeat');
  const directory = await observe('setup.directory', () => mkdtemp(path.join(os.tmpdir(), 'book-photo-global-')));
  let database: PostgresDatabase | undefined, runtime: BookPhotoRuntime | undefined;
  const queryObservers = [] as Array<() => void>;
  const cleanup = { runtimeClosed: false, postgresDropped: false, directoryRemoved: false };
  t.after(async () => {
    try {
      const failures: Array<{ name: unknown; message: unknown }> = [];
      try { if (runtime) await observe('close.runtime', () => runtime!.close()); cleanup.runtimeClosed = true; } catch (error) { failures.push((error as { name: unknown; message: unknown; })); }
      try { if (database) await observe('close.database', () => dropPostgresTestDatabase(database)); cleanup.postgresDropped = true; } catch (error) { failures.push((error as { name: unknown; message: unknown; })); }
      try {
        assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(directory).startsWith('book-photo-global-'));
        await observe('close.directory', () => rm(directory, { recursive: true })); cleanup.directoryRemoved = true;
      } catch (error) { failures.push((error as { name: unknown; message: unknown; })); }
      await observe('close.record', () => recordCandidate(sample.name + '-cleanup', { cleanup,
        errors: failures.map(error => ({ name: error.name, message: error.message })) }));
      if (failures.length) throw new AggregateError(failures, 'Current Book/Photo cleanup failed.');
    } finally { for (const restore of queryObservers) restore(); }
  });
  const candidateDatabase = database = await observe('setup.database', () => createPostgresTestDatabase(null, 'book_photo_scan'));
  queryObservers.push(costs.observePool(candidateDatabase, 'main'));
  const program = path.join(directory, 'program'), media = path.join(directory, 'original'), metadata = path.join(directory, 'sidecars');
  await observe('setup.directories', async () => {
    await mkdir(path.join(media, 'Subjects'), { recursive: true });
    await mkdir(path.join(metadata, 'Subjects'), { recursive: true });
    await mkdir(path.join(directory, 'ancestors'));
  });
  const errors: Array<{ name: unknown; code: unknown; message: unknown }> = [] as { name: unknown; code: unknown; message: unknown; }[];
  const candidateRuntime = runtime = await observe('setup.runtime', () => createTestRuntime({ database: candidateDatabase, programDataPath: program, configurationDirectoryPath: path.join(directory, 'config'),
    storageConfiguration: path.join(directory, 'storage.json'), serverId: 'book-photo-global',
    configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US', LibraryScanFanoutConcurrency: 1 },
    onError: error => errors.push({ name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') }) }));
  queryObservers.push(costs.observePool((fixtureValue(runtime, "linkedChildren") as { relationDatabase: { pool?: unknown; } }).relationDatabase, 'relation'));
  observeRuntimeMethods(candidateRuntime);
  const storage = requireFixture(candidateRuntime.storage, 'recorded storage'), definition = storage.configuration(), identity = 'Z:\\FreshCompound';
  const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true };
  definition.instances.push({ id: 'fresh-original', type: 'local', config: { root: media, writable: true } },
    { id: 'fresh-sidecar', type: 'local', config: { root: metadata, writable: true } },
    { id: 'fresh-ancestors', type: 'local', config: { root: path.join(directory, 'ancestors'), writable: true } });
  await observe('setup.storage', async () => {
    await (storage as { configure: (arg1: unknown) => PromiseLike<unknown> }).configure(definition);
    await (storage as { bindPath: (arg1: unknown) => PromiseLike<unknown> }).bindPath({ identityRoot: 'Z:\\', instanceId: 'fresh-ancestors', purpose: 'library', style: 'windows',
      caseSensitive: false, returnAccess: 'Explicit isolated ancestor search; no host-drive fallback.', capabilities });
    for (const [purpose, instanceId] of [['library', 'fresh-original'], ['metadata', 'fresh-sidecar']] satisfies [unknown, unknown][]) {
      await (storage as { bindPath: (arg1: unknown) => PromiseLike<unknown> }).bindPath({ identityRoot: identity, instanceId, purpose, style: 'windows', caseSensitive: false,
        returnAccess: 'Independent fresh compound ' + purpose + ' storage.', capabilities });
    }
  });
  assert.deepEqual((await candidateDatabase.rows('BaseItems')).filter(row => row.Path?.startsWith(identity)), []);
  await observe('setup.folder', () => (fixtureValue(runtime, "libraryConfiguration") as { addVirtualFolder: (arg1: string, arg2: string, arg3: unknown, arg4: boolean) => unknown }).addVirtualFolder('Subjects', sample.collectionType,
    { ...defaultLibraryOptions(), SaveLocalMetadata: sample.saveLocalMetadata, EnablePhotos: fixtureValue(sample, "enablePhotos"),
      PathInfos: [{ Path: identity + '\\Subjects' }] }, false));
  // Preserve the old contract: default plugins, Windows logical identity and
  // actual write times. The independent runtime fixture owns its other inputs.
  for (const [index, step] of sample.steps.entries()) {
    await t.test(step.name, async () => {
      const initialObservation = { case: sample.name, step: step.name, startedAt: new Date().toISOString(),
        succeeded: false, compared: false, errors };
      const observation: typeof initialObservation & {
        mutations?: Awaited<ReturnType<typeof observe>>;
        before?: Awaited<ReturnType<typeof observe>>;
        beforeFiles?: Awaited<ReturnType<typeof observe>>;
        scanStartedAt?: string;
        result?: Awaited<ReturnType<typeof observe>>;
        scanError?: { name: unknown; code: unknown; message: unknown; stack: unknown; };
        scanEndedAt?: string;
        after?: Awaited<ReturnType<typeof observe>>;
        afterFiles?: Awaited<ReturnType<typeof observe>>;
        failure?: { name: unknown; message: unknown; stack: unknown; };
        failedTables?: Awaited<ReturnType<typeof observe>>;
        failedFiles?: Awaited<ReturnType<typeof observe>>;
      } = initialObservation;
      try {
        observation.mutations = await observe('step.apply-changes', () => applyChanges(step.changes, { media, metadata }));
        observation.before = await observe('step.snapshot.before', () => snapshot(candidateRuntime, candidateDatabase, { identity, program, allowMissingImages: true }));
        observation.beforeFiles = await observe('step.files.before', () => fileEvidence(directory));
        observation.scanStartedAt = new Date().toISOString();
        try { observation.result = await observe('step.scan', () => (fixtureValue(runtime, "libraryScanner") as { runCompleteScan: () => unknown }).runCompleteScan()); observation.succeeded = true; }
        catch (error) { observation.scanError = { name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }; }
        observation.scanEndedAt = new Date().toISOString();
        observation.after = await observe('step.snapshot.after', () => snapshot(candidateRuntime, candidateDatabase, { identity, program }));
        observation.afterFiles = await observe('step.files.after', () => fileEvidence(directory));
        assert.equal(expected.steps[index].succeeded, true, 'Original complete scan succeeds, including malformed-provider cases.');
        assert.equal(observation.succeeded, expected.steps[index].succeeded);
        assert.deepEqual((observation.after as Record<string, unknown>).items, expected.steps[index].items);
        assert.equal(repeated.steps[index].succeeded, true);
        assert.deepEqual((observation.after as Record<string, unknown>).items, repeated.steps[index].items);
        observation.compared = true;
      } catch (error) {
        observation.failure = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
        // A failed image consumer or scan must still retain its SQL/file prefix.
        if (!observation.after) observation.failedTables = await observe('step.failed-tables', () => allTables(candidateDatabase));
        if (!observation.afterFiles) observation.failedFiles = await observe('step.failed-files', () => fileEvidence(directory));
        throw error;
      } finally { await observe('step.record', () => recordCandidate(sample.name + '-' + index, observation)); }
    });
  }
  assert.ok((await stat(media)).isDirectory());
});
