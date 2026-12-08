import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveTvRecordingFolders } from '../../src/library/live-tv-recording-folders.js';
import { liveTvConfigurationReader, type LiveTvConfiguration, type LiveTvConfigurationAccess,
  type LiveTvSaveReservation } from '../../src/core/live-tv-configuration-store.js';
import type { LibraryConfigurationAdmission } from '../../src/library/library-configuration-service.js';
import { parseCollectionTypeOption } from '../../src/library/collection-type-options.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];

const inputFile = new URL('./fixtures/live-tv-recording-folders/input.json', import.meta.url);
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const configurationDefaults = () => liveTvConfigurationReader.defaultConfiguration('livetv');
type VirtualFolder = Awaited<ReturnType<LibraryConfigurationAdmission['getVirtualFolders']>>[number];
type LiveTvOwner = LiveTvConfigurationAccess & LiveTvRecordingFolders['liveTv'];

const folderDefaults = (): VirtualFolder => ({ Name: '', Locations: [], CollectionType: null, LibraryOptions: null, ItemId: null,
  PrimaryImageItemId: null, RefreshProgress: null, RefreshStatus: null });
const normalize = (value: unknown, root: string | RegExp): unknown => Array.isArray(value) ? value.map(entry => normalize(entry, root))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalize(entry, root)] as const))
    : typeof value === 'string' ? value.replaceAll(root, '$ROOT') : value;
const errorDiagnostic = (error: { name?: unknown; code?: unknown; message?: unknown; stack?: unknown; controlStage?: unknown; controlSample?: unknown; cause?: unknown }): Record<string, unknown> => {
  const errorFields = error as Record<string, unknown>;
  return ({ name: errorFields.name, code: errorFields.code, message: errorFields.message, stack: errorFields.stack,
  controlStage: errorFields.controlStage, controlSample: errorFields.controlSample, cause: errorFields.cause && errorDiagnostic(errorFields.cause) });
};

function controls({ sample, dataPath, configuration, folders, calls, errors, hold = async () => {} }: {
  sample: object;
  dataPath: string;
  configuration: LiveTvConfiguration;
  folders: VirtualFolder[];
  calls: Array<{ action: string; value?: unknown }>;
  errors: unknown[];
  hold?: () => Promise<void>;
}) {
  const trace = (action: string, value: unknown = null) => calls.push({ action, value: structuredClone(value) });
  const failure = (stage: string, message: string) => Object.assign(new Error(message), { code: 'EIO', controlStage: stage, controlSample: fixtureValue(sample, "name") });
  const binding = { registrations: 0, closed: false };
  const liveTv: LiveTvOwner = {
    getConfiguration: async () => configuration,
    saveConfiguration: async (value, key) => {
      trace('save', { key, configuration: value });
      if (fixtureValue(sample, "failure") === 'save') throw failure('save', 'Controlled save failure.');
    },
    bindSaveObserver(reserve) {
      binding.registrations++;
      return {
        enqueue() {
          if (binding.closed) return Promise.reject(new Error('Controlled observer is closed.'));
          const reservation = reserve();
          reservation.commit(liveTv);
          return reservation.completion;
        },
        close() { binding.closed = true; },
      };
    },
  };
  const admission: LibraryConfigurationAdmission = {
    async initialize() {},
    release() {},
    getVirtualFolders: async () => {
      trace('get-folders');
      if (fixtureValue(sample, "failure") === 'get-folders') throw failure('get-folders', 'Controlled listing failure.');
      return [...folders];
    },
    addVirtualFolder: async (name, type, options, refresh) => {
      trace('add', { name, type, options, refresh });
      await hold();
      if (fixtureValue(sample, "failure") === 'add') throw failure('add', 'Controlled add failure.');
      assert.ok(typeof name === 'string');
      const locations = (options.PathInfos ?? []).map(info => {
        assert.ok(typeof info?.Path === 'string');
        return info.Path;
      });
      folders.push({ ...folderDefaults(), Name: name, CollectionType: type, Locations: locations });
    },
    removeVirtualFolder: async (name, refresh) => {
      trace('remove-folder', { name, refresh });
      if (fixtureValue(sample, "failure") === 'remove-folder') throw failure('remove-folder', 'Controlled removal failure.');
      for (let index = folders.length - 1; index >= 0; index--) if (folders[index].Name === name) folders.splice(index, 1);
    },
    removeMediaPath: async (name, location) => {
      trace('remove-path', { name, path: location });
      if (fixtureValue(sample, "failure") === 'remove-path') throw failure('remove-path', 'Controlled path removal failure.');
      const folder = folders.find((value) => value.Name === name);
      folder!.Locations = folder!.Locations.filter((value) => value !== location);
    },
  };
  const libraryConfiguration = { admitOperation: () => admission };
  const service = new LiveTvRecordingFolders({ liveTv, libraryConfiguration, dataPath,
    mediaAssets: { stat: async identity => ({ kind: (await stat(identity)).isDirectory() ? 'directory' : 'file' }) },
    queueLibraryScan: () => trace('scan'), onError: error => errors.push(error) });
  return { service, liveTv, libraryConfiguration, binding };
}

test('existing recording folder registration matches the actual native manager and failure prefixes', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 120000,
}, async () => {
  const inputBytes = await readFile(inputFile), samples: typeof import('./fixtures/live-tv-recording-folders/input.json') = JSON.parse(inputBytes.toString('utf8'));
  const output = path.join(validationOutputRoot(), 'live-tv-recording-folders-' + randomUUID());
  const receipt = await recordOracle({ project: 'tests/library/fixtures/live-tv-recording-folders/Oracle.csproj', output,
    args: [fileURLToPath(inputFile), '{output}/native-cases', '{output}/native.json'] });
  const nativeBytes = await readFile(path.join(output, 'native.json')), native = JSON.parse(nativeBytes.toString('utf8'));
  assert.equal(receipt.passed, true);
  assert.equal(native.inputSha256, hash(inputBytes));
  assert.equal(receipt.outputs.find(entry => path.basename(entry.filename) === 'native.json')!.sha256, hash(nativeBytes));
  assert.equal(native.actualRecordingsManager, true);
  assert.equal(native.realDirectoryExistence, true);
  assert.equal(native.controlledConfigurationAndLibraryManager, true);
  assert.equal(native.results.length, samples.length);
  for (const assembly of native.assemblies) assert.match(assembly.sha256, /^[0-9a-f]{64}$/u);
  const comparisons: Array<{ name: string; root: string; actual: unknown; target: unknown; diagnostics: { node: unknown[]; nativeErrors: unknown; unclassified: unknown[] } }> = [];
  for (const sample of samples) {
    const root = path.join(output, 'node-cases', sample.name), dataPath = path.join(root, 'data');
    const map = (value: string) => value.replaceAll('{data}', dataPath).replaceAll('/', path.sep);
    await mkdir(dataPath, { recursive: true });
    for (const directory of sample.directories) await mkdir(map(directory), { recursive: true });
    const configuration = { ...configurationDefaults(), ...structuredClone(sample.configuration) };
    for (const field of (['RecordingPath', 'MovieRecordingPath', 'SeriesRecordingPath'] as const)) if (configuration[field] != null) configuration[field] = map(configuration[field]);
    if (configuration.MediaLocationsCreated != null) configuration.MediaLocationsCreated = configuration.MediaLocationsCreated.map(map);
    const folders = sample.folders.map(folder => ({ ...folderDefaults(), ...structuredClone(folder),
      CollectionType: parseCollectionTypeOption(fixtureValue(folder, 'CollectionType')), Locations: folder.Locations.map(map) }));
    const calls: Array<{ action: string; value?: unknown }> = [], errors: Array<{ name: unknown; code: unknown; message: unknown; stack: unknown; controlStage: unknown; controlSample: unknown; cause: unknown; }> = [], diagnostics: Array<{ phase: string; error: unknown }> = [] as { phase: string; error: Record<string, unknown>; }[];
    const { service } = controls({ sample, dataPath, configuration, folders, calls, errors });
    let phase = 'reconcile';
    (service as WritableTestDouble<typeof service>).onError = (error: { name: unknown; code: unknown; message: unknown; stack: unknown; controlStage: unknown; controlSample: unknown; cause: unknown; }) => {
      errors.push(error);
      diagnostics.push({ phase, error: errorDiagnostic(error) });
    };
    try { await service.reconcile(); } finally { phase = 'close'; await service.close(); phase = 'closed'; }
    const existing = (await readdir(dataPath, { recursive: true, withFileTypes: true })).filter(entry => entry.isDirectory())
      .map(entry => path.relative(dataPath, path.join(entry.parentPath, entry.name))).sort();
    const expected = native.results.find((value: { name: string }) => value.name === sample.name);
    const actual = { calls, configuration, folders, existing };
    const target = { calls: expected.calls, configuration: expected.configuration, folders: expected.folders, existing: expected.existing };
    const unclassified = diagnostics.filter(({ phase, error }) => phase !== 'reconcile'
      || !(sample.failure && fixtureValue(error, "code") === 'EIO' && fixtureValue(error, "controlStage") === sample.failure && fixtureValue(error, "controlSample") === sample.name)
        && !(sample.configuration.MediaLocationsCreated === null && !sample.failure));
    comparisons.push({ name: sample.name, root, actual, target,
      diagnostics: { node: diagnostics, nativeErrors: expected.errors, unclassified } });
    assert.deepEqual(normalize(actual, root), normalize(target, expected.root), sample.name);
    assert.deepEqual(unclassified, [], sample.name + ': unclassified, successful or closing diagnostics must not be hidden.');
  }
  await writeFile(path.join(output, 'comparison.json'), JSON.stringify({ passed: true, phaseAcceptance: false,
    nativeSha256: hash(nativeBytes), comparisons }, null, 2) + '\n', { flag: 'wx' });
});

test('recording folder observer drains admitted work and rejects new reconciliation after close', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const dataPath = path.resolve('isolated-recording-folder-data');
  const calls: Array<{ action: string; value?: unknown }> = [], errors: unknown[] = [], configuration = { ...configurationDefaults(), MovieRecordingPath: path.join(dataPath, 'movies') };
  const { service, libraryConfiguration, binding } = controls({ sample: {}, dataPath, configuration, folders: [], calls, errors,
    hold: async () => { started.resolve(); await release.promise; } });
  let admitted = 0, released = 0;
  (service as WritableTestDouble<typeof service>).admitOperation = () => {
    admitted++;
    return { ...libraryConfiguration.admitOperation(), release() { released++; } };
  };
  // This lifecycle case controls directory access; the native component case
  // above independently compares actual filesystem observations.
  (service as WritableTestDouble<typeof service>).mediaAssets = { stat: async (identity) => ({ kind: identity === configuration.MovieRecordingPath ? 'directory' : 'file' }) };
  service.start(); service.start();
  try {
    assert.equal(binding.registrations, 1);
    await Promise.resolve(); assert.deepEqual(calls, []);
    const pending = service.reconcile();
    assert.equal(admitted, 1, 'The observer captures its library admission before returning to its caller.');
    await started.promise;
    let closed = false;
    const close = service.close().then(() => { closed = true; });
    assert.equal(binding.closed, true);
    await Promise.resolve(); assert.equal(closed, false);
    await service.reconcile();
    release.resolve(); await Promise.all([pending, close]);
    assert.deepEqual(calls.map((value: { action: unknown; }) => value.action), ['get-folders', 'add', 'save']);
    assert.deepEqual(fixtureField(configuration, "MediaLocationsCreated"), [configuration.MovieRecordingPath]);
    assert.deepEqual(errors, []);
    assert.equal(released, 1);
    await service.reconcile(); assert.equal(calls.length, 3);
    assert.equal(admitted, 1);
  } finally { release.resolve(); await service.close(); }
});

test('persistent virtual-folder creation failure stops saving and drains close cleanly', async () => {
  const dataPath = path.resolve('isolated-persistent-failure-data');
  const moviePath = path.join(dataPath, 'movies');
  const configuration = { ...configurationDefaults(), MovieRecordingPath: moviePath };
  const errors = [];
  let addAttempts = 0, saveCount = 0, shouldFail = true;
  const folders: VirtualFolder[] = [];
  let observerReserve: (() => LiveTvSaveReservation) | null = null;
  const liveTv: LiveTvOwner = {
    getConfiguration: async () => configuration,
    saveConfiguration: async value => {
      saveCount++;
      Object.assign(configuration, value);
      if (observerReserve) {
        const child = observerReserve();
        child.commit(liveTv);
      }
    },
    bindSaveObserver(reserve) {
      let active = true;
      const dispatch = (parent?: LiveTvSaveReservation): LiveTvSaveReservation => {
        const reservation = reserve(parent);
        const scopedAccess: LiveTvConfigurationAccess = {
          getConfiguration: async () => configuration,
          saveConfiguration: async value => {
            saveCount++;
            Object.assign(configuration, value);
            const next = dispatch(reservation);
            next.commit(scopedAccess);
          },
        };
        return { ...reservation, commit: () => reservation.commit(scopedAccess) };
      };
      observerReserve = () => dispatch();
      return {
        enqueue() {
          if (!active) return Promise.reject(new Error('closed'));
          const reservation = dispatch();
          reservation.commit(liveTv);
          return reservation.completion;
        },
        close() { active = false; },
      };
    },
  };
  const admission: LibraryConfigurationAdmission = {
    async initialize() {},
    release() {},
    getVirtualFolders: async () => [...folders],
    addVirtualFolder: async (name, type, options) => {
      addAttempts++;
      if (shouldFail) throw Object.assign(new Error('Persistent add failure'), { code: 'EIO' });
      assert.ok(typeof name === 'string');
      const locations = (options.PathInfos ?? []).map(info => {
        assert.ok(typeof info?.Path === 'string');
        return info.Path;
      });
      folders.push({ ...folderDefaults(), Name: name, CollectionType: type, Locations: locations });
    },
    removeVirtualFolder: async () => {},
    removeMediaPath: async () => {},
  };
  const service = new LiveTvRecordingFolders({
    liveTv, libraryConfiguration: { admitOperation: () => admission }, dataPath,
    mediaAssets: { stat: async identity => ({ kind: identity === moviePath ? 'directory' : 'file' }) },
    queueLibraryScan: () => {}, onError: error => errors.push(error),
  });
  service.start();
  await service.reconcile();
  await service.drain();
  // First run records MediaLocationsCreated and triggers one observer follow-up;
  // follow-up sees no change to MediaLocationsCreated and stops without saving.
  assert.equal(saveCount, 1);
  assert.equal(addAttempts, 2);
  assert.equal(errors.length, 2);
  // Once the transient error clears, a subsequent reconcile registers the folder.
  shouldFail = false;
  await service.reconcile();
  await service.drain();
  assert.equal(folders.length, 1);
  assert.deepEqual(folders[0].Locations, [moviePath]);
  assert.equal(saveCount, 1);
  await service.close();
});

for (const code of ['EACCES', 'EPERM', 'permission-denied', 'authentication-required', 'EIO'] as const) {
  test(`DATA-4: transient ${code} stat failure preserves MediaLocationsCreated and existing recording virtual folders`, async () => {
    const dataPath = path.resolve('isolated-recording-transient-error');
    const recordingPath = path.join(dataPath, 'recordings');
    const configuration = { ...configurationDefaults(), RecordingPath: recordingPath, MediaLocationsCreated: [recordingPath] };
    const folders: VirtualFolder[] = [{ ...folderDefaults(), Name: 'Recordings', Locations: [recordingPath] }];
    const calls: Array<{ action: string; value?: unknown }> = [], errors: unknown[] = [];
    const { service } = controls({ sample: {}, dataPath, configuration, folders, calls, errors });
    (service as WritableTestDouble<typeof service>).mediaAssets = {
      stat: async () => { throw Object.assign(new Error(`Simulated ${code}`), { code }); },
    };
    try {
      await service.reconcile();
      assert.equal(errors.length, 1);
      assert.deepEqual(calls, [], 'Transient permission/auth/IO errors must not save config or remove virtual folders.');
      assert.deepEqual(configuration.MediaLocationsCreated, [recordingPath]);
      assert.equal(folders.length, 1);
      assert.deepEqual(folders[0].Locations, [recordingPath]);
    } finally {
      await service.close();
    }
  });
}
