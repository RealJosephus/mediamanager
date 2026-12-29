import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';


import type { BinaryLike } from 'node:crypto';
import { observationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { LiveProbeSource } from '../../src/playback/live-stream-probe.js';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { LiveStreamsService } from '../../src/playback/live-streams.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { createTestApplication } from '../helpers/application.ts';
import { md5Guid } from '../../src/core/identity.js';
import { inspect } from 'node:util';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE;
const inputFile = new URL('./fixtures/live-stream-retained/input.json', import.meta.url);
const inputBytes = await readFile(inputFile), input: typeof import('./fixtures/live-stream-retained/input.json') = JSON.parse(inputBytes.toString('utf8'));
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const bytesFor = (value: { length: number; seed: number }) => Buffer.from(Array.from({ length: value.length }, (_value, index) => (index * 37 + value.seed) & 255));
const providerId = md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider'), serviceId = md5Guid('Jellyfin.LiveTv.DefaultLiveTvService');
const channelId = 'a9c00000000000000000000000000001';
const unusedPort = () => new Promise<ReturnType<typeof listeningPort>>((resolve, reject) => { const server = createServer();
  server.once('error', reject).listen(0, '127.0.0.1', () => { const port = listeningPort(server);
    server.close(error => error ? reject(error) : resolve(port)); }); });
const portAvailable = (port: number | undefined) => new Promise<boolean>(resolve => { const server = createServer();
  server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true))); });
const missingRoute = '/LiveTv/LiveStreamFiles/missing/stream.ts';
async function requestHttp(origin: string, route: string, { token, method = 'GET' }: { token?: string; method?: string } = {}) {
  const response = await fetch(origin + route, { method, signal: AbortSignal.timeout(30000),
    headers: { Accept: 'application/json', ...(token ? { Authorization: 'MediaBrowser Token="' + token + '"' } : {}) } });
  const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString('utf8');
  let value;
  try { if (text) value = JSON.parse(text); } catch { /* Preserve complete non-JSON failure bodies. */ }
  return { status: response.status, headers: Object.fromEntries(response.headers), contentType: response.headers.get('content-type'),
    contentLength: response.headers.has('content-length') ? Number(response.headers.get('content-length')) : null,
    acceptRanges: response.headers.get('accept-ranges'), contentRange: response.headers.get('content-range'),
    bytes: bytes.length, sha256: hash(bytes), base64: bytes.toString('base64'), text, value };
}
function problemObservation(wire: { value: unknown; status: unknown; contentType: unknown; contentLength: unknown; acceptRanges: unknown; contentRange: unknown }) {
  const value = (structuredClone(wire.value) as { traceId: string });
  assert.equal(wire.status, 404); assert.equal(fixtureValue(value, "status"), 404);
  assert.equal(typeof value.traceId, 'string'); assert.ok(value.traceId.length > 0);
  value.traceId = '$validated-request-trace';
  return { status: wire.status, contentType: wire.contentType, contentLength: wire.contentLength,
    acceptRanges: wire.acceptRanges, contentRange: wire.contentRange, value };
}
async function observeMissingHttp(playback: ReturnType<typeof createTestPlaybackService>, diagnostics: unknown[]) {
  const application = await createTestApplication({ configuration: { UICulture: 'en-US' }, playback,
    authentication: { async authenticate() { return { IsAuthenticated: false }; },
      authorize() { assert.fail('The retained byte route must remain public.'); } },
    onError: error => diagnostics.push(failureProperty(error, 'message')) });
  let port: ReturnType<typeof listeningPort> | undefined;
  try {
    await new Promise<void>((resolve, reject) => application.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    port = listeningPort(application.server);
    return await requestHttp('http://127.0.0.1:' + port, missingRoute);
  } finally {
    application.beginClose(); await application.drainRequests();
    await new Promise<void>((resolve, reject) => application.server.close(error => error ? reject(error) : resolve()));
    if (port != null) assert.equal(await portAvailable(port), true);
  }
}
class Response extends Writable {
  declare statusCode: number;
  declare headers: { set: (arg1: string, arg2: unknown) => unknown; get: (arg: string) => undefined | null | string; has: (arg: string) => unknown };
  declare headersSent: boolean;
  declare chunks: Array<Buffer<ArrayBuffer>>;

  constructor() { super({ highWaterMark: 1 }); this.statusCode = 200; this.headers = new Map(); this.headersSent = false; this.chunks = []; }
  setHeader(name: string, value: string | number | readonly string[]) { this.headers.set(name.toLowerCase(), value); return this; }
  override _write(chunk: ArrayLike<number> | { valueOf(): ArrayLike<number>; }, _encoding: unknown, done: () => void) { this.headersSent = true; this.chunks.push(Buffer.from(chunk)); setImmediate(done); }
}

async function observe(sample: typeof input['controllerCases'][number], bytes: Buffer<ArrayBuffer>, native: { publicId: string; refresh: { missingError: { status: number } }; lookups: { slice: (arg1: number, arg2: number) => Array<{ id: string; found: unknown; error: { status?: unknown } }> } }) {
  const owners: Array<{ reader: boolean; reads: number; bytes: number; closed: boolean; closes: number; offset: number; }> = [] as { reader: boolean; reads: number; bytes: number; closed: boolean; closes: number; offset: number; }[], diagnostics: string[] = [], response = new Response();
  const request = new IncomingMessage(new Socket());
  request.method = sample.method;
  request.headers = sample.range ? { range: sample.range } : {};
  const completed = finished(response); void completed.catch(() => {});
  let streams: InstanceType<typeof LiveStreamsService> | undefined, failed = false, failure: AggregateError | undefined, result: { name: typeof sample.name; openedSource?: (Awaited<ReturnType<NonNullable<typeof streams>["open"]>>)['MediaSource']; status?: unknown; contentType?: unknown; contentLength?: number | null; acceptRanges?: unknown; contentRange?: unknown; bytes?: (Buffer<ArrayBuffer>)['length']; sha256?: ReturnType<typeof hash>; readers?: { reads: number; bytes: number; closes: number; }[]; consumerCountAfterResult?: ({ LiveStreamId: string; UniqueId: string; ConsumerCount: number; TunerHostId: string | null; ReaderCount: number; })['ConsumerCount']; readerCountAfterResult?: ({ LiveStreamId: string; UniqueId: string; ConsumerCount: number; TunerHostId: string | null; ReaderCount: number; })['ReaderCount']; originalOwnerReads?: number[]; publicLookups?: unknown; diagnostics?: string[]; http?: typeof missingHttp; controller?: typeof missingController; explicitCancellation?: { responseDestroyed: boolean; readerReleased: boolean; } ; [key: string]: unknown; } | undefined, missingHttp: Awaited<ReturnType<typeof observeMissingHttp>> | undefined, missingController: { status: unknown; body: unknown } | undefined;
  const source = { Id: 'retained-source', Protocol: 'Http', Path: 'http://127.0.0.1/controlled-original',
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false, MediaStreams: [] };
  const sharing = Object.freeze({ get enabled() { return owners.some(owner => !owner.reader && !owner.closed); }, retain: () => lease() });
  function lease({ reader = false, signal }: { reader?: boolean; signal?: AbortSignal } = {}) {
    const owner = { reader, reads: 0, bytes: 0, closed: false, closes: 0, offset: 0 }; owners.push(owner);
    const stream = { [Symbol.asyncIterator]() { return this; }, async next() {
      signal?.throwIfAborted(); if (owner.closed) return { done: true };
      owner.reads++;
      if (sample.cancelAfter != null && owner.offset >= sample.cancelAfter) {
        request.emit('aborted'); signal?.throwIfAborted(); throw new Error('Cancellation did not reach the controlled reader.');
      }
      if (owner.offset >= bytes.length) return { done: true };
      const end = Math.min(bytes.length, owner.offset + 127, sample.cancelAfter ?? bytes.length);
      const chunk = bytes.subarray(owner.offset, end); owner.offset = end; owner.bytes += chunk.length;
      return { done: false, value: chunk };
    }, async return() { return { done: true }; } };
    return Object.freeze({ mode: 'native', mediaSource: structuredClone(source), tunerHostId: 'controlled-retained', sharing, stream,
      async forkRead(options: { signal: unknown; }) { return lease({ reader: true, signal: (options.signal as undefined | AbortSignal) }); },
      async close() { if (owner.closed) return; owner.closed = true; owner.closes++; } });
  }
  try {
    let probes = 0;
    streams = new LiveStreamsService(testDouble<NonNullable<ConstructorParameters<typeof LiveStreamsService>[0]>>({ tuners: { name: 'Emby',
      async getChannelStreamMediaSources() { return [{ mode: 'native', mediaSource: structuredClone(source) }]; }, async getChannelStream() { return lease(); } },
      library: { itemCreation: { async getItemById(id: string) { assert.equal(id.replaceAll('-', ''), channelId);
        return testDouble<NonNullable<import('../../src/library/live-tv-media-sources.js').LiveTvChannelItem>>({ Id: channelId, Type: 'LiveTvChannel', ChannelType: 'TV', ExternalId: 'retained', ServiceName: 'Emby' }); } } },
      probe: { async addMediaInfo<Source extends LiveProbeSource>(source: Source, options?: { refreshTracks?: boolean }) {
        if (!options?.refreshTracks) return source;
        probes++;
        return Object.assign(source, { Id: 'do-not-publish', LiveStreamId: 'do-not-publish', RunTimeTicks: 4321,
          Container: 'mpegts', Bitrate: 192000, MediaStreams: [{ Type: 'Audio', Index: 3, BitRate: 192000 }] });
      } }, getLocalApiUrl: () => 'http://127.0.0.1:1', onError: error => diagnostics.push(inspect(error, { depth: null })) }));
    const opened = await streams.open({ OpenToken: providerId + '_LiveTvChannel_' + channelId + '_' + source.Id });
    assert.equal(opened.MediaSource.LiveStreamId, native.publicId);
    const unique = streams.snapshot()[0].UniqueId;
    assert.equal(typeof unique, 'string'); assert.ok(unique.length > 0); assert.equal(streams.snapshot()[0].ConsumerCount, 1);
    const publicLookups: Array<{ found: boolean; status: unknown; source: unknown }> = [];
    for (const expected of native.lookups.slice(0, 5)) {
      let found = false, status = null, value = null;
      try { value = streams.getLiveStream(expected.id); found = value?.Id === source.Id; }
      catch (error) { status = failureProperty(error, 'status'); }
      assert.equal(found, expected.found); assert.equal(status, expected.error?.status ?? null);
      if (found) assert.deepEqual(value, opened.MediaSource);
      publicLookups.push({ found, status, source: value });
    }
    assert.equal(streams.snapshot()[0].ConsumerCount, 1);
    const updated = await streams.getLiveStreamMediaInfo(native.publicId.toUpperCase(), { isAdmin: true });
    const refresh = { probes, Id: updated.Id, LiveStreamId: updated.LiveStreamId, RunTimeTicks: updated.RunTimeTicks ?? null,
      Bitrate: updated.Bitrate, Container: updated.Container, MediaStreams: updated.MediaStreams };
    const { missingError, ...expected } = native.refresh;
    assert.deepEqual(refresh, expected);
    assert.deepEqual(streams.getLiveStream(native.publicId), updated);
    assert.equal(missingError.status, 404);
    await assert.rejects(streams.getLiveStreamMediaInfo('missing', { isAdmin: true }), { status: missingError.status });
    assert.equal(probes, 1);
    const playback = createTestPlaybackService({ getLiveStreams: () => streams });
    const selected = sample.missing ? 'missing' : sample.upperUnique ? unique.toUpperCase() : unique;
    const delivery = observationVariants(playback.liveStreamFile(selected, sample.container));
    if (typeof delivery.send === 'function') await delivery.send(request, testDouble<ServerResponse>(response));
    else {
      assert.equal(sample.missing, true); assert.equal(delivery.status, 404);
      missingController = { status: delivery.status, body: delivery.body };
      missingHttp = await observeMissingHttp(playback, diagnostics);
      assert.deepEqual(problemObservation({ ...missingHttp, value: delivery.body }), problemObservation(missingHttp));
      response.end();
    }
    const outcome = await Promise.allSettled([completed]);
    if (sample.cancelAfter == null) assert.equal(outcome[0].status, 'fulfilled');
    else assert.equal(outcome[0].status, 'rejected', 'A deliberately aborted live consumer must not be reported as completed.');
    const payload = missingHttp ? Buffer.from(missingHttp.base64, 'base64') : Buffer.concat(response.chunks), readers = owners.filter(owner => owner.reader);
    result = { name: sample.name, openedSource: opened.MediaSource, status: missingHttp?.status ?? response.statusCode, contentType: missingHttp?.contentType ?? response.headers.get('content-type') ?? null,
      contentLength: missingHttp ? missingHttp.contentLength : response.headers.has('content-length') ? Number(response.headers.get('content-length')) : null,
      acceptRanges: missingHttp ? missingHttp.acceptRanges : response.headers.get('accept-ranges') ?? null,
      contentRange: missingHttp ? missingHttp.contentRange : response.headers.get('content-range') ?? null,
      bytes: payload.length, sha256: hash(payload), readers: readers.map(owner => ({ reads: owner.reads, bytes: owner.bytes, closes: owner.closes })),
      consumerCountAfterResult: streams.snapshot()[0].ConsumerCount, readerCountAfterResult: streams.snapshot()[0].ReaderCount,
      originalOwnerReads: owners.filter(owner => !owner.reader).map(owner => owner.reads), publicLookups, refresh, diagnostics: [...diagnostics] };
    if (missingHttp) { result.http = missingHttp; result.controller = missingController; }
    if (sample.cancelAfter != null) result.explicitCancellation = { responseDestroyed: response.destroyed, readerReleased: readers.every(owner => owner.closed) };
    assert.equal(result.consumerCountAfterResult, 1); assert.equal(result.readerCountAfterResult, 0);
    assert.ok(readers.every(owner => owner.closed));
    await streams.closeLiveStream(native.publicId.toUpperCase()); assert.deepEqual(streams.snapshot(), []);
    assert.ok(owners.every(owner => owner.closed));
  } catch (error) { failed = true; failure = (error as undefined | AggregateError); if (missingHttp) result ??= { name: sample.name, http: missingHttp, controller: missingController }; }
  finally {
    response.destroy();
    await Promise.allSettled([completed]);
    const cleanup: Array<Error> = [];
    try { await streams?.close(); } catch (error) { cleanup.push((error as Error)); }
    if (owners.some(owner => !owner.closed)) cleanup.push(new Error('A retained source or reader survived close.'));
    if (cleanup.length) {
      failure = new AggregateError([...(failed ? [failure] : []), ...cleanup], 'Retained source cleanup failed.', { cause: failed ? failure : cleanup[0] });
      failed = true;
    }
  }
  return { result, failed, failure, owners };
}

test('retained live bytes match actual controller and progressive result with independent reader ownership', { skip: !enabled, timeout: 300000 }, async t => {
  const output = path.join(validationOutputRoot(), 'live-stream-retained-' + randomUUID()); await mkdir(output);
  const publication = await createPrivateFilterOutput(path.join(output, 'native-http')); await mkdir(publication.root);
  const privateRoot = path.join(output, 'private-inputs');
  const initialReport = { cases: [] as Array<{ name: string; actual: (Awaited<ReturnType<typeof observe>>)['result']; native: unknown; owners: (Awaited<ReturnType<typeof observe>>)['owners']; passed: boolean }>, cleanup: [] as Array<{ nativeHttp?: unknown; nativeHttpClosed?: boolean; error?: unknown; protectedInputsUnchanged?: boolean; privateInputsRemoved?: boolean }>, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    preparation?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    nativeLookups?: unknown;
    nativeExplicitTimeout?: unknown;
    nativePreparedFiles?: unknown;
    nativeMissingHttp?: Awaited<ReturnType<typeof requestHttp>>;
    inputSha256?: ReturnType<typeof hash>;
    nativeOutputSha256?: ReturnType<typeof hash>;
    error?: ReturnType<typeof failureProperty>;
    passed?: boolean;
    boundary?: string;
  } = initialReport; let current: Awaited<ReturnType<typeof currentNativeReference>> | undefined, nativeHost: ReturnType<NonNullable<typeof current>["start"]> | undefined, nativePort: Awaited<ReturnType<typeof unusedPort>>, nativeOrigin: string, failure;
  const stopNative = async () => {
    if (!nativeHost) return;
    const receipt = await nativeHost.stop(async () => (await requestHttp(nativeOrigin, '/System/Shutdown', { method: 'POST', token: current!.accessToken })).status,
      () => portAvailable(nativePort));
    nativeHost = undefined; report.cleanup.push({ nativeHttp: receipt });
    assert.ok(receipt.cleanShutdown && receipt.pidGone && receipt.portAvailable);
  };
  try {
    current = await currentNativeReference(); publication.addSecret(current.accessToken); report.preparation = current.preparation;
    report.sourceBindings = await current.sourceBindings(['Emby.Server.Implementations/Library/MediaSourceManager.cs',
      'Jellyfin.Api/Controllers/LiveTvController.cs', 'MediaBrowser.Controller/Streaming/ProgressiveFileStream.cs',
      'MediaBrowser.Controller/Library/ILiveStream.cs', 'MediaBrowser.Controller/Library/IDirectStreamProvider.cs',
      'src/Jellyfin.LiveTv/TunerHosts/LiveStream.cs', 'src/Jellyfin.LiveTv/TunerHosts/SharedHttpStream.cs',
      'MediaBrowser.Common/Configuration/EncodingConfigurationExtensions.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']);
    const receipt = await recordOracle({ project: 'tests/playback/fixtures/live-stream-retained/Oracle.csproj', output: path.join(output, 'native'),
      args: [fileURLToPath(inputFile), '{output}/native.json', privateRoot] });
    assert.equal(receipt.passed, true);
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = JSON.parse(nativeBytes.toString('utf8')), bytes = bytesFor(input.payload);
    assert.equal(native.inputSha256, hash(inputBytes)); assert.equal(native.payloadSha256, hash(bytes));
    assert.equal(native.publicId, providerId + '_' + serviceId + '_retained-source');
    assert.equal(receipt.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const name of ['actualRetainedMediaSourceManager', 'actualLiveTvController', 'actualFileStreamResultExecutor', 'actualProgressiveFileStream', 'controlledMemoryLiveStream']) assert.equal(native[name], true);
    assert.equal(native.sharedHttpStreamOpened, false); assert.equal(native.tunerOrRecordingStarted, false); assert.equal(native.nativeEfOpened, false);
    for (const assembly of native.assemblies) assert.equal(hash(await readFile(assembly.filename)), assembly.sha256);
    assert.deepEqual(native.results.map((value: { name: unknown }) => value.name), input.controllerCases.map(value => value.name));
    assert.deepEqual(native.lookups.slice(0, 3).map((value: { found: unknown }) => value.found), [true, true, false]);
    assert.equal(native.lookups[3].error.status, 400); assert.equal(native.lookups[4].error.status, 400);
    assert.equal(native.lookups[5].directProvider, false);
    assert.equal(native.timeout.first, bytes.length); assert.equal(native.timeout.eof, 0); assert.equal(native.timeout.sha256, hash(bytes));
    report.nativeLookups = native.lookups; report.nativeExplicitTimeout = native.timeout;
    report.nativePreparedFiles = native.fileCases;
    for (const [index, sample] of input.fileCases.entries()) {
      const expected = native.fileCases[index], prepared = bytesFor(sample);
      assert.equal(expected.actualBaseLiveStreamGetStream, true); assert.equal(expected.inputUnchanged, true);
      assert.equal(expected.preparedSourceSha256, hash(prepared));
      if (sample.missing) {
        assert.equal(expected.error.status, 404); assert.equal(expected.bytes, 0); assert.equal(expected.sha256, hash(Buffer.alloc(0)));
      }
      else {
        const offset = sample.ageSeconds > 10 && prepared.length >= 20000 ? prepared.length - 20000 : 0;
        assert.equal(expected.position, offset); assert.equal(expected.bytes, prepared.length - offset); assert.equal(expected.sha256, hash(prepared.subarray(offset)));
      }
    }
    const referenceRoot = path.join(publication.root, 'reference');
    await cp(current.sourceRoot, referenceRoot, { recursive: true,
      filter: filename => !path.relative(current!.sourceRoot, filename).replaceAll('\\', '/').startsWith('log/') });
    await mkdir(path.join(referenceRoot, 'log'), { recursive: true });
    nativePort = await unusedPort(); nativeOrigin = 'http://127.0.0.1:' + nativePort;
    await current.prepareClone(referenceRoot, nativePort);
    nativeHost = current.start({ referenceRoot, outputRoot: publication.root, label: 'native-missing-wire', origin: nativeOrigin });
    await nativeHost.ready(); report.nativeMissingHttp = await requestHttp(nativeOrigin, missingRoute);
    problemObservation(report.nativeMissingHttp); await stopNative();
    for (const sample of input.controllerCases) await t.test(sample.name, { timeout: 30000 }, async () => {
      const expected = native.results.find((value: { name: string }) => value.name === sample.name), observed = await observe(sample, bytes, native);
      const initialRecord = { name: sample.name, actual: observed.result, native: expected, owners: observed.owners, passed: false };
      const record: typeof initialRecord & { error?: ReturnType<typeof failureProperty> } = initialRecord; report.cases.push(record);
      try {
        if (observed.failed) throw observed.failure;
        if (sample.missing) {
          assert.deepEqual(problemObservation(observed.result!.http!), problemObservation(report.nativeMissingHttp!));
          assert.equal(expected.status, 404); assert.equal(expected.contentType, null); assert.equal(expected.contentLength, null);
          assert.equal(expected.acceptRanges, null); assert.equal(expected.contentRange, null);
          assert.equal(expected.bytes, 0); assert.equal(expected.sha256, hash(Buffer.alloc(0)));
          assert.equal(observed.result!.consumerCountAfterResult, expected.consumerCountAfterResult);
        } else {
          const fields = ['status', 'contentType', 'contentLength', 'acceptRanges', 'contentRange', 'bytes', 'sha256', 'consumerCountAfterResult'];
          assert.deepEqual(Object.fromEntries(fields.map(name => [name, observed.result![name]] as const)), Object.fromEntries(fields.map(name => [name, expected[name]] as const)));
        }
        assert.equal(expected.actualProgressive, !sample.missing);
        if (sample.cancelAfter != null) { assert.equal(expected.requestAborted, true);
          assert.ok(expected.executionFailure != null || expected.contextAborted === true);
          assert.deepEqual(observed.result!.explicitCancellation, { responseDestroyed: true, readerReleased: true }); }
        record.passed = true;
      } catch (error) { record.error = failureProperty(error, 'stack'); throw error; }
    });
    report.inputSha256 = hash(inputBytes); report.nativeOutputSha256 = hash(nativeBytes);
  } catch (error) { failure = error; report.error = failureProperty(error, 'stack'); }
  finally {
    try { await stopNative(); } catch (error) { failure ??= error; report.cleanup.push({ nativeHttpClosed: false, error: failureProperty(error, 'message') }); }
    if (current) try { await current.finish(); report.cleanup.push({ protectedInputsUnchanged: true }); }
    catch (error) { failure ??= error; report.cleanup.push({ protectedInputsUnchanged: false, error: failureProperty(error, 'message') }); }
    try { assert.equal(path.dirname(privateRoot), output); assert.equal(path.basename(privateRoot), 'private-inputs'); await rm(privateRoot, { recursive: true, force: true }); report.cleanup.push({ privateInputsRemoved: true }); }
    catch (error) { failure ??= error; report.cleanup.push({ privateInputsRemoved: false, error: failureProperty(error, 'message') }); }
    report.passed = !failure && report.cases.length === input.controllerCases.length && report.cases.every(value => value.passed);
    report.boundary = 'Actual retained MediaSourceManager lookup, LiveTvController, MVC FileStreamResult executor and ProgressiveFileStream over controlled memory ILiveStream; base LiveStream.GetStream reads prewritten private fixture inputs only. Node executes actual public registry, PlaybackService and BinaryResult with controlled tuner/probe and writable response component. Missing identity additionally compares complete same-run actual Native and Node public HTTP ProblemDetails, preserving raw wire bodies and validating request-specific trace IDs before full JSON comparison. Positive retained bytes do not claim native host/auth/model binding, SharedHttpStream.Open, spool, packet-copy, physical tuner, recording or final release acceptance.';
    await writeFile(path.join(output, 'comparison.json'), filterEvidenceJson(report, new Set([current?.accessToken].filter((value): value is NonNullable<typeof value> => Boolean(value)))));
    await publication.publishAndClose();
  }
  if (failure) throw publication.publicError(failure);
  assert.equal(report.passed, true);
});
