import { fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import { fixtureField } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { BinaryLike } from 'node:crypto';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm, rename, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createTestRuntime } from '../helpers/runtime.ts';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { executionObservation, observeExecutionPhase } from '../../tools/validation/execution-diagnostics.ts';
import { createBookPhotoCostObserver, storedComicZip } from './book-photo-global-current-fixture.ts';

const candidateFixture = 'tests/library/book-photo-global-runtime.test.ts';
const costs = createBookPhotoCostObserver(candidateFixture);
after(() => costs.close());
const diagnosticsEnabled = () => path.isAbsolute(process.env.MEDIAMANAGER_TEST_DIAGNOSTICS_ROOT ?? '');
const observe = <Result>(phase: string, operation: () => Result) => costs.observe(phase, () => diagnosticsEnabled()
  ? observeExecutionPhase('book-photo.candidate.' + phase, operation, { fixture: candidateFixture, ownerFixture: candidateFixture }) : operation());

function observeRuntimeMethods(runtime: ({ libraryScanHost: unknown; metadataScanner: unknown; metadata: unknown; images: unknown; }) & { metadata: { images?: unknown } }) {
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
  ] satisfies [unknown, unknown, unknown][]) try {
    const original = (owner as Record<string, unknown>)?.[method];
    if (typeof original === 'function') (owner as Record<string, unknown>)[method] = function (...args: unknown[]) {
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
    };
  } catch { /* Optional observation cannot replace setup or scan behavior. */ }
}

const inputFile = new URL('./fixtures/book-photo-global-runtime/input.json', import.meta.url);
const inputBytes = await readFile(inputFile), matrix: typeof import('./fixtures/book-photo-global-runtime/input.json') = JSON.parse(inputBytes.toString('utf8'));
const mutationStepMs = matrix.mediaMutationTimeStepSeconds * 1000;
assert.ok(Number.isSafeInteger(mutationStepMs) && mutationStepMs > 1000, 'Media mutation timestamps must cross the native one-second change threshold.');
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const slash = (value: string) => value?.replaceAll('\\', '/');
const json = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry, 2) + '\n';
const assetUrls = new Map(matrix.assets.map(asset => [asset.id, new URL(asset.filename, inputFile)] as const));
let nativeExecution;

function actualNativeRun() {
  return nativeExecution ??= (async () => {
    assert.ok(process.env.MEDIAMANAGER_JELLYFIN_DLL, 'Book/Photo comparison requires the same-run isolated native reference.');
    const output = path.join(validationOutputRoot(), 'book-photo-global-runtime-' + randomUUID());
    await mkdir(output);
    const recording = await recordOracle({ project: 'tests/library/fixtures/book-photo-global-runtime/Oracle.csproj',
      output: path.join(output, 'native'), args: [fileURLToPath(inputFile), '{output}/cases', '{output}/native.json'] });
    const native = parseLosslessJson(await readFile(path.join(output, 'native/native.json'), 'utf8')) as { actualExecution: boolean; inputSha256: string; assemblies: Array<{ FullName: string; }> };
    assert.equal(recording.passed, true); assert.equal(native!.actualExecution, true);
    assert.equal(native!.inputSha256, digest(inputBytes));
    assert.equal(fixtureValue(native!.assemblies.find((assembly) => assembly.FullName.startsWith('jellyfin,')), "sha256"), recording.jellyfinDll!.sha256);
    const cases = projectNative(native);
    assert.deepEqual(cases.map((sample) => sample.name), matrix.cases.map(sample => sample.name));
    return { native, cases, output };
  })();
}

function projectNative(record: ReturnType<typeof parseLosslessJson>) {
  return (fixtureValue(record, "results") as Array<Record<string, unknown>>).map((sample: Record<string, unknown>) => ({ name: sample.Name, steps: ((sample.observations as { slice: (arg1: number) => unknown }).slice(1) as Array<unknown>).map((observation) => {
    const root = slash((sample.root as string)), media = root + '/media', rows = (fixtureValue(fixtureValue(observation, "snapshot"), "sql") as { BaseItems: Array<{ Id: string; Path: string; Type: string; Name: string; } | { Path: string; }> }).BaseItems as Array<{ Id: string; Path: string; Type: string; Name: string; } | { Path: string; }>;
    const normalize = (value: string) => typeof value !== 'string' ? null : slash(value).replace(media, '$MEDIA').replace(root + '/program', '$PROGRAM');
    const ids = new Map(rows.map((row) => [requireFixture(observationVariants(row).Id, "Id").toLowerCase(), slash(row.Path) ?? '$NONPATH:' + observationVariants(row).Type + ':' + observationVariants(row).Name] as const));
    const items = rows.filter((row) => slash(row.Path)?.startsWith(media + '/')).map((row: { Id: string; Path: string; Type: string; Name: string; } | { Path: string; }) => {
      const cold = (fixtureValue(observation, "snapshot") as { cold: Array<{ Id: string; }> }).cold.find((value: { Id: string; }) => value.Id.toLowerCase() === (observationVariants(row) as { Id: string }).Id.toLowerCase());
      return { path: normalize((row as typeof row & { Path: string }).Path), type: fixtureValue(observationVariants(row), "Type"), name: fixtureValue(observationVariants(row), "Name"), isFolder: !!fixtureValue(row, "IsFolder"), mediaType: fixtureValue(row, "MediaType"),
        parent: normalize(ids.get(String(fixtureValue(row, "ParentId")).toLowerCase())!), seriesName: fixtureValue(row, "SeriesName"), index: fixtureValue(row, "IndexNumber"),
        overview: fixtureValue(row, "Overview"), genres: (fixtureValue(row, "Genres") as string | null | undefined) ?? '', width: (fixtureValue(row, "Width") as number | null | undefined) ?? 0, height: (fixtureValue(row, "Height") as number | null | undefined) ?? 0,
        images: ((fixtureField(cold, 'imagePaths') ?? []) as Array<{ Type: unknown; Path: string; Width: unknown; Height: unknown; BlurHash: unknown; sha256: unknown }>).map((image: { Type: unknown; Path: string; Width: unknown; Height: unknown; BlurHash: unknown; sha256: unknown }) => ({ kind: image.Type, extension: path.extname(image.Path),
          location: slash(image.Path).startsWith(media + '/') ? 'local' : 'internal', width: image.Width,
          height: image.Height, blurHash: image.BlurHash, sha256: image.sha256 })),
        ancestors: (fixtureValue(fixtureValue(observation, "snapshot"), "sql") as { AncestorIds: Array<{ ItemId: string; }> }).AncestorIds.filter((value: { ItemId: string; }) => value.ItemId.toLowerCase() === (observationVariants(row) as { Id: string }).Id.toLowerCase())
          .map((value) => normalize(ids.get(fixtureString(value, "ParentItemId").toLowerCase())!)).sort() };
    }).sort((a, b) => a.path!.localeCompare(b.path!));
    return { name: fixtureValue(observation, "phase"), error: fixtureValue(observation, "error"), scanException: (fixtureValue(observation, "scan") as { Exception: unknown })?.Exception ?? null,
      mediaMutationInputs: fixtureValue(observation, "mediaMutationInputs"), items };
  }) }));
}

test('Book/Photo executes all fourteen native cases with sixty-one actual global scans and released resources', async () => {
  const { native, cases } = await actualNativeRun();
  assert.equal(cases.length, 14);
  assert.equal(cases.reduce((count: number, value: { steps: string | unknown[]; }) => count + value.steps.length, 0), 61);
  for (const sample of native.results) {
    assert.deepEqual(sample.registrations.metadataSavers, []);
    for (const [index, observation] of sample.observations.slice(1).entries()) {
      const modified = Date.parse(sample.mediaTimeAnchor) - (sample.observations.length - 1 - index) * mutationStepMs;
      assert.equal(Date.parse(observation.mediaMutationTime), modified);
      assert.ok(modified < Date.parse(observation.startedAt), 'Media mtime must precede the actual scan and its saves.');
      for (const input of observation.mediaMutationInputs) assert.equal(Date.parse(input.lastWriteTimeUtc), modified, input.path);
    }
    const release = JSON.parse(await readFile(path.join(sample.root, 'release.json'), 'utf8'));
    assert.deepEqual(release, { completed: true, resources: ['scheduler', 'provider', 'plugins', 'services', 'image-processor', 'cache-and-tokens'] });
  }
});

async function applyChanges(changes: Array<{ kind: string; path: string; asset: string; text: string; } | { kind: string; path: string; text: string; asset?: undefined; }> | Array<{ kind: string; path: string; }>, { media, metadata, mediaModified }: { media: string; metadata: string; mediaModified: Date }) {
  const mediaMutationInputs: Array<{ path: string; lastWriteTimeUtc: string }> = [] as { path: string; lastWriteTimeUtc: string; }[];
  const target = (relative: string) => { assert.ok(!path.isAbsolute(relative)); const resolved = path.resolve(media, relative);
    assert.ok(resolved.startsWith(media + path.sep)); return resolved; };
  for (const change of changes) {
    const filename = target(change.path), sidecar = /\.(xml|opf)$/iu.test(change.path);
    if (change.kind === 'mkdir') { await mkdir(filename, { recursive: true }); continue; }
    if (change.kind === 'remove-directory') { await rm(filename, { recursive: true }); continue; }
    if (change.kind === 'remove-file') {
      await rm(filename); if (sidecar) await rm(path.join(metadata, change.path)); continue;
    }
    if (change.kind === 'move-file') { await rename(filename, target((fixtureValue(change, "destination") as string))); continue; }
    await mkdir(path.dirname(filename), { recursive: true });
    const asset = observationVariants(change).asset && matrix.assets.find(value => value.id === observationVariants(change).asset);
    const bytes = asset ? await readFile(assetUrls.get(observationVariants(change).asset!)!) : null;
    if (asset) assert.equal(digest(bytes!), asset.sha256);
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
    if (change.kind === 'copy' || change.kind === 'comic') {
      const before = await stat(filename);
      await utimes(filename, before.atime, mediaModified);
      const observed = (await stat(filename)).mtime;
      assert.equal(observed.getTime(), mediaModified.getTime(), 'Actual media mtime must match its declared scan step.');
      mediaMutationInputs.push({ path: change.path, lastWriteTimeUtc: observed.toISOString() });
    }
  }
  return mediaMutationInputs;
}

async function snapshot(runtime: { images: { load: (arg0: string) => unknown; }; }, database: { rows: (arg: string) => PromiseLike<Array<{ Id: string; Path: string; Type: unknown; Name: unknown; ItemId: unknown ;
  ImageType: unknown;
  Width: unknown;
  Height: unknown;
  Blurhash: unknown;
  IsFolder: unknown;
  MediaType: unknown;
  ParentId: string;
  SeriesName: unknown;
  IndexNumber: unknown;
  Overview: unknown;
  Genres: unknown;
  ParentItemId: string;
}>> | Array<{ Id: string; Path: string; Type: unknown; Name: unknown; ItemId: unknown }> }, { identity, program }: { identity: string; program: string }) {
  const rows = await database.rows('BaseItems'), ancestors = await database.rows('AncestorIds');
  const images = await database.rows('BaseItemImageInfos');
  const expand = (value: string) => typeof value === 'string' ? value.replace(/%MetadataPath%/giu, path.join(program, 'metadata'))
    .replace(/%AppDataPath%/giu, path.join(program, 'data')) : value;
  const normalize = (value: string) => typeof value !== 'string' ? null : slash(expand(value))
    .replace(slash(identity), '$MEDIA').replace(slash(program), '$PROGRAM');
  const ids = new Map(rows.map((row) => [row.Id.toLowerCase(), normalize(row.Path) ?? '$NONPATH:' + row.Type + ':' + row.Name] as const));
  const projected: Array<{ path: null | string; type: unknown; name: unknown; isFolder: unknown; mediaType: unknown; parent: null | string; seriesName: unknown; index: unknown; overview: unknown; genres: unknown; width: unknown; height: unknown; images: Array<{ kind: unknown; extension: string; location: string; width: unknown; height: unknown; blurHash: string; sha256: string; }>; ancestors: Array<null | string> }> = [];
  for (const row of rows.filter((value) => slash(value.Path)?.startsWith(slash(identity) + '/'))) {
    const itemImages: Array<{ kind: unknown; extension: string; location: string; width: unknown; height: unknown; blurHash: string; sha256: string }> = [];
    const loaded = images.some((value) => value.ItemId === row.Id) ? await runtime.images.load(row.Id) : null;
    for (const image of images.filter((value) => value.ItemId === row.Id)) {
      const filename = expand(image.Path), bytes = await (fixtureValue(loaded, "imageAssets") as { read: (arg1: string) => PromiseLike<unknown> }).read(filename);
      itemImages.push({ kind: fixtureValue(image, 'ImageType'), extension: path.extname(filename),
        location: slash(filename).startsWith(slash(identity) + '/') ? 'local' : 'internal',
        width: fixtureValue(image, 'Width'), height: fixtureValue(image, 'Height'), blurHash: Buffer.from((fixtureValue(image, "Blurhash") as string | null | undefined) ?? '').toString('utf8'), sha256: digest((bytes as Parameters<typeof digest>[0])) });
    }
    projected.push({ path: normalize(row.Path), type: row.Type, name: row.Name, isFolder: fixtureValue(row, "IsFolder"),
      mediaType: fixtureValue(row, "MediaType"), parent: ids.get((fixtureValue(row, "ParentId") as string)?.toLowerCase()) ?? null,
      seriesName: fixtureValue(row, "SeriesName"), index: fixtureValue(row, "IndexNumber"), overview: fixtureValue(row, "Overview"), genres: (fixtureValue(row, "Genres") as string | null | undefined) ?? '',
      width: (fixtureValue(row, "Width") as number | null | undefined) ?? 0, height: (fixtureValue(row, "Height") as number | null | undefined) ?? 0, images: itemImages,
      ancestors: ancestors.filter((value) => value.ItemId === row.Id).map((value) => ids.get((fixtureValue(value, "ParentItemId") as string).toLowerCase()) ?? null).sort() });
  }
  return projected.sort((a, b) => a.path!.localeCompare(b.path!));
}

for (const sample of matrix.cases) test('postgres: same-platform actual Book/Photo global pipeline: ' + sample.name,
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const { cases, output } = await actualNativeRun();
  const expected = cases.find((value: { name: string }) => value.name === sample.name);
  const directory = await observe('setup.directory', () => mkdtemp(path.join(os.tmpdir(), 'book-photo-global-'))) as string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL;
  let database: Awaited<ReturnType<typeof observe>>, runtime: Awaited<ReturnType<typeof observe>>;
  const queryObservers = [] as Array<() => void>;
  t.after(async () => {
    try {
      try { if (runtime) await observe('close.runtime', () => (runtime as { close: () => unknown }).close()); }
      finally {
        try { if (database) await observe('close.database', () => dropPostgresTestDatabase((database as undefined | null | import('../../src/database/postgres.js').PostgresDatabase))); }
        finally {
          assert.equal(path.dirname(path.resolve((directory as string))), path.resolve(os.tmpdir()));
          assert.ok(path.basename((directory as string)).startsWith('book-photo-global-'));
          await observe('close.directory', () => rm(directory, { recursive: true }));
        }
      }
    } finally { for (const restore of queryObservers) restore(); }
  });
  database = await observe('setup.database', () => createPostgresTestDatabase(null, 'book_photo_scan', { max: 1 }));
  queryObservers.push(costs.observePool(database!, 'main'));
  const program = path.join((directory as string), 'program'), media = path.join((directory as string), 'original'), metadata = path.join((directory as string), 'sidecars');
  await observe('setup.directories', async () => {
    await mkdir(path.join(media, 'Subjects'), { recursive: true });
    await mkdir(path.join(metadata, 'Subjects'), { recursive: true });
    await mkdir(path.join((directory as string), 'ancestors'));
  });
  const errors: Array<{ name: unknown; code: unknown; message: unknown }> = [] as { name: unknown; code: unknown; message: unknown; }[];
  runtime = await observe('setup.runtime', () => createTestRuntime({ database: database as import('../../src/database/postgres.js').PostgresDatabase, programDataPath: program, configurationDirectoryPath: path.join((directory as string), 'config'),
    storageConfiguration: path.join((directory as string), 'storage.json'), serverId: 'book-photo-global',
    configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US', LibraryScanFanoutConcurrency: 1 },
    onError: error => errors.push({ name: failureProperty(error, 'name'), code: failureProperty(error, 'code'), message: failureProperty(error, 'message') }) }));
  queryObservers.push(costs.observePool((fixtureValue(runtime, "linkedChildren") as { relationDatabase: { pool?: unknown; } }).relationDatabase, 'relation'));
  observeRuntimeMethods((runtime as { libraryScanHost: unknown; metadataScanner: unknown; metadata: unknown; images: unknown; } & { metadata: { images?: unknown; }; }));
  await observe('setup.plugins', async () => {
    for (const plugin of ['nfo', 'tmdb']) await (fixtureValue(runtime, "plugins") as { setEnabled: (arg1: string, arg2: boolean) => PromiseLike<unknown> }).setEnabled(plugin, false);
  });
  const identityPath = process.platform === 'win32' ? path.win32 : path.posix;
  const style = process.platform === 'win32' ? 'windows' : 'posix';
  const identity = process.platform === 'win32' ? 'Z:\\FreshCompound' : '/fresh-compound';
  const storage = fixtureValue(runtime, "storage"), definition = (storage as { configuration: () => unknown }).configuration();
  const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true };
  (definition as { instances: Array<unknown> }).instances.push({ id: 'fresh-original', type: 'local', config: { root: media, writable: true } },
    { id: 'fresh-sidecar', type: 'local', config: { root: metadata, writable: true } },
    { id: 'fresh-ancestors', type: 'local', config: { root: path.join((directory as string), 'ancestors'), writable: true } });
  await observe('setup.storage', async () => {
    await (storage as { configure: (arg1: unknown) => PromiseLike<unknown> }).configure(definition);
    await (storage as { bindPath: (arg1: unknown) => PromiseLike<unknown> }).bindPath({ identityRoot: identityPath.parse(identity).root, instanceId: 'fresh-ancestors', purpose: 'library', style,
      caseSensitive: process.platform !== 'win32', returnAccess: 'Explicit isolated ancestor search; no host-drive fallback.', capabilities });
    for (const [purpose, instanceId] of [['library', 'fresh-original'], ['metadata', 'fresh-sidecar']] satisfies [unknown, unknown][]) {
      await (storage as { bindPath: (arg1: unknown) => PromiseLike<unknown> }).bindPath({ identityRoot: identity, instanceId, purpose, style, caseSensitive: process.platform !== 'win32',
        returnAccess: 'Independent fresh compound ' + purpose + ' storage.', capabilities });
    }
  });
  assert.deepEqual(((await (database as { rows: (arg1: string) => PromiseLike<unknown> }).rows('BaseItems')) as Array<{ Path: string; }>).filter((row: { Path: string; }) => row.Path?.startsWith(identity)), []);
  await observe('setup.folder', () => (fixtureValue(runtime, "libraryConfiguration") as { addVirtualFolder: (arg1: string, arg2: string, arg3: unknown, arg4: boolean) => unknown }).addVirtualFolder('Subjects', sample.collectionType,
    { ...defaultLibraryOptions(), SaveLocalMetadata: sample.saveLocalMetadata, EnablePhotos: fixtureValue(sample, "enablePhotos"),
      PathInfos: [{ Path: identityPath.join(identity, 'Subjects') }] }, false));
  // Only media-file timestamps use a past window. Sidecar writes and
  // DateLastSaved keep their real wall clocks for OPF/Comic HasChanged.
  const mediaTimeAnchor = Math.floor(Date.now() / 1000) * 1000;
  for (const [index, step] of sample.steps.entries()) {
    await t.test(step.name, async () => {
      const mediaModified = new Date(mediaTimeAnchor - (sample.steps.length - index) * mutationStepMs);
      assert.ok(mediaModified.getTime() < Date.now());
      const mediaMutationInputs = await observe('step.apply-changes', () => applyChanges(step.changes, { media, metadata, mediaModified })) as Array<{ path: unknown; }>;
      assert.deepEqual(mediaMutationInputs.map((value) => value.path), expected.steps[index].mediaMutationInputs.map((value: { path: unknown }) => value.path));
      const result = await observe('step.scan', () => (fixtureValue(runtime, "libraryScanner") as { runCompleteScan: () => unknown }).runCompleteScan());
      const actual = await observe('step.snapshot', () => snapshot((runtime as Parameters<typeof snapshot>[0]), (database as Parameters<typeof snapshot>[1]), { identity, program }));
      // Record includes its original three additional row reads and JSON write.
      await observe('step.record', async () => writeFile(path.join(output, `${sample.name}-${index}-candidate.json`), json({
        case: sample.name, step: step.name, mediaTimeAnchor: new Date(mediaTimeAnchor).toISOString(),
        mediaMutationTime: mediaModified.toISOString(), mediaMutationInputs, actual, errors, result, programRoot: program,
        BaseItems: await (database as { rows: (arg1: string) => PromiseLike<unknown> }).rows('BaseItems'), AncestorIds: await (database as { rows: (arg1: string) => PromiseLike<unknown> }).rows('AncestorIds'),
        BaseItemImageInfos: await (database as { rows: (arg1: string) => PromiseLike<unknown> }).rows('BaseItemImageInfos') })));
      assert.equal(expected.steps[index].error, null);
      assert.equal(expected.steps[index].scanException, null);
      assert.deepEqual(actual, expected.steps[index].items);
      if (sample.name === 'book-comic-internal' && step.name === 'replace-comic-input') {
        assert.equal(actual.find(item => item.path === '$MEDIA/Subjects/Story.cbz')?.name, 'Changed Comic Title');
      }
      await observe('step.record-comparison', () => writeFile(path.join(output, `${sample.name}-${index}-comparison.json`), json({ passed: true })));
    });
  }
  assert.ok((await stat(media)).isDirectory());
});
