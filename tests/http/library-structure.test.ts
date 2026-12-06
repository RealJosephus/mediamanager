import { fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { LibraryDirectory } from '../../src/library/library-options-store.js';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { LibraryOptions, NativeLibraryOptions } from '../../src/library/options.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createTestApplication } from '../helpers/application.ts';
import { AuthenticationService, type AuthenticatedUser, type RequestAuthentication } from '../../src/users/authentication-service.js';
import { LibraryConfigurationService } from '../../src/library/library-configuration-service.js';
import { LibraryOptionsStore } from '../../src/library/library-options-store.js';
import { defaultPolicy } from '../../src/users/native.js';
import { isNativeItemEntity, newNativeItemEntity } from '../../src/library/native-item-entity.js';
import type { ItemCreationService } from '../../src/library/item-creation-service.js';
import type { LibraryMetadataScanService } from '../../src/library/metadata-scan-service.js';
import { LibraryScanHost } from '../../src/library/library-scan-host.js';
import { deserializeLibraryOptions } from '../../src/library/options.js';
import { decodeNativeText } from '../../src/core/native-text.js';
import { parseCollectionTypeOption } from '../../src/library/collection-type-options.js';
import { createTestFileSystem, testFileSystem } from '../storage/plugin-files.ts';
import { archiveStructureFiles, currentLibraryStructure, structureInput } from './library-structure-current.ts';
import { projectStructureFiles, projectStructureObservation, structureNormalizer, type StructureRequest } from './fixtures/library-structure-current/observations.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
after(archiveStructureFiles);
const id = 'ca200000000000000000000000000009';
const portableRenameRejections = new Set(['rename-invalid-53', 'rename-invalid-55', 'rename-invalid-57', 'rename-invalid-58']);

test('library structure executes two current Native MVC, permission, rename and CollectionFolder consumers', async () => {
  const captured = await currentLibraryStructure();
  assert.equal(captured.native.results.length, structureInput.cases.length);
  assert.equal(captured.repeat.results.length, structureInput.cases.length);
});

test('public collection type parsing preserves current Native marker values and excludes internal query types', async () => {
  const { native } = await currentLibraryStructure();
  for (const row of native.markerTypes) assert.equal(parseCollectionTypeOption(row.text), row.value, row.text);
});

type ObservedFile = {
  path: string;
  kind: 'directory' | 'file';
  bytesBase64: string | null;
  options: { accepted: true; value: NativeLibraryOptions; error: null }
    | { accepted: false; value: null; error: { name: unknown; message: unknown } } | null;
};
type RenameObservation = { from: string; to: string; succeeded: boolean;
  error: { name?: unknown; message?: unknown; Message?: unknown } | null; files: ObservedFile[] };

async function snapshot(views: string) {
  const files: ObservedFile[] = [];
  for (const entry of await fs.readdir(views, { recursive: true, withFileTypes: true })) {
    const filename = path.join(entry.parentPath, entry.name), directory = entry.isDirectory();
    const bytes = directory ? null : await fs.readFile(filename);
    const file: ObservedFile = { path: path.relative(views, filename).split(path.sep).join('/'), kind: directory ? 'directory' : 'file',
      bytesBase64: bytes?.toString('base64') ?? null, options: null };
    if (bytes && entry.name === 'options.xml') {
      try { file.options = { accepted: true, value: deserializeLibraryOptions(decodeNativeText(bytes)), error: null }; }
      catch (error) { file.options = { accepted: false, value: null, error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message') } }; }
    }
    files.push(file);
  }
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function renameSteps(row: { moveAttempts: readonly RenameObservation[]; views: string }, sample: StructureRequest) {
  const normalize = structureNormalizer(row, sample);
  return row.moveAttempts.map(move => ({
    from: normalize(move.from), to: normalize(move.to), succeeded: move.succeeded,
    error: move.error?.message ?? move.error?.Message ?? null,
    files: projectStructureFiles(move.files, row.views, normalize),
  }));
}

async function coldOptions(root: string, directory: LibraryDirectory ) {
  const store = new LibraryOptionsStore({ fileSystem: testFileSystem, programDataPath: root });
  try { return structuredClone(await store.get(directory)); }
  finally { await store.close(); }
}

for (const sample of structureInput.cases) test('LibraryStructure current Native HTTP differential: ' + sample.name, async t => {
  const captured = await currentLibraryStructure();
  const root = path.join(captured.candidateRoot, sample.name, 'program'), views = path.join(root, 'root', 'default');
  await fs.mkdir(views, { recursive: true });
  for (const file of structureInput.files) {
    const filename = path.join(views, ...file.path.split('/'));
    await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, Buffer.from(file.bytesBase64, 'base64'), { flag: 'wx' });
  }
  const beforeFiles = await snapshot(views);
  const calls: { action: string; value: unknown }[] = [], events: { libraryPath: string; options: LibraryOptions }[] = [];
  const moveAttempts: RenameObservation[] = [], identity = sample.identity ?? 'admin';
  let savedOptions: LibraryOptions | null = null, injectedFailure: string | null = null;
  const user: AuthenticatedUser = {
    Id: id, Username: 'Library configuration user', Permissions: [], AccessSchedules: [],
    Policy: { ...defaultPolicy(), IsAdministrator: identity === 'admin', EnableRemoteAccess: sample.remoteDenied !== true },
  };
  const auth: RequestAuthentication = {
    Client: null, Device: null, DeviceId: null, Version: null, Token: null,
    IsAuthenticated: identity !== 'anonymous', IsApiKey: identity === 'apiKey', IsAdministrator: ['admin', 'apiKey'].includes(identity),
    UserId: ['apiKey', 'empty'].includes(identity) ? '00000000000000000000000000000000' : id,
    User: ['apiKey', 'empty'].includes(identity) ? null : user,
  };
  const authentication = new AuthenticationService({
    store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}),
    users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>['users']>>({}),
    serverId: 'structure-differential', isLocalNetwork: () => sample.remote !== true,
  });
  authentication.authenticate = async () => auth;
  const trace = (action: string, value: unknown = null) => calls.push({ action, value });
  const fail = (action: string) => { if (sample.fail === action) { injectedFailure = action; throw new Error('Controlled ' + action + ' failure.'); } };
  const types = ['movies', 'tvshows', 'music', 'musicvideos', 'homevideos', 'boxsets', 'books', 'mixed'];
  const optionsStore = new LibraryOptionsStore({ fileSystem: testFileSystem, programDataPath: root });
  optionsStore.on('updated', event => {
    savedOptions = structuredClone(event.LibraryOptions); events.push({ libraryPath: event.LibraryPath, options: savedOptions });
    trace('options-updated', savedOptions);
  });
  t.after(() => optionsStore.close());
  const initialService = {
    getVirtualFolders: async (refresh?: boolean) => { trace('get', refresh); return []; },
    addVirtualFolder: async (name: unknown, type: string | number | null, options: LibraryOptions, refresh?: boolean) => { trace('create', { name, collectionType: typeof type === 'string' ? types.indexOf(type) : type, options, refresh }); fail('create'); },
    removeVirtualFolder: async <Value>(name: Value, refresh: unknown) => { trace('delete', { name, refresh }); fail('delete'); },
    addMediaPathFromRequest: async (request: import('../../src/library/library-configuration-service.js').LibraryMediaPathRequest) => {
      fail('stop');
      const info = request.PathInfo ?? (request.Path == null ? null : { Path: request.Path });
      if (!info) throw Object.assign(new Error('Missing media path.'), { status: 400 });
      trace('add-path', { name: request.Name, info }); fail('add-path');
    },
    updateMediaPath: async <Value>(name: Value, info: unknown) => trace('update-path', { name, info }),
    removeMediaPathAndRefresh: async <Value>(name: Value, mediaPath: unknown) => { fail('stop'); trace('remove-path', { name, path: mediaPath }); fail('remove-path'); },
    updateLibraryOptions: async (key: unknown, options: LibraryOptions | null) => {
      trace('item', key);
      if (sample.missingItem) return false;
      const directory = path.join(views, 'Library'), current = await optionsStore.bind(fixtureString(key), directory);
      const requested = requireFixture(options, 'library options request');
      for (const info of requireFixture(requested.PathInfos, 'library path infos')) {
        if (current.PathInfos!.some(existing => existing!.Path === info!.Path)) continue;
        trace('shortcut', { directory, info }); fail('shortcut');
      }
      await optionsStore.save(directory, requested); return true;
    },
  };
  const service: typeof initialService & { renameVirtualFolder?: LibraryConfigurationService['renameVirtualFolder']; close?: () => Promise<void> } = initialService;
  if (sample.name.startsWith('rename')) {
    const physicalHost = new LibraryScanHost({ store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryScanHost>[0]>["store"]>>({}), library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryScanHost>[0]>["library"]>>({ validateChildren: async (item, options) => trace('validate-physical', {
      id: item.Id, recursive: options!.recursive, refreshChildMetadata: options!.refreshChildMetadata, allowRemoveRoot: options!.allowRemoveRoot, tokenCanCancel: !!options!.signal }) }),
      itemCreation: testDouble<LibraryScanHost['itemCreation']>({
        withItem: (async (key, operation) => {
          trace('item', key);
          const itemId = fixtureString(key);
          const item = newNativeItemEntity(itemId.endsWith('12') ? 'MediaBrowser.Controller.Entities.Folder'
            : 'MediaBrowser.Controller.Entities.Movies.Movie');
          item.Id = itemId;
          return operation(item);
        }) satisfies ItemCreationService['withItem'],
      }),
      metadataScanner: testDouble<Pick<LibraryMetadataScanService, 'refreshLiveItem' | 'refreshAccessibleChildren'>>({
        async refreshLiveItem(item, options) {
          trace('refresh-physical', { id: item.Id, metadata: options?.MetadataRefreshMode,
            image: options?.ImageRefreshMode, automated: options?.IsAutomated, force: options?.ForceSave, tokenCanCancel: !!options?.signal });
          return { UpdateType: 0, Failures: 0 };
        },
      }),
      topLevelValidation: testDouble<LibraryScanHost['topLevelValidation']>({ supports: () => false }),
    });
    let moves = 0;
    const userRoot = newNativeItemEntity('MediaBrowser.Controller.Entities.UserRootFolder');
    const collection = newNativeItemEntity('MediaBrowser.Controller.Entities.CollectionFolder');
    collection.PhysicalFolderIds = [12, 13, 12].map(index => 'ca2000000000000000000' + String(index).padStart(11, '0'));
    const files = createTestFileSystem(t), rename = files.rename.bind(files);
    files.rename = async (from, to) => {
      trace('move', { from, to });
      let succeeded = false, error: RenameObservation['error'] = null;
      try { fail('move'); if (++moves === 2) fail('move-second'); await rename(from, to); succeeded = true; }
      catch (failure) { error = { name: failureProperty(failure, 'name'), message: failureProperty(failure, 'message') }; throw failure; }
      finally { moveAttempts.push({ from, to, succeeded, error, files: await snapshot(views) }); }
    };
    const host: LibraryConfigurationService['host'] = {
      async getUserRootFolder() { trace('user-root'); return userRoot; },
      async withCachedChildren(_root, operation) {
        return operation({ firstByPath: () => fixtureValue(sample, 'physicalRoot') ? collection : null });
      },
      async withCollectionFolder() { assert.fail('Rename uses the cached collection from the user root.'); },
      refreshPhysicalFolders(value) {
        assert.ok(isNativeItemEntity(value));
        return physicalHost.refreshPhysicalFolders(value);
      },
      clearIgnoreRuleCache: () => trace('clear-ignore'),
    };
    const configuration = new LibraryConfigurationService({
      programDataPath: root, optionsStore, mediaAssets: testDouble<import('../../src/metadata/image-assets.js').MetadataImageAssets>({}),
      host, fileSystem: files,
      lifecycle: { isScanRunning: false, validateTopLibraryFolders: async options => trace('validate-top', options?.removeRoot) },
      monitor: { stop: async () => { trace('stop'); fail('stop'); }, start: async () => trace('start') },
      queueLibraryScan: async () => trace('queue'), sleep: async milliseconds => trace('delay', milliseconds),
    });
    service.renameVirtualFolder = (...args: Parameters<typeof configuration.renameVirtualFolder>) => configuration.renameVirtualFolder(...args);
    service.close = () => configuration.close(); t.after(() => configuration.close());
  }
  const application = await createTestApplication({ configuration: { IsStartupWizardCompleted: !sample.wizard }, authentication, libraryConfiguration: service });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<Error | undefined>(resolve => application.server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${listeningPort(application.server)}${sample.path}`, {
    method: sample.method, headers: { Accept: (fixtureValue(sample, "accept") as string | null | undefined) ?? 'application/json', ...(sample.body !== undefined && { 'Content-Type': sample.contentType ?? 'application/json' }) }, body: sample.body,
  });
  const body = await response.text(); let hasJson = false, jsonBody = null;
  try { jsonBody = JSON.parse(body); hasJson = true; } catch { }
  await service.close?.(); await optionsStore.close();
  const optionsRead = sample.path.startsWith('/Library/VirtualFolders/LibraryOptions')
    ? await coldOptions(root, path.join(views, 'Library')) : null;
  const actual = { name: sample.name, views, beforeFiles, status: response.status, contentType: response.headers.get('content-type'),
    allow: response.headers.get('allow') ?? '', body, hasJson, jsonBody, calls, events, savedOptions, optionsRead,
    injectedFailure, moveAttempts, files: await snapshot(views) };
  await captured.recordCandidate(actual);
  const index = structureInput.cases.indexOf(sample);
  const expected = captured.projections[index], projected = projectStructureObservation(actual, sample);
  if (portableRenameRejections.has(sample.name)) {
    // Managed library names must survive transfer across supported platforms.
    // Keep the native observations and verify rejection before any file or manager operation.
    assert.deepEqual(actual.calls, []);
    assert.deepEqual(actual.moveAttempts, []);
    assert.deepEqual(projected, {
      name: sample.name, status: 400, contentType: 'application/json; charset=utf-8', allow: [], hasJson: true,
      body: 'The new name is not a valid library name.', consumerRequests: [], refreshRequests: [], injectedFailure: null,
      beforeFiles: expected.beforeFiles, files: expected.beforeFiles, events: [], savedOptions: null, optionsRead: null,
    });
    return;
  }
  if (sample.name === 'rename-same') {
    const nativeSteps = renameSteps(captured.native.results[index], sample);
    assert.equal(nativeSteps.length, 2);
    assert.deepEqual(renameSteps(actual, sample), nativeSteps);
  }
  if (sample.name === 'rename-case-second-move-failure') {
    const native = captured.native.results[index];
    const nativeSteps = renameSteps(native, sample), nodeSteps = renameSteps(actual, sample);
    assert.deepEqual(nativeSteps.map((move) => move.succeeded), [true, false]);
    assert.equal(nativeSteps[1].error, 'Controlled move-second failure.');
    assert.equal(native.moveAttempts[1].error.type, 'IOException');
    assert.equal(actual.moveAttempts[1].error!.name, 'Error');
    assert.deepEqual(nodeSteps.slice(0, 2), nativeSteps);
    assert.deepEqual(expected.files, nativeSteps[1].files);
    assert.deepEqual(nodeSteps.slice(2), [{ from: nativeSteps[0].to, to: nativeSteps[0].from,
      succeeded: true, error: null, files: expected.beforeFiles }]);
    assert.deepEqual(actual.files, actual.beforeFiles);
    assert.deepEqual(projected, { ...expected, files: expected.beforeFiles });
  } else assert.deepEqual(projected, expected);
});

test('library options XML is read by current Native and Node, continued by Native and reopened by Node', async () => {
  const captured = await currentLibraryStructure(), consumers: Array<{ name: unknown; directory: string }> = [], evidence: Array<{ name: unknown; nodeReadsNative: LibraryOptions; nodeWritten: unknown; beforeBytes: unknown }> = [];
  for (const native of captured.native.results) {
    const file = native.files.find((entry: { path: string }) => entry.path === 'Library/options.xml');
    if (!file) continue;
    assert.equal(file.options.accepted, true, native.name);
    const nativeDirectory = path.join(native.views, 'Library');
    const nativeBytes = await fs.readFile(path.join(nativeDirectory, 'options.xml'));
    assert.equal(nativeBytes.toString('base64'), file.bytesBase64, native.name);
    const nodeReadsNative = await coldOptions(path.dirname(path.dirname(native.views)), nativeDirectory);
    assert.deepEqual(nodeReadsNative, file.options.value, native.name + ' Native XML to Node');
    assert.deepEqual(nodeReadsNative, native.optionsRead, native.name + ' Native public cold read');
    const candidate = captured.candidates.get(native.name); assert.ok(candidate, native.name);
    const candidateFile = candidate.files.find((entry: { path: string }) => entry.path === 'Library/options.xml'); assert.ok(candidateFile, native.name);
    assert.equal(candidateFile.options.accepted, true, native.name);
    const directory = path.join(candidate.views, 'Library');
    assert.equal((await fs.readFile(path.join(directory, 'options.xml'))).toString('base64'), candidateFile.bytesBase64, native.name);
    consumers.push({ name: native.name, directory });
    evidence.push({ name: native.name, nodeReadsNative, nodeWritten: candidateFile.options.value, beforeBytes: candidateFile.bytesBase64 });
  }
  assert.ok(consumers.length > 0, 'Successful options HTTP requests produced real XML.');
  const returned = await captured.continueOptions(consumers);
  for (const row of returned.results) {
    const prior = evidence.find(entry => entry.name === row.name), candidate = captured.candidates.get(row.name);
    assert.equal(row.beforeBytes, prior!.beforeBytes, row.name + ' current Native consumed exact Node-written file');
    assert.equal(row.read.accepted, true, row.name);
    assert.deepEqual(row.read.value, prior!.nodeWritten, row.name + ' Native XML reader');
    assert.deepEqual(row.before, prior!.nodeWritten, row.name + ' Native CollectionFolder reader');
    const expectedAfter = { ...(prior!.nodeWritten as object), ...structureInput.optionsContinuation };
    assert.deepEqual(row.after, expectedAfter, row.name + ' complete Native continuation');
    assert.deepEqual(row.events, [{ libraryPath: row.directory, options: expectedAfter }], row.name + ' public options event');
    const afterBytes = await fs.readFile(path.join(row.directory, 'options.xml'));
    assert.equal(afterBytes.toString('base64'), row.afterBytes, row.name);
    const reopened = await coldOptions(path.dirname(path.dirname(candidate.views)), row.directory);
    assert.deepEqual(reopened, row.after, row.name + ' fresh Node reads Native continuation');
    Object.assign(prior!, { nativeBefore: row.before, nativeAfter: row.after, reopened, afterBytes: row.afterBytes });
  }
  await fs.writeFile(path.join(captured.output, 'options-exchange.json'), JSON.stringify({ actualNativeInstance: false, evidence }, null, 2) + '\n', { flag: 'wx' });
});
