import { fixtureValue } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import type { Server } from 'node:http';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ProbeResult } from '../../src/storage/ffprobe.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { LiveStreamProbe } from '../../src/playback/live-stream-probe.js';
import { readLiveMediaInfoCache } from '../../src/playback/live-stream-info.js';
import { probeLiveRaw } from '../../src/storage/ffprobe.js';
import { NativeHttpInput } from '../../packages/plugin-sdk/live-tv/raw-input.js';
import { md5Guid } from '../../src/core/identity.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';

const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
function wave() {
  const samples = 8000, result = Buffer.alloc(44 + samples * 2);
  result.write('RIFF'); result.writeUInt32LE(result.length - 8, 4); result.write('WAVEfmt ', 8); result.writeUInt32LE(16, 16);
  result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22); result.writeUInt32LE(8000, 24); result.writeUInt32LE(16000, 28);
  result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34); result.write('data', 36); result.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++) result.writeInt16LE((index * 37 % 2000) - 1000, 44 + index * 2);
  return result;
}
const source = (url: string, changes = {}) => ({ Id: 'original-wave', Path: url, Protocol: 'Http', SupportsProbing: true,
  IsInfiniteStream: true, RunTimeTicks: null, AnalyzeDurationMs: 0, RequiredHttpHeaders: { 'X-Original-Input': 'controlled' },
  MediaStreams: [{ Type: 'Video', Index: -1 } as { Type: string; Index: number } & { Language?: string | null; Codec?: string }, { Type: 'Audio', Index: -1 }], ...changes });

test('real ffprobe consumes retained original HTTP bytes through the private bridge, writes typed cache and releases every reader', { timeout: 60000 }, async t => {
  const root = path.join(validationOutputRoot(), 'live-original-ffprobe-' + randomUUID()); await mkdir(root);
  const original = wave(), requests: Array<{ method: undefined | string; route: undefined | string; inputHeader: undefined | string | string[] }> = [] as Array<{ method: string | undefined; route: string | undefined; inputHeader: string | string[] | undefined; }>, calls: Array<{ elapsedMs: number; target: undefined | null | string; result: ProbeResult }> = [] as Array<{ elapsedMs: number; target: string | null | undefined; result: ProbeResult; }>, errors: Array<{ stack: unknown }> = [], readers: Array<{ closes: number; }> = [] as { closes: number; }[], cacheKey = 'original retained wave';
  let input: InstanceType<typeof NativeHttpInput> | undefined, owner: Awaited<ReturnType<NonNullable<typeof input>["acquire"]>> | undefined, probe: InstanceType<typeof LiveStreamProbe> | undefined, server: Server<typeof IncomingMessage, typeof ServerResponse> | undefined, publicUrl: URL | RequestInfo | null | undefined, failure;
  const started = performance.now();
  try {
    server = createServer((request, response) => {
      requests.push({ method: request.method, route: request.url, inputHeader: request.headers['x-original-input'] });
      if (request.headers['x-original-input'] !== 'controlled') { response.writeHead(403); response.end(); return; }
      response.setHeader('Content-Type', 'audio/wav'); response.setHeader('Content-Length', original.length); response.end(original);
    });
    const listener = server;
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve)); const url = 'http://127.0.0.1:' + listeningPort(listener) + '/original.wav';
    let upstreamClosed = 0;
    input = new NativeHttpInput(signal => fetch(url, { signal, headers: { 'X-Original-Input': 'controlled' } }), () => { upstreamClosed++; }, { primeFirstBytes: true });
    owner = await input.acquire(new AbortController().signal);
    probe = new LiveStreamProbe({ cachePath: root, mediaEncoder: await createTestMediaEncoder(t), probeOptions: { timeoutMs: 15000 }, onError: error => errors.push((error as { stack: unknown; })),
      probe: async (target, options) => {
        publicUrl = target;
        const result = await probeLiveRaw(target, options); calls.push({ elapsedMs: performance.now() - started, target, result }); return result;
      } });
    const openRead = async ({ signal }: { signal: AbortSignal }) => {
      const lease = await input!.acquire(signal), record = { closes: 0 }; readers.push(record); let closing;
      const stream = (async function* () { for await (const chunk of lease.stream) yield chunk; })();
      return { stream, close: () => closing ??= (async () => { record.closes++; await lease.close(); })() };
    };
    const item = source(url); await probe.addMediaInfo(item, { cacheKey, openRead });
    assert.equal(calls.length, 1); assert.ok(calls[0].elapsedMs >= 2990); assert.equal(calls[0].result.exitCode, 0);
    assert.equal((fixtureValue(calls[0].result.raw.streams, 0) as Record<string, unknown>).codec_name, 'pcm_s16le'); assert.equal((calls[0].result.raw.format as Record<string, unknown>).format_name, 'wav');
    assert.match((publicUrl as string), /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/u);
    assert.equal((await fetch(publicUrl!)).status, 404, 'The private probe URL is revoked when ffprobe returns.');
    assert.ok(readers.length > 0); assert.ok(readers.every(reader => reader.closes === 1));
    assert.equal(upstreamClosed, 0, 'Private reader completion cannot close the still-owned public reservation.');
    assert.equal(item.MediaStreams.length, 1); assert.equal(item.MediaStreams[0].Type, 'Audio'); assert.equal(item.MediaStreams[0].Index, -1);
    assert.equal(item.MediaStreams[0].Language, null); assert.equal(item.RunTimeTicks, null); assert.equal(item.AnalyzeDurationMs, 3000);
    const filename = path.join(root, 'mediainfo', md5Guid(cacheKey) + '.json'), before = await readFile(filename), typed = (readLiveMediaInfoCache(before) as (undefined | null | import('../../src/playback/live-stream-info.js').LiveMediaInfo) & { MediaStreams: Array<{ Index: unknown; Codec: unknown; LocalizedDefault: unknown; LocalizedExternal: unknown; LocalizedOriginal: unknown }> });
    assert.equal(typed!.MediaStreams![0]!.Index, 0); assert.equal(typed!.MediaStreams![0]!.Codec, 'pcm_s16le');
    assert.deepEqual([typed!.MediaStreams![0]!.LocalizedDefault, typed!.MediaStreams![0]!.LocalizedExternal, typed!.MediaStreams![0]!.LocalizedOriginal], ['Default', 'External', 'Original']);
    assert.equal(typed!.VideoType, undefined, 'An unspecified nullable native VideoType cannot become VideoFile.');
    const hit = source(url); await probe.addMediaInfo(hit, { cacheKey, openRead: () => { throw new Error('A typed cache hit cannot open a byte reader.'); } });
    assert.equal(calls.length, 1); assert.deepEqual(await readFile(filename), before);
    // Native DTO serialization omits nullable properties. Compare every model
    // value at that consumer boundary, retaining the separate exact cache bytes.
    assert.deepEqual(parseLosslessJson(stringifyNativeJson(hit)!), parseLosslessJson(stringifyNativeJson(item)!));
    assert.deepEqual(await readdir(root), ['mediainfo']); assert.deepEqual(requests, [{ method: 'GET', route: '/original.wav', inputHeader: 'controlled' }]);
    await owner.close(); await input.close(); assert.equal(upstreamClosed, 1); assert.deepEqual(errors, []);
    await writeFile(path.join(root, 'receipt.json'), stringifyNativeJson({ passed: true, input: { length: original.length, sha256: sha(original), preparation: 'handwritten PCM WAV, no encoder process' },
      calls, requests, readers, cacheSha256: sha(before), source: item, upstreamClosed, actualFfprobeExecuted: true,
      actualNativeEncoderExecuted: false, publicHttpRoutesCompared: false, recordingOrTranscodingStarted: false, phaseAcceptance: false, releaseAcceptance: false }) + '\n');
  } catch (error) { failure = error; }
  finally {
    for (const resource of [probe, owner, input]) try { await resource?.close(); } catch (error) { failure ??= error; }
    const ownedServer = server;
    if (ownedServer) { ownedServer.closeAllConnections(); await new Promise<void>(resolve => ownedServer.close(() => resolve())); }
    if (failure) await writeFile(path.join(root, 'failure.json'), stringifyNativeJson({ error: failureProperty(failure, 'stack'), requests, calls, readers, publicUrl, errors: errors.map(error => error.stack) }) + '\n');
  }
  if (failure) throw failure;
});

test('real original URL ffprobe forwards required HTTP headers and cancellation closes the process and upstream request', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>(), requests: Array<{ route: undefined | string; key: undefined | string | string[] }> = [] as Array<{ route: string | undefined; key: string | string[] | undefined; }>, controller = new AbortController();
  const bytes = wave(); let server: Server<typeof IncomingMessage, typeof ServerResponse> | undefined;
  try {
    server = createServer((request, response) => {
      requests.push({ route: request.url, key: request.headers['x-original-input'] });
      if (request.headers['x-original-input'] !== 'controlled') { response.writeHead(403); response.end(); return; }
      if (request.url === '/held.wav') { response.once('close', () => disconnected.resolve()); entered.resolve(); return; }
      response.setHeader('Content-Type', 'audio/wav'); response.setHeader('Content-Length', bytes.length); response.end(bytes);
    });
    const listener = server;
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve)); const origin = 'http://127.0.0.1:' + listeningPort(listener);
    const baseOptions = { executable: validationExecutable('ffprobe'), timeoutMs: 10000, requiredHttpHeaders: { 'X-Original-Input': 'controlled' } };
    // SEC-1: unapproved private/loopback URLs must be rejected before reaching upstream.
    await assert.rejects(probeLiveRaw(origin + '/original.wav', baseOptions), /private, loopback, or link-local addresses are not allowed/u);
    assert.equal(requests.length, 0);
    const options = { ...baseOptions, allowedPrivateOrigins: [origin] };
    const result = await probeLiveRaw(origin + '/original.wav', options); assert.equal(result.exitCode, 0); assert.equal((fixtureValue(result.raw.streams, 0) as Record<string, unknown>).codec_name, 'pcm_s16le');
    const pending = probeLiveRaw(origin + '/held.wav', { ...options, signal: controller.signal }); const rejected = assert.rejects(pending, { code: 'cancelled' });
    await Promise.race([entered.promise, pending.then(() => { throw new Error('The held original input unexpectedly completed probing.'); })]);
    controller.abort(); await rejected; await disconnected.promise;
    assert.deepEqual(requests, [{ route: '/original.wav', key: 'controlled' }, { route: '/held.wav', key: 'controlled' }]);
    const managed = new LiveStreamProbe({ cachePath: validationOutputRoot(), mediaEncoder: await createTestMediaEncoder(t),
      tunerHttpOrigins: async hostId => { assert.equal(hostId, 'approved'); return [origin]; } });
    try {
      const selected = source(origin + '/approved.wav');
      await managed.addMediaInfo(selected, { tunerHostId: 'approved', addProbeDelay: false, signal: t.signal });
      assert.equal(selected.MediaStreams.find(stream => stream.Type === 'Audio')!.Codec, 'pcm_s16le');
      assert.ok(requests.some(request => request.route === '/approved.wav' && request.key === 'controlled'));
    } finally { await managed.close(); }
  } finally { controller.abort(); const ownedServer = server;
    if (ownedServer) { ownedServer.closeAllConnections(); await new Promise<void>(resolve => ownedServer.close(() => resolve())); } }
});
