import { requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';


import { testDouble } from '../helpers/test-double.ts';
import type { Server } from 'node:http';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { RecordingTimerEdit } from '../../src/library/live-tv-series-schedule.js';
import type { LiveTvTimersService, RecordingTimer } from '../../src/library/live-tv-timers-service.js';
import { decodeLiveTvDocument } from '../../src/library/live-tv-state.js';
import type { LiveTvTunerLease, LiveTvTunerProvider, TunerStreamRequest } from '../../src/plugins/tuner-provider-types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LiveTvDvr } from '../../src/library/live-tv-dvr.js';
import { LiveTvTunerService } from '../../src/library/live-tv-tuner-service.js';
import { LiveStreamsService } from '../../src/playback/live-streams.js';
import { addLiveMediaInfo } from '../../src/playback/live-stream-probe.js';
import { md5Guid } from '../../src/core/identity.js';
import { inspect } from 'node:util';

const channelId = '123456781234123412341234567890ab';
const token = (original: string) => md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider') + '_LiveTvChannel_' + channelId + '_' + original;
const source = () => ({ Id: 'fixed-source', Path: 'http://127.0.0.1:1/original.ts', Protocol: 'Http',
  SupportsTranscoding: true, SupportsDirectPlay: true, SupportsDirectStream: true, SupportsProbing: false, RequiresOpening: true,
  RequiredHttpHeaders: {}, MediaStreams: [{ Type: 'Video', Index: 1, Width: 1920 }, { Type: 'Audio', Index: 2, BitRate: 128000 }] });
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

interface InputRecord {
  closed: boolean;
  closes: number;
  started: PromiseWithResolvers<void>;
  closing: PromiseWithResolvers<void>;
  pending: PromiseWithResolvers<IteratorReturnResult<undefined>>;
  offset: number;
  gate?: { promise: PromiseLike<void> };
}

interface InputOptions {
  bytes?: boolean;
  firstChunk?: { promise: PromiseLike<void> };
  readStarted?: PromiseWithResolvers<void>;
}

function input({ bytes = false, firstChunk, readStarted }: InputOptions = {}) {
  const records: InputRecord[] = [];
  let stopped = false;
  const sharing = { get enabled() { return !stopped && records.some(record => !record.closed); }, retain: () => acquire() };
  function acquire(): LiveTvTunerLease {
    const record: InputRecord = { closed: false, closes: 0, started: Promise.withResolvers<void>(), closing: Promise.withResolvers<void>(),
      pending: Promise.withResolvers<IteratorReturnResult<undefined>>(), offset: 0 };
    records.push(record);
    const iterator = { [Symbol.asyncIterator]() { return this; }, next() {
      record.started.resolve(); readStarted?.resolve();
      if (record.offset++ > 0) return record.pending.promise;
      const part = { done: false as const, value: Buffer.from([0, 255, 71, 13, 10]) };
      return firstChunk ? Promise.race([firstChunk.promise.then(() => part), record.pending.promise]) : Promise.resolve(part);
    }, return() { const result = { done: true as const, value: undefined }; record.pending.resolve(result); return Promise.resolve(result); } };
    let closing;
    const close = () => closing ??= (async () => {
      record.closed = true; record.closes++; record.closing.resolve(); record.pending.resolve({ done: true, value: undefined });
      await record.gate?.promise;
    })();
    return { mode: 'native', tunerHostId: 'controlled-host', mediaSource: source(), sharing, ...(bytes ? { stream: iterator } : {}), close };
  }
  return { records, acquire, stop() { stopped = true; } };
}

type LiveStreamsProbe = NonNullable<ConstructorParameters<typeof LiveStreamsService>[0]>['probe'];

function fixture({ bytes = false, probe = { async addMediaInfo(value) { return addLiveMediaInfo(value); } },
  opening, getRetainedDirectory, firstChunk, readStarted }: InputOptions & {
    probe?: LiveStreamsProbe;
    opening?: (owned: LiveTvTunerLease, options: TunerStreamRequest) => LiveTvTunerLease | PromiseLike<LiveTvTunerLease>;
    getRetainedDirectory?: () => string;
  } = {}) {
  const inputs: ReturnType<typeof input>[] = [];
  const calls: Array<{ channel: unknown; original: unknown; current: unknown; occupied: unknown }> = [];
  const errors: unknown[] = [], closedStreams: string[] = [];
  const tuner = testDouble<LiveTvTunerProvider>({
    async getChannelStreamMediaSources() { return [{ mode: 'native', mediaSource: source() }]; },
    async getChannelStream(...args: Parameters<LiveTvTunerProvider['getChannelStream']>) {
      const [channel, original, current, options] = args;
      calls.push({ channel, original, current, occupied: options.occupiedTunerHostIds });
      const selected = input({ bytes, firstChunk, readStarted });
      inputs.push(selected);
      const owned = selected.acquire();
      return opening ? opening(owned, options) : owned;
    },
  });
  const tuners = new LiveTvTunerService({ plugins: { entries: (kind?: string) => kind === 'tuner' ? [tuner] : [] },
    sources: { async addProviderMetadata() {}, async getPrograms() { return []; } } });
  const library = { itemCreation: { async getItemById(id: string) {
    assert.equal(id.replaceAll('-', ''), channelId); return { Id: id, Type: 'LiveTvChannel', ChannelType: 'TV', ExternalId: 'external-channel', ServiceName: 'Emby' };
  } } };
  const streams = new LiveStreamsService({ tuners, library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LiveStreamsService>[0]>["library"]>>(library), probe, getRetainedDirectory, onStreamClosed: id => closedStreams.push(id),
    getLocalApiUrl: () => 'http://127.0.0.1:1', onError: error => errors.push(error) });
  return { streams, tuners, inputs, calls, errors, closedStreams, async close() { await streams.close(); await tuners.close(); } };
}

for (const shared of [false, true]) test(`DVR shutdown before the first packet releases its lease with ${shared ? 'a shared viewer' : 'no viewer'}`, {
  timeout: 20000,
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-stalled-tuner-'));
  const firstChunk = Promise.withResolvers<void>(), readStarted = Promise.withResolvers<void>(), admitted = Promise.withResolvers<void>();
  const value = fixture({ bytes: true, firstChunk, readStarted, getRetainedDirectory() {
    if (value.streams.snapshot()[0].ConsumerCount === (shared ? 2 : 1)) admitted.resolve();
    return root;
  } });
  const now = Date.now(), openToken = token('stalled');
  const rawTimer = { Id: 'recording', ChannelId: channelId, Name: 'Stalled source', Status: 'New',
    StartDate: new Date(now).toISOString(), EndDate: new Date(now + 60000).toISOString(),
    PrePaddingSeconds: 0, PostPaddingSeconds: 0, RetryCount: 0 };
  const { entries: [decoded], issue } = decodeLiveTvDocument('timers', JSON.stringify([rawTimer]));
  assert.equal(issue, null);
  assert.ok(decoded && typeof decoded.Id === 'string');
  const timer: RecordingTimer = { ...decoded, Id: decoded.Id };
  const transitions: Array<RecordingTimerEdit | null> = [];
  const dvr = new LiveTvDvr(testDouble<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>>({ dataPath: root, liveStreams: value.streams,
    fileSystem: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>["fileSystem"]>>({ readdir: async () => [] }),
    timers: testDouble<Pick<LiveTvTimersService, 'readRecordingTimers' | 'updateRecordingTimer'>>({
      readRecordingTimers: async () => [timer],
      async updateRecordingTimer(_timer: unknown, change: RecordingTimerEdit | null) { transitions.push(change); return true; },
    }),
    configuration: { getConfiguration: async () => ({}), release() {} },
    library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LiveTvDvr>[0]>['library']>>({ itemCreation: { getItemById: async () => ({ Type: 'LiveTvChannel' }) } }),
    mediaSources: { getMediaSources: async () => [{ ...source(), OpenToken: openToken }] },
    runBackground: operation => operation(), onError: error => value.errors.push(error),
  }));
  t.signal.addEventListener('abort', () => firstChunk.resolve(), { once: true });
  let viewer: ReturnType<typeof value.streams.open> | undefined;
  try {
    if (shared) {
      viewer = value.streams.open({ OpenToken: openToken });
      void viewer.catch(() => {});
      await readStarted.promise;
    }
    await dvr.start();
    await Promise.all([admitted.promise, readStarted.promise]);
    await dvr.close();
    assert.deepEqual(transitions, []);
    assert.equal(value.inputs.length, 1);
    const [{ records }] = value.inputs;
    const recordingLease = records[shared ? 2 : 0];
    assert.equal(recordingLease.closes, 1);
    if (shared) {
      assert.equal(records[0].closed, false);
      assert.equal(records[1].closed, false);
      assert.equal(value.streams.snapshot()[0].ConsumerCount, 1);
      firstChunk.resolve();
      const { MediaSource } = await requireFixture(viewer, 'retained viewer');
      const reader = await value.streams.openRead(MediaSource.LiveStreamId);
      try {
        const stream = requireFixture(reader.stream, 'owned tuner stream');
        const iterator = Symbol.asyncIterator in stream ? stream[Symbol.asyncIterator]() : stream[Symbol.iterator]();
        assert.deepEqual((await iterator.next()).value, Buffer.from([0, 255, 71, 13, 10]));
      }
      finally { await reader.close(); }
      await value.streams.closeLiveStream(MediaSource.LiveStreamId);
    }
    assert.deepEqual(value.streams.snapshot(), []);
    assert.deepEqual(value.tuners.getLiveStreams(), []);
    assert.ok(records.every((record) => record.closes === 1));
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(value.errors, []);
  } finally {
    firstChunk.resolve();
    await Promise.allSettled([viewer, dvr.close()]);
    try { await value.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('public counter closes reuse only the same input while private HTTP readers drain independently', { timeout: 20000 }, async t => {
  const value = fixture({ bytes: true }), gate = Promise.withResolvers<void>(); let listener: Server <typeof IncomingMessage, typeof ServerResponse> | undefined, closing: Promise<void> | undefined, reading: Promise<ReadableStreamReadResult<Uint8Array<ArrayBuffer>>> | undefined;
  const release = () => gate.resolve(); t.signal.addEventListener('abort', release, { once: true });
  try {
    const first = await value.streams.open({ OpenToken: token('original') }), second = await value.streams.open({ OpenToken: token('ORIGINAL') });
    const id = first.MediaSource.LiveStreamId;
    assert.equal(second.MediaSource.LiveStreamId, id); assert.equal(value.inputs.length, 1);
    assert.equal(first.MediaSource.SupportsTranscoding, false); assert.equal(value.streams.snapshot()[0].ConsumerCount, 2);
    const unique = value.streams.snapshot()[0].UniqueId;
    listener = createServer((request, response) => { void value.streams.streamFile(unique, 'video/mp2t').send(request, response).catch(error => response.destroy(error)); });
    await new Promise<void>(resolve => requireFixture(listener, "listener").listen(0, '127.0.0.1', resolve));
    const response = await fetch('http://127.0.0.1:' + listeningPort(listener) + '/raw'), reader = response.body!.getReader();
    assert.deepEqual(Buffer.from((await reader.read()).value!), Buffer.from([0, 255, 71, 13, 10]));
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 2); assert.equal(value.streams.snapshot()[0].ReaderCount, 1);
    assert.equal(value.tuners.getLiveStreams()[0].ConsumerCount, 2);
    await value.streams.closeLiveStream(id.toUpperCase()); assert.equal(value.streams.snapshot()[0].ConsumerCount, 1);
    assert.deepEqual(value.closedStreams, [], 'The other owner still needs its session mapping.');
    assert.equal(value.inputs[0].records[2].closed, false);
    value.inputs[0].records[2].gate = gate;
    reading = reader.read(); void reading.catch(() => {}); let drained = false;
    closing = value.streams.closeLiveStream(id).then(() => { drained = true; });
    await value.inputs[0].records[2].closing.promise; await turn(); assert.equal(drained, false);
    assert.equal(value.streams.getLiveStream(id), null); assert.throws(() => value.streams.streamFile(unique, 'video/mp2t'), { status: 404 });
    release(); await closing; await Promise.allSettled([reading]); await reader.cancel().catch(() => {}); reader.releaseLock();
    assert.deepEqual(value.streams.snapshot(), []); assert.deepEqual(value.tuners.getLiveStreams(), []);
    assert.deepEqual(value.closedStreams, [id]);
    assert.ok(value.inputs[0].records.every((record) => record.closed && record.closes === 1));
  } finally {
    release(); await Promise.allSettled([closing, reading]); await value.close();
    if (listener) { listener.closeAllConnections(); await new Promise<void>((resolve, reject) => requireFixture(listener, "listener").close((error) => error ? reject(error) : resolve())); }
  }
});

test('playback and delayed HLS closure follow the owning device and play session on a shared input', async () => {
  const value = fixture({ bytes: true });
  try {
    const open = (device: string, play: string) => value.streams.open({ OpenToken: token('original'), PlaySessionId: play },
      { ownerUserId: channelId, ownerDeviceId: device });
    const access = (deviceId: string, playSessionId: string) => ({ userId: channelId, session: { deviceId, playSessionId } });
    const first = await open('living-room', 'screen-1');
    const id = first.MediaSource.LiveStreamId;
    await open('mobile', 'screen-2');
    await open('living-room', 'screen-3');
    assert.equal(value.inputs.length, 1);
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 3);
    const mismatched = access('mobile', 'screen-1');
    assert.throws(() => value.streams.assertPlaybackOwner(id, channelId, mismatched), { status: 403 });
    assert.throws(() => value.streams.assertPlaybackOwner(id, 'other-channel', access('mobile', 'screen-2')), { status: 403 });
    await value.streams.closeLiveStream(id, mismatched);
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 3);
    const stopped = access('living-room', 'screen-1');
    await value.streams.closeLiveStream(id, stopped);
    await value.streams.closeLiveStream(id, stopped);
    assert.equal(value.streams.getLiveStream(id, channelId, stopped), null);
    assert.ok(value.streams.getLiveStream(id, channelId, access('mobile', 'screen-2')));
    assert.ok(value.streams.getLiveStream(id, channelId, access('living-room', 'screen-3')));
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 2);
    await value.streams.closeLiveStream(id, access('mobile', 'screen-2'));
    await value.streams.closeLiveStream(id, access('living-room', 'screen-3'));
    assert.deepEqual(value.streams.snapshot(), []);
    assert.ok(value.inputs[0].records.every(record => record.closed && record.closes === 1));
    const api = await value.streams.open({ OpenToken: token('original'), PlaySessionId: 'api-play' },
      { ownerUserId: '00000000-0000-0000-0000-000000000000', ownerDeviceId: 'api' });
    const anonymousViewer = { userId: null, session: { deviceId: 'api', playSessionId: 'api-play' } };
    value.streams.assertPlaybackOwner(api.MediaSource.LiveStreamId, channelId, anonymousViewer);
    await assert.rejects(value.streams.closeLiveStream(api.MediaSource.LiveStreamId, { userId: channelId }), { status: 403 });
    await value.streams.closeLiveStream(api.MediaSource.LiveStreamId, anonymousViewer);
    assert.deepEqual(value.streams.snapshot(), []);
  } finally { await value.close(); }
});

test('live media inspection excludes recording-only leases and never reopens a direct URL', async () => {
  let probes = 0;
  const value = fixture({ probe: { async addMediaInfo(source) { probes++; return addLiveMediaInfo(source); } } });
  try {
    const request = { OpenToken: token('url') }, recording = await value.streams.openOwned(request);
    const id = recording.MediaSource.LiveStreamId;
    assert.equal(value.streams.getLiveStream(id, channelId, { isAdmin: true }), null);
    await assert.rejects(value.streams.getLiveStreamMediaInfo(id, { isAdmin: true }), { status: 404 });
    const opened = await value.streams.open(request, { ownerUserId: channelId });
    assert.equal(value.streams.getLiveStream(id, 'other-channel', { isAdmin: true }), null);
    assert.throws(() => value.streams.getLiveStream(id, channelId, { userId: 'other' }), { status: 403 });
    assert.deepEqual(value.streams.getLiveStream(id, channelId, { userId: channelId }), opened.MediaSource);
    await assert.rejects(value.streams.getLiveStreamMediaInfo(id, { userId: 'other' }), { status: 403 });
    const current = await value.streams.getLiveStreamMediaInfo(id.toUpperCase(), { userId: channelId });
    assert.deepEqual(current, opened.MediaSource);
    current.MediaStreams = [];
    assert.deepEqual(await value.streams.getLiveStreamMediaInfo(id, { isAdmin: true }), opened.MediaSource);
    assert.equal(probes, 2);
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 2);
    await value.streams.closeLiveStream(id, { userId: channelId });
    await assert.rejects(value.streams.getLiveStreamMediaInfo(id, { userId: channelId }), { status: 404 });
    await recording.release();
    assert.deepEqual(value.streams.snapshot(), []);
  } finally { await value.close(); }
});

test('simultaneous live track refreshes share one probe with independent cancellation and drain on close', { timeout: 20000 }, async t => {
  const entered = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const release = Promise.withResolvers<void>();
  let refreshes = 0;
  const value = fixture({ bytes: true, probe: { async addMediaInfo(source, options) {
    if (!options?.refreshTracks) return addLiveMediaInfo(source);
    assert.ok(options.signal && options.openRead);
    const signal = options.signal;
    const reader = await options.openRead({ signal });
    const index = refreshes++;
    try {
      entered[index].resolve(signal);
      if (index === 0) await release.promise;
      else await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
      source.MediaStreams = [{ Type: 'Audio', Index: 3, BitRate: 192000 }];
      source.Container = 'mpegts';
      source.Bitrate = 192000;
      return source;
    } finally { await reader.close(); }
  } } });
  t.signal.addEventListener('abort', () => release.resolve(), { once: true });
  try {
    const request = { OpenToken: token('shared') };
    const { MediaSource } = await value.streams.open(request, { ownerUserId: channelId });
    const id = MediaSource.LiveStreamId, cancelled = new AbortController();
    const read = (signal?: AbortSignal) => value.streams.getLiveStreamMediaInfo(id, { userId: channelId, signal });
    const stopped = assert.rejects(read(cancelled.signal), { name: 'AbortError' });
    const pending = read();
    const signal = await entered[0].promise;
    assert.equal(value.streams.snapshot()[0].ReaderCount, 1);
    cancelled.abort();
    await stopped;
    assert.equal(signal.aborted, false);
    release.resolve();
    const current = await pending;
    assert.equal(refreshes, 1);
    assert.deepEqual(current.MediaStreams, [{ Type: 'Audio', Index: 3, BitRate: 192000 }]);
    assert.equal(current.Container, 'mpegts');
    assert.equal(current.Bitrate, 192000);
    assert.deepEqual(value.streams.getLiveStream(id), current);
    assert.equal(value.streams.snapshot()[0].ReaderCount, 0);
    const closing = assert.rejects(read(), { name: 'AbortError' });
    const second = await entered[1].promise;
    await value.streams.closeLiveStream(id);
    await closing;
    assert.ok(second.aborted);
    assert.deepEqual(value.streams.snapshot(), []);
    assert.ok(value.inputs[0].records.every(record => record.closed && record.closes === 1));
  } finally { release.resolve(); await value.close(); }
});

test('a fresh source with the same public ID replaces its visible input without reusing or counting retired ownership', async () => {
  const value = fixture();
  try {
    const first = await value.streams.open({ OpenToken: token('hidden-original') }), firstUnique = value.streams.snapshot()[0].UniqueId;
    const second = await value.streams.open({ OpenToken: token('visible-original') });
    assert.equal(first.MediaSource.LiveStreamId, second.MediaSource.LiveStreamId);
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 1); assert.equal(value.inputs.length, 2);
    assert.throws(() => value.streams.streamFile(firstUnique, 'video/mp2t'), { status: 404 });
    await value.streams.open({ OpenToken: token('HIDDEN-ORIGINAL') });
    assert.equal(value.inputs.length, 3, 'The hidden input cannot participate in original-ID lookup.');
    assert.deepEqual(value.calls.map((call) => fixtureValue(call.current, "length")), [0, 1, 1]);
    assert.deepEqual(value.calls[2].occupied, ['controlled-host', 'controlled-host']);
    assert.deepEqual((value.calls[2].current as Array<Record<string, unknown>>).map((item) => item.OriginalStreamId), ['visible-original']);
    assert.deepEqual(value.tuners.getLiveStreams().map(item => item.ConsumerCount), [1, 1, 1]);
    await value.streams.closeLiveStream(first.MediaSource.LiveStreamId);
    assert.deepEqual(value.streams.snapshot(), []); assert.equal(value.inputs[2].records[0].closed, true);
    assert.equal(value.inputs[0].records[0].closed, false); assert.equal(value.inputs[1].records[0].closed, false);
    await value.close(); assert.ok(value.inputs.every(item => item.records.every((record) => record.closed && record.closes === 1)));
    assert.deepEqual(value.closedStreams, [first.MediaSource.LiveStreamId], 'Draining retired inputs must not invalidate a newer entry with the same public ID.');
  } finally { await value.close(); }
});

test('a late disconnect releases its own tuner reservation even after another open on the same device', async () => {
  const value = fixture();
  const owner = { ownerUserId: channelId, ownerDeviceId: 'player' };
  const OpenToken = token('same-source');
  const releases: Array<() => Promise<void>> = [];
  try {
    const { MediaSource } = await value.streams.open({ OpenToken, PlaySessionId: 'abandoned' },
      { ...owner, onDisconnect: release => releases.push(release) });
    const next = await value.streams.open({ OpenToken, PlaySessionId: 'active' }, owner);
    const id = MediaSource.LiveStreamId;
    assert.equal(next.MediaSource.LiveStreamId, id);
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 2);
    assert.equal(releases.length, 1);
    await releases[0]();
    await releases[0]();
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 1);
    const access = (playSessionId: string) => ({ userId: channelId, session: { deviceId: 'player', playSessionId } });
    assert.equal(value.streams.getLiveStream(id, channelId, access('abandoned')), null);
    assert.equal(value.streams.getLiveStream(id, channelId, access('active'))?.LiveStreamId, id);
    await value.streams.closeLiveStream(id, access('active'));
    assert.deepEqual(value.streams.snapshot(), []);
    assert.ok(value.inputs[0].records.every(record => record.closes === 1));
  } finally { await value.close(); }
});

test('an admitted probe cancellation falls back while retaining its public input until explicit close', async () => {
  const entered = Promise.withResolvers<void>(), request = new AbortController();
  let probeSignal: AbortSignal | undefined;
  const value = fixture({ probe: { async addMediaInfo(_source, options) {
    const signal = requireFixture(options?.signal, 'admitted probe signal');
    probeSignal = signal;
    entered.resolve(); return new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } } });
  try {
    const pending = value.streams.open({ OpenToken: token('probe-cancel') }, { signal: request.signal });
    await entered.promise; request.abort(); const result = await pending;
    assert.equal(probeSignal!.aborted, true);
    for (const error of value.errors) assert.deepEqual({ code: failureProperty(error, 'code'), message: failureProperty(error, 'message') },
      { code: probeSignal!.reason.code, message: probeSignal!.reason.message });
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 1);
    assert.equal(value.inputs[0].records[0].closed, false);
    // Native provider normalization already inferred the audio-only total;
    // AddMediaInfo estimates the video without overriding a known total.
    assert.equal(result.MediaSource.Bitrate, 128000); assert.equal(result.MediaSource.MediaStreams![0]!.BitRate, 20000000);
    await value.streams.closeLiveStream(result.MediaSource.LiveStreamId); assert.equal(value.inputs[0].records[0].closed, true);
  } finally { await value.close(); }
});

test('a failure after registration preserves the actual native public ownership prefix for a later Close', async () => {
  const value = fixture({ probe: { addMediaInfo(source) { source.MediaStreams = null; throw new Error('Controlled failed probe.'); } } });
  try {
    await assert.rejects(value.streams.open({ OpenToken: token('invalid-probe-streams') }));
    assert.equal(value.streams.snapshot()[0].ConsumerCount, 1); assert.equal(value.inputs[0].records[0].closed, false);
    const id = value.streams.snapshot()[0].LiveStreamId; assert.equal(value.streams.getLiveStream(id)!.MediaStreams, null);
    await value.streams.closeLiveStream(id); assert.equal(value.inputs[0].records[0].closes, 1); assert.deepEqual(value.streams.snapshot(), []);
  } finally { await value.close(); }
});

test('shutdown closes a provider result arriving after cancellation and awaits its held release before returning', { timeout: 20000 }, async t => {
  const entered = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let received: { owned: LiveTvTunerLease; signal?: AbortSignal };
  const value = fixture({ opening: async (owned, { signal }) => { received = { owned, signal }; entered.resolve(); await delivery.promise; return owned; } });
  const finish = () => { delivery.resolve(); release.resolve(); }; t.signal.addEventListener('abort', finish, { once: true });
  let pending: ReturnType<typeof value.streams.open> | undefined, closing: Promise<void> | undefined;
  try {
    pending = value.streams.open({ OpenToken: token('late') }); const rejected = assert.rejects(pending);
    await entered.promise; value.inputs[0].records[0].gate = release;
    let drained = false; closing = value.streams.close().then(() => { drained = true; });
    assert.equal(received!.signal?.aborted, true); delivery.resolve();
    await value.inputs[0].records[0].closing.promise; await turn(); assert.equal(drained, false);
    release.resolve(); await rejected; await closing; assert.deepEqual(value.streams.snapshot(), []);
    assert.equal(value.inputs[0].records[0].closes, 1); await assert.rejects(value.streams.open({ OpenToken: token('closed') }), { status: 503 });
  } finally { finish(); await Promise.allSettled([pending, closing]); await value.close(); }
});

test('a late session close joins the held shutdown drain without admitting another owner', { timeout: 20000 }, async t => {
  const value = fixture(), release = Promise.withResolvers<void>(); let closing: ReturnType<typeof value.streams.close> | undefined, detached: Promise<void> | undefined;
  t.signal.addEventListener('abort', () => release.resolve(), { once: true });
  try {
    const opened = await value.streams.open({ OpenToken: token('shutdown-session') });
    const owner = ((fixtureValue(value.inputs[0], "records") as ArrayLike<unknown>)[0] as { gate: PromiseWithResolvers<void>; closing: { promise: unknown } }); owner.gate = release;
    closing = value.streams.close(); await owner.closing.promise;
    let detachFinished = false;
    detached = value.streams.closeLiveStream(opened.MediaSource.LiveStreamId.toUpperCase()).then(() => { detachFinished = true; });
    await turn(); assert.equal(detachFinished, false, 'Controller cleanup must await the actual input release.');
    await assert.rejects(value.streams.open({ OpenToken: token('after-shutdown') }), { status: 503 });
    await assert.rejects(value.streams.closeLiveStream(''), { status: 400 });
    release.resolve(); await Promise.all([closing, detached]);
    await value.streams.closeLiveStream(opened.MediaSource.LiveStreamId);
    assert.equal(fixtureValue(owner, "closes"), 1); assert.deepEqual(value.streams.snapshot(), []);
    t.diagnostic(inspect({ diagnostics: value.errors }, { depth: null }));
  } finally { release.resolve(); await Promise.allSettled([closing, detached]); await value.close(); }
});
