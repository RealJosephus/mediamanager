import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PathLike } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { LiveTvCountriesClient } from '../../plugins/schedules-direct/countries.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE;
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x00, 0x7d, 0x0a]);
const other = Buffer.from('raw replacement, not parsed as JSON\0\n');
const b64 = (bytes: Buffer<ArrayBuffer> | NonSharedBuffer) => bytes.toString('base64');
const actualUrl = 'https://json.schedulesdirect.org/20141201/available/countries';
const cases = () => [
  { name: 'download-memory-forever', actions: [{ bytesBase64: b64(payload) } as { bytesBase64: ReturnType<typeof b64> } & { status?: never }, { bytesBase64: b64(other), cacheBase64: b64(other), ageDays: 20 } as { bytesBase64: ReturnType<typeof b64>; cacheBase64: ReturnType<typeof b64>; ageDays: number } & { status?: never },
    { bytesBase64: b64(other), deleteCache: true } as { bytesBase64: ReturnType<typeof b64>; deleteCache: boolean } & { status?: never }, { bytesBase64: b64(other), restart: true } as { bytesBase64: ReturnType<typeof b64>; restart: boolean } & { status?: never }] },
  { name: 'fresh-malformed-cache', actions: [{ cacheBase64: b64(payload), bytesBase64: b64(other) } as { cacheBase64: ReturnType<typeof b64>; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }, { deleteCache: true, bytesBase64: b64(other) } as { deleteCache: boolean; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }] },
  { name: 'fresh-empty-cache', actions: [{ cacheBase64: '', bytesBase64: b64(payload) } as { cacheBase64: string; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }, { bytesBase64: b64(other) } as { bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }] },
  { name: 'future-cache-is-fresh', actions: [{ cacheBase64: b64(payload), ageDays: -10, bytesBase64: b64(other) }] },
  { name: 'seven-day-cache-is-stale', actions: [{ cacheBase64: b64(other), ageDays: 7, bytesBase64: b64(payload) }] },
  { name: 'failed-http-does-not-cache', actions: [{ status: 503, bytesBase64: b64(other) } as { status: number; bytesBase64: ReturnType<typeof b64> } & { restart?: never }, { bytesBase64: b64(payload) } as { bytesBase64: ReturnType<typeof b64> } & { restart?: never }, { bytesBase64: b64(other) }] },
  { name: 'parent-file-write-failure', actions: [{ parentFile: true, bytesBase64: b64(payload) } as { parentFile: boolean; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }, { removeParentFile: true, bytesBase64: b64(other) } as { removeParentFile: boolean; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }] },
  { name: 'cache-directory-write-failure', actions: [{ cacheDirectory: true, bytesBase64: b64(payload) } as { cacheDirectory: boolean; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }, { removeDirectory: true, bytesBase64: b64(other) } as { removeDirectory: boolean; bytesBase64: ReturnType<typeof b64> } & { status?: never; restart?: never }] },
];
const errorDiagnostic = (error: { name: unknown; message: unknown; code: unknown; status: unknown; httpStatus: unknown; }) => ({ name: error.name, message: error.message, code: error.code, status: error.status, httpStatus: error.httpStatus });
const countryValues = (sample: { observations: Array<{ writable?: boolean; values?: unknown; error: null | { name: unknown; message: unknown; code: unknown; status: unknown; httpStatus: unknown; } }> }) => ({ ...sample, observations: sample.observations.map((observation) => {
  const { writable: _streamCanWrite, ...values } = observation;
  return { ...values, error: observation.error != null };
}) });

async function serverFixture(t: import('node:test').TestContext, handle: RequestListener<typeof IncomingMessage, typeof ServerResponse> | undefined) {
  const sockets = new Map(), server = createServer(handle);
  server.on('connection', socket => {
    const closed = Promise.withResolvers<void>(); sockets.set(socket, closed.promise);
    socket.once('close', () => { sockets.delete(socket); closed.resolve(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve));
    await Promise.all([...sockets.values()]); assert.equal(sockets.size, 0);
  });
  return 'http://127.0.0.1:' + listeningPort(server);
}
async function temp(t: import('node:test').TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-live-tv-countries-'));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('mm-live-tv-countries-')); await fs.rm(root, { recursive: true, force: true }); });
  return root;
}
async function fileExists(filename: PathLike) { try { return !(await fs.stat(filename)).isDirectory(); } catch { return false; } }
async function directoryExists(filename: string) { try { return (await fs.stat(filename)).isDirectory(); } catch { return false; } }
async function prepareAction(cachePath: string, action: ReturnType<typeof cases>[number]['actions'][number]) {
  const filename = path.join(cachePath, 'sd-countries.json');
  if (fixtureValue(action, "removeDirectory") && await directoryExists(filename)) await fs.rmdir(filename);
  if (fixtureValue(action, "removeParentFile") && await fileExists(cachePath)) await fs.unlink(cachePath);
  if (fixtureValue(action, "parentFile")) { await fs.mkdir(path.dirname(cachePath), { recursive: true }); await fs.writeFile(cachePath, 'controlled blocker'); }
  if (fixtureValue(action, "cacheDirectory")) await fs.mkdir(filename, { recursive: true });
  const cacheBase64 = fixtureValue(action, "cacheBase64");
  if (typeof cacheBase64 === "string") {
    await fs.mkdir(cachePath, { recursive: true }); await fs.writeFile(filename, Buffer.from(cacheBase64, 'base64'));
    const modified = new Date(Date.now() - ((fixtureValue(action, "ageDays") as number | null | undefined) ?? 0) * 86400000); await fs.utimes(filename, modified, modified);
  }
  if (fixtureValue(action, "deleteCache")) await fs.unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

test('countries actual native discovery returns unparsed bytes and preserves physical disk/memory/error prefixes with default named HTTP client', { skip: !enabled, timeout: 240000 }, async t => {
  const definitions = cases(), requests: Array<{ name: null | string; index: number; method: undefined | string }> = [] as Array<{ name: string | null; index: number; method: string | undefined; }>;
  const origin = await serverFixture(t, (request, response) => {
    const url = new URL(request.url!, 'http://localhost'), name = url.searchParams.get('name'), index = Number(url.searchParams.get('index'));
    const action = definitions.find(value => value.name === name)?.actions[index];
    if (!action) { response.writeHead(500); response.end(); return; }
    requests.push({ name, index, method: request.method });
    response.writeHead((fixtureValue(action, "status") as number | null | undefined) ?? 200, { 'content-type': 'text/plain' }); response.end(Buffer.from(action.bytesBase64, 'base64'));
  });
  const root = path.join(validationOutputRoot(), 'live-tv-countries-' + randomUUID()); await fs.mkdir(root);
  const input = { origin, cases: definitions }, bytes = Buffer.from(JSON.stringify(input)), inputFile = path.join(root, 'input.json');
  await fs.writeFile(inputFile, bytes, { flag: 'wx' }); const initialReport = { comparisons: [] as Array<{ actual: ReturnType<typeof countryValues>; expected: ReturnType<typeof countryValues>; raw: { actual: unknown; native: unknown } }>, limits: [] as Array<{ actual: unknown; expected: unknown }> };
  const report: typeof initialReport & {
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    worker?: { messages: number; exitCode: undefined; threadExited: boolean; };
    nativeDeleteDirectoryDiagnostic?: unknown;
    nativeSha256?: ReturnType<typeof sha>;
    inputSha256?: ReturnType<typeof sha>;
  } = initialReport; let failure;
  try {
    const current = await currentNativeReference();
    report.sourceBindings = await current.sourceBindings(['src/Jellyfin.LiveTv/Listings/SchedulesDirect.cs', 'Jellyfin.Api/Controllers/LiveTvController.cs', 'MediaBrowser.Common/Net/NamedClient.cs', 'Jellyfin.Server/Startup.cs']);
    const worker = new Worker(new URL('./fixtures/live-tv-countries/oracle-worker.mts', import.meta.url), { trackUnmanagedFds: true,
      workerData: { project: 'tests/core/fixtures/live-tv-countries/Oracle.csproj', output: path.join(root, 'native'), args: [inputFile, '{output}/native.json'] } });
    t.after(async () => { if (worker.threadId !== -1) await worker.terminate(); });
    let messages = 0, exitCode;
    await new Promise<void>((resolve, reject) => {
      let result: { record?: { passed?: boolean }; error?: { message?: string } }, workerError: unknown;
      worker.on('message', value => { messages++; result = value; }); worker.once('error', error => { workerError = error; });
      worker.once('exit', code => {
        exitCode = code;
        if (workerError) { reject(workerError); return; }
        if (code !== 0 || messages !== 1 || result?.record?.passed !== true) { reject(new Error(result?.error?.message ?? 'Country oracle worker exited without one successful receipt.')); return; }
        resolve();
      });
    });
    report.worker = { messages, exitCode, threadExited: worker.threadId === -1 }; assert.deepEqual(report.worker, { messages: 1, exitCode: 0, threadExited: true });
    const nativeBytes = await fs.readFile(path.join(root, 'native/native.json')), native = JSON.parse(nativeBytes.toString('utf8'));
    assert.ok(native.actualSchedulesDirect && native.actualGetAvailableCountries && native.actualLoadDailyLimitDate && native.actualTryDeleteFile && native.actualPhysicalCache);
    assert.equal(native.databaseOwnersOpened, false); assert.equal(native.executorsStarted, false); assert.equal(native.inputSha256, sha(bytes));
    assert.equal(sha(await fs.readFile(native.assembly.filename)), native.assembly.sha256);
    assert.ok(native.deleteDirectoryError, 'The actual native directory delete control must fail.');
    report.nativeDeleteDirectoryDiagnostic = native.deleteDirectoryError;
    assert.equal(native.defaultHttpClientTimeoutMs, 100000);
    report.nativeSha256 = sha(nativeBytes); report.inputSha256 = sha(bytes); requests.length = 0;
    for (const sample of definitions) {
      const cachePath = path.join(root, 'node', sample.name), filename = path.join(cachePath, 'sd-countries.json'), observations: Array<{ index: number; error: null | { name: unknown; message: unknown; code: unknown; status: unknown; httpStatus: unknown; }; value: null | string; disk: null | string; diskDirectory: boolean; parentFile: boolean; requests: number }> = [], opened: Array<{ url: string; clientName: string }> = [] as { url: string; clientName: string; }[];
      let client: ReturnType<typeof open> | undefined, index = 0;
      const open = () => new LiveTvCountriesClient({ cachePath, url: actualUrl, fetch: async (url, options) => {
        assert.equal(url, actualUrl); assert.ok(options.signal instanceof AbortSignal); assert.equal(options.signal.aborted, false);
        opened.push({ url, clientName: 'Default' });
        return fetch(origin + '/countries?name=' + sample.name + '&index=' + index, options);
      } });
      try {
        for (const action of sample.actions) {
          await prepareAction(cachePath, action);
          if (!client || fixtureValue(action, "restart")) { await client?.close(); client = open(); await client.initialize(); }
          let error = null, value: string | null = null;
          try { value = b64(await client.getCountries()); } catch (caught) { error = errorDiagnostic((caught as { name: unknown; message: unknown; code: unknown; status: unknown; httpStatus: unknown; })); }
          observations.push({ index, error, value, disk: await fileExists(filename) ? b64(await fs.readFile(filename)) : null,
            diskDirectory: await directoryExists(filename), parentFile: await fileExists(cachePath), requests: opened.length }); index++;
        }
      } finally { await client?.close(); }
      const actual = { name: sample.name, observations, requests: opened }, expected = native.results.find((value: { name: string }) => value.name === sample.name);
      const actualValues = countryValues(actual), expectedValues = countryValues(expected);
      report.comparisons.push({ actual: actualValues, expected: expectedValues, raw: { actual, native: expected } });
      assert.deepEqual(actualValues, expectedValues, sample.name);
    }
    assert.equal(new Date().toISOString().slice(0, 10), native.today, 'Native and Node date-only samples must run on the same actual UTC day.');
    for (const expected of native.limits) {
      const cachePath = path.join(root, 'node', 'limit-' + expected.kind), filename = path.join(cachePath, 'sd-image-limit.txt'); await fs.mkdir(cachePath, { recursive: true });
      if (expected.fileBefore !== null) await fs.writeFile(filename, Buffer.from(expected.fileBefore, 'base64'));
      const client = new LiveTvCountriesClient({ cachePath, fetch: () => { throw new Error('No HTTP during daily limit observation.'); } });
      try {
        await client.initialize(); const first = await client.isImageDailyLimitActive(), afterInitialize = await fileExists(filename);
        const past = new Date(native.today + 'T00:00:00Z'); past.setUTCDate(past.getUTCDate() - 2); await fs.writeFile(filename, past.toISOString());
        const actual = { ...expected, first, afterInitialize, second: await client.isImageDailyLimitActive(), afterOverwrite: await fileExists(filename) };
        report.limits.push({ actual, expected }); assert.deepEqual(actual, expected, expected.kind);
      } finally { await client.close(); }
    }
    assert.ok(requests.every(value => value.method === 'GET'));
  } catch (error) { failure = error; }
  finally { await fs.writeFile(path.join(root, 'comparison.json'), JSON.stringify({ ...report, passed: !failure, phaseAcceptance: false, releaseAcceptance: false, error: failureProperty(failure, 'stack') }, null, 2) + '\n'); }
  if (failure) throw failure;
});

test('countries returns independent byte snapshots and keeps memory after disk deletion', async t => {
  const root = await temp(t); let calls = 0;
  const origin = await serverFixture(t, (_request, response) => { calls++; response.end(payload); });
  const client = new LiveTvCountriesClient({ cachePath: root, url: origin }); t.after(() => client.close());
  const first = await client.getCountries(); first.fill(0); await fs.unlink(path.join(root, 'sd-countries.json'));
  assert.deepEqual(await client.getCountries(), payload); assert.equal(calls, 1);
});

test('countries retries into the active cache root and retains successful memory bytes after another path change', { timeout: 30000 }, async t => {
  const root = await temp(t), first = path.join(root, 'first'), second = path.join(root, 'second'), third = path.join(root, 'third');
  await fs.mkdir(first); await fs.mkdir(third);
  const originalFile = path.join(first, 'sd-countries.json');
  await fs.writeFile(originalFile, other);
  const stale = new Date(Date.now() - 8 * 86400000); await fs.utimes(originalFile, stale, stale);
  let cachePath = first, status = 503;
  const owners: Array<{ filename: PathLike; closed: boolean; }> = [] as { filename: PathLike; closed: boolean; }[], origin = await serverFixture(t, (_request, response) => { response.writeHead(status); response.end(payload); });
  const fileSystem = { ...fs, async open(filename: PathLike, ...args: Parameters<typeof fs.open> extends [unknown, ...infer Rest] ? Rest : never) {
    const file = await fs.open(filename, ...args), owner = { filename, closed: false }; owners.push(owner);
    return { writeFile: (...values: Parameters<typeof file.writeFile>) => file.writeFile(...values), async close() { await file.close(); owner.closed = true; } };
  } };
  const client = new LiveTvCountriesClient({ get cachePath() { return cachePath; }, fileSystem, url: origin });
  t.after(() => client.close());
  await assert.rejects(client.getCountries(), { code: 'http-error', status: 500, httpStatus: 503 });
  assert.deepEqual(await fs.readFile(originalFile), other);
  cachePath = second; status = 200;
  assert.deepEqual(await client.getCountries(), payload);
  assert.deepEqual(await fs.readFile(path.join(second, 'sd-countries.json')), payload);
  assert.deepEqual(await fs.readFile(originalFile), other);
  await fs.writeFile(path.join(third, 'sd-countries.json'), other); cachePath = third;
  assert.deepEqual(await client.getCountries(), payload);
  assert.deepEqual(await fs.readFile(path.join(third, 'sd-countries.json')), other);
  await client.close();
  assert.ok(owners.every(owner => owner.closed), 'The completed country download must release every actual cache file.');
  await assert.rejects(client.getCountries(), { status: 503 });
});

test('countries retries recoverable filesystem reads and propagates denied access', async t => {
  for (const code of ['EIO', 'EACCES']) await t.test(code, async t => {
    const root = await temp(t), filename = path.join(root, 'sd-countries.json'); await fs.writeFile(filename, other);
    let deletes = 0, requests = 0;
    const origin = await serverFixture(t, (_request, response) => { requests++; response.end(payload); });
    const fileSystem = { ...fs, readFile: (file: PathLike | fs.FileHandle) => file === filename ? Promise.reject(Object.assign(new Error('Controlled read failure'), { code })) : fs.readFile(file),
      unlink: async (file: PathLike) => { deletes++; return fs.unlink(file); } };
    const client = new LiveTvCountriesClient({ cachePath: root, fileSystem, url: origin }); t.after(() => client.close());
    if (code === 'EIO') { assert.deepEqual(await client.getCountries(), payload); assert.equal(deletes, 1); assert.equal(requests, 1); }
    else { await assert.rejects(client.getCountries(), { code }); assert.equal(deletes, 0); assert.equal(requests, 0); assert.deepEqual(await fs.readFile(filename), other); }
  });
});

test('countries failed write leaves truncation prefix and no memory publication, then real HTTP retries', async t => {
  const root = await temp(t), filename = path.join(root, 'sd-countries.json'); await fs.writeFile(filename, other);
  const old = new Date(Date.now() - 8 * 86400000); await fs.utimes(filename, old, old);
  let requests = 0, fail = true, open = 0, close = 0;
  const origin = await serverFixture(t, (_request, response) => { requests++; response.end(payload); });
  const fileSystem = { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args); open++;
    return { writeFile: async (bytes: string | Uint8Array<ArrayBufferLike>) => { if (fail) { fail = false; throw Object.assign(new Error('Controlled write after create'), { code: 'EIO' }); } return handle.writeFile(bytes); },
      close: async () => { close++; await handle.close(); } };
  } };
  const client = new LiveTvCountriesClient({ cachePath: root, fileSystem, url: origin }); t.after(() => client.close());
  await assert.rejects(client.getCountries(), { code: 'EIO' }); assert.deepEqual(await fs.readFile(filename), Buffer.alloc(0)); assert.equal(open, close);
  // A newly truncated cache is fresh, so a cold/memory-empty native client
  // reads those empty bytes rather than downloading again.
  assert.deepEqual(await client.getCountries(), Buffer.alloc(0)); assert.equal(requests, 1);
  await client.close(); await fs.unlink(filename);
  const retry = new LiveTvCountriesClient({ cachePath: root, url: origin }); t.after(() => retry.close());
  assert.deepEqual(await retry.getCountries(), payload); assert.equal(requests, 2);
});

test('countries close aborts a pending HTTP response without publishing a partial cache', async t => {
  const root = await temp(t), entered = Promise.withResolvers<void>(), disconnected = Promise.withResolvers();
  const origin = await serverFixture(t, (_request, response) => {
    response.once('close', disconnected.resolve);
    response.writeHead(200); response.write(payload.subarray(0, 2)); entered.resolve();
  });
  const client = new LiveTvCountriesClient({ cachePath: root, url: origin }); const pending = client.getCountries();
  const rejected = assert.rejects(pending, { status: 503 });
  t.after(() => client.close());
  await entered.promise; const closing = client.close();
  await assert.rejects(client.getCountries(), { status: 503 }); await assert.rejects(client.initialize(), { status: 503 }); await assert.rejects(client.isImageDailyLimitActive(), { status: 503 });
  await Promise.all([closing, rejected, disconnected.promise]);
  assert.equal(await fileExists(path.join(root, 'sd-countries.json')), false);
});

test('countries independent HTTP deadline closes a held body and retains public 500 with upstream status as diagnostics', { timeout: 15000 }, async t => {
  const root = await temp(t), closed = Promise.withResolvers<void>(), signals: AbortSignal[] = []; let mode = 'held';
  const origin = await serverFixture(t, (_request, response) => {
    response.once('close', () => { closed.resolve(); });
    if (mode === 'held') { response.writeHead(200); response.write(payload.subarray(0, 2)); }
    else { response.writeHead(503); response.end(payload); }
  });
  const client = new LiveTvCountriesClient({ cachePath: root, url: origin, timeoutMs: 250,
    fetch: (url, options) => { signals.push(options.signal); return fetch(url, options); } }); t.after(() => client.close());
  await assert.rejects(client.getCountries(), { status: 500 });
  assert.equal(signals[0].aborted, true); assert.equal(signals[0].reason.message, 'The HTTP client request timed out.');
  t.diagnostic(JSON.stringify(errorDiagnostic(signals[0].reason)));
  await closed.promise; assert.equal(await fileExists(path.join(root, 'sd-countries.json')), false);
  mode = 'failure'; await assert.rejects(client.getCountries(), { code: 'http-error', status: 500, httpStatus: 503 });
  assert.equal(signals[1].aborted, false);
});

test('countries concurrent cold requests remain independent and last completion publishes memory', async t => {
  const root = await temp(t), entered = Promise.withResolvers<void>(), firstRelease = Promise.withResolvers<void>(), secondRelease = Promise.withResolvers<void>();
  let requests = 0;
  const origin = await serverFixture(t, async (_request, response) => {
    const ordinal = ++requests; if (requests === 2) entered.resolve();
    await (ordinal === 1 ? firstRelease.promise : secondRelease.promise); response.end(ordinal === 1 ? payload : other);
  });
  const client = new LiveTvCountriesClient({ cachePath: root, url: origin }), first = client.getCountries(), second = client.getCountries();
  t.after(async () => { firstRelease.resolve(); secondRelease.resolve(); await Promise.allSettled([first, second]); await client.close(); });
  await entered.promise; secondRelease.resolve(); assert.deepEqual(await Promise.any([first, second]), other); firstRelease.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(b64).sort(), [b64(payload), b64(other)].sort());
  assert.deepEqual(await client.getCountries(), payload); assert.deepEqual(await fs.readFile(path.join(root, 'sd-countries.json')), payload); assert.equal(requests, 2);
});

test('daily image limit loads once, honors future and clears before expired-delete permission failure', async t => {
  const root = await temp(t), filename = path.join(root, 'sd-image-limit.txt'); let now = new Date('2500-01-01T12:00:00Z'), reads = 0, deletes = 0;
  await fs.writeFile(filename, '2500-01-02T00:00:00.0000000Z');
  const client = new LiveTvCountriesClient({ cachePath: root, now: () => now, fetch: () => { throw new Error('No countries HTTP during image limits.'); },
    fileSystem: { ...fs, readFile: async (...args) => { reads++; return fs.readFile(...args); }, unlink: async () => { deletes++; throw Object.assign(new Error('Controlled denied cleanup'), { code: 'EACCES' }); } } });
  t.after(() => client.close()); await client.initialize(); assert.equal(await client.isImageDailyLimitActive(), true);
  await fs.writeFile(filename, 'not a date'); assert.equal(await client.isImageDailyLimitActive(), true); assert.equal(reads, 1);
  now = new Date('2500-01-03T00:00:00Z'); await assert.rejects(client.isImageDailyLimitActive(), { code: 'EACCES' });
  assert.equal(await client.isImageDailyLimitActive(), false); assert.equal(deletes, 1); assert.equal(reads, 1);
});

test('daily image limit initialization retries an expired IO deletion and propagates non-IO failures', async t => {
  for (const code of ['EIO', 'EACCES']) await t.test(code, async t => {
    const root = await temp(t), filename = path.join(root, 'sd-image-limit.txt'); await fs.writeFile(filename, '2000-01-01T00:00:00.0000000Z'); let deletes = 0;
    const client = new LiveTvCountriesClient({ cachePath: root, fileSystem: { ...fs, unlink: async () => { deletes++; throw Object.assign(new Error('Controlled limit deletion'), { code }); } } });
    t.after(() => client.close());
    if (code === 'EIO') { await client.initialize(); assert.equal(await client.isImageDailyLimitActive(), false); assert.equal(deletes, 2); }
    else { await assert.rejects(client.initialize(), { code }); assert.equal(deletes, 1); }
    assert.equal(await fileExists(filename), true);
  });
});
