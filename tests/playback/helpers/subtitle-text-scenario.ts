import { fixtureObject, fixtureRows, fixtureString, fixtureValue, requireFixture } from '../../helpers/required-fixture.ts';
import { failureProperty } from '../../../src/core/operation-failure.js';
import type { SubtitleTextOptions } from './subtitle-text-options.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '../../../src/runtime.js';
import { readInstanceConfiguration } from '../../../src/configuration.js';
import { defaultConfiguration } from '../../../src/core/configuration-xml.js';
import { writeConfigurationFile } from '../../../src/core/configuration-file.js';
import { parseLosslessJson } from '../../../src/core/json.js';
import { PostgresDatabase } from '../../../src/database/postgres.js';
import { probeStreamRow } from '../../../src/library/probe-service.js';
import { convertSubtitle } from '../../../src/playback/subtitles.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../../database/postgres-fixture.ts';
import { localStateStorage } from '../../helpers/local-state-storage.ts';
import { subtitleLayoutProjection } from '../layout-projection.ts';
import { filterEvidenceJson } from '../../../tools/compat/filter-reference-output.ts';
import { validationOutputRoot } from '../../../tools/validation/paths.ts';
import { captureSubtitleText, subtitleSourceBytes, hash, errorValue } from '../fixtures/subtitle-text-current/capture.mts';
import media from '../fixtures/hls-reference.json' with { type: 'json' };

const cues = (text: string) => {
  const value = parseLosslessJson(text) as { TrackEvents: Array<{ Text: string; }> };
  return { ...value, TrackEvents: value!.TrackEvents.map((cue) => ({ ...cue, Text: cue.Text.split(/\r\n|\r|\n/u) })) };
};

type SubtitleSource = SubtitleTextOptions['scenarios']['sources'][number];
type SubtitleWindow = Pick<SubtitleTextOptions['scenarios']['conversions'][number], 'start' | 'end' | 'copy'>;
type InputSource = SubtitleSource & { filename: string; index: number; bytes: number; sha256: string };
type PublicClose = { generation: number; method: string | undefined; route: string | undefined; writableFinished: boolean };
interface SubtitleReaderObservation {
  generation: number;
  location: string;
  closed: boolean;
  abortReason?: ReturnType<typeof errorValue>;
  bytesRead?: number;
  sha256?: string;
  readCompleted?: boolean;
  closeError?: ReturnType<typeof errorValue>;
}
interface ReaderGate {
  route: string;
  opened: PromiseWithResolvers<void>;
  closed: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  publicClosed: PromiseWithResolvers<PublicClose>;
  ownerAborted: PromiseWithResolvers<ReturnType<typeof errorValue>>;
  reader?: SubtitleReaderObservation;
}

export async function runSubtitleTextScenario(t: import('node:test').TestContext, { prefix, scenarios, fixtureFiles = [],
  generatedBodyProjection = subtitleLayoutProjection,
  readGeneratedBody = (text, format) => convertSubtitle(text, format, 'json', { copyTimestamps: true }),
}: SubtitleTextOptions) {
  const output = path.join(validationOutputRoot(), prefix + '-' + randomUUID()); await fs.mkdir(output);
  const inputDirectory = path.join(output, 'inputs'); await fs.mkdir(inputDirectory);
  const config = path.join(output, 'config'); await fs.mkdir(config);
  await writeConfigurationFile(path.join(config, 'system.xml'), 'server', { ...defaultConfiguration('server'), IsStartupWizardCompleted: true });
  await writeConfigurationFile(path.join(config, 'network.xml'), 'network', { ...defaultConfiguration('network'), InternalHttpPort: 0,
    LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnablePublishedServerUriByRequest: true });
  const sourceMedia = path.join(output, 'source.mkv'); await fs.writeFile(sourceMedia, Buffer.from(media.media, 'base64'), { flag: 'wx' });
  const sources = new Map<string, InputSource>();
  for (const [index, source] of scenarios.sources.entries()) {
    const filename = path.join(inputDirectory, source.name + '.' + source.format), bytes = subtitleSourceBytes(source);
    await fs.writeFile(filename, bytes, { flag: 'wx' });
    sources.set(source.name, { ...source, filename, index: index + 1, bytes: bytes.length, sha256: hash(bytes) });
  }
  const initialReport = { schemaVersion: 1, scope: 'Actual current Native text conversion and public Node Local/PostgreSQL subtitle consumers; no AV generation or rendering.',
    inputs: [...sources.values()].map(({ text, ...source }) => source), conversions: [] as Array<Awaited<ReturnType<typeof request>>>, originals: [] as Array<Awaited<ReturnType<typeof request>>>, readers: [] as SubtitleReaderObservation[], mediaProcesses: [] as Array<{ pid: number | undefined; args: string[]; generation: number; kind: string; }>, diagnostics: [] as Array<ReturnType<typeof errorValue>>, cleanup: [] as Array<{ generation: number; runtimeClosed: boolean; listenersClosed: unknown } | { generation: number; storageClosed: boolean; } | { postgresSchemasRemoved: boolean; }>, failures: [] as Array<ReturnType<typeof errorValue>>,
    componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    anonymousStatus?: number;
    warmItems?: import('../../../src/database/postgres-item-query-contracts.js').NativeItemRow[];
    warmStreams?: unknown;
    postgresSchemas?: string[];
    coldItems?: import('../../../src/database/postgres-item-query-contracts.js').NativeItemRow[];
    coldStreams?: unknown;
    cancelled?: ReturnType<typeof errorValue>;
    clientDisconnect?: { boundary: string; referenceName: string; reader: unknown; publicDisconnect: Awaited<ReturnType<typeof atBoundary>> ; producerDrained?: boolean; };
    shutdown?: { boundary: string; reader: unknown ; publicDisconnect?: { generation: number; method: string | undefined; route: string | undefined; writableFinished: boolean; }; runtimeClosed?: boolean; clientError?: unknown; };
    native?: unknown;
    sourceAfter?: { name: string; sha256: string }[];
  } = initialReport;
  const Id = 'F8600000-0000-0000-0000-000000000001', id = Id.replaceAll('-', '').toLowerCase();
  const failures: unknown[] = [], recordFailure = (error: unknown) => { failures.push(error); report.failures.push(errorValue(error)); };
  const atBoundary = async <Value>(operation: PromiseLike<Value>, message: string) => {
    const deadline = new AbortController();
    try {
      return await Promise.race([operation, delay(10000, undefined, { ref: false, signal: AbortSignal.any([t.signal, deadline.signal]) })
        .then(() => { throw new Error(message); })]);
    } finally { deadline.abort(); }
  };
  const assertPublicFailure = (observation: typeof report['originals'][number], native: unknown) => {
    const expected = fixtureObject(native, 'wire');
    assert.equal(observation.status, expected.status, observation.name + ': actual Native public error status');
    assert.equal(observation.headers?.['content-type'], expected.contentType, observation.name + ': actual Native public error MIME');
    assert.equal(observation.bytes, expected.bytes, observation.name + ': actual Native public error body');
  };
  const hold = (route: string): ReaderGate => ({ route, opened: Promise.withResolvers(), closed: Promise.withResolvers(),
    release: Promise.withResolvers(), publicClosed: Promise.withResolvers(), ownerAborted: Promise.withResolvers() });
  let database: PostgresDatabase | undefined, runtime: Awaited<ReturnType<typeof createRuntime>> | undefined,
    storage: Awaited<ReturnType<typeof localStateStorage>> | undefined, origin: string | undefined, token: string | undefined;
  let generation = 0, gate: ReaderGate | undefined, pendingRequest: ReturnType<typeof request> | undefined, cancellation: AbortController | undefined;
  const create = async () => {
    generation++;
    storage = await localStateStorage(output);
    const adapter = storage.fileSystem.vfs.resolve('/state/inputs').adapter, openRead = adapter.openRead.bind(adapter);
    adapter.openRead = async (location, options = {}) => {
      const handle = await openRead(location, options);
      if (!location.startsWith('/inputs/')) return handle;
      const reader: SubtitleReaderObservation = { generation, location, closed: false };
      report.readers.push(reader);
      const selected = gate;
      if (selected) {
        Object.assign(reader, { bytesRead: 0, readCompleted: false }); selected.reader = reader;
      }
      return { ...handle, stream: (async function* () {
        if (selected) {
          const aborted = Promise.withResolvers(), abort = () => {
            reader.abortReason = errorValue(options.signal!.reason); selected.ownerAborted!.resolve(reader.abortReason);
            aborted.reject(options.signal!.reason);
          };
          options.signal?.addEventListener('abort', abort, { once: true });
          try {
            options.signal?.throwIfAborted(); selected.opened!.resolve();
            await Promise.race([selected.release.promise, aborted.promise]); options.signal?.throwIfAborted();
          }
          finally { options.signal?.removeEventListener('abort', abort); }
        }
        const digest = selected && createHash('sha256');
        for await (const bytes of handle.stream) {
          if (selected) { reader.bytesRead! += bytes.length; digest!.update(bytes); }
          yield bytes;
        }
        if (selected) { reader.sha256 = digest!.digest('hex'); reader.readCompleted = true; }
      })(), close: async () => {
        try { await handle.close(); reader.closed = true; }
        catch (error) { reader.closeError = errorValue(error); throw error; }
        finally { selected?.closed.resolve(); selected?.release.resolve(); }
      } };
    };
    runtime = await createRuntime({ database: requireFixture(database, 'subtitle database'), ...await readInstanceConfiguration(output), vfs: storage.fileSystem.vfs,
      identityMap: storage.fileSystem.identityMap, autoDiscoveryOptions: { enabled: false },
      extractionOptions: { onProcess: process => report.mediaProcesses.push({ generation, kind: 'extraction', ...process }) },
      remuxOptions: { onProcess: process => report.mediaProcesses.push({ generation, kind: 'remux', ...process }) },
      hlsOptions: { onProcess: process => report.mediaProcesses.push({ generation, kind: 'hls', ...process }) },
      onError: error => report.diagnostics.push(errorValue(error)) });
    await runtime.start();
    origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    for (const listener of runtime.networkHost.listeners) listener.server.on('request', (incoming, response) => {
      const selected = gate;
      if (selected && incoming.method === 'GET' && incoming.url === selected.route) response.once('close', () => selected.publicClosed!.resolve({
        generation, method: incoming.method, route: incoming.url, writableFinished: response.writableFinished,
      }));
    });
  };
  const close = async () => {
    gate?.release.resolve(); gate = undefined;
    const errors = [], selectedRuntime = runtime, selectedStorage = storage; runtime = undefined; storage = undefined;
    if (selectedRuntime) try {
      await selectedRuntime.close(); const listenersClosed = selectedRuntime.networkHost.listeners.every((listener) => !listener.server.listening);
      report.cleanup.push({ generation, runtimeClosed: true, listenersClosed }); assert.ok(listenersClosed);
    } catch (error) { errors.push(error); }
    if (selectedStorage) try { await selectedStorage.close(); report.cleanup.push({ generation, storageClosed: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Subtitle runtime and storage cleanup failed.', { cause: errors[0] });
  };
  const route = (source: InputSource, format: string, settings?: SubtitleWindow) => `/Videos/${id}/${id}/Subtitles/${source.index}/Stream.${format}`
    + `?startPositionTicks=${settings?.start ?? '0'}&endPositionTicks=${settings?.end ?? '0'}&copyTimestamps=${settings?.copy ?? true}`;
  const request = async (name: string, source: InputSource, format: string, settings?: SubtitleWindow, signal = t.signal) => {
    const initialObservation = { generation, name, source: source.name, format, route: route(source, format, settings) };
    const observation: typeof initialObservation & {
      error?: ReturnType<typeof errorValue>;
      status?: number;
      headers?: Record<string, string>;
      bytes?: string;
      sha256?: string;
    } = initialObservation;
    try {
      const response = await fetch(requireFixture(origin, 'subtitle HTTP origin') + observation.route, {
        signal, headers: { 'X-Emby-Token': requireFixture(token, 'subtitle API key') }
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      Object.assign(observation, { status: response.status, headers: Object.fromEntries(response.headers), bytes: bytes.toString('base64'), sha256: hash(bytes) });
      const length = response.headers.get('content-length');
      if (length != null) assert.equal(Number(length), bytes.length, name + ': actual public Content-Length');
    } catch (error) { observation.error = errorValue(error); throw Object.assign(error!, { subtitleObservation: observation }); }
    return observation;
  };
  const collect = async () => {
    for (const sample of scenarios.conversions) report.conversions.push(await request(sample.name, requireFixture(sources.get(sample.source), sample.source), sample.format, sample));
    for (const source of sources.values()) {
      for (const format of source.format === 'ssa' ? ['ssa', 'ass'] : [source.format]) {
        report.originals.push(await request(source.name, source, format));
      }
    }
  };
  try {
    database = await createPostgresTestDatabase(null, 'subtitle_text'); await create();
    token = (await runtime!.apiKeys.create('Current subtitle text consumer')).AccessToken;
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', MediaType: 'Video',
      Name: 'Current subtitle text inputs', SortName: 'current subtitle text inputs', Path: sourceMedia, IsFolder: false,
      RunTimeTicks: 120000000n }));
    for (const source of sources.values()) await database.insert('MediaStreamInfos', probeStreamRow(Id, { Type: 'Subtitle', Index: source.index,
      Codec: source.format, Language: 'eng', IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true, Path: source.filename }));
    const beforeAnonymous = report.readers.length;
    const anonymous = await fetch(requireFixture(origin, 'subtitle HTTP origin') + route(requireFixture(sources.values().next().value, 'anonymous subtitle source'), 'vtt'), { signal: t.signal });
    report.anonymousStatus = anonymous.status; await anonymous.arrayBuffer(); assert.equal(anonymous.status, 401);
    assert.equal(report.readers.length, beforeAnonymous, 'Unauthorized text delivery does not open the Local source.');
    await collect();
    report.warmItems = await database.rows('BaseItems', { where: { Id } });
    report.warmStreams = await database.rows('MediaStreamInfos', { where: { ItemId: Id } });
    const schema = database.schemaName; report.postgresSchemas = [database.schemaName, database.controlSchema]; await close();
    await assert.rejects(database.rows('BaseItems'), /closed|not open/iu);
    database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema }); await create();
    report.coldItems = await database.rows('BaseItems', { where: { Id } });
    report.coldStreams = await database.rows('MediaStreamInfos', { where: { ItemId: Id } });
    assert.deepEqual(report.coldItems, report.warmItems); assert.deepEqual(report.coldStreams, report.warmStreams);
    await collect();
    const reference = report.conversions.find(observation => observation.generation === generation);
    assert.ok(reference, 'The declared comparison matrix has a complete cold public response.');
    const sample = requireFixture(scenarios.conversions.find(sample => sample.name === reference.name), reference.name);
    const source = requireFixture(sources.get(sample.source), sample.source);
    const heldFormat = sample.format, heldRoute = route(source, heldFormat, sample);
    assert.equal(reference.route, heldRoute, 'The held reader uses the actual declared conversion, source and playback window.');

    gate = hold(heldRoute);
    cancellation = new AbortController();
    pendingRequest = request('actual-controller-disconnect', source, heldFormat, sample!, AbortSignal.any([t.signal, cancellation.signal]));
    pendingRequest.catch(() => {});
    await atBoundary(gate!.opened!.promise, 'The actual Local subtitle reader did not open.');
    const disconnectReason = Object.assign(new Error('The controlled subtitle HTTP client disconnected.'), { code: 'subtitle-client-disconnect' });
    cancellation.abort(disconnectReason);
    await assert.rejects(pendingRequest, error => {
      report.cancelled = errorValue(error);
      assert.equal(failureProperty(error, 'code'), disconnectReason.code); assert.equal(failureProperty(error, 'message'), disconnectReason.message); return true;
    });
    assert.equal(cancellation.signal.aborted, true);
    report.clientDisconnect = { boundary: 'Closing the public response releases its exclusively owned subtitle reader.',
      referenceName: reference.name, reader: gate!.reader,
      publicDisconnect: await atBoundary(gate!.publicClosed!.promise, 'The actual subtitle HTTP response did not close after its client disconnected.') };
    await atBoundary(gate!.ownerAborted!.promise, 'The disconnected subtitle reader did not receive cancellation.');
    await atBoundary(gate!.closed!.promise, 'The disconnected subtitle reader did not close.');
    assert.equal(fixtureValue(gate, "reader", "closed"), true); assert.equal(fixtureValue(gate, "reader", "readCompleted"), false);
    assert.equal(fixtureValue(gate, "reader", "bytesRead"), 0);
    await atBoundary(runtime!.playback.drainSubtitlePreparations(), 'Subtitle preparation did not finish after its reader closed.');
    await atBoundary(runtime!.drainRequests(), 'The disconnected subtitle HTTP action did not finish.');
    report.clientDisconnect.producerDrained = true;
    gate = undefined; pendingRequest = undefined; cancellation = undefined;
    (report.clientDisconnect as typeof report.clientDisconnect & { readback: unknown }).readback = await request('after-controller-disconnect', source, heldFormat, sample!);
    const publicValue = (value: typeof reference) => ({ status: value.status, contentType: value.headers!['content-type'], bytes: value.bytes, sha256: fixtureValue(value, "sha256") });
    assert.deepEqual(publicValue((fixtureValue(report.clientDisconnect, "readback") as Parameters<typeof publicValue>[0])), publicValue(reference), 'Complete cold HTTP delivery after the detached producer drains.');
    gate = hold(heldRoute);
    pendingRequest = request('actual-runtime-owner-cancellation', source, heldFormat, sample!); pendingRequest.catch(() => {});
    await atBoundary(gate!.opened!.promise, 'The shutdown preparation did not open its actual Local subtitle reader.');
    report.shutdown = { boundary: 'Actual Node runtime.close cancels its admitted subtitle owner while the Local source remains held.', reader: gate!.reader };
    const shutdown = runtime!.close(); shutdown.catch(() => {});
    (report.shutdown as typeof report.shutdown & { ownerAbort: unknown }).ownerAbort = await atBoundary(gate!.ownerAborted!.promise, 'Runtime close did not cancel its actual held subtitle source.');
    assert.equal(fixtureValue(report, "shutdown", "ownerAbort", "code"), 'closed');
    await atBoundary(gate!.closed!.promise, 'Runtime close did not settle its actual Local subtitle reader close.');
    assert.equal(fixtureValue(gate, "reader", "closed"), true);
    report.shutdown.publicDisconnect = await atBoundary(gate!.publicClosed!.promise, 'Runtime close did not close the admitted subtitle HTTP response.');
    await shutdown; report.shutdown.runtimeClosed = true;
    await assert.rejects(pendingRequest, error => { report.shutdown!.clientError = errorValue(error); return true; });
    await close(); gate = undefined; pendingRequest = undefined;
    await assert.rejects(database.rows('BaseItems'), /closed|not open/iu);
    const captured = await captureSubtitleText(output, scenarios, report.conversions.map(({ name, generation, format, bytes, status }) => ({ name, generation, format, bytes, status })), { signal: t.signal, fixtureFiles });
    report.native = captured.report.captures;
    const expected = new Map(fixtureRows(captured.first, 'conversions').map(row => [fixtureString(row, 'name'), row]));
    const nativeReads = new Map(fixtureRows(captured.first, 'candidateReaders').map(row => [`${row.generation}:${row.name}`, row]));
    for (const observation of report.conversions) {
      const sample = requireFixture(scenarios.conversions.find(sample => sample.name === observation.name), observation.name);
      const source = requireFixture(sources.get(sample.source), sample.source);
      const native = requireFixture(expected.get(observation.name), 'native conversion ' + observation.name);
      const read = requireFixture(nativeReads.get(`${observation.generation}:${observation.name}`), 'native reader ' + observation.name);
      if (native.error) {
        assertPublicFailure(observation, native);
        assert.equal(read.textConsumerApplicable, false, 'A public error body is not a subtitle input.');
        continue;
      }
      assert.equal(observation.status, 200, observation.name + ': public HTTP conversion');
      assert.equal(observation.headers?.['content-type'], native.contentType, observation.name + ': public MIME');
      const bytes = Buffer.from(requireFixture(observation.bytes, 'subtitle HTTP body'), 'base64'), text = bytes.toString('utf8');
      const nativeText = fixtureString(native, 'text');
      if (source.format === sample.format) assert.equal(observation.bytes, native.bytes, observation.name + ': original format bytes');
      else if (sample.format === 'json') assert.deepEqual(cues(text), cues(nativeText), observation.name + ': complete cue text, timing and markup');
      else assert.deepEqual(generatedBodyProjection(text, sample.format, 'node'), generatedBodyProjection(nativeText, sample.format, 'native'),
        observation.name + ': complete generated subtitle lines');
      const nativeReaderFailed = sample.format === 'json' ? false : Boolean(native.readerError);
      assert.equal(Boolean(read.error), nativeReaderFailed, observation.name + ': actual Native reader outcome');
      if (!read.error) {
        const baseline = sample.format === 'json' ? nativeText : fixtureString(native, 'readerJson');
        assert.deepEqual(cues(fixtureString(read, 'readerJson')), cues(baseline), observation.name + ': actual Native reads of delivered bytes');
        if (sample.format !== 'json') {
          const generated = readGeneratedBody(nativeText, sample.format);
          assert.equal(typeof generated, 'string', observation.name + ': Node returned subtitle reader JSON');
          assert.deepEqual(cues(generated!), cues(baseline), observation.name + ': Node reads the actual Native writer output');
        }
      }
    }
    for (const observation of report.originals) {
      const native = captured.first.originals.find((row: { name: unknown; format: unknown }) => row.name === observation.name && row.format === observation.format);
      if (native.error) { assertPublicFailure(observation, native); continue; }
      assert.equal(observation.status, 200);
      assert.equal(observation.bytes, native.bytes, observation.name + ': actual Native original-format delivery');
    }
    assert.ok(report.readers.every(reader => reader.closed), 'All actual Local subtitle readers closed.');
    assert.deepEqual(report.mediaProcesses, [], 'Text delivery does not start extraction or AV processing.');
    report.sourceAfter = await Promise.all([...sources.values()].map(async source => ({ name: source.name, sha256: hash(await fs.readFile(source.filename)) })));
    for (const source of report.sourceAfter) assert.equal(source.sha256, requireFixture(sources.get(source.name), source.name).sha256, source.name);
    assert.equal(hash(await fs.readFile(sourceMedia)), hash(Buffer.from(media.media, 'base64')));
    report.componentAcceptance = true;
  } catch (error) { recordFailure(error); }
  finally {
    cancellation?.abort();
    try { await close(); } catch (error) { recordFailure(error); }
    if (pendingRequest) await pendingRequest.catch(() => {});
    if (database) try { await dropPostgresTestDatabase(database); report.cleanup.push({ postgresSchemasRemoved: true }); } catch (error) { recordFailure(error); }
    if (report.failures.length) report.componentAcceptance = false;
    try { await fs.writeFile(path.join(output, 'node-report.json'), filterEvidenceJson(report,
      new Set([token, postgresTestConnectionString].filter((value): value is NonNullable<typeof value> => Boolean(value)))), { flag: 'wx' }); }
    catch (error) { throw new AggregateError([...failures, error], 'Subtitle execution or observation persistence failed.', { cause: failures[0] ?? error }); }
  }
  if (failures.length) throw new AggregateError(failures, 'Current subtitle text conversion or resource cleanup failed.', { cause: failures[0] });
}
