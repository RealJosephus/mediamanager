import type { BinaryLike } from 'node:crypto';
import { EMPTY_ID } from '../../src/library/records.js';
import { testDouble } from '../helpers/test-double.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { createTestFileSystem, beforeTestFileOperation, testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { LibraryConfigurationService } from '../../src/library/library-configuration-service.js';
import { LibraryOptionsStore } from '../../src/library/library-options-store.js';
import { parseCollectionTypeOption } from '../../src/library/collection-type-options.js';
import { LibraryScanLifecycle } from '../../src/library/library-scan-lifecycle.js';
import { scanChildScope } from './scan-child-scope-fixture.ts';
import { defaultLibraryOptions, deserializeLibraryOptions } from '../../src/library/options.js';
import { decodeNativeText } from '../../src/core/native-text.js';
import { getNewItemId } from '../../src/core/identity.js';
import { ordinalIgnoreCaseKey } from '../../src/storage/ordinal-comparer.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';

const fixture = new URL('./fixtures/library-configuration/', import.meta.url), type = 'MediaBrowser.Controller.Entities.CollectionFolder';
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const read = async (name: string | URL) => JSON.parse(await fs.readFile(new URL(name, fixture), 'utf8'));
const normalize = (value: unknown, state: string | RegExp): unknown => typeof value === 'string' ? (() => {
  const text = value.replaceAll(state, '{state}'); return /^(?:\{state\}|%AppDataPath%|%MetadataPath%)/u.test(text) ? text.replaceAll('\\', '/') : text;
})()
  : Array.isArray(value) ? value.map(entry => normalize(entry, state))
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry, state)] as const)) : value;
async function temporary(t: import('node:test').TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'library-configuration-'));
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('library-configuration-')); await fs.rm(root, { recursive: true, force: true }); });
  return root;
}
async function filesUnder(root: string) {
  const entries: Array<{ path: string; bytes: Buffer<ArrayBuffer> }> = [] as { path: string; bytes: NonSharedBuffer; }[];
  for (const name of await fs.readdir(root, { recursive: true, withFileTypes: true })) if (name.isFile()) {
    const filename = path.join(name.parentPath, name.name); entries.push({ path: path.relative(root, filename), bytes: await fs.readFile(filename) });
  }
  return entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}
function consumerFiles(files: Array<{ path: string; bytes: ArrayLike<number> }>) {
  return files.map((entry) => ({ path: entry.path.replaceAll('\\', '/'), content: entry.path.endsWith('options.xml')
    ? deserializeLibraryOptions(decodeNativeText(entry.bytes)) : decodeNativeText(entry.bytes) }));
}

test('virtual library fixture binds the designated native manager, state files and neutral input', async () => {
  const proof: typeof import('./fixtures/library-configuration/provenance.json') = await read('provenance.json'), native: typeof import('./fixtures/library-configuration/native.json') = await read('native.json');
  assert.equal(hash(await fs.readFile(new URL('input.json', fixture))), proof.inputSha256);
  assert.equal(hash(await fs.readFile(new URL('native.json', fixture))), proof.nativeSha256);
  assert.equal(native.actualLibraryManager, true); assert.equal(native.realFiles, true); assert.equal(native.structuralRootsControlled, true);
  for (const entry of proof.oracleSources) assert.equal(hash(await fs.readFile(entry.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(entry.name, fixture))), entry.sha256);
});

test('native virtual library creation retains naming, option/shortcut prefixes, finally and background scan order', async t => {
  const input: typeof import('./fixtures/library-configuration/input.json') = await read('input.json'), native: typeof import('./fixtures/library-configuration/native.json') = await read('native.json'), proof: typeof import('./fixtures/library-configuration/provenance.json') = await read('provenance.json');
  for (const sample of input) await t.test(sample.key, async t => {
    const state = await temporary(t), program = path.join(state, 'program'), data = path.join(program, 'data'),
      metadata = path.join(program, 'metadata'), views = path.join(program, 'root', 'default'), media = path.join(state, 'media');
    const map = (value: string) => value.replaceAll('{views}', views).replaceAll('{media}', media).replaceAll('{data}', data).replaceAll('{metadata}', metadata).replaceAll('\\', path.sep);
    await fs.mkdir(views, { recursive: true }); await fs.mkdir(media); await fs.mkdir(data);
    for (const value of sample.directories) await fs.mkdir(map(value), { recursive: true });
    for (const [filename, bytes] of Object.entries(sample.files ?? {})) await fs.writeFile(map(filename), bytes);
    const registry = new StorageRegistry(); registry.registerType('memory', options => new MemoryStorageAdapter(options!));
    const adapter = await registry.createInstance('media', 'memory', {});
    t.after(() => registry.close());
    for (const value of sample.directories.filter((value) => value.startsWith('{media}'))) {
      const parts = value.slice('{media}'.length).replaceAll('\\', '/').split('/').filter(Boolean); let current = '';
      for (const part of parts) { current += '/' + part; try { await adapter.mkdir!(current); } catch (error) { if (failureProperty(error, 'code') !== 'already-exists') throw error; } }
    }
    const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/remote', instanceId: 'media', capabilities: {} });
    const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: media, accessRoot: '/remote', style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'native oracle fixture' });
    const calls: Array<{ action: string; value: unknown }> = [], trace = (action: string, value: unknown = null) => calls.push({ action, value: structuredClone(value) });
    const configuration: { ContentTypes: Array<null | import('../../src/core/server-configuration-store.js').ContentTypeOverride> | null; } = { ContentTypes: sample.contentTypes === null ? null : (sample.contentTypes ?? []).map(entry => entry == null ? null : ({ ...entry, Name: entry.Name == null ? null : map(entry.Name) })) };
    const optionsStore = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: program, dataPath: data, metadataPath: metadata });
    t.after(() => optionsStore.close()); const reverse = optionsStore.reversePath;
    (optionsStore as WritableTestDouble<typeof optionsStore>).reversePath = (value: string) => { trace('reverse-path', value); return reverse(value); };
    optionsStore.on('updated', event => { trace('options-updated', { path: event.LibraryPath, options: event.LibraryOptions });
      if (sample.failure === 'options-updated') throw new Error('Controlled options observer failure.'); });
    const options = { ...defaultLibraryOptions(), ...structuredClone(sample.options ?? {}) };
    if (options.PathInfos != null) for (const info of options.PathInfos) if (info?.Path != null) info.Path = map(info.Path);
    const aggregate = { Id: EMPTY_ID, Path: null, Name: 'aggregate', Type: 'AggregateFolder', IsFolder: true };
    const userRoot = { Id: EMPTY_ID, Path: null, Name: 'user-root', Type: 'UserRootFolder', IsFolder: true };
    let children: Array<{ Path: string; Name: string; Type: string; IsFolder: boolean; Id: string; }> = [];
    const rebuild = async () => { children = (await fs.readdir(views, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => {
      const location = path.join(views, entry.name); return { Path: location, Name: entry.name, Type: 'CollectionFolder', IsFolder: true,
        Id: getNewItemId(location, type, { programDataPath: program, enableCaseSensitiveItemIds: true }) };
    }); };
    await rebuild();
    const rootValidationFailure = new Error('Controlled root validation failure.');
    const initialHost = { capabilities: {}, getAggregateFolder: () => aggregate, getUserRootFolder: () => userRoot,
      clearIgnoreRuleCache() {}, invalidateChildren() {}, getChildren: () => children,
      withCachedChildren: async <Result>(_root: unknown, operation: (arg: { firstByPath: (directory: string) => Promise<{ Path: string; Name: string; Type: string; IsFolder: boolean; Id: string; } | null>; }) => Result) => operation({ firstByPath: async (directory) =>
        children.find(child => typeof child.Path === 'string' && ordinalIgnoreCaseKey(child.Path) === ordinalIgnoreCaseKey(directory)) ?? null }),
      collectionDirectoryExists: () => true, deleteCollections() {}, updateInheritedValues() {},
      refreshMetadata: async (item: typeof aggregate | typeof userRoot | typeof children[number]) => { trace('refresh', item.Name); if (sample.failure === 'refresh-aggregate' && item === aggregate) throw new Error('Controlled metadata failure.'); },
      validateChildren: async (item: unknown) => { const action = item === aggregate ? 'validate-aggregate' : 'validate-user-root'; trace(action);
        if (sample.failure === action) throw rootValidationFailure; if (item === userRoot) await rebuild(); } };
    const host = { ...initialHost, withChildren: scanChildScope(initialHost) };
    const monitor = { stop: async () => { trace('monitor-stop'); if (sample.failure === 'monitor-stop') throw new Error('Controlled monitor failure.'); },
      start: async () => { trace('monitor-start'); if (sample.failure === 'monitor-start') throw new Error('Controlled monitor failure.'); } };
    const lifecycle = new LibraryScanLifecycle({ host, monitor });
    lifecycle.isScanRunning = sample.scanRunning === true;
    let shortcut = 0;
    const fileSystem = createTestFileSystem(t), writeFile = fileSystem.writeFile.bind(fileSystem);
    fileSystem.writeFile = async (filename, bytes, options) => {
      if (filename.endsWith('.mblink')) {
        trace('shortcut', { path: filename, target: bytes });
        if (++shortcut === sample.failShortcut) throw new Error('Controlled shortcut failure.');
      }
      return writeFile(filename, bytes, options);
    };
    const service = new LibraryConfigurationService(testDouble<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>>({ programDataPath: program, optionsStore, configuration, host, lifecycle, monitor, fileSystem,
      mediaAssets: new MetadataImageAssets({fileSystem: testFileSystem,  vfs, identityMap, metadataPath: metadata, stateRoots: [data] }),
      invalidateDirectory: (filename) => trace('invalidate', filename), queueLibraryScan: () => trace('task-QueueScheduledTask'), sleep: async milliseconds => assert.equal(milliseconds, 1000),
      configurationStore: { updateContentTypes: async transform => { configuration.ContentTypes = transform(structuredClone(configuration.ContentTypes)!);
        trace('configuration-save', configuration.ContentTypes); if (sample.failure === 'configuration-save') throw new Error('Controlled configuration failure.'); } } }));
    (service as WritableTestDouble<typeof service>).locationComparer = new Intl.Collator('zh-CN', { sensitivity: 'variant' });
    t.after(() => service.close());
    let failure = false, operationError: unknown;
    try {
      const collectionType = typeof sample.collectionType === 'number' ? sample.collectionType : parseCollectionTypeOption(sample.collectionType);
      await service.addVirtualFolder(sample.name, collectionType, options, sample.refreshLibrary === true);
    } catch (error) {
      failure = true;
      operationError = error;
    }
    const folders = await service.getVirtualFolders(true), files = await filesUnder(views);
    const original = native.results.find(row => row.key === sample.key), nativeState = path.win32.join(proof.process.args[2], sample.key);
    const actual = { failure, calls, folders, files: consumerFiles(files), contentTypes: configuration.ContentTypes, options };
    const expected = { failure: original!.exception != null, calls: original!.calls, folders: original!.folders,
      files: consumerFiles(original!.files.map(entry => ({ path: entry.path, bytes: Buffer.from(entry.bytes, 'base64') }))), contentTypes: original!.contentTypes, options: original!.options };
    await rebuild(); await optionsStore.clear(); const reopenedFolders = await service.getVirtualFolders(true);
    const output = path.join(validationOutputRoot(), 'library-configuration-written', sample.key), outputViews = path.join(output, 'program', 'root', 'default'); await fs.mkdir(outputViews, { recursive: true });
    for (const folder of folders) await fs.mkdir(path.join(outputViews, folder.Name), { recursive: true });
    for (const file of files) { const filename = path.join(outputViews, file.path); await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, file.bytes, { flag: 'wx' }); }
    await fs.writeFile(path.join(output, 'observation.json'), JSON.stringify({ nativeCase: sample.key, failure, sourceFixtureSha256: proof.nativeSha256,
      candidateSourceSha256: hash(await fs.readFile(new URL('../../src/library/library-configuration-service.js', import.meta.url))),
      originalState: state, folders, reopenedFolders, calls, nativeCreationMatched: isDeepStrictEqual(normalize(actual, state), normalize(expected, nativeState)),
      files: files.map(entry => ({ path: entry.path, sha256: hash(entry.bytes) })), phaseAcceptance: false }, null, 2) + '\n', { flag: 'wx' });
    if (['trailing-dot-name', 'trailing-space-after-sanitization', 'all-invalid-name'].includes(sample.key)) {
      assert.equal(failure, true); assert.deepEqual(calls, []); assert.deepEqual(folders, []); assert.deepEqual(files, []);
      assert.deepEqual(configuration.ContentTypes, []);
    } else {
      assert.deepEqual(normalize(actual, state), normalize(expected, nativeState));
      if (sample.key === 'media-path-trailing-separator') assert.deepEqual(reopenedFolders, folders);
      if (sample.key === 'validation-error-replaces-shortcut-error') {
        assert.equal(operationError, rootValidationFailure);
        assert.match(String(failureProperty(operationError, 'message')), /Controlled root validation failure/u);
      }
    }
  });
});

async function stateOnlyService(t: import('node:test').TestContext) {
  const root = await temporary(t), views = path.join(root, 'root', 'default'), data = path.join(root, 'data');
  await fs.mkdir(views, { recursive: true }); await fs.mkdir(data);
  const optionsStore = new LibraryOptionsStore({fileSystem: testFileSystem,  programDataPath: root }); t.after(() => optionsStore.close());
  const host = { getUserRootFolder: () => ({}), withCachedChildren: async <Result>(_root: unknown, operation: (arg: { firstByPath: (() => Promise<{ Id: string; Path: string; ImageInfos: { Type: string; }[]; }>) | (() => Promise<null>); }) => Result) => operation({ firstByPath: async () => null }) };
  const fileSystem = createTestFileSystem(t);
  const service = new LibraryConfigurationService({ fileSystem, programDataPath: root, optionsStore, host: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["host"]>>(host),
    mediaAssets: new MetadataImageAssets({fileSystem: testFileSystem,  stateRoots: [data] }),
    lifecycle: { isScanRunning: false, validateTopLibraryFolders: async () => {} }, monitor: { stop: async () => {}, start: async () => {} },
    queueLibraryScan() {}, sleep: async () => {} });
  t.after(() => service.close()); return { root, views, optionsStore, service, host, fileSystem };
}

test('library configuration restores monitoring when a requested scan cannot be queued', async t => {
  const { service } = await stateOnlyService(t), calls: string[] = [], errors: unknown[] = [];
  const failure = new Error('Rejected scan admission');
  service.monitor.stop = async () => calls.push('stop');
  service.monitor.start = async () => calls.push('start');
  (service as WritableTestDouble<typeof service>).queueLibraryScan = async () => { calls.push('queue'); throw failure; };
  (service as WritableTestDouble<typeof service>).onError = (error: unknown) => errors.push(error);
  await service.addVirtualFolder('With failed scan', 'movies', defaultLibraryOptions(), true);
  await service.close();
  assert.deepEqual(calls, ['stop', 'queue', 'start']);
  assert.deepEqual(errors, [failure]);
});

test('library configuration refuses local media and external junctions before modifying instance files', async t => {
  const { root, views, service, fileSystem } = await stateOnlyService(t), outside = path.join(root, 'host-media'); await fs.mkdir(outside);
  const stats: string[] = [];
  beforeTestFileOperation(fileSystem, 'stat', filename => stats.push(filename));
  await assert.rejects(service.addVirtualFolder('Local', 'movies', { ...defaultLibraryOptions(), PathInfos: [{ Path: outside }] }), { status: 400 });
  assert.ok(!stats.includes(outside)); assert.deepEqual(await fs.readdir(views), []);
  await fs.symlink(outside, path.join(views, 'External'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(service.getVirtualFolders(), { status: 501 }); assert.deepEqual(await fs.readdir(outside), []);
});

test('library configuration lists declared Windows/POSIX root identities and nullable refresh fields without rewriting paths', async t => {
  const { root, views, service, host } = await stateOnlyService(t), folder = path.join(views, 'Library'); await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'windows.mblink'), 'Z:\\'); await fs.writeFile(path.join(folder, 'posix.mblink'), '/');
  const id = getNewItemId(folder, type, { programDataPath: root });
  host.withCachedChildren = async (_root, operation) => operation({ firstByPath: async () => ({ Id: id, Path: folder, ImageInfos: [{ Type: 'Primary' }] }) });
  const listed = (await service.getVirtualFolders())[0]; assert.deepEqual(new Set(listed.Locations), new Set(['Z:\\', '/']));
  assert.equal(listed.ItemId, id); assert.equal(listed.PrimaryImageItemId, id); assert.equal(listed.RefreshStatus, null); assert.equal(listed.RefreshProgress, null);
  (service as WritableTestDouble<typeof service>).refreshQueue = () => new Set([id]); assert.equal((await service.getVirtualFolders(true))[0].RefreshStatus, 'Queued');
  (service as WritableTestDouble<typeof service>).refreshes = { getRefreshProgress: () => 41.5 }; const active = (await service.getVirtualFolders(true))[0]; assert.equal(active.RefreshStatus, 'Active'); assert.equal(active.RefreshProgress, 41.5);
  const roots = ['one', 'two', 'inactive', 'two'];
  host.withCachedChildren = async (_root, operation) => operation({ firstByPath: async () => ({
    Id: id, Path: folder, Type: 'CollectionFolder', PhysicalFolderIds: roots, ImageInfos: [],
  }) });
  const progress = new Map([[id, 85], ['one', 42], ['two', 0]]);
  (service as WritableTestDouble<typeof service>).refreshes = { getRefreshProgress: key => progress.get(key) };
  const current = async () => {
    const [row] = await service.getVirtualFolders(true);
    return [row.RefreshStatus, row.RefreshProgress];
  };
  assert.deepEqual(await current(), ['Active', 14]);
  progress.set('two', 57);
  assert.deepEqual(await current(), ['Active', 52]);
  progress.delete('one');
  assert.deepEqual(await current(), ['Active', 57]);
  progress.delete('two');
  assert.deepEqual(await current(), ['Queued', null]);
  assert.equal((await service.getVirtualFolders(false))[0].RefreshStatus, null);
});
