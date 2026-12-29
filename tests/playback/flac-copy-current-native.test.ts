import { testDouble } from '../helpers/test-double.ts';
import { fixtureField, requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';


import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { writeConfigurationFile } from '../../src/core/configuration-file.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { captureCurrentFlac, profile, hash, json, errorValue, inspectPackets, packets, audioStreams } from './fixtures/flac-copy-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && postgresTestConnectionString;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { if (failureProperty(error, 'code') === 'ESRCH') return false; throw error; } };
async function eventually(check: () => Promise<boolean>, message: string) {
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) { if (await check()) return; await delay(20); }
  assert.fail(message);
}

test('existing mono FLAC copies through current Native audio admission and formal Local/PG HTTP, cold reopen and real cancellation', {
  skip: !enabled, timeout: 600000,
}, async t => {
  const captured = await captureCurrentFlac(), output = path.join(captured.output, 'node'); await fs.mkdir(output);
  const originalBytes = await fs.readFile(captured.assetPath), media = path.join(output, 'original.flac'); await fs.writeFile(media, originalBytes, { flag: 'wx' });
  const Id = profile.itemId.toUpperCase(), id = profile.itemId.replaceAll('-', '');
  const config = path.join(output, 'config'); await fs.mkdir(config);
  await writeConfigurationFile(path.join(config, 'system.xml'), 'server', { ...defaultConfiguration('server'), IsStartupWizardCompleted: true });
  await writeConfigurationFile(path.join(config, 'network.xml'), 'network', { ...defaultConfiguration('network'), InternalHttpPort: 0, LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnablePublishedServerUriByRequest: true });
  interface MediaCommand {
    generation: number;
    tool: string;
    executable: string;
    arguments: string[];
    pid: number | null;
    spawned: boolean;
    closed: boolean;
    errors: Array<ReturnType<typeof errorValue>>;
    admission?: string;
  }
  const initialReport = { schemaVersion: 1, scope: captured.report.scope, actualNativeEvidence: captured.report.captures,
    actualNodeExecutables: { ffmpeg: captured.native.ffmpeg, ffprobe: captured.native.ffprobe },
    http: [] as Array<{ generation: number; route: unknown; method: string; requestBody: unknown; }>, probes: [] as Array<{ label: string; probe: { pid: unknown } }>, readers: [] as Array<{ generation: number; location: string; closed: boolean; }>, leases: [] as Array<{ generation: number; location: unknown; url: string | URL | Request; expiresAt: unknown; consistency: unknown }>, leaseRequestsAfterRelease: [] as Array<{ generation: number; url: unknown; status: (Awaited<ReturnType<typeof fetch>>)['status'] }>, processes: [] as Array<{ pid: number | undefined; args: string[]; generation: number; kind: string; }>, mediaCommands: [] as MediaCommand[], diagnostics: [] as Array<ReturnType<typeof errorValue>>, cleanup: [] as Array<{ generation: number; runtimeClosed: boolean; listenersClosed: unknown } | { generation: number; storageClosed: boolean; } | { generation: number; removedHlsCache: string; } | { postgresSchemasRemoved: boolean; }>, failures: [] as Array<ReturnType<typeof errorValue>>,
    phaseAcceptance: false, releaseAcceptance: false, componentAcceptance: false };
  const report: typeof initialReport & {
    playbackUser?: { Id: string; Policy: import('../../src/users/native.js').UserPolicy };
    actualProbeRefresh?: unknown;
    warmStreams?: Array<{ Codec: null | string; Channels: null | number; }>;
    warmItems?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow[];
    postgresSchemas?: string[];
    coldStreams?: unknown;
    coldItems?: import('../../src/database/postgres-item-query-contracts.js').NativeItemRow[];
    actualMissingInput?: { raw: Buffer<ArrayBuffer>; generation: number; route: string; method: string; requestBody: unknown; };
    heldHlsResponse?: Array<PromiseFulfilledResult<Awaited<ReturnType<typeof request>>> | { status: 'rejected'; reason: ReturnType<typeof errorValue> }>;
    processesAfterClose?: Array<{ alive: boolean; }>;
    originalSourceAfter?: ReturnType<typeof hash>;
  } = initialReport;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, runtime: Awaited<ReturnType<typeof createRuntime>> | undefined, storage: Awaited<ReturnType<typeof localStateStorage>> | undefined, origin: string, token: string | undefined, userId: string | undefined, gate: { opened: PromiseWithResolvers<void>; closed: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined, stopping, cancelled: ReturnType<typeof assert.rejects> | undefined, cancellation: InstanceType<typeof AbortController> | undefined, generation = 0;
  const clientCancellation = new AbortController();
  // Observe the actual tools directly. A cancelled .NET launcher can stop while
  // writing its JSON trace, before it installs ownership of its own FFmpeg child.
  const processChannel = 'tracing:child_process.spawn:start';
  const observeMediaProcess = (message: unknown) => {
    const child = fixtureField(message, 'process');
    if (!(child instanceof ChildProcess)) return;
    const tool = Object.entries(report.actualNodeExecutables).find(([, value]) => value.filename === child.spawnfile)?.[0];
    if (!tool) return;
    const observation: MediaCommand = { generation, tool, executable: child.spawnfile, arguments: child.spawnargs.slice(1),
      pid: null, spawned: false, closed: false, errors: [] };
    report.mediaCommands.push(observation);
    child.once('spawn', () => Object.assign(observation, { pid: child.pid, spawned: true, startedAt: new Date().toISOString() }));
    child.once('error', error => observation.errors.push(errorValue(error)));
    child.once('close', (exitCode, signal) => Object.assign(observation, { closed: true, exitCode, signal, closedAt: new Date().toISOString() }));
  };
  subscribe(processChannel, observeMediaProcess);
  const create = async () => {
    generation++;
    storage = await localStateStorage(output);
    const adapter = storage.fileSystem.vfs.resolve('/state/original.flac').adapter, openRead = adapter.openRead.bind(adapter);
    adapter.openRead = async (location, options = {}) => {
      const handle = await openRead(location, options);
      if (location !== '/original.flac') return handle;
      const initialObservation = { generation, location, closed: false };
      const observation: typeof initialObservation & { closeError?: ReturnType<typeof errorValue> } = initialObservation; report.readers.push(observation);
      const selected = gate; if (selected) selected.opened!.resolve();
      let closed = false;
      return { ...handle, stream: (async function* () {
        if (selected) {
          const abort = Promise.withResolvers(), aborted = () => abort.reject(options.signal!.reason);
          options.signal?.addEventListener('abort', aborted, { once: true });
          try { options.signal?.throwIfAborted(); await Promise.race([selected.release.promise, abort.promise]); options.signal?.throwIfAborted(); }
          finally { options.signal?.removeEventListener('abort', aborted); }
        }
        if (!closed) yield* handle.stream;
      })(), close: async () => {
        try { await handle.close(); observation.closed = true; }
        catch (error) { observation.closeError = errorValue(error); throw error; }
        finally { closed = true; selected?.closed.resolve(); selected?.release.resolve(); }
      } };
    };
    runtime = await createRuntime(testDouble<NonNullable<Parameters<typeof createRuntime>[0]>>({ database, ...await readInstanceConfiguration(output),
      vfs: storage.fileSystem.vfs, identityMap: storage.fileSystem.identityMap,
      mediaEncoderOptions: { startupFFmpegPath: captured.native.ffmpeg.filename },
      autoDiscoveryOptions: { enabled: false },
      remuxOptions: { onProcess: process => report.processes.push({ generation, kind: 'remux', ...process }) },
      hlsOptions: { onProcess: process => report.processes.push({ generation, kind: 'hls', ...process }) },
      onError: error => report.diagnostics.push(errorValue(error)) }));
    const bridge = runtime.remux!.bridge, lease = bridge.lease.bind(bridge);
    bridge.lease = async (...args) => {
      const result = await lease(...args);
      report.leases.push({ generation, location: args[0], url: result.url, expiresAt: result.expiresAt, consistency: result.consistency });
      return result;
    };
    await runtime.start();
    origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
  };
  const close = async () => {
    gate?.release.resolve(); gate = undefined;
    const errors = [];
    const currentRuntime = runtime, currentStorage = storage; runtime = undefined; storage = undefined;
    if (currentRuntime) try {
      await currentRuntime.close();
      const listenersClosed = currentRuntime.networkHost.listeners.every((entry) => !entry.server.listening);
      report.cleanup.push({ generation, runtimeClosed: true, listenersClosed }); assert.ok(listenersClosed);
    } catch (error) { errors.push(error); }
    if (currentStorage) try { await currentStorage.close(); report.cleanup.push({ generation, storageClosed: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'FLAC runtime and storage cleanup failed.', { cause: errors[0] });
  };
  const request = async (route: string, { method = 'GET', body, signal = t.signal }: { method?: string; body?: unknown; signal?: AbortSignal } = {}) => {
    const requestToken = requireFixture(token, 'authenticated playback fixture credential');
    const initialObservation = { generation, route, method, requestBody: body };
    const observation: typeof initialObservation & { bytes?: string; credentialProjection?: { kind: string; originalBytes: number; originalSha256: string; }; error?: ReturnType<typeof errorValue> } = initialObservation; report.http.push(observation);
    try {
      const response = await fetch(origin + route, { method, signal, headers: { 'X-Emby-Token': requestToken,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: json(body) }) });
      const bytes = Buffer.from(await response.arrayBuffer()); Object.assign(observation, { status: response.status,
        headers: Object.fromEntries(response.headers), bytes: bytes.toString('base64') });
      const contentType = response.headers.get('content-type') ?? '';
      if (/json|mpegurl|^text\//iu.test(contentType)) {
        const text = bytes.toString('utf8'), filtered = text.replaceAll(requestToken, 'sha256:' + hash(Buffer.from(requestToken)));
        if (filtered !== text) {
          observation.bytes = Buffer.from(filtered).toString('base64');
          observation.credentialProjection = { kind: 'API key replaced by its SHA-256', originalBytes: bytes.length, originalSha256: hash(bytes) };
        }
      }
      return { ...observation, raw: bytes, status: response.status };
    } catch (error) { observation.error = errorValue(error); throw error; }
  };
  const releasedLeases = async () => {
    for (const lease of report.leases.filter(value => value.generation === generation)) {
      await eventually(async () => {
        const response = await fetch(lease.url, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
        report.leaseRequestsAfterRelease.push({ generation, url: lease.url, status: response.status });
        return response.status === 404;
      }, 'Released original-media URLs must no longer serve bytes.');
    }
  };
  const removedHlsCaches = async () => {
    for (const entry of report.processes.filter(value => value.generation === generation && value.kind === 'hls')) {
      const directory = path.dirname(entry.args.at(-1)!);
      await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
      report.cleanup.push({ generation, removedHlsCache: directory });
    }
  };
  const comparePayload = async (label: string, bytes: Buffer<ArrayBuffer>, expected: { probe: { raw: { streams: Array<{ codec_name: unknown; codec_type: unknown; sample_rate: unknown; channels: unknown; channel_layout: unknown; bits_per_raw_sample: unknown; }>; } } }) => {
    const filename = path.join(output, label + '.mp4'); await fs.writeFile(filename, bytes, { flag: 'wx' });
    const probe = await inspectPackets(filename, filename + '.ffprobe.json', t.signal); report.probes.push({ label, probe });
    assert.deepEqual(packets(probe.raw), packets(expected.probe.raw), label + ': Native packet hashes, order and complete rational timing');
    assert.deepEqual(audioStreams(probe.raw), audioStreams(expected.probe.raw), label + ': Native audio stream parameters');
    return probe;
  };
  const positive = async (label: string, { universal = false }: { universal?: boolean } = {}) => {
    const selection = await request(`/Items/${id}/PlaybackInfo`, { method: 'POST', body: {
      UserId: userId,
      DeviceProfile: { MaxStreamingBitrate: 1000000000, DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp4', AudioCodec: 'flac' }], TranscodingProfiles: [] } } });
    assert.equal(fixtureField(selection, "status"), 200); const selected = JSON.parse(selection.raw.toString('utf8')).MediaSources[0];
    assert.equal(selected.SupportsTranscoding, true); assert.equal(selected.TranscodingContainer, 'mp4');
    assert.match(selected.TranscodingUrl, /\/audio\/.*\/stream\.mp4\?/iu);
    const direct = await request(selected.TranscodingUrl); assert.equal(fixtureField(direct, "status"), 200);
    const nativeDirect = captured.native.cases.find((row: { name: string }) => row.name === 'http-copy');
    assert.equal(fixtureValue(direct, "headers", "content-type"), nativeDirect.mime);
    await comparePayload(label + '-progressive', direct.raw, nativeDirect);
    const query = `MediaSourceId=${id}&AudioCodec=copy&SegmentContainer=mp4&SegmentLength=3&DeviceId=flac-copy-device&PlaySessionId=${label}`;
    const masterRoute = universal
      ? `/Audio/${id}/universal?UserId=${userId}&Container=mp4%7Cflac&TranscodingProtocol=hls&TranscodingContainer=mp4&DeviceId=flac-copy-device`
      : `/Audio/${id}/master.m3u8?${query}`;
    const master = await request(masterRoute); assert.equal(fixtureField(master, "status"), 200);
    assert.ok(master.raw.toString().includes(`CODECS="${captured.native.cases.find((row: { name: string }) => row.name === 'hls-copy').manifestAudioCodec}"`));
    const variant = master.raw.toString().split(/\r?\n/u).find(line => line && !line.startsWith('#'));
    const mainUrl = new URL(variant!, origin + masterRoute);
    assert.equal(mainUrl.searchParams.get('AudioCodec'), 'copy');
    assert.equal(mainUrl.searchParams.get('SegmentContainer'), 'mp4');
    assert.equal(mainUrl.searchParams.get('TranscodeReasons'), universal ? 'ContainerNotSupported' : null);
    const mainRoute = mainUrl.pathname + mainUrl.search;
    const main = await request(mainRoute); assert.equal(fixtureField(main, "status"), 200);
    const text = main.raw.toString(), initialization = /#EXT-X-MAP:URI="([^"]+)"/u.exec(text)?.[1]; assert.ok(initialization);
    const parts = [initialization, ...text.split(/\r?\n/u).filter(line => line && !line.startsWith('#'))], payloads: Array<Buffer<ArrayBuffer>> = [];
    for (const part of parts) {
      const url = new URL(part, origin + mainRoute), response = await request(url.pathname + url.search);
      assert.equal(fixtureValue(response, "status"), 200); payloads.push(response.raw);
    }
    await comparePayload(label + '-hls', Buffer.concat(payloads), captured.native.cases.find((row: { name: string }) => row.name === 'hls-copy'));
    const session = mainUrl.searchParams.get('PlaySessionId');
    assert.ok(session);
    assert.deepEqual(runtime!.hls!.getTranscodingInfo('flac-copy-device')?.TranscodeReasons, universal ? ['ContainerNotSupported'] : []);
    const stop = await request(`/Videos/ActiveEncodings?deviceId=flac-copy-device&playSessionId=${session}`, { method: 'DELETE' }); assert.equal(fixtureField(stop, "status"), 204);
    await releasedLeases(); await removedHlsCaches();
  };
  try {
    database = await createPostgresTestDatabase(null, 'flac_copy_current'); await create(); token = (await runtime!.apiKeys.create('Existing FLAC copy')).AccessToken;
    const playbackUser = await runtime!.users.createUser({ Name: 'Original FLAC playback' }); userId = playbackUser.Id;
    report.playbackUser = { Id: userId, Policy: playbackUser.Policy };
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.Audio.Audio', MediaType: 'Audio',
      Name: 'IETF mono FLAC original', SortName: 'ietf mono flac original', Path: media, IsFolder: false }));
    report.actualProbeRefresh = await runtime!.probe!.refresh(id, { force: true, signal: t.signal });
    report.warmStreams = await database.rows('MediaStreamInfos', { where: { ItemId: Id } });
    assert.ok(report.warmStreams!.some((stream) => stream.Codec === 'flac' && stream.Channels === 1));
    await positive('warm', { universal: true });
    for (const parameters of ['AudioCodec=unsupported', 'AudioChannels=0', 'AudioSampleRate=0']) {
      const before = report.readers.length, response = await request(`/Audio/${id}/stream.mp4?${parameters}`);
      assert.equal(fixtureValue(response, "status"), 400, parameters); assert.equal(report.readers.length, before, 'A rejected transform never opens the original reader.');
    }
    assert.equal(fixtureField((await request(`/Audio/${id}/master.m3u8?MediaSourceId=${id}&SegmentContainer=ts&AudioCodec=copy`)), "status"), 400);
    for (const container of ['mp4%7Cunsupported&AudioCodec=unsupported', 'ts%7Cflac']) {
      const before = report.readers.length;
      const response = await request(`/Audio/${id}/universal?UserId=${userId}&TranscodingProtocol=hls&TranscodingContainer=mp4&Container=${container}`);
      assert.equal(fixtureValue(response, "status"), 400, container);
      assert.equal(report.readers.length, before);
    }
    for (const sample of profile.cases.filter(entry => ['hls-ts', 'first-profile-keeps-ts'].includes(entry.name))) {
      const before = report.readers.length;
      const native = captured.native.cases.find((entry: { name: string }) => entry.name === sample.name);
      assert.equal(native.accepted, false);
      const query = new URLSearchParams({ UserId: userId, TranscodingProtocol: 'hls', TranscodingContainer: sample.container,
        AudioCodec: 'aac', Container: (sample.directPlayContainers ?? [sample.container]).map(value => value + '|' + sample.codec).join(',') });
      const response = await request(`/Audio/${id}/universal?${query}`);
      assert.equal(response.status, 200);
      const variant = response.raw.toString().split(/\r?\n/u).find(line => line && !line.startsWith('#'));
      assert.ok(variant);
      const parameters = new URL(variant, 'http://fixture.invalid').searchParams;
      assert.equal(parameters.get('AudioCodec'), 'aac');
      assert.equal(parameters.get('SegmentContainer'), sample.container);
      assert.equal(parameters.get('TranscodeReasons'), 'ContainerNotSupported, AudioCodecNotSupported');
      assert.equal(report.readers.length, before, 'Negotiating fallback must not start a media read.');
    }
    const orderedProfile = await request(`/Items/${id}/PlaybackInfo`, { method: 'POST', body: { UserId: userId, DeviceProfile: {
      MaxStreamingBitrate: 1000000000, DirectPlayProfiles: [{ Type: 'Audio', Container: 'ts', AudioCodec: 'flac' }, { Type: 'Audio', Container: 'mp4', AudioCodec: 'flac' }], TranscodingProfiles: [] } } });
    assert.equal(fixtureField(orderedProfile, "status"), 200); assert.equal(JSON.parse(orderedProfile.raw.toString('utf8')).MediaSources[0].SupportsTranscoding, false);
    for (const sample of profile.cases.filter(value => ['different-codec', 'bitrate-limit'].includes(value.name))) {
      const selection = await request(`/Items/${id}/PlaybackInfo`, { method: 'POST', body: { UserId: userId, DeviceProfile: {
        MaxStreamingBitrate: sample.maxBitrate, DirectPlayProfiles: [{ Type: 'Audio', Container: sample.container, AudioCodec: sample.codec }], TranscodingProfiles: [] } } });
      assert.equal(fixtureField(selection, "status"), 200); assert.equal(JSON.parse(selection.raw.toString('utf8')).MediaSources[0].SupportsTranscoding,
        captured.native.cases.find((value: { name: string }) => value.name === sample.name).accepted, sample.name + ': complete Native copy admission');
    }
    report.warmItems = await database.rows('BaseItems', { where: { Id } });
    report.warmStreams = await database.rows('MediaStreamInfos', { where: { ItemId: Id } });
    const schema = database.schemaName; report.postgresSchemas = [database.schemaName, database.controlSchema]; await close();
    await assert.rejects(database.rows('BaseItems'), /closed|not open/iu);
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await create();
    report.coldStreams = await database.rows('MediaStreamInfos', { where: { ItemId: Id } }); assert.deepEqual(report.coldStreams, report.warmStreams);
    report.coldItems = await database.rows('BaseItems', { where: { Id } }); assert.deepEqual(report.coldItems, report.warmItems);
    await positive('cold');
    await fs.rename(media, media + '.held');
    try { const response = await request(`/Audio/${id}/stream.mp4?AudioCodec=copy`); report.actualMissingInput = response; assert.equal(fixtureValue(response, "status"), 404); }
    finally { await fs.rename(media + '.held', media); }
    gate = { opened: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    stopping = Promise.allSettled([request(`/Audio/${id}/hls1/main/-1.mp4?MediaSourceId=${id}&AudioCodec=copy&SegmentContainer=mp4&SegmentLength=3&DeviceId=flac-copy-device&PlaySessionId=held-hls&runtimeTicks=0&actualSegmentLengthTicks=0`, {
      signal: AbortSignal.any([t.signal, clientCancellation.signal]),
    })]);
    await Promise.race([gate!.opened!.promise, delay(10000).then(() => { throw new Error('The actual HLS FLAC reader did not open.'); })]);
    const stopped = await request('/Videos/ActiveEncodings?deviceId=flac-copy-device&playSessionId=held-hls', { method: 'DELETE' }); assert.equal(fixtureField(stopped, "status"), 204);
    report.heldHlsResponse = (await stopping).map(result => result.status === 'rejected' ? { status: result.status, reason: errorValue(result.reason) } : result);
    assert.ok(report.heldHlsResponse!.every((result) => result.status === 'rejected' || result.value!.status >= 400), 'Stopping the blocked input cannot return a successful fragment.');
    await Promise.race([gate!.closed!.promise, delay(10000).then(() => { throw new Error('Stopping HLS did not close its actual FLAC reader.'); })]);
    gate = undefined; await releasedLeases(); await removedHlsCaches();
    gate = { opened: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    cancellation = new AbortController();
    cancelled = assert.rejects(request(`/Audio/${id}/stream.mp4?AudioCodec=copy`, { signal: cancellation.signal }), { name: 'AbortError' });
    cancelled.catch(() => {}); // The fixture awaits and reports this assertion during ordinary and failing cleanup.
    await Promise.race([gate!.opened!.promise, delay(10000).then(() => { throw new Error('The actual FLAC reader did not open.'); })]);
    cancellation.abort(); await cancelled;
    await Promise.race([gate!.closed!.promise, delay(10000).then(() => { throw new Error('The actual FLAC reader did not close.'); })]);
    gate = undefined;
    await runtime!.remux!.close(); await releasedLeases();
    await close();
    assert.ok(report.readers.every(reader => reader.closed), 'All actual Local original readers closed.');
    assert.deepEqual(await fs.readFile(media), originalBytes); assert.equal(hash(await fs.readFile(captured.assetPath)), profile.asset.sha256);
    report.componentAcceptance = true;
  } catch (error) { report.failures.push(errorValue(error)); }
  finally {
    clientCancellation.abort(); cancellation?.abort();
    try { await close(); } catch (error) { report.failures.push(errorValue(error)); }
    for (const result of await Promise.allSettled([stopping, cancelled])) if (result.status === 'rejected') report.failures.push(errorValue(result.reason));
    if (database) try { await dropPostgresTestDatabase(database); report.cleanup.push({ postgresSchemasRemoved: true }); } catch (error) { report.failures.push(errorValue(error)); }
    try {
      const mediaPids = () => [...new Set([...report.mediaCommands.map(command => command.pid), ...report.processes.map(command => command.pid),
        ...report.probes.map(row => row.probe.pid)].filter((pid): pid is number => typeof pid === 'number'))];
      const deadline = performance.now() + 10000;
      while (performance.now() < deadline && (report.mediaCommands.some(command => !command.closed) || mediaPids().some(alive))) await delay(20);
      report.processesAfterClose = mediaPids().map((pid) => ({ pid, alive: alive(pid) }));
      assert.ok(report.mediaCommands.every(command => command.closed), 'Every actual original-media child must emit close, including cancellation.');
      assert.ok(report.processesAfterClose.every((process) => !process.alive), 'Original copy/version/probe processes must actually exit.');
      for (const process of report.processes) assert.ok(report.mediaCommands.some(command => command.pid === process.pid
        && command.tool === 'ffmpeg' && command.closed), 'Every remux/HLS process is the observed original FFmpeg child.');
      for (const row of report.probes) assert.ok(report.mediaCommands.some(command => command.pid === row.probe.pid
        && command.tool === 'ffprobe' && command.closed), 'Every packet comparison probe is an observed, closed original FFprobe child.');
      assert.ok(report.mediaCommands.some(command => command.tool === 'ffmpeg' && command.arguments.length === 1
        && command.arguments[0] === '-version'), 'The actual startup encoder was observed.');
      assert.ok(report.mediaCommands.some(command => command.tool === 'ffprobe' && command.arguments.includes('-i')),
        'The actual current-media probe was observed.');
      for (const command of report.mediaCommands) {
        assert.ok(command.spawned && command.pid != null, 'Each observed media command actually started.');
        assert.deepEqual(command.errors, [], 'Original-media process errors must remain visible.');
        const args = command.arguments;
        if (command.tool === 'ffprobe') {
          assert.ok(args.includes('-show_streams') && args.includes('-show_format') && !args.includes('-show_frames'),
            'FFprobe only inspects the original streams and packets.');
          command.admission = 'probe';
        } else if (args.length === 1 && args[0] === '-version') command.admission = 'version';
        else if (args.length === 1 && ['-encoders', '-decoders', '-filters', '-bsfs', '-hwaccels'].includes(args[0])
          || args.length === 2 && args[0] === '-h' && /^(filter|bsf)=[a-z0-9_]+$/u.test(args[1])) command.admission = 'capability';
        else {
          const codecFlags = args.flatMap((value, index) => /^-(?:c|codec)(?::|$)|^-(?:acodec|vcodec|scodec)$/u.test(value) ? [index] : []);
          assert.ok(codecFlags.length && codecFlags.every((index) => args[index + 1] === 'copy'), 'Every actual FFmpeg output codec is explicit packet copy.');
          assert.ok(!args.some((value) => ['lavfi', '-init_hw_device', '-vf', '-af', '-ac', '-show_frames'].includes(value)
            || value.startsWith('-hwaccel') || value.startsWith('-filter') || value.startsWith('nullsrc')), 'No actual AV generation, filters or hardware path executes.');
          command.admission = 'copy';
        }
      }
    } catch (error) { report.failures.push(errorValue(error)); }
    finally { unsubscribe(processChannel, observeMediaProcess); }
    report.originalSourceAfter = hash(await fs.readFile(captured.assetPath));
    if (report.failures.length) report.componentAcceptance = false;
    await fs.writeFile(path.join(output, 'report.json'), filterEvidenceJson(report,
      new Set([token, postgresTestConnectionString].filter((value): value is NonNullable<typeof value> => Boolean(value)))), { flag: 'wx' });
  }
  if (report.failures.length) throw new AggregateError(report.failures, 'Existing FLAC copy or actual resource cleanup failed.', { cause: report.failures[0] });
});
