import { requireFixture } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { LibraryImageOption, LibraryItemTypeOptions, LibraryMediaPath, LibraryOptions, NativeLibraryOptions } from '../../src/library/options.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import path from 'node:path';
import { defaultLibraryItemTypeOptions, defaultLibraryOptions, deserializeLibraryOptions, createVirtualPathExpander } from '../../src/library/options.js';
import { LibraryOptionsStore } from '../../src/library/library-options-store.js';
import { decodeNativeText } from '../../src/core/native-text.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';

const fixture = new URL('./fixtures/library-options/', import.meta.url);
const [inputBytes, nativeBytes, proofBytes] = await Promise.all(['input.json', 'native.json', 'provenance.json'].map(name => readFile(new URL(name, fixture))));
const input: typeof import('./fixtures/library-options/input.json') = JSON.parse(inputBytes.toString('utf8')), native: typeof import('./fixtures/library-options/native.json') = JSON.parse(nativeBytes.toString('utf8')), proof: typeof import('./fixtures/library-options/provenance.json') = JSON.parse(proofBytes.toString('utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const failureFields = (error: { name?: unknown; stack?: unknown; message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; }) => ({ message: error?.message, code: error?.code ?? null,
  status: error?.status ?? error?.statusCode ?? null });
const errorDiagnostic = <FixtureValue extends { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; name?: unknown; stack?: unknown; }>(error: FixtureValue) => ({ ...error, ...failureFields(error), name: error?.name, stack: error?.stack });
type OptionEvent = { path: string; options: LibraryOptions; sameRequested: boolean };
const functionalObservation = (value: {
  sameCachedBefore: boolean;
  sameRequested: boolean;
  events: ReadonlyArray<{ path: string; options: unknown; sameRequested: boolean }>;
}) => {
  const { sameCachedBefore, sameRequested, events, ...fields } = value;
  return { ...fields, events: events.map(({ sameRequested, ...event }) => event) };
};
const normalize = (value: unknown, root: string | RegExp): unknown => typeof value === 'string' ? (() => {
  const text = value.replaceAll(root + '\\data', '{state}/data').replaceAll(root + '\\metadata', '{state}/metadata')
    .replaceAll(root, '{state}');
  return /^(?:\{state\}|%AppDataPath%|%MetadataPath%)/u.test(text) ? text.replaceAll('\\', '/') : text;
})()
  : Array.isArray(value) ? value.map(entry => normalize(entry, root))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry, root)] as const)) : value;
type OptionRequest = Omit<LibraryOptions, 'PathInfos' | 'TypeOptions'> & {
  PathInfos?: (Partial<LibraryMediaPath> | null)[] | null;
  TypeOptions?: (Omit<{ [Field in keyof LibraryItemTypeOptions]?: LibraryItemTypeOptions[Field] | null }, 'ImageOptions'> & {
    ImageOptions?: (Partial<LibraryImageOption> | null)[] | null;
  } | null)[] | null;
};
function requestOptions(options: OptionRequest, mapPath: (value: string) => string): LibraryOptions {
  const { PathInfos, TypeOptions, ...scalars } = structuredClone(options);
  const result: LibraryOptions = { ...defaultLibraryOptions(), ...scalars };
  if (PathInfos !== undefined) result.PathInfos = PathInfos?.map(info => info && {
    ...info, Path: info.Path === undefined ? '' : info.Path === null ? null : mapPath(info.Path),
  }) ?? null;
  if (TypeOptions !== undefined) result.TypeOptions = TypeOptions?.map(type => {
    if (type === null) return null;
    const { ImageOptions, ...settings } = type;
    const defaults = defaultLibraryItemTypeOptions();
    return { ...defaults, ...settings, ImageOptions: ImageOptions === null ? null : ImageOptions?.map(image => image && {
      Type: 'Primary', Limit: 1, MinWidth: 0, ...image,
    }) ?? defaults.ImageOptions };
  }) ?? null;
  return result;
}
async function temporary(t: import('node:test').TestContext) {
  const parent = validationOutputRoot(); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'library-options-store-'));
  t.after(async () => { assert.equal(path.dirname(root), parent); assert.ok(path.basename(root).startsWith('library-options-store-')); await rm(root, { recursive: true, force: true }); });
  return root;
}

test('library option recordings bind CollectionFolder, native XML, real files and JSON clone defaults', async () => {
  assert.equal(hash(inputBytes), proof.inputSha256); assert.equal(hash(nativeBytes), proof.nativeSha256);
  assert.equal(native.inputSha256, proof.inputSha256);
  for (const key of (['actualCollectionFolder', 'actualXmlSerializer', 'realFiles', 'applicationHostControlled'] as const)) assert.equal(native[key], true);
  assert.equal(proof.build.status, 0); assert.equal(proof.process.status, 0);
  assert.deepEqual(native.observations.map((row) => row.name), input.map((row) => row.name));
  for (const entry of proof.oracleSources) assert.equal(hash(await readFile(entry.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(entry.name, fixture))), entry.sha256);
});

test('library option cache, XML, failures and reopen match the actual native store', async t => {
  const root = await temporary(t);
  for (const sample of input) await t.test(sample.name, async () => {
    const state = path.join(root, sample.name), directory = path.join(state, 'root', 'default', 'Library'), filename = path.join(directory, 'options.xml');
    await mkdir(directory, { recursive: true });
    const mapPath = (value: string) => value.replaceAll('{data}', path.join(state, 'data')).replaceAll('{metadata}', path.join(state, 'metadata'));
    if (sample.xml) await writeFile(filename, mapPath(sample.xml));
    if (sample.directoryFile) await mkdir(filename);
    if (sample.parentFile) { assert.equal(path.dirname(directory), path.join(state, 'root', 'default')); await rm(directory, { recursive: true }); await writeFile(directory, 'Retained parent file.'); }
    const errors: unknown[] = [], events: OptionEvent[] = [], reverseCalls: unknown[] = [], store = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: state, onError: error => errors.push(error) });
    const before = await store.get(directory), sameCachedBefore = before === await store.get(directory);
    const requested = sample.options ? requestOptions(sample.options, mapPath) : null;
    const reverse = store.reversePath;
    (store as WritableTestDouble<typeof store>).reversePath = (value: string) => { reverseCalls.push(value); if (sample.reverseFailure) throw new Error('Controlled reverse path failure.'); return reverse(value); };
    store.on('updated', value => {
      events.push({ path: value.LibraryPath, options: structuredClone(value.LibraryOptions), sameRequested: value.LibraryOptions === requested });
      if (sample.eventFailure) throw new Error('Controlled event failure.');
    });
    try {
      if (sample.missingDirectory) { assert.equal(path.dirname(directory), path.join(state, 'root', 'default')); await rm(directory, { recursive: true }); }
      if (sample.readOnly) await chmod(filename, 0o444);
      let failure = null;
      if (requested) try { await store.save(directory, requested); } catch (error) { failure = error; }
      const cached = await store.get(directory), bytes = await readFile(filename).catch(error => { if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) return null; throw error; });
      let disk: NativeLibraryOptions | null = null, diskFailure = false;
      if (bytes) try { disk = deserializeLibraryOptions(decodeNativeText(bytes)); } catch { diskFailure = true; }
      await store.clear(); const reopened = await store.get(directory);
      const actual = { before, sameCachedBefore, requested, cached, sameRequested: requested === cached, failure: failure != null,
        reverseCalls, events, disk, diskFailure, reopened };
      const row = requireFixture(native.observations.find(value => value.name === sample.name), sample.name), nativeRoot = path.win32.join(proof.process.args[2], sample.name);
      const { name: _name, xml: _xml, ...recorded } = row;
      const expected = { ...recorded, failure: row.failure != null, diskFailure: row.diskFailure != null };
      t.diagnostic(JSON.stringify({ nativeCase: sample.name, observation: normalize(actual, state),
        failure: failure && errorDiagnostic(failure), diagnostics: (errors as Array<{ name?: unknown; stack?: unknown }>).map(errorDiagnostic) }));
      assert.deepEqual(normalize(functionalObservation(actual), state), normalize(functionalObservation(expected), nativeRoot));
      if (sample.options) {
        const evidence = path.join(validationOutputRoot(), 'library-options-written', sample.name);
        await mkdir(evidence, { recursive: true });
        if (bytes) await writeFile(path.join(evidence, 'options.xml'), bytes, { flag: 'wx' });
        await writeFile(path.join(evidence, 'observation.json'), JSON.stringify({ nativeCase: sample.name, failed: failure != null,
          fileSha256: bytes && hash(bytes), candidateSourceSha256: hash(await readFile(new URL('../../src/library/library-options-store.js', import.meta.url))),
          sourceFixtureSha256: proof.nativeSha256, phaseAcceptance: false }, null, 2) + '\n', { flag: 'wx' });
      }
    } finally { await store.close(); if (sample.readOnly) await chmod(filename, 0o666); }
  });
});

test('registered library options retain live edits on write failure and reject new work after close', async t => {
  const state = await temporary(t), directory = path.join(state, 'root', 'default', 'Library'); await mkdir(directory, { recursive: true });
  const store = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: state }), id = '967b0000-0000-0000-0000-000000000001';
  t.after(() => store.close()); await store.bind(id, directory);
  const options = { ...defaultLibraryOptions(), AutomaticallyAddToCollection: true };
  await mkdir(path.join(directory, 'options.xml'));
  await assert.rejects(store.save(directory, options));
  const optionsById = store.optionsById;
  assert.ok(optionsById instanceof Map);
  assert.deepEqual(optionsById.get(id.replaceAll('-', '')), options);
  assert.deepEqual(await store.get(directory), options);
  options.SeasonZeroDisplayName = 'Unsaved requested value';
  assert.equal((await store.get(directory)).SeasonZeroDisplayName, 'Unsaved requested value');
  const retained = await store.get(directory); retained.SeasonZeroDisplayName = 'Edited returned value';
  assert.equal(options.SeasonZeroDisplayName, 'Edited returned value');
  assert.equal(requireFixture(optionsById.get(id.replaceAll('-', '')), 'updated options').SeasonZeroDisplayName, 'Edited returned value');
  await store.clear(); assert.equal((await store.get(directory)).AutomaticallyAddToCollection, false);
  assert.equal(options.SeasonZeroDisplayName, 'Edited returned value');
  await rm(path.join(directory, 'options.xml'), { recursive: true });
  store.on('updated', event => { event.LibraryOptions.SeasonZeroDisplayName = 'Unsaved listener value'; });
  await store.save(directory, options);
  assert.equal(options.SeasonZeroDisplayName, 'Unsaved listener value');
  assert.equal((await store.get(directory)).SeasonZeroDisplayName, 'Unsaved listener value');
  assert.equal(deserializeLibraryOptions(decodeNativeText(await readFile(path.join(directory, 'options.xml')))).SeasonZeroDisplayName,
    'Edited returned value', 'Listener edits affect live options after the file commit.');
  await store.close(); await assert.rejects(store.save(directory, options), { status: 503 }); await assert.rejects(store.get(directory), { status: 503 });
});

test('clearing registered options reloads unique directories and defaults unreadable files', async t => {
  const state = await temporary(t), libraryRoot = path.join(state, 'root', 'default');
  const first = path.join(libraryRoot, 'First'), missing = path.join(libraryRoot, 'Missing'),
    invalid = path.join(libraryRoot, 'Invalid'), unsafe = path.join(libraryRoot, 'Unsafe'), external = path.join(state, 'external'),
    danglingTarget = path.join(external, 'missing-target');
  await Promise.all([first, missing, invalid, unsafe, external].map(directory => mkdir(directory, { recursive: true })));
  const initial = (name: string) => `<LibraryOptions><SeasonZeroDisplayName>${name}</SeasonZeroDisplayName></LibraryOptions>`;
  await Promise.all([
    writeFile(path.join(first, 'options.xml'), initial('First before clear')),
    writeFile(path.join(missing, 'options.xml'), initial('Missing before clear')),
    writeFile(path.join(invalid, 'options.xml'), initial('Invalid before clear')),
    writeFile(path.join(unsafe, 'options.xml'), initial('Unsafe before clear')),
  ]);
  let phase = 'bind'; const ioFailures: Array<{ phase: string; filename: string; error: { code: string } }> = [];
  const fileSystem = { resolve: (...args: Parameters<typeof testFileSystem.resolve>) => testFileSystem.resolve(...args), async readFile(filename: string, ...args: Parameters<typeof testFileSystem.readFile> extends [unknown, ...infer Rest] ? Rest : never) {
    try { return await testFileSystem.readFile(filename, ...args); }
    catch (error) { ioFailures.push({ phase, filename, error: error as { code: string; } }); throw error; }
  } };
  const errors: Array<{ phase: string; error: unknown; }> = [], reportingFailure = new Error('Controlled option error reporter failure.'), optionsById = new Map();
  const store = new LibraryOptionsStore({fileSystem: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryOptionsStore>[0]>["fileSystem"]>>(fileSystem), programDataPath: state, optionsById, onError: error => { errors.push({ phase, error }); throw reportingFailure; } });
  t.after(() => store.close());
  const initialIds = {
    first: '967b0000-0000-0000-0000-000000000011', alias: '967b0000-0000-0000-0000-000000000012',
    missing: '967b0000-0000-0000-0000-000000000013', invalid: '967b0000-0000-0000-0000-000000000014',
    unsafe: '967b0000-0000-0000-0000-000000000015',
  };
  const ids: typeof initialIds & { [key: string]: string } = initialIds;
  for (const [id, directory] of [[ids.first, first], [ids.alias, first], [ids.missing, missing], [ids.invalid, invalid], [ids.unsafe, unsafe]] satisfies [unknown, unknown][]) {
    await store.bind(id, directory);
  }
  const before = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, optionsById.get(id.replaceAll('-', ''))] as const));
  await writeFile(path.join(first, 'options.xml'), initial('First after clear'));
  await rm(missing, { recursive: true });
  const invalidFilename = path.join(invalid, 'options.xml');
  const original = Buffer.from('<LibraryOptions><Enabled>invalid</Enabled></LibraryOptions>');
  let parseFailure;
  assert.throws(() => deserializeLibraryOptions(original.toString()), error => { parseFailure = error; return true; });
  await writeFile(invalidFilename, original);
  const unsafeFilename = path.join(unsafe, 'options.xml');
  await rm(unsafeFilename);
  await symlink(danglingTarget, unsafeFilename, process.platform === 'win32' ? 'junction' : 'file');

  phase = 'clear'; await store.clear();

  const firstReloaded = optionsById.get(ids.first.replaceAll('-', ''));
  assert.equal(firstReloaded.SeasonZeroDisplayName, 'First after clear');
  assert.equal(before.first.SeasonZeroDisplayName, 'First before clear');
  firstReloaded.SeasonZeroDisplayName = 'Unsaved shared directory edit';
  assert.equal(optionsById.get(ids.alias.replaceAll('-', '')).SeasonZeroDisplayName, 'Unsaved shared directory edit');
  assert.equal((await store.get(first)).SeasonZeroDisplayName, 'Unsaved shared directory edit');
  assert.equal(before.first.SeasonZeroDisplayName, 'First before clear');
  for (const name of ['missing', 'invalid', 'unsafe']) {
    const current = optionsById.get(ids[name].replaceAll('-', ''));
    assert.equal(current.Enabled, true); assert.equal(current.SeasonZeroDisplayName, 'Specials');
    before[name].SeasonZeroDisplayName = 'Detached previous value';
    assert.equal(current.SeasonZeroDisplayName, 'Specials');
  }
  assert.deepEqual(await readFile(invalidFilename), original);
  phase = 'unsafe-read';
  assert.equal((await store.get(unsafe)).Enabled, true);
  await assert.rejects(readFile(danglingTarget), { code: 'ENOENT' });
  const valid = Buffer.from(initial('Recovered after clear')); await writeFile(invalidFilename, valid);
  phase = 'recovered'; await store.clear();
  assert.deepEqual(await store.get(invalid), { ...defaultLibraryOptions(), SeasonZeroDisplayName: 'Recovered after clear' });
  assert.deepEqual(await readFile(invalidFilename), valid);
  phase = 'close'; await store.close();
  t.diagnostic(JSON.stringify({ input: original.toString('base64'), parseFailure: errorDiagnostic(parseFailure!),
    ioFailures: ioFailures.map(({ error, ...entry }) => ({ ...entry, error: errorDiagnostic(error) })),
    errors: errors.map(({ phase, error }) => ({ phase, error: errorDiagnostic((error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; name?: unknown; stack?: unknown; })) })) }));
  const failedPaths = [path.join(missing, 'options.xml'), unsafeFilename];
  for (const entry of ioFailures) {
    assert.ok(['clear', 'unsafe-read', 'recovered'].includes(entry.phase) && failedPaths.includes(entry.filename),
      'Successful options inputs must not hide I/O failures.');
    assert.ok(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'not-found', 'permission-denied'].includes(entry.error.code));
  }
  for (const entry of errors) {
    const parser = entry.phase === 'clear' && isDeepStrictEqual(failureFields((entry.error as { name?: unknown; stack?: unknown; message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; })), failureFields(parseFailure!));
    const io = ioFailures.some(failure => failure.phase === entry.phase
      && isDeepStrictEqual(failureFields(failure.error), failureFields((entry.error as { name?: unknown; stack?: unknown; message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; }))));
    assert.ok(parser || io, 'Only the actual parser or known missing/unsafe file boundary may classify its diagnostics.');
  }
});

test('library options read explicitly mapped external paths while storage refuses junction access', async t => {
  const state = await temporary(t), directory = path.join(state, 'root', 'default', 'Library'), external = path.join(state, 'external');
  await mkdir(path.dirname(directory), { recursive: true }); await mkdir(external);
  const bytes = Buffer.from('<LibraryOptions><Enabled>false</Enabled></LibraryOptions>'); await writeFile(path.join(external, 'options.xml'), bytes);
  const store = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: state }); t.after(() => store.close());
  assert.equal((await store.get(external)).Enabled, false);
  await symlink(external, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await store.get(directory)).Enabled, true);
  await assert.rejects(store.save(directory, defaultLibraryOptions()), error => ['EACCES', 'EPERM'].includes((failureProperty(error, 'code') as string)));
  assert.deepEqual(await readFile(path.join(external, 'options.xml')), bytes);
});

test('foreign library identities require storage mappings and honor read-only mounts', async t => {
  const state = await temporary(t), backend = path.join(state, 'mapped-backend'); await mkdir(backend);
  const registry = new StorageRegistry(), vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
  t.after(() => registry.close());
  registry.registerType('mapped-options', configuration => LocalAdapter.open(configuration));
  await registry.createInstance('options', 'mapped-options', { root: backend, writable: true });
  const capabilities = { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true };
  vfs.mount({ path: '/windows', instanceId: 'options', root: '/', capabilities });
  vfs.mount({ path: '/posix', instanceId: 'options', root: '/', capabilities });
  vfs.mount({ path: '/readonly', instanceId: 'options', root: '/', capabilities: {} });
  const windows = 'R:\\ForeignLibraries\\Movies', posix = '/foreign-libraries/Movies', readonly = 'S:\\ReadonlyLibrary';
  for (const [identityRoot, accessRoot, style] of [[windows, '/windows', 'windows'], [posix, '/posix', 'posix'], [readonly, '/readonly', 'windows']] as const) {
    identityMap.addPrefix({ identityRoot, accessRoot, style, caseSensitive: style === 'posix', returnAccess: 'Isolated library options mount.' });
  }
  const fileSystem = new StorageFileSystem({ vfs, identityMap });
  const store = new LibraryOptionsStore({ fileSystem, programDataPath: state }); t.after(() => store.close());
  await writeFile(path.join(backend, 'options.xml'), '<LibraryOptions><Enabled>false</Enabled></LibraryOptions>');
  assert.equal((await store.get(windows)).Enabled, false); assert.equal((await store.get(posix)).Enabled, false);
  await assert.rejects(store.get('T:\\UnmappedLibrary'), { code: 'unmapped-path' });
  const changed = { ...defaultLibraryOptions(), SeasonZeroDisplayName: 'Mapped specials' };
  await store.save(windows, changed); await store.clear();
  assert.equal((await store.get(posix)).SeasonZeroDisplayName, changed.SeasonZeroDisplayName);
  assert.equal((await store.get(readonly)).SeasonZeroDisplayName, changed.SeasonZeroDisplayName);
  const before = await readFile(path.join(backend, 'options.xml'));
  await assert.rejects(store.save(readonly, defaultLibraryOptions()), { code: 'ENOTSUP' });
  assert.deepEqual(await readFile(path.join(backend, 'options.xml')), before);
});

test('native library options decode UTF-16 and UTF-8 configuration bytes before typed XML parsing', async t => {
  const state = await temporary(t), directory = path.join(state, 'root', 'default', 'Library'); await mkdir(directory, { recursive: true });
  const store = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: state }); t.after(() => store.close());
  const text = '<LibraryOptions><SeasonZeroDisplayName>中文 café</SeasonZeroDisplayName><PathInfos><MediaPathInfo><Path>%AppDataPath%\\collections</Path></MediaPathInfo></PathInfos></LibraryOptions>';
  for (const bytes of [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), Buffer.from(text)]) {
    await writeFile(path.join(directory, 'options.xml'), bytes); await store.clear();
    const actual = await store.get(directory);
    assert.equal(actual.SeasonZeroDisplayName, '中文 café');
    assert.deepEqual(actual.PathInfos, [{ Path: createVirtualPathExpander({ programDataPath: state })('%AppDataPath%\\collections') }]);
  }
});

test('library options finish admitted writes during shutdown and accept a real long namespace directory', async t => {
  const root = await temporary(t), state = path.toNamespacedPath(path.join(root, ...Array.from({ length: 3 }, (_, index) => `state-${index}-` + 'x'.repeat(75))));
  const directory = path.join(state, 'root', 'default', 'Library'); await mkdir(directory, { recursive: true });
  assert.ok(directory.length > 260);
  const store = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: state });
  const writes = [1, 2, 3].map(value => store.save(directory, { ...defaultLibraryOptions(), AutomaticRefreshIntervalDays: value }));
  const closing = store.close(); await assert.rejects(store.save(directory, defaultLibraryOptions()), { status: 503 });
  await Promise.all(writes); await closing;
  const disk = deserializeLibraryOptions(decodeNativeText(await readFile(path.join(directory, 'options.xml'))));
  assert.equal(disk.AutomaticRefreshIntervalDays, 3);
});
