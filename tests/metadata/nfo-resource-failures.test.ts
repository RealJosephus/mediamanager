import { fixtureObject, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { StorageReadHandle } from '../../src/storage/contracts.js';
import type { RetainDirectoriesOptions } from '../../src/storage/files.js';

import { observationVariants } from '../helpers/observation-variants.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createNfoPlugin } from '../../plugins/nfo/plugin.js';
import { createLocalXmlPlugin } from '../../plugins/local-xml/index.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { StorageRegistry } from '../../src/storage/registry.js';
import { VirtualFileSystem } from '../../src/storage/vfs.js';
import { validationOutputRoot, assertValidationOutputChild } from '../../tools/validation/paths.ts';
import { testFileSystem } from '../storage/plugin-files.ts';

const original = Buffer.from('<movie><title>Original title</title><custom>Keep original bytes</custom></movie>');
const item = { Type: 'Video', Path: '/media/item.mkv', Name: 'Updated title', DateCreated: '2026-01-02T03:04:05Z' };
const rawFailure = (value: Error & { code: string; status: number; statusCode: number; errors: Error[]; }): unknown => value == null || typeof value !== 'object' ? value : Array.isArray(value) ? value.map(rawFailure)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(value), ...(value instanceof Error ? ['name', 'message', 'stack'] : [])])]
    .map(key => [key, rawFailure(((fixtureObject(value))[key] as Error & { code: string; status: number; statusCode: number; errors: Error[]; }))] as const));
const failurePayload = (value: unknown): unknown => {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(failurePayload);
  const error = value instanceof Error;
  return Object.fromEntries(Object.getOwnPropertyNames(value).filter(key => !error || !['name', 'stack'].includes(key))
    .map(key => [key, failurePayload((value as Record<string, unknown>)[key])] as const));
};
const controlledFailure = (message: string, code: string, status: number) => Object.assign(new Error(message, {
  cause: Object.assign(new Error(message + ' original cause.'), { code: 'original-io' }),
}), { code, status, statusCode: status, errors: [new Error(message + ' first detail.'), new Error(message + ' second detail.')] });
const bindMethods = <Target extends object>(target: Target, overrides: Partial<Target>) => new Proxy(target, {
  get(value, key) {
    if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
    const result = Reflect.get(value, key);
    return typeof result === 'function' ? result.bind(value) : result;
  },
});

function failingRead(handle: StorageReadHandle, primary: Error & { code: string; status: number; statusCode: number; errors: Error[]; }, cleanup: Error & { code: string; status: number; statusCode: number; errors: Error[]; }, report: { observations: Array<{ phase: string; failure: unknown }> }) {
  return { ...handle, stream: (async function* () { for await (const part of handle.stream) { yield part.subarray(0, 1); throw primary; } })(),
    async close() {
      await handle.close();
      report.observations.push({ phase: 'sidecar-close-after-real-release', failure: rawFailure(cleanup) });
      throw cleanup;
    } };
}

function movieNfoSaver(plugin: ReturnType<typeof createNfoPlugin>) {
  type Provider = (typeof plugin.providers)[number];
  return requireFixture(plugin.providers.find((provider): provider is Extract<Provider, { kind: 'saver' }> =>
    provider.kind === 'saver' && provider.id === 'MovieNfoSaver'), 'movie NFO saver');
}


test('NFO refuses an oversized sidecar before reading it and closes the opened handle', async () => {
  let closed = false;
  const plugin = createNfoPlugin({ vfs: testDouble<NonNullable<NonNullable<Parameters<typeof createNfoPlugin>[0]>['vfs']>>({
    async stat() { return { kind: 'file' }; },
    async openRead() {
      return { totalSize: 64n * 1024n * 1024n + 1n,
        stream: (async function* () { assert.fail('Read an NFO beyond the supported size.'); })(),
        async close() { closed = true; } };
    },
  }) });
  await assert.rejects(plugin.getMetadata(item), { code: 'invalid-response' });
  assert.equal(closed, true);
});

async function fixture(t: import('node:test').TestContext) {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = path.join(output, 'nfo-resource-' + randomUUID()); assertValidationOutputChild(root);
  const media = path.join(root, 'media'), spoolRoot = path.join(root, 'spool');
  await fs.mkdir(media, { recursive: true }); await fs.mkdir(spoolRoot);
  const filename = path.join(media, 'item.nfo'); await fs.writeFile(filename, original);
  const registry = new StorageRegistry(); registry.registerType('local', configuration => LocalAdapter.open(configuration));
  const spoolOwners = { retained: 0, released: 0 };
  const initialReport = { name: t.name, scope: 'Node NFO provider, real Local VFS sidecar and state spool. Controlled failures occur at the admitted read/write/release boundaries. No Native exception or full server equivalence claim.',
    observations: [] as { phase: string; path?: string; frameBytes?: number; removed?: boolean; failure: unknown; target?: unknown; firstBytesBase64?: unknown }[], cleanup: { spoolOwners } as { spoolOwners: { retained: number; released: number; } } & { storageClosed?: boolean; storageFailure?: ReturnType<typeof rawFailure>; observationFailure?: ReturnType<typeof rawFailure> }, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & { finalSidecarBase64?: string; spoolEntries?: string[] } = initialReport;
  const state = { root, filename, spoolRoot, registry, report, failSpoolCleanup: true,
    cleanupError: controlledFailure('Controlled NFO spool unlink failure.', 'EIO', 503) };
  t.after(async () => {
    const errors = [];
    try { await registry.close(); report.cleanup.storageClosed = true; } catch (error) { errors.push(error); report.cleanup.storageFailure = rawFailure((error as Error & { code: string; status: number; statusCode: number; errors: Error[]; })); }
    try {
      report.finalSidecarBase64 = (await fs.readFile(filename)).toString('base64');
      report.spoolEntries = await fs.readdir(spoolRoot);
      assert.equal(spoolOwners.released, spoolOwners.retained);
    }
    catch (error) { errors.push(error); report.cleanup.observationFailure = rawFailure((error as Error & { code: string; status: number; statusCode: number; errors: Error[]; })); }
    try { await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'NFO resource fixture cleanup failed.', { cause: errors[0] });
  });
  await registry.createInstance('local', 'local', { root: media, writable: true });
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/media', instanceId: 'local', root: '/', capabilities: { create: true, replace: true, delete: true } });
  const fileSystem = bindMethods(testFileSystem, {
    // The XML spool performs its I/O through the retained filesystem.
    retainDirectory(root: string, options: RetainDirectoriesOptions  | undefined) {
      const owner = testFileSystem.retainDirectory(root, options);
      spoolOwners.retained++;
      return {
        fileSystem: bindMethods(owner.fileSystem, {
          async unlink(target: string) {
            const fail = state.failSpoolCleanup && path.basename(target) === 'frame.xml' && path.dirname(path.dirname(target)) === root;
            const frame = fail ? await fs.stat(target) : null;
            await owner.fileSystem.unlink(target);
            if (!frame) return;
            assert.ok(frame.size > 0);
            await assert.rejects(fs.stat(target), { code: 'ENOENT' });
            Object.assign(state.cleanupError, { path: target });
            report.observations.push({ phase: 'spool-unlink-after-real-release', path: target, frameBytes: frame.size,
              removed: true, failure: rawFailure(state.cleanupError) });
            throw state.cleanupError;
          },
        }),
        async close() { await owner.close(); spoolOwners.released++; },
      };
    },
  });
  const plugin = (options: Partial<Parameters<typeof createNfoPlugin>[0]> = {}) => createNfoPlugin({ vfs, spoolRoot, fileSystem, ...options });
  const captureFailure = async (phase: string, operation: () => unknown) => {
    try { await operation(); }
    catch (error) { report.observations.push({ phase, failure: rawFailure((error as Error & { code: string; status: number; statusCode: number; errors: Error[]; })) }); return error; }
    assert.fail('The admitted ' + phase + ' operation should fail.');
  };
  const assertOriginal = async () => {
    assert.deepEqual(await fs.readFile(filename), original);
    assert.deepEqual(await fs.readdir(spoolRoot), []);
  };
  return Object.assign(state, { vfs, plugin, captureFailure, assertOriginal });
}

test('by-name artist NFO uses the instance storage namespace for reads and writes and the identity for monitoring', async t => {
  const state = await fixture(t);
  state.failSpoolCleanup = false;
  const localRoot = path.join(state.root, 'metadata');
  const localPath = path.join(localRoot, 'artists', 'Glacier');
  await fs.mkdir(localPath, { recursive: true });
  const filename = path.join(localPath, 'artist.nfo');
  const artist = { Type: 'MusicArtist', Name: 'Glacier', Path: localPath, DateCreated: item.DateCreated };
  const context = { localRoot, localPath, fileSystem: testFileSystem };
  const plugin = state.plugin({ vfs: testFileSystem.vfs });
  const saver = plugin.providers.find(provider => provider.id === 'ArtistNfoSaver');
  assert.ok(saver?.kind === 'saver');
  await saver.validateSave(artist, context);
  assert.equal(saver.getSavePath(artist, context), testFileSystem.accessPath(filename));
  assert.equal(saver.getMonitorPath(artist, context), filename);
  assert.equal((await plugin.getMetadata(artist, context)).HasMetadata, false);
  assert.equal((await saver.save(artist, context)).changed, true);
  assert.match(await fs.readFile(filename, 'utf8'), /<title>Glacier<\/title>/u);
  const loaded = await plugin.getMetadata(artist, context);
  assert.ok(loaded.HasMetadata);
  assert.equal(loaded.Item.Name, artist.Name);
  assert.equal(await plugin.hasChanged(artist, context), true);
  const other = { ...artist, Path: path.join(state.root, 'elsewhere') };
  await assert.rejects(plugin.save(other, { ...context, localPath: other.Path }), /within its metadata root/u);
  await assert.rejects(plugin.getMetadata(artist, { ...context, accessPath: '/media' }), /mapped metadata directory/u);
  await assert.rejects(plugin.locate(artist, { localRoot, localPath }), /mapped metadata directory/u);
  await state.assertOriginal();
});

test('create-only metadata mounts admit a new NFO and preserve the first published file', async t => {
  const state = await fixture(t);
  state.failSpoolCleanup = false;
  state.vfs.mount({ path: '/first', instanceId: 'local', root: '/', capabilities: { create: true } });
  const saver = movieNfoSaver(state.plugin());
  const movie = { ...item, Path: '/first/new.mkv' };
  await saver!.validateSave(movie);
  const racing = await saver!.prepareSave(movie);
  assert.equal((await saver!.save(movie)).changed, true);
  const filename = path.join(path.dirname(state.filename), 'new.nfo');
  const first = await fs.readFile(filename);
  await assert.rejects(racing.apply(), { code: 'version-changed' });
  await assert.rejects(saver!.validateSave(movie), { code: 'not-supported' });
  await assert.rejects(saver!.save({ ...movie, Name: 'Later edit' }), { code: 'not-supported' });
  assert.deepEqual(await fs.readFile(filename), first);
});

test('NFO and local XML preserve their filenames and honor Windows hidden attributes across saves', async t => {
  const state = await fixture(t);
  state.failSpoolCleanup = false;
  const attributes = process.platform === 'win32'
    ? (await import('koffi')).default.load('kernel32.dll').func('uint32_t __stdcall GetFileAttributesW(const char16_t *)') : null;
  const verify = async (filename: string, title: string, hidden: boolean) => {
    assert.ok((await fs.readFile(filename, 'utf8')).includes(title));
    if (attributes) {
      const value = attributes(path.toNamespacedPath(filename));
      assert.notEqual(value, 0xffffffff); assert.equal((value & 2) === 2, hidden);
    }
  };
  const filename = path.join(path.dirname(state.filename), 'new.nfo');
  const movie = { ...item, Path: '/media/new.mkv' }, nfo = state.plugin();
  await nfo.save(movie, { saveMetadataHidden: true });
  await verify(filename, movie.Name, true);
  if (attributes) await fs.chmod(filename, 0o444);
  await nfo.save({ ...movie, Name: 'Edited title' }, { saveMetadataHidden: false });
  await verify(filename, 'Edited title', false);

  const folder = path.join(state.root, 'set'), xml = path.join(folder, 'collection.xml');
  await fs.mkdir(folder);
  const saver = observationVariants(createLocalXmlPlugin({ fileSystem: testFileSystem }).providers.find(value => value.id === 'BoxSetXmlSaver'));
  const collection = { Type: 'BoxSet', Path: folder, Name: 'Collection', DateCreated: item.DateCreated };
  const context = { localRoot: state.root, localPath: folder, getPeople: async () => [],
    prepareLinkedXmlItems: async () => ({ manualCount: 0n, async *pages() {}, async close() {} }) };
  await saver!.save!(collection, { ...context, saveMetadataHidden: true });
  await verify(xml, collection.Name, true);
  await saver!.save!({ ...collection, Name: 'Edited collection' }, { ...context, saveMetadataHidden: false });
  await verify(xml, 'Edited collection', false);
});

function assertCombined(error: unknown, primary: Error & { code: string; status: number; statusCode: number; errors: Error[]; } | { message: string; code: string; details: {}; }, cleanup: Error & { code: string; status: number; statusCode: number; errors: Error[]; } | AggregateError, message: string) {
  assert.deepEqual(failurePayload(error), {
    message, cause: failurePayload(primary), errors: [failurePayload(primary), failurePayload(cleanup)],
    ...Object.fromEntries(['code', 'status', 'statusCode'].map(key => [key, failureProperty(primary, key)] as const).filter(([, value]) => value !== undefined)),
  });
}

const spoolFailure = <Value>(error: Value) => new AggregateError([error], 'The XML spool could not be completely released.');

test('NFO read failure and handle release failure remain one owned failure without changing the sidecar', { timeout: 30000 }, async t => {
  const state = await fixture(t);
  const primary = controlledFailure('Controlled NFO sidecar read failure.', 'io', 507);
  const cleanup = controlledFailure('Controlled NFO read handle close failure.', 'EIO', 503);
  const vfs = bindMethods(state.vfs, {
    async openRead(...args: Parameters<NonNullable<typeof state.vfs>['openRead']>) {
      const handle = await state.vfs.openRead(...args);
      return failingRead(handle, primary, cleanup, state.report);
    },
  });
  const error = await state.captureFailure('provider-read', () => state.plugin({ vfs }).getMetadata(item));
  assertCombined(error, primary, cleanup, 'NFO read and resource cleanup failed.');
  await state.assertOriginal();
});

for (const phase of ['prepare', 'apply']) test('NFO ' + phase + ' snapshot cannot turn a composite read and close failure into a missing file', { timeout: 30000 }, async t => {
  const state = await fixture(t); state.failSpoolCleanup = false;
  const primary = controlledFailure('Controlled NFO opened sidecar read loss.', 'not-found', 404);
  const cleanup = controlledFailure('Controlled NFO opened sidecar release failure.', 'EIO', 503);
  let failRead = phase === 'prepare';
  const vfs = bindMethods(state.vfs, {
    async openRead(...args: Parameters<NonNullable<typeof state.vfs>['openRead']>) {
      const handle = await state.vfs.openRead(...args);
      return failRead ? failingRead(handle, primary, cleanup, state.report) : handle;
    },
  });
  const saver = movieNfoSaver(state.plugin({ vfs }));
  let operation: () => Promise<unknown> = () => saver.prepareSave(item);
  if (phase === 'apply') {
    const prepared = await saver!.prepareSave(item); failRead = true;
    operation = () => prepared.apply();
  }
  const error = await state.captureFailure(phase + '-file-snapshot', operation);
  assertCombined(error, primary, cleanup, 'NFO read and resource cleanup failed.');
  await state.assertOriginal();
});

test('NFO cancellation after preparation preserves its full reason when real spool cleanup also fails', { timeout: 30000 }, async t => {
  const state = await fixture(t), controller = new AbortController();
  const primary = controlledFailure('Controlled NFO request cancellation.', 'request-cancelled', 499);
  const saver = movieNfoSaver(state.plugin());
  const error = await state.captureFailure('prepare-cancelled', () => saver!.prepareSave(item, {
    signal: controller.signal, getPeople: async () => { controller.abort(primary); return []; },
  }));
  assertCombined(error, primary, spoolFailure(state.cleanupError), 'NFO preparation and resource cleanup failed.');
  await state.assertOriginal();
});

test('a local NFO replacement preserves the previous document when the spool fails after its first bytes', async t => {
  const state = await fixture(t);
  state.failSpoolCleanup = false;
  state.vfs.mount({ path: '/atomic', instanceId: 'local', root: '/', capabilities: { create: true, replace: true, atomicReplace: true } });
  let interrupted = false;
  const vfs = bindMethods(state.vfs, { write(target, stream, options) {
    assert.ok(!(stream instanceof Uint8Array), 'The actual save streams its owned XML spool.');
    async function* partial() {
      for await (const chunk of stream) {
        assert.ok(chunk instanceof Uint8Array);
        yield chunk.subarray(0, 1);
        interrupted = true;
        throw new Error('Interrupted spool read');
      }
    }
    return state.vfs.write(target, partial(), options);
  } });
  await assert.rejects((state.plugin({ vfs }).save({ ...item, Path: '/atomic/item.mkv' }) as Promise<unknown>));
  assert.equal(interrupted, true);
  await state.assertOriginal();
  assert.deepEqual(await fs.readdir(path.dirname(state.filename)), ['item.nfo']);
});

test('NFO admitted upload failure keeps its complete payload before real spool cleanup failure', { timeout: 30000 }, async t => {
  const state = await fixture(t), primary = controlledFailure('Controlled NFO upload failure.', 'upload-failed', 507);
  const vfs = bindMethods(state.vfs, {
    async write(target, stream) {
      assert.ok(!(stream instanceof Uint8Array), 'The actual save streams its owned XML spool.');
      for await (const bytes of stream) {
        state.report.observations.push({ phase: 'admitted-upload', target, firstBytesBase64: Buffer.from(bytes).toString('base64'), failure: rawFailure(primary) });
        break;
      }
      throw primary;
    },
  });
  const error = await state.captureFailure('provider-save', () => state.plugin({ vfs }).save(item));
  assertCombined(error, primary, spoolFailure(state.cleanupError), 'NFO save and resource cleanup failed.');
  await state.assertOriginal();
});

test('NFO real external-write conflict survives spool cleanup failure and preserves the external bytes', { timeout: 30000 }, async t => {
  const state = await fixture(t);
  const saver = movieNfoSaver(state.plugin());
  const prepared = await saver!.prepareSave(item);
  const external = Buffer.from('<movie><title>External update</title><custom>External bytes</custom></movie>');
  await state.vfs.write('/media/item.nfo', external, { overwrite: true });
  const error = await state.captureFailure('apply-external-conflict', () => prepared.apply());
  const primary = { message: 'The NFO file changed before saving.', code: 'version-changed', details: {} };
  assertCombined(error, primary, spoolFailure(state.cleanupError), 'NFO save and resource cleanup failed.');
  assert.deepEqual(await fs.readFile(state.filename), external);
  assert.deepEqual(await fs.readdir(state.spoolRoot), []);
});

test('NFO successful upload remains committed when only the real spool release reports a failure', { timeout: 30000 }, async t => {
  const state = await fixture(t);
  const error = await state.captureFailure('save-release-only', () => state.plugin().save(item));
  assert.deepEqual(failurePayload(error), failurePayload(spoolFailure(state.cleanupError)));
  assert.equal(fixtureValue(await state.plugin().getMetadata(item), 'Item', 'Name'), item.Name);
  assert.deepEqual(await fs.readdir(state.spoolRoot), []);
});
