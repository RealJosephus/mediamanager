import { fixtureField } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import path from 'node:path';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { HlsService } from '../../src/playback/hls.js';
import { ProbeReadBridge } from '../../src/storage/probe-bridge.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/hls-reference.json' with { type: 'json' };

const segmentOptions = { SegmentContainer: 'ts', SegmentLength: 6, DeviceId: 'configured-device',
  PlaySessionId: 'configured-session', CurrentRuntimeTicks: 0n, ActualSegmentLengthTicks: 60000000n };
const errorValue = (error: unknown): Record<string, unknown> => {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  return ({ message: errorFields?.message, code: errorFields?.code, status: errorFields?.status, statusCode: errorFields?.statusCode,
  path: errorFields?.path, syscall: errorFields?.syscall,
  cause: errorFields?.cause === undefined ? undefined : errorValue(errorFields.cause),
  errors: errorFields?.errors === undefined ? undefined : errorFields.errors.map(errorValue) });
};
const diagnosticJson = (_key: unknown, value: { name: unknown; [key: string]: unknown }) => value instanceof Error
  ? { name: value.name, ...Object.fromEntries(Object.getOwnPropertyNames(value).map(key => [key, value[key]] as const)) } : value;
async function output(prefix: string) {
  const directory = path.join(validationOutputRoot(), prefix + '-' + randomUUID()); await mkdir(directory, { recursive: true }); return directory;
}
async function eventually<Result>(operation: () => Result) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { const value = await operation(); if (value) return value; await delay(10); }
  assert.fail('The accepted HLS operation did not reach its observable file or reader boundary.');
}
async function ownedFiles(root: string) {
  const files: Array<string> = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('mediamanager-hls-')) continue;
    for (const name of await readdir(path.join(root, entry.name))) files.push(path.join(root, entry.name, name));
  }
  return files;
}
async function firstSegment(root: string) { return (await ownedFiles(root)).find(filename => path.basename(filename) === 'segment0.ts'); }
async function closeServer(server: { closeAllConnections: () => unknown; listening: boolean; close: (arg: (error: unknown) => void) => unknown }) {
  if (!server) return; server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve, reject) => server.close((error: unknown) => error ? reject(error) : resolve()));
}

test('HLS fixes the accepted job root across awaits, switches new jobs and keeps an old HTTP reader and URL usable', { timeout: 30000 }, async t => {
  const directory = await output('hls-configured-roots'), rootA = path.join(directory, 'A'), rootB = path.join(directory, 'B');
  for (const root of [rootA, rootB]) { await mkdir(root); await writeFile(path.join(root, 'keep.txt'), Buffer.from('unrelated ' + path.basename(root))); }
  const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') });
  const selected = Promise.withResolvers<void>(), continuePath = Promise.withResolvers<void>(), diagnostics: unknown[] = [];
  let currentRoot = rootA, firstPath = true, heldResponse: http.ServerResponse<http.IncomingMessage> & { req: http.IncomingMessage; } | undefined, heldFinished = false, server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>;
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'), getCacheDirectory: async () => {
    const root = currentRoot;
    if (firstPath) { firstPath = false; selected.resolve(); await continuePath.promise; }
    await mkdir(root, { recursive: true }); return root;
  }, onError: error => diagnostics.push(error) });
  const requests: Array<{ url: undefined | string; completed: boolean }> = [] as Array<{ url: string | undefined; completed: boolean; }>;
  t.after(async () => {
    continuePath.resolve(); heldResponse?.destroy();
    try { await hls.close(); } finally { try { await closeServer(server); } finally { await fixture.close(); } }
  });
  server = http.createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    const held = url.searchParams.has('hold') && !heldResponse;
    if (held) { heldResponse = response; response.cork(); }
    const controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
    request.once('aborted', abort); response.once('close', abort);
    try { await hls.segment(reference.source, '/source.mkv', segmentOptions, 0, request, response, { signal: controller.signal }); }
    catch (error) { diagnostics.push(error); if (!response.headersSent) { response.statusCode = 503; response.end(); } else response.destroy(); }
    finally {
      request.removeListener('aborted', abort); response.removeListener('close', abort);
      requests.push({ url: request.url, completed: response.writableFinished }); if (held) heldFinished = true;
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${listeningPort(server)}`, headers = { 'User-Agent': 'configured-root-reader' };
  const oldUrl = origin + '/segment0.ts?hold=1';
  const oldRead = fetch(oldUrl, { headers }).then(async response => ({ status: response.status, bytes: Buffer.from(await response.arrayBuffer()) }));
  oldRead.catch(() => {});
  await selected.promise; currentRoot = rootB; continuePath.resolve();
  await eventually(() => heldResponse?.writableNeedDrain);
  const fileA = await eventually(() => firstSegment(rootA)), bytesA = await readFile(fileA);
  assert.equal(bytesA.length, reference.records.find(value => value.name === 'ts')!.segments[0].size);
  const next = await fetch(origin + '/segment0.ts', { headers }), bytesB = Buffer.from(await next.arrayBuffer());
  assert.equal(next.status, 200); assert.deepEqual(bytesB, bytesA);
  const fileB = await eventually(() => firstSegment(rootB)); assert.deepEqual(await readFile(fileB), bytesB);
  assert.equal(path.dirname(path.dirname(fileA)), rootA); assert.equal(path.dirname(path.dirname(fileB)), rootB);
  assert.equal(heldFinished, false); assert.deepEqual(await readFile(fileA), bytesA);
  heldResponse!.uncork(); const old = await oldRead; assert.equal(old.status, 200); assert.deepEqual(old.bytes, bytesA);
  const reusedUrl = await fetch(oldUrl, { headers }); assert.equal(reusedUrl.status, 200);
  assert.deepEqual(Buffer.from(await reusedUrl.arrayBuffer()), bytesA);
  await hls.stop('configured-device', 'configured-session');
  assert.deepEqual(await ownedFiles(rootA), []); assert.deepEqual(await ownedFiles(rootB), []);
  await Promise.all([hls.close(), hls.close()]);
  assert.deepEqual(await readdir(rootA), ['keep.txt']); assert.deepEqual(await readdir(rootB), ['keep.txt']);
  for (const root of [rootA, rootB]) assert.equal((await readFile(path.join(root, 'keep.txt'))).toString(), 'unrelated ' + path.basename(root));
  assert.ok(requests.every(request => request.completed));
  t.diagnostic(inspect({ diagnostics }, { depth: null }));
});

test('HLS initialization can read a nonzero-start job while its input lease is still closing', { timeout: 30000 }, async t => {
  const directory = await output('hls-seek-init');
  const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') });
  const bridge = new ProbeReadBridge(fixture.vfs);
  const releaseLease = Promise.withResolvers<void>();
  let hls: InstanceType<typeof HlsService>, server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>, closingLease = false, exited = false;
  t.after(async () => {
    releaseLease.resolve();
    try { await hls?.close(); }
    finally { try { await closeServer(server); } finally { try { await bridge.close(); } finally { await fixture.close(); } } }
  });
  const leaseInput = bridge.lease.bind(bridge);
  bridge.lease = async (...args) => {
    const lease = await leaseInput(...args);
    return { ...lease, release: async () => {
      closingLease = true; await releaseLease.promise; await lease.release();
    } };
  };
  const processes: Array<{ pid: number | undefined; args: string[]; }> = [] as import('../../src/playback/hls.js').HlsProcessEvent[], errors: unknown[] = [];
  hls = new HlsService({ vfs: fixture.vfs, bridge, mediaEncoder: await createTestMediaEncoder(t),
    getEncodingOptions: () => defaultConfiguration('encoding'), getCacheDirectory: () => directory,
    onProcess: event => processes.push(event), onProgress: ({ phase }) => { if (phase === 'exit') exited = true; } });
  server = http.createServer(async (request, response) => {
    const index = Number(request.url!.slice(1));
    const options = { ...segmentOptions, SegmentContainer: 'mp4', CurrentRuntimeTicks: BigInt(Math.max(index, 0)) * 60000000n };
    try { await hls.segment(reference.source, '/source.mkv', options, index, request, response, { signal: t.signal }); }
    catch (error) { errors.push(error); response.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  const seek = await fetch(origin + '/2', { signal: t.signal });
  assert.equal(seek.status, 200); assert.ok((await seek.arrayBuffer()).byteLength > 0);
  await eventually(() => closingLease);
  const files = await ownedFiles(directory), names = files.map(filename => path.basename(filename));
  const firstFragment = files.find(filename => path.basename(filename) === 'segment2.mp4');
  assert.ok(firstFragment);
  assert.ok(!names.includes('segment0.mp4'));

  const init = await fetch(origin + '/-1', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(5000)]) });
  assert.equal(init.status, 200);
  const initBytes = Buffer.from(await init.arrayBuffer());
  assert.equal(initBytes.toString('ascii', 4, 8), 'ftyp');
  await unlink(firstFragment);
  const afterPrune = await fetch(origin + '/-1', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(5000)]) });
  assert.equal(afterPrune.status, 200);
  assert.deepEqual(Buffer.from(await afterPrune.arrayBuffer()), initBytes);
  assert.equal(exited, false);
  assert.equal(processes.length, 1);
  assert.deepEqual(errors, []);
  releaseLease.resolve();
  await eventually(() => exited);
  await hls.stop(segmentOptions.DeviceId, segmentOptions.PlaySessionId);
  assert.deepEqual(await ownedFiles(directory), []);
});

test('HLS close waits for an accepted current-path callback and prevents a late job after that callback creates its root', { timeout: 30000 }, async t => {
  const directory = await output('hls-path-admission'), root = path.join(directory, 'selected-root');
  const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') }), entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  let server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>, acceptedError;
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'), getCacheDirectory: async () => {
    entered.resolve(); await proceed.promise; await mkdir(root); return root;
  } });
  t.after(async () => {
    proceed.resolve(); try { await hls.close(); }
    finally { try { await closeServer(server); } finally { await fixture.close(); } }
  });
  server = http.createServer(async (request, response) => {
    try { await hls.segment(reference.source, '/source.mkv', segmentOptions, 0, request, response); }
    catch (error) { acceptedError = error; response.statusCode = 503; response.end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const accepted = fetch(`http://127.0.0.1:${listeningPort(server)}/segment0.ts`).then(async response => {
    await response.arrayBuffer(); return response.status;
  }); accepted.catch(() => {});
  await entered.promise;
  const first = hls.close(), second = hls.close(); let completed = false;
  Promise.all([first, second]).then(() => { completed = true; }, () => { completed = true; });
  await immediate(); assert.equal(completed, false, 'Both close calls still await the accepted directory operation.');
  await assert.rejects(hls.initialize(), { code: 'closed' });
  proceed.resolve(); assert.equal(await accepted, 503); await Promise.all([first, second]); assert.equal(fixtureField(acceptedError, "code"), 'cancelled');
  assert.equal((await stat(root)).isDirectory(), true); assert.deepEqual(await readdir(root), []);
});

test('an actual current-path mkdir failure is preserved by HLS initialize and final close', async t => {
  const directory = await output('hls-path-error'), root = path.join(directory, 'file-root'); await writeFile(root, 'original file bytes');
  const fixture = await extractionFixture({}); let initializationFailure: unknown, closingFailure: unknown;
  const hls = new HlsService({ vfs: fixture.vfs, mediaEncoder: await createTestMediaEncoder(t), getEncodingOptions: () => defaultConfiguration('encoding'), getCacheDirectory: async () => {
    await mkdir(root, { recursive: true }); return root;
  } });
  t.after(async () => {
    try { await assert.rejects(hls.close(), error => { closingFailure = error; assert.deepEqual(errorValue(error), errorValue(initializationFailure)); return true; }); }
    finally {
      try { await writeFile(path.join(directory, 'failures.json'), JSON.stringify({ initializationFailure, closingFailure }, diagnosticJson, 2) + '\n'); }
      finally { await fixture.close(); }
    }
  });
  await assert.rejects(hls.initialize(), error => { initializationFailure = error; assert.ok(failureProperty(error, 'code')); assert.equal(failureProperty(error, 'path'), root); return true; });
  await assert.rejects(hls.close(), error => { closingFailure = error; assert.deepEqual(errorValue(error), errorValue(initializationFailure)); return true; });
  assert.equal((await readFile(root)).toString(), 'original file bytes');
});

test('a real HLS lease release followed by a reported failure still removes its own output and preserves the complete failure', { timeout: 30000 }, async t => {
  const directory = await output('hls-release-error'), root = path.join(directory, 'A'); await mkdir(root); await writeFile(path.join(root, 'keep.txt'), 'original');
  const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') }), bridge = new ProbeReadBridge(fixture.vfs);
  const originalLease = bridge.lease.bind(bridge), released = Promise.withResolvers<void>();
  const cause = Object.assign(new Error('Controlled release failure cause.'), { code: 'fixture-hls-release-cause' });
  const failure = Object.assign(new Error('Controlled failure after the real HLS source lease released.', { cause }), { code: 'fixture-hls-release' });
  let leaseUrl: string | undefined, server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>, closingFailure: { message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; path?: unknown; syscall?: unknown; cause: unknown; errors: unknown[]; } | undefined;
  bridge.lease = async (...args) => {
    const lease = await originalLease(...args); leaseUrl = lease.url;
    return { ...lease, async release() { await lease.release(); released.resolve(); throw failure; } };
  };
  const diagnostics: unknown[] = [], hls = new HlsService({ vfs: fixture.vfs, bridge, mediaEncoder: await createTestMediaEncoder(t), getCacheDirectory: async () => root,
    getEncodingOptions: () => defaultConfiguration('encoding'), onError: error => diagnostics.push(error) });
  const checkFailure = (error: { message?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; path?: unknown; syscall?: unknown; cause: unknown; errors: unknown[]; }) => { closingFailure = error; assert.deepEqual(errorValue(error), errorValue(failure)); return true; };
  t.after(async () => {
    try { await assert.rejects(hls.close(), checkFailure); }
    finally {
      try { await writeFile(path.join(directory, 'failures.json'), JSON.stringify({ configuredFailure: failure, closingFailure, diagnostics }, diagnosticJson, 2) + '\n'); }
      finally { try { await closeServer(server); } finally { try { await bridge.close(); } finally { await fixture.close(); } } }
    }
  });
  server = http.createServer(async (request, response) => {
    try { await hls.segment(reference.source, '/source.mkv', segmentOptions, 0, request, response); }
    catch (error) { diagnostics.push(error); if (!response.headersSent) { response.statusCode = 503; response.end(); } else response.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/segment0.ts`), bytes = Buffer.from(await response.arrayBuffer());
  if (response.status === 200) assert.equal(bytes.length, reference.records.find(value => value.name === 'ts')!.segments[0].size);
  else assert.equal(response.status, 503);
  await released.promise;
  const originalOutput = await eventually(() => firstSegment(root));
  assert.equal((await readFile(originalOutput)).length, reference.records.find(value => value.name === 'ts')!.segments[0].size);
  const revoked = await fetch(leaseUrl!); assert.equal(revoked.status, 404); await revoked.arrayBuffer();
  await assert.rejects(hls.close(), checkFailure);
  assert.deepEqual(await readdir(root), ['keep.txt']); assert.equal((await readFile(path.join(root, 'keep.txt'))).toString(), 'original');
});
