import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { LiveTvConfigurationStore, liveTvConfigurationReader as reader } from '../../src/core/live-tv-configuration-store.js';
const failureFields = (error: undefined | Error & { code: string; }) => ({ message: error?.message, code: error?.code ?? null,
  status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? null });
const errorDiagnostic = (error: Error & { code: string; }) => ({ ...error, ...failureFields(error), name: error?.name, stack: error?.stack });

type ConfigurationFileSystem = NonNullable<ConstructorParameters<typeof LiveTvConfigurationStore>[0]>['fileSystem'];

async function fixture(t: import('node:test').TestContext, fileSystem: ConfigurationFileSystem = fs) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'mm-live-tv-store-'));
  const service = new LiveTvConfigurationStore({ configurationDirectoryPath: directory, fileSystem });
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('mm-live-tv-store-'));
    await fs.rm(directory, { recursive: true });
  });
  return { service, filename: path.join(directory, 'livetv.xml'), directory };
}

test('named Live TV reads preserve missing and malformed files and retry an I/O failure', async t => {
  let failRead = false;
  const readFailure = Object.assign(new Error('Controlled configuration read failure.'), { code: 'EIO' });
  const fileSystem = { ...fs, readFile: (filename: string) => failRead
    ? Promise.reject(readFailure) : fs.readFile(filename) };
  const { service, filename, directory } = await fixture(t, fileSystem);
  let phase = 'missing'; const errors: Array<{ phase: string; error: (Error & { code: string; }) | undefined }> = [];
  service.onError = error => errors.push({ phase, error: error as Error & { code: string; } });
  assert.deepEqual(await service.getConfiguration(), reader.defaultConfiguration('livetv'));
  assert.deepEqual(await fs.readdir(directory), [], 'Reading defaults must not create a native configuration file.');
  const original = Buffer.from('<LiveTvOptions><GuideDays>broken</GuideDays></LiveTvOptions>');
  let parseFailure;
  assert.throws(() => reader.parseConfigurationXml(original, 'livetv'), error => { parseFailure = error; return true; });
  await fs.writeFile(filename, original);
  phase = 'malformed';
  assert.deepEqual(await service.getConfiguration('LiveTv'), reader.defaultConfiguration('livetv'));
  assert.deepEqual(await fs.readFile(filename), original);
  await fs.writeFile(filename, '<LiveTvOptions><GuideDays>5</GuideDays></LiveTvOptions>');
  failRead = true; phase = 'read-failure';
  await assert.rejects(service.getConfiguration('LIVETV'), { code: 'EIO' });
  failRead = false; phase = 'recovered';
  assert.equal((await service.getConfiguration('LIVETV'))!.GuideDays, 5);
  assert.equal((await service.getConfiguration('LiveTv'))!.GuideDays, null, 'A recovered live cache stays warm.');
  assert.deepEqual(reader.parseConfigurationXml(await fs.readFile(filename), 'livetv'), {
    ...reader.defaultConfiguration('livetv'), GuideDays: 5
  });
  phase = 'close'; await service.close();
  t.diagnostic(JSON.stringify({ errors: errors.map(({ phase, error }) => ({ phase, error: errorDiagnostic(error!) })) }));
  const allowed = new Map([['malformed', parseFailure], ['read-failure', readFailure]] satisfies [unknown, unknown][]);
  for (const entry of errors) {
    assert.ok(allowed.has(entry.phase), 'Successful reads and normal close must not hide failures.');
    assert.deepEqual(failureFields(entry.error), failureFields(allowed.get(entry.phase)),
      'Only the actual parser or controlled I/O boundary may classify its diagnostics.');
  }
});

test('named Live TV persistence preserves the new live value and file prefix when writing fails', async t => {
  const writeFailure = Object.assign(new Error('Controlled configuration write failure.'), { code: 'EIO' });
  let failWrite = false;
  const fileSystem = { ...fs, async open(...args: Parameters<typeof fs.open>) {
    const file = await fs.open(...args);
    if (!failWrite) return file;
    return { close: () => file.close(), async writeFile(bytes: Buffer) { await file.writeFile(bytes.subarray(0, 40)); throw writeFailure; } };
  } };
  const { service, filename } = await fixture(t, testDouble<typeof fs>(fileSystem));
  const events: Array<(string | number | null | undefined)[]> = [];
  service.on('updating', ({ key, configuration }) => events.push(['updating', key, configuration!.GuideDays]));
  service.on('updated', ({ key, configuration }) => events.push(['updated', key, configuration!.GuideDays]));
  const first = { ...reader.defaultConfiguration('livetv'), GuideDays: 3 };
  await service.saveConfiguration(first);
  assert.equal(await service.getConfiguration(), first);
  const upper = await service.getConfiguration('LIVETV');
  failWrite = true;
  const second = { ...reader.defaultConfiguration('livetv'), GuideDays: 9 };
  await assert.rejects(service.saveConfiguration(second), error => error === writeFailure);
  assert.equal(await service.getConfiguration(), second);
  assert.equal(await service.getConfiguration('LIVETV'), upper);
  assert.equal((await fs.readFile(filename)).length, 40);
  assert.deepEqual(events, [['updating', 'livetv', 3], ['updated', 'livetv', 3], ['updating', 'livetv', 9]]);
  failWrite = false;
  await service.saveConfiguration(first);
  assert.deepEqual(reader.parseConfigurationXml(await fs.readFile(filename), 'livetv'), first);
});

test('a cold configuration key cannot read a file while a save has truncated it', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const fileSystem = { ...fs, async open(...args: Parameters<typeof fs.open>) {
    const file = await fs.open(...args);
    return { close: () => file.close(), async writeFile(bytes: string | Uint8Array<ArrayBufferLike>) { entered.resolve(); await release.promise; await file.writeFile(bytes); } };
  } };
  const { service } = await fixture(t, testDouble<typeof fs>(fileSystem));
  const saved = service.saveConfiguration({ ...reader.defaultConfiguration('livetv'), GuideDays: 6 });
  let cold: ReturnType<typeof service.getConfiguration> | undefined;
  try {
    await entered.promise;
    cold = service.getConfiguration('LiveTv');
    let read = false;
    cold.then(() => { read = true; });
    await Promise.resolve();
    assert.equal(read, false);
    release.resolve();
    await saved;
    assert.equal((await cold)!.GuideDays, 6);
  } finally { release.resolve(); await Promise.allSettled([saved, cold]); }
});

test('a configuration close failure preserves the original write failure', async t => {
  const writeFailure = Object.assign(new Error('Controlled write failure.'), { code: 'ENOSPC' });
  const closeFailure = Object.assign(new Error('Controlled close failure.'), { code: 'EIO' });
  const { service } = await fixture(t, { ...fs, async open(filename, flags) {
    const file = await fs.open(filename, flags);
    return {
      async writeFile() { throw writeFailure; },
      async close() { await file.close(); throw closeFailure; },
    };
  } });
  await assert.rejects(service.saveConfiguration(reader.defaultConfiguration('livetv')), error => {
    assert.equal(failureProperty(error, 'code'), 'ENOSPC');
    assert.equal(failureProperty(error, 'cause'), writeFailure);
    assert.deepEqual(failureProperty(error, 'errors'), [writeFailure, closeFailure]);
    return true;
  });
});

test('named Live TV close drains admitted writes in order and rejects new work', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let writes = 0, closed = 0;
  const fileSystem = { ...fs, async open(...args: Parameters<typeof fs.open>) {
    const file = await fs.open(...args);
    return { async close() { closed++; await file.close(); }, async writeFile(bytes: string | Uint8Array<ArrayBufferLike>) {
      if (++writes === 1) { entered.resolve(); await release.promise; }
      await file.writeFile(bytes);
    } };
  } };
  const { service, filename } = await fixture(t, testDouble<typeof fs>(fileSystem));
  const first = service.saveConfiguration({ ...reader.defaultConfiguration('livetv'), GuideDays: 2 });
  const second = service.saveConfiguration({ ...reader.defaultConfiguration('livetv'), GuideDays: 8 });
  try {
  await entered.promise;
  const finished = [false, false];
  const closing = Promise.all([service.close(), service.close()]
    .map((operation, index) => operation.then(() => { finished[index] = true; })));
  await Promise.resolve();
  assert.deepEqual(finished, [false, false]);
  await assert.rejects(service.getConfiguration(), { status: 503 });
  await assert.rejects(service.saveConfiguration(reader.defaultConfiguration('livetv')), { status: 503 });
  release.resolve();
  await Promise.all([first, second, closing]);
  assert.deepEqual(finished, [true, true]);
  assert.equal(closed, 2);
  assert.equal(reader.parseConfigurationXml(await fs.readFile(filename), 'livetv')!.GuideDays, 8);
  } finally { release.resolve(); await Promise.allSettled([first, second]); }
});
