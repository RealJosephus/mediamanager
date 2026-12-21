import { testDouble } from '../helpers/test-double.ts';

import { observationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { ChildProcess } from 'node:child_process';
import { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { writeConfigurationFile } from '../../src/core/configuration-file.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { subtitleProfile } from '../../src/playback/profile.js';
import { SubtitleCache } from '../../src/playback/subtitle-cache.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { acquireTestResource } from '../helpers/test-resource-lease.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { describeFile } from '../../tools/validation/inventory.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { subtitleLayoutProjection } from './layout-projection.ts';
import { createSubtitleHttpSource, type SubtitleHttpGate, type SubtitleHttpSample } from './http-subtitle-source.ts';
import { captureCurrentHttpSubtitles, hash, json, errorValue } from './fixtures/subtitle-http-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_JELLYFIN_DLL && postgresTestConnectionString);
const fileValue = (value: { exists: boolean; bytes?: number; base64?: string; sha256?: string }) => value.exists ? { exists: true, bytes: value.bytes, base64: value.base64, sha256: value.sha256 } : { exists: false };
const stateValue = (value: { source: { exists: boolean; bytes?: number; base64?: string; sha256?: string; }; cache: { exists: boolean; bytes?: number; base64?: string; sha256?: string; }; meta: { exists: boolean; bytes?: number; base64?: string; sha256?: string; }; sourceOnline: unknown; sourceMode: unknown; }) => ({ source: fileValue(value.source), cache: fileValue(value.cache), meta: fileValue(value.meta),
  sourceOnline: value.sourceOnline, sourceMode: value.sourceMode });
const rawHeaders = (value: { [key: string]: unknown }) => Object.fromEntries(['allow', 'content-type', 'content-length', 'accept-ranges', 'content-range', 'content-disposition',
  'content-encoding', 'etag', 'last-modified', 'cache-control', 'vary', 'location']
  .filter(name => Object.hasOwn(value, name)).map(name => [name, value[name]] as const));
const cueValue = (text: string) => {
  const value = parseLosslessJson(text) as { TrackEvents: Array<{ Text: string; }> };
  return { ...value, TrackEvents: value!.TrackEvents.map((cue) => ({ ...cue, Text: cue.Text.split(/\r\n|\r|\n/u) })) };
};

type MediaCommand = {
  generation: number;
  tool: 'ffmpeg' | 'ffprobe';
  executable: string;
  arguments: string[];
  spawned: boolean;
  closed: boolean;
  pid?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  errors: ReturnType<typeof errorValue>[];
};

type SubtitleDefinition = { name: string; mediaSourceId: string; streamIndex: number };
type SubtitleSourceRequests = ReturnType<typeof createSubtitleHttpSource>['receipts'];

test('current Native HTTP subtitle identities deliver raw responses, formatted text and persistent cold/warm SRT caches through storage plugins', {
  skip: !enabled, timeout: 600000,
}, async t => {
  const output = path.join(validationOutputRoot(), 'subtitle-http-current-' + randomUUID()); await fs.mkdir(output);
  const initialReport = { schemaVersion: 1,
    scope: 'Independent actual Native SubtitleController/helper/ActionResult and ISubtitleEncoder caller-token components compared with Node PostgreSQL/VFS/HTTP consumers. HEAD independently uses actual Native MVC method routing. Native component host does not certify full MVC binding, authentication or PlaybackInfo. Encoder-token cancellation and actual controller client disconnect remain separate observations.',
    profiles: [] as Array<{ name: unknown; input: unknown; native: (ReturnType<typeof captured.native.profiles.find>)['profile']; node: ReturnType<typeof subtitleProfile> }>, actions: [] as Array<unknown>, imports: [] as Array<{ direction: string; source: unknown; wire: Awaited<ReturnType<typeof request>>; state: Awaited<ReturnType<typeof snapshot>> } | { direction: string; report: (Awaited<ReturnType<typeof captureCurrentHttpSubtitles>>)['report']; input: Awaited<ReturnType<typeof describeFile>>; node: { state: Awaited<ReturnType<typeof snapshot>>; srt: Awaited<ReturnType<typeof request>>; vtt: Awaited<ReturnType<typeof request>> }; native: unknown }>, mediaCommands: [] as MediaCommand[], bridgeLeases: [] as Array<{ generation: number; path: string; url: string }>, releasedLeases: [] as Array<{ status: number; generation: number; path: string; url: string; }>, diagnostics: [] as Array<{ generation: number; route: unknown; phase: unknown; error: ReturnType<typeof errorValue> }>, cleanup: [] as Array<{ generation: number; runtimeClosed: boolean; listenersClosed: unknown; databaseClosed: PostgresDatabase['closed'] } | { sourceClosed: boolean; } | { postgresSchemasRemoved: boolean; } | { resourceReleased: boolean; }>, failures: [] as Array<ReturnType<typeof errorValue>>,
    componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    databaseRows?: unknown;
    testInput?: Awaited<ReturnType<typeof describeFile>>;
    native?: unknown;
    nativePublicScope?: unknown;
    sourceRequests?: SubtitleSourceRequests;
    sourceLifecycle?: Array<{ sourceStarted?: boolean; origin: string; sourceStopped?: boolean; }>;
    postgresSchemas?: string[];
    readonly?: { hit: unknown; miss: unknown; retainedCache: Awaited<ReturnType<typeof snapshot>>; missingCache: Awaited<ReturnType<typeof snapshot>> };
    shutdown?: { boundary: string; actualBridgeRequest?: SubtitleHttpGate['actualBridgeRequest']; clientError?: ReturnType<typeof errorValue>; sourceRequests?: SubtitleSourceRequests };
  } = initialReport;
  const failures: unknown[] = [], fail = (error: unknown) => { failures.push(error); report.failures.push(errorValue(error)); };
  const node = path.join(output, 'node'), sourceRoot = path.join(node, 'source'), metadataRoot = path.join(node, 'metadata');
  const dataPath = path.join(node, 'data', 'data'), storageFile = path.join(node, 'storage.json');
  const initialTools = { ffmpeg: validationExecutable('ffmpeg'), ffprobe: validationExecutable('ffprobe') };
  const tools: typeof initialTools & { [key: string]: unknown } = initialTools;
  const samples = new Map<string, SubtitleHttpSample>();
  let resource: Awaited<ReturnType<typeof acquireTestResource>> | undefined, captured: Awaited<ReturnType<typeof captureCurrentHttpSubtitles>>, source: ReturnType<typeof createSubtitleHttpSource> | undefined, runtime: Awaited<ReturnType<typeof createRuntime>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined, lastDatabase, schema: string, token: string | undefined, origin: string | URL, generation = 0, gate: SubtitleHttpGate | undefined, pending, cancellation: AbortController | undefined, storageDefinition: { instances: ({ id: string; type: string; config: {}; } | { id: string; type: string; config: { root: string; writable: boolean; }; })[]; mounts: unknown; prefixes: { identityRoot: string; accessRoot: string; style: string; purpose: string; returnAccess: string; }[] };
  const processChannel = 'tracing:child_process.spawn:start';
  const bridgeChannel = 'http.server.request.start';
  const observe = (message: unknown) => {
    if (!message || typeof message !== 'object' || !('process' in message) || !(message.process instanceof ChildProcess)) return;
    const child = message.process;
    const tool = (['ffmpeg', 'ffprobe'] as const).find(name => tools[name] === child.spawnfile);
    if (!tool) return;
    const entry: MediaCommand = { generation, tool, executable: child.spawnfile, arguments: child.spawnargs.slice(1),
      spawned: false, closed: false, errors: [] };
    report.mediaCommands.push(entry);
    child.once('spawn', () => {
      Object.assign(entry, { pid: child.pid, spawned: true });
      if (gate && entry.arguments.includes('-c:s')) gate.ffmpegSpawned = true;
    });
    child.once('error', error => entry.errors.push(errorValue(error)));
    child.once('close', (exitCode, signal) => Object.assign(entry, { closed: true, exitCode, signal }));
  };
  const observeBridge = (message: unknown) => {
    if (!gate || !message || typeof message !== 'object' || !('request' in message) || !('response' in message)) return;
    const { request: incoming, response } = message;
    if (!(incoming instanceof IncomingMessage) || !(response instanceof ServerResponse) || !incoming.url) return;
    const requestPath = incoming.url;
    if (gate.stage === 'controller-disconnect' && incoming.socket.localPort === Number(new URL(origin).port)
      && requestPath.startsWith('/Videos/' + gate.publicId + '/' + gate.publicId + '/Subtitles/')) {
      const selected = gate;
      response.once('close', () => selected.publicClosed.resolve({ method: incoming.method, path: requestPath, writableFinished: response.writableFinished }));
    }
    if (!['ffmpeg', 'controller-disconnect'].includes(gate.stage) || !gate.ffmpegSpawned || incoming.method !== 'GET') return;
    const lease = report.bridgeLeases.find(value => {
      const address = new URL(value.url); return value.generation === generation && incoming.socket.localPort === Number(address.port) && requestPath === address.pathname;
    });
    if (lease) { gate.bridgeRead = true; gate.actualBridgeRequest = { method: incoming.method, localPort: incoming.socket.localPort, path: requestPath, lease: lease.url }; }
  };
  const close = async () => {
    if (!runtime) return;
    const owned = runtime; runtime = undefined;
    try {
      await owned.close();
      const listenersClosed = owned.networkHost.listeners.every((listener) => !listener.server.listening);
      report.cleanup.push({ generation, runtimeClosed: true, listenersClosed, databaseClosed: database!.closed });
      assert.ok(listenersClosed); assert.equal(database!.closed, true);
      for (const command of report.mediaCommands.filter(value => value.generation === generation)) {
        assert.equal(command.closed, true, 'An actual media child closed before runtime shutdown returned.');
      }
    } finally { lastDatabase = database; database = undefined; }
  };
  const create = async () => {
    generation++; database ??= await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema });
    runtime = await createRuntime(testDouble<NonNullable<Parameters<typeof createRuntime>[0]>>({ database, ...await readInstanceConfiguration(node), storageConfiguration: storageFile,
      mediaEncoderOptions: { startupFFmpegPath: tools.ffmpeg }, autoDiscoveryOptions: { enabled: false },
      onError: (error, context: { request?: { url?: unknown }; phase?: unknown }) => report.diagnostics.push({ generation, route: context?.request?.url, phase: context?.phase, error: errorValue(error) }) }));
    const bridge = runtime.extraction!.bridge, lease = bridge.lease.bind(bridge);
    bridge.lease = async (...arguments_) => { const owned = await lease(...arguments_); report.bridgeLeases.push({ generation, path: arguments_[0], url: owned.url }); return owned; };
    await runtime.start(); origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(value => value.scheme === 'http')!.port;
    if (report.databaseRows) assert.deepEqual(await database.rows('MediaStreamInfos'), report.databaseRows, 'Cold PostgreSQL reopens retain original HTTP subtitle identity rows.');
  };
  const file = async (filename: string, metadata = false) => {
    let stat, bytes: Buffer<ArrayBuffer | SharedArrayBuffer> | undefined;
    try { stat = metadata ? await runtime!.fileSystem.stat(filename, { bigint: true }) : await fs.stat(filename, { bigint: true });
      bytes = metadata ? await runtime!.fileSystem.readFile(filename) : await fs.readFile(filename); }
    catch (error) { if (['ENOENT', 'ENOTDIR', 'not-found', 'not-directory'].includes((failureProperty(error, 'code') as string))) return { filename, exists: false }; throw error; }
    return { filename, exists: true, bytes: bytes.length, base64: bytes.toString('base64'), sha256: hash(bytes), text: bytes.toString('utf8'), modifiedNanoseconds: String(stat.mtimeNs) };
  };
  const paths = (definition: SubtitleDefinition) => {
    const cache = runtime?.extraction?.subtitleCache;
    assert.ok(cache instanceof SubtitleCache, 'The fixture must exercise the runtime cache implementation.');
    return cache.paths(definition.mediaSourceId, definition.streamIndex);
  };
  const snapshot = async (definition: SubtitleDefinition) => {
    const sample = samples.get(definition.name), cache = paths(definition);
    assert.ok(sample, 'Missing subtitle fixture ' + definition.name);
    return { source: await file(sample.filename), cache: await file(cache.filename, true), meta: await file(cache.metadata, true),
      sourceOnline: source!.online, sourceMode: sample.mode };
  };
  const request = async (definition: { mediaSourceId: string; streamIndex: unknown }, action: { op: string; format: string;  headers?: unknown; method?: string; cancelAfterBytes?: undefined | number; }, signal: ReturnType<typeof AbortSignal.any> = t.signal) => {
    const id = definition.mediaSourceId.replaceAll('-', '').toLowerCase();
    const route = `/Videos/${id}/${id}/Subtitles/${definition.streamIndex}/Stream.${action.op === 'raw' ? 'srt?format=' : action.format + '?copyTimestamps=true&startPositionTicks=0&endPositionTicks=0'}`;
    const headers = { Authorization: `MediaBrowser Token="${token}"`, ...(action.headers as object) };
    const response = await fetch(origin + route, { method: action.method ?? 'GET', headers, signal });
    let bytes: Buffer<ArrayBuffer>;
    if (action.cancelAfterBytes) {
      const reader = response.body!.getReader(), chunks: Array<Uint8Array<ArrayBuffer>> = []; let size = 0;
      while (size < action.cancelAfterBytes) { const next = await reader.read(); assert.equal(next.done, false); chunks.push(next.value); size += next.value.byteLength; }
      bytes = Buffer.concat(chunks).subarray(0, action.cancelAfterBytes);
      await gate!.entered.promise; cancellation!.abort(); await reader.cancel().catch(() => {});
    } else bytes = Buffer.from(await response.arrayBuffer());
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && action.method !== 'HEAD' && !action.cancelAfterBytes) assert.equal(BigInt(contentLength), BigInt(bytes.length), 'A declared response length describes the actual complete body.');
    return { route, method: action.method ?? 'GET', status: response.status, headers: Object.fromEntries(response.headers),
      base64: bytes.toString('base64'), bytes: bytes.length, sha256: hash(bytes), text: bytes.toString('utf8'), partial: Boolean(action.cancelAfterBytes) };
  };
  const compareWire = (actual: { route: string; method: string; status: number; headers: { [k: string]: string; }; base64: string; bytes: number; sha256: string; text: string; partial: boolean; }, expected: { status: unknown; headers: { [key: string]: string }; base64: unknown; text: string }, action: { op: string; format: string }, label: string, definition?: { name: string; sourceTarget: string }) => {
    const original = definition && samples.get(definition.name)?.source;
    const sourceFormat = definition && path.win32.extname(source!.origin + definition.sourceTarget).slice(1).toLowerCase();
    const generatedSrt = action.op === 'format' && action.format === 'srt'
      && original?.extension === '.smi' && original.codec === 'sami' && sourceFormat === 'smi';
    assert.equal(actual.status, expected.status, label + ': actual delivered status');
    assert.equal(actual.headers['content-type'], expected.headers['content-type'], label + ': actual delivered MIME');
    if (action.op === 'raw') {
      assert.equal(actual.headers['last-modified'], undefined, label + ': raw subtitle proxy omits the origin date');
      assert.equal(actual.headers.etag, undefined, label + ': raw subtitle proxy omits the origin tag');
      assert.deepEqual(rawHeaders(actual.headers), rawHeaders(expected.headers), label + ': selected raw response headers');
      assert.equal(actual.base64, expected.base64, label + ': complete original or declared partial bytes');
    } else if (actual.status === 200 && generatedSrt) {
      assert.deepEqual(subtitleLayoutProjection(actual.text, 'srt'), subtitleLayoutProjection(expected.text, 'srt'), label + ': complete generated SRT lines');
    } else if (actual.status !== 200 || ['srt', 'ass', 'ssa', 'smi'].includes(action.format)) {
      assert.equal(actual.base64, expected.base64, label + ': original or persistent SRT bytes');
    } else if (action.format === 'json') assert.deepEqual(cueValue(actual.text), cueValue(expected.text), label + ': complete cue values and text');
    else assert.deepEqual(subtitleLayoutProjection(actual.text, action.format), subtitleLayoutProjection(expected.text, action.format), label + ': complete generated subtitle body');
  };
  const releasedLeases = async () => {
    for (const lease of report.bridgeLeases.filter(value => value.generation === generation)) {
      const response = await fetch(lease.url, { method: 'HEAD', signal: AbortSignal.timeout(2000) }); await response.arrayBuffer();
      report.releasedLeases.push({ ...lease, status: response.status }); assert.equal(response.status, 404);
    }
  };
  subscribe(processChannel, observe);
  subscribe(bridgeChannel, observeBridge);
  try {
    resource = await acquireTestResource('native-media-5244', { signal: t.signal });
    report.testInput = await describeFile(fileURLToPath(import.meta.url));
    captured = await captureCurrentHttpSubtitles({ output: path.join(output, 'native'), signal: t.signal }); report.native = captured.report;
    report.nativePublicScope = captured.native.scope;
    await fs.mkdir(sourceRoot, { recursive: true }); await fs.mkdir(metadataRoot);
    const configuration = path.join(node, 'config'); await fs.mkdir(configuration);
    await writeConfigurationFile(path.join(configuration, 'system.xml'), 'server', { ...defaultConfiguration('server'), IsStartupWizardCompleted: true });
    await writeConfigurationFile(path.join(configuration, 'network.xml'), 'network', { ...defaultConfiguration('network'), InternalHttpPort: 0,
      LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnablePublishedServerUriByRequest: true });
    const style = process.platform === 'win32' ? 'windows' : 'posix';
    storageDefinition = { instances: [{ id: 'source', type: 'http', config: {} }, { id: 'subtitle-cache', type: 'local', config: { root: metadataRoot, writable: true } },
      { id: 'unread-media', type: 'local', config: { root: sourceRoot, writable: false } }], mounts: [
      { path: '/http-subtitles', instanceId: 'source', capabilities: {} },
      { path: '/http-subtitle-redirects', instanceId: 'source', capabilities: {} },
      { path: '/subtitle-cache', instanceId: 'subtitle-cache', capabilities: { create: true, replace: true, mkdir: true, delete: true } },
      { path: '/unread-media', instanceId: 'unread-media', capabilities: {} }], prefixes: [
      { identityRoot: 'http://127.0.0.1:5244/source', accessRoot: '/http-subtitles', style: 'uri', purpose: 'library', returnAccess: 'Retain each original HTTP subtitle identity and selected read-only source.' },
      { identityRoot: 'http://127.0.0.1:5244/redirected', accessRoot: '/http-subtitle-redirects', style: 'uri', purpose: 'library', returnAccess: 'Permit the owned subtitle endpoint to deliver redirected bytes.' },
      { identityRoot: dataPath, accessRoot: '/subtitle-cache', style, purpose: 'metadata', returnAccess: 'Independent persistent subtitle cache owner.' },
      { identityRoot: sourceRoot, accessRoot: '/unread-media', style, purpose: 'library', returnAccess: 'Controlled File media descriptor only; no media bytes are claimed.' }] };
    await fs.writeFile(storageFile, json(storageDefinition), { flag: 'wx' });
    const handoffDefinition = captured.input.cases.find((value: { name: string }) => value.name === 'http-sami-cache-lifecycle');
    const imported = { ...handoffDefinition, name: 'native-http-cache-import', mediaSourceId: 'f8a00000-0000-0000-0000-000000000100' };
    const readonlyMiss = { ...imported, name: 'readonly-cache-miss', sourceTarget: '/source/readonly-miss.sami', mediaSourceId: 'f8a00000-0000-0000-0000-000000000101' };
    for (const definition of [...captured.input.cases, imported, readonlyMiss]) {
      const bytes = captured.input.sources.find((value: { name: unknown }) => value.name === definition.source), filename = path.join(sourceRoot, definition.name + bytes.extension);
      await fs.writeFile(filename, Buffer.from(bytes.base64, 'base64'), { flag: 'wx' });
      samples.set(definition.name, { definition, source: bytes, filename, mode: 'online', changed: false });
    }
    source = createSubtitleHttpSource(samples); report.sourceRequests = source.receipts; report.sourceLifecycle = source.lifecycle; await source.start();
    database = await createPostgresTestDatabase(null, 'http_subtitles'); schema = database.schemaName; lastDatabase = database;
    report.postgresSchemas = [schema, database.controlSchema]; await create(); token = (await runtime!.apiKeys.create('Current HTTP subtitles')).AccessToken;
    for (const definition of [...captured.input.cases, imported, readonlyMiss]) {
      const Id = definition.mediaSourceId.toUpperCase(), sample = samples.get(definition.name)!;
      const mediaPath = definition.mediaProtocol === 'Http' ? source.origin + '/unread-media/' + definition.name + '.mkv' : path.join(sourceRoot, 'unread-' + definition.name + '.mkv');
      await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', MediaType: 'Video',
        Name: definition.name, SortName: definition.name, Path: mediaPath, IsFolder: false, RunTimeTicks: 120000000n }));
      await database.insert('MediaStreamInfos', probeStreamRow(Id, { Type: 'Subtitle', Index: definition.streamIndex, Codec: sample.source.codec,
        Language: 'eng', IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true, Path: source.origin + definition.sourceTarget }));
    }
    report.databaseRows = await database.rows('MediaStreamInfos');
    for (const definition of captured.input.profiles) {
      const stream = { Type: 'Subtitle', Index: 0, IsExternal: definition.external ?? true, SupportsExternalStream: true, IsTextSubtitleStream: true,
        Codec: definition.codec, Language: 'eng', Path: source.origin + '/profile-source.subtitle' };
      const mediaSource = { Id: 'f8a00000-0000-0000-0000-000000000099', Protocol: 'File', MediaStreams: [stream], Container: 'mkv' };
      const actual = subtitleProfile(mediaSource, stream, { SubtitleProfiles: [{ Method: definition.method, Format: definition.candidate, Container: 'mkv' }] }, 'mkv',
        { PlayMethod: definition.playMethod, CanExtractSubtitle: value => runtime!.extraction!.supportsSubtitle(mediaSource, value) });
      const expected = captured.native.profiles.find((value: { name: unknown }) => value.name === definition.name).profile;
      report.profiles.push({ name: definition.name, input: definition, native: expected, node: actual });
      assert.deepEqual({ Format: actual.Format, Method: actual.Method }, { Format: expected.Format, Method: expected.Method }, definition.name + ': advertised delivery format and method');
    }
    for (const definition of captured.input.cases) {
      await source.start(); const sample = samples.get(definition.name)!, native = captured.native.cases.find((value: { name: unknown }) => value.name === definition.name);
      const [actualSource] = await runtime!.library.getMediaSources(definition.mediaSourceId);
      assert.equal(actualSource.Protocol, definition.mediaProtocol); assert.equal(observationVariants(actualSource.MediaStreams![0])!.Path, native.subtitlePath);
      for (const actionDefinition of definition.actions) {
        if (actionDefinition.cold) { await close(); await create(); }
        const expected = native.actions.find((value: { name: unknown }) => value.name === actionDefinition.name), action = { generation, caseName: definition.name, ...actionDefinition, before: await snapshot(definition) };
        report.actions.push(action); const requestStart = source.receipts.length;
        assert.deepEqual(stateValue(action.before), stateValue(expected.before), definition.name + '/' + actionDefinition.name + ': durable bytes and source state before');
        switch (actionDefinition.op) {
          case 'source-mode': sample.mode = actionDefinition.mode; if (sample.mode === 'offline') await source.stop(); else await source.start(); break;
          case 'write-source': await source.write(sample, actionDefinition.revision); break;
          case 'seed-cache': {
            const cache = paths(definition); await runtime!.fileSystem.mkdir(cache.directory, { recursive: true });
            if (Object.hasOwn(actionDefinition, 'cacheBase64')) await runtime!.fileSystem.writeFile(cache.filename, Buffer.from(actionDefinition.cacheBase64, 'base64'));
            if (Object.hasOwn(actionDefinition, 'metaBase64')) await runtime!.fileSystem.writeFile(cache.metadata, Buffer.from(actionDefinition.metaBase64, 'base64'));
            break;
          }
          case 'delete-meta': case 'delete-cache': {
            const cache = paths(definition); try { await runtime!.fileSystem.unlink(actionDefinition.op === 'delete-meta' ? cache.metadata : cache.filename); }
            catch (error) { if (!['ENOENT', 'not-found'].includes((failureProperty(error, 'code') as string))) throw error; } break;
          }
          case 'empty-cache': { const cache = paths(definition); await runtime!.fileSystem.mkdir(cache.directory, { recursive: true }); await runtime!.fileSystem.writeFile(cache.filename, Buffer.alloc(0)); break; }
          case 'raw': case 'format': {
            if (actionDefinition.cancelAt || actionDefinition.cancelAfterBytes || actionDefinition.clientDisconnectAfterRead) {
              gate = { caseName: definition.name, stage: actionDefinition.clientDisconnectAfterRead ? 'controller-disconnect' : actionDefinition.cancelAt ?? 'raw-response',
                publicId: definition.mediaSourceId.replaceAll('-', '').toLowerCase(), cancelAfterBytes: actionDefinition.cancelAfterBytes,
                entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), publicClosed: Promise.withResolvers<{ method: string | undefined; path: string; writableFinished: boolean }>(), ffmpegSpawned: false, bridgeRead: false };
              source.setGate(gate); cancellation = new AbortController();
              if (actionDefinition.cancelAt) {
                const [mediaSource] = await runtime!.library.getMediaSources(definition.mediaSourceId), stream = observationVariants(mediaSource.MediaStreams!.find((value) => value!.Type === 'Subtitle' && value!.Index === definition.streamIndex));
                pending = runtime!.extraction!.subtitle(mediaSource, stream!, runtime!.playback.accessPath({ Id: mediaSource.Id }, stream!.Path, false), { signal: AbortSignal.any([t.signal, cancellation.signal]) });
              } else pending = request(definition, actionDefinition, AbortSignal.any([t.signal, cancellation.signal]));
              void pending.catch(() => {});
              await Promise.race([gate!.entered.promise, pending.then(() => { throw new Error('The real HTTP cancellation input was not reached.'); }),
                delay(10000, undefined, { ref: false, signal: t.signal }).then(() => { throw new Error('The real HTTP cancellation input did not arrive.'); })]);
              if (actionDefinition.cancelAfterBytes) { action.wire = await pending; compareWire(action.wire, expected.wire, actionDefinition, definition.name + '/' + actionDefinition.name, definition); }
              else if (actionDefinition.clientDisconnectAfterRead) {
                assert.equal(gate!.ffmpegSpawned, true); assert.equal(gate!.bridgeRead, true);
                cancellation.abort(); await assert.rejects(pending, error => { action.clientError = errorValue(error); return failureProperty(error, 'name') === 'AbortError'; });
                assert.ok(gate?.stage === 'controller-disconnect');
                action.publicDisconnect = await Promise.race([gate!.publicClosed.promise,
                  delay(10000, undefined, { ref: false, signal: t.signal }).then(() => { throw new Error('The actual subtitle consumer did not close.'); })]);
                assert.equal(action.publicDisconnect.writableFinished, false);
                gate!.release.resolve(); await runtime!.playback.drainSubtitlePreparations();
                action.actualBridgeRequest = gate!.actualBridgeRequest;
              }
              else {
                if (actionDefinition.cancelAt === 'ffmpeg') {
                  assert.equal(gate!.ffmpegSpawned, true); assert.equal(gate!.bridgeRead, true, 'A real text conversion child requested the owned bridge input.');
                  action.actualBridgeRequest = gate!.actualBridgeRequest;
                }
                cancellation.abort(); await assert.rejects(pending, error => { action.componentError = errorValue(error); return failureProperty(error, 'code') === 'cancelled'; });
                await close(); source.setGate(undefined); gate = undefined; await source.drain(requestStart); await create();
              }
              action.cancellation = { stage: actionDefinition.clientDisconnectAfterRead ? 'controller-disconnect' : actionDefinition.cancelAt ?? 'raw-response', triggered: true,
                boundary: actionDefinition.cancelAt ? 'Actual extraction caller token compared with Native ISubtitleEncoder caller token.'
                  : actionDefinition.clientDisconnectAfterRead ? 'Actual controller client disconnected after the real FFmpeg bridge read; producer input then released and actual preparation drained.' : 'Actual HTTP body prefix then client disconnect.' };
              assert.equal(expected.cancellation.triggered, true); source.setGate(undefined); gate = undefined; pending = undefined; cancellation = undefined;
            } else { action.wire = await request(definition, actionDefinition); compareWire(action.wire, expected.wire, actionDefinition, definition.name + '/' + actionDefinition.name, definition); }
            await releasedLeases(); break;
          }
          default: throw new Error('Undeclared HTTP subtitle action: ' + actionDefinition.op);
        }
        await source.drain(requestStart); action.sourceRequests = source.receipts.slice(requestStart); action.after = await snapshot(definition);
        assert.deepEqual(stateValue(action.after), stateValue(expected.after), definition.name + '/' + actionDefinition.name + ': complete durable source/cache/meta after');
        for (const receipt of action.sourceRequests) { assert.equal(receipt.finished, true); assert.equal(receipt.responseClosed, true); assert.equal(receipt.socketClosed, true);
          assert.equal(receipt.headers.authorization, undefined); assert.equal(receipt.headers.cookie, undefined); }
      }
    }
    const nativeCache = captured.native.cases.find((value: { name: string }) => value.name === 'http-sami-cache-lifecycle').actions.find((value: { name: string }) => value.name === 'warm-srt');
    const importedPaths = paths(imported); await runtime!.fileSystem.mkdir(importedPaths.directory, { recursive: true });
    await runtime!.fileSystem.writeFile(importedPaths.filename, Buffer.from(nativeCache.after.cache.base64, 'base64'));
    if (nativeCache.after.meta.exists) await runtime!.fileSystem.writeFile(importedPaths.metadata, Buffer.from(nativeCache.after.meta.base64, 'base64'));
    await source.stop(); await close(); await create();
    const importedWire = await request(imported, { op: 'format', format: 'srt' });
    compareWire(importedWire, nativeCache.wire, { op: 'format', format: 'srt' }, 'Native persistent HTTP cache imported into cold offline Node');
    report.imports.push({ direction: 'Native-to-cold-Node', source: nativeCache.after.cache, wire: importedWire, state: await snapshot(imported) });
    const writable = runtime!.storage.configuration(), readonly = structuredClone(writable);
    readonly.instances.find((value) => value.id === 'subtitle-cache')!.config.writable = false;
    readonly.mounts.find((value) => value.instanceId === 'subtitle-cache')!.capabilities = {}; await runtime!.storage.configure(readonly);
    const hit = await request(imported, { op: 'format', format: 'srt' }), miss = await request(readonlyMiss, { op: 'format', format: 'srt' });
    compareWire(hit, nativeCache.wire, { op: 'format', format: 'srt' }, 'Read-only HTTP cache hit'); assert.equal(miss.status, 500);
    report.readonly = { hit, miss, retainedCache: await snapshot(imported), missingCache: await snapshot(readonlyMiss) };
    assert.equal(report.readonly.missingCache.cache.exists, false); await runtime!.storage.configure(writable);
    assert.deepEqual(await database.rows('MediaStreamInfos'), report.databaseRows, 'All original subtitle URL/query rows remain persistent.');
    const handoffState = await snapshot(handoffDefinition), handoffSrt = await request(handoffDefinition, { op: 'format', format: 'srt' }),
      handoffVtt = await request(handoffDefinition, { op: 'format', format: 'vtt' });
    assert.equal(handoffState.cache.exists, true);
    const handoffInput = { schemaVersion: 1, profiles: [], sources: captured.input.sources,
      cases: [{ ...handoffDefinition, name: 'node-generated-http-cache-native-reopen', actions: [
        { name: 'seed-node-assets', op: 'seed-cache', cacheBase64: handoffState.cache.base64,
          ...(handoffState.meta.exists ? { metaBase64: handoffState.meta.base64 } : {}) },
        { name: 'real-source-offline', op: 'source-mode', mode: 'offline' },
        { name: 'cold-native-srt', op: 'format', format: 'srt', cold: true },
        { name: 'cold-native-vtt', op: 'format', format: 'vtt', cold: true },
      ] }] };
    const handoffFile = path.join(output, 'node-to-native-input.json'); await fs.writeFile(handoffFile, json(handoffInput), { flag: 'wx' });
    await source.start();
    gate = { caseName: readonlyMiss.name, stage: 'ffmpeg', entered: Promise.withResolvers<void>(), ffmpegSpawned: false, bridgeRead: false };
    source.setGate(gate); cancellation = new AbortController();
    const shutdownRequests = source.receipts.length;
    pending = request(readonlyMiss, { op: 'format', format: 'srt' }, AbortSignal.any([t.signal, cancellation.signal])); void pending.catch(() => {});
    await Promise.race([gate!.entered.promise, pending.then(() => { throw new Error('The actual shutdown preparation was not held.'); }),
      delay(10000, undefined, { ref: false, signal: t.signal }).then(() => { throw new Error('The actual shutdown preparation did not reach its source.'); })]);
    assert.equal(gate!.ffmpegSpawned, true); assert.equal(gate!.bridgeRead, true);
    report.shutdown = { boundary: 'Node runtime shutdown of an admitted real public subtitle preparation; not a Native server-shutdown claim.', actualBridgeRequest: gate!.actualBridgeRequest };
    await close();
    await assert.rejects(pending, error => { report.shutdown!.clientError = errorValue(error); return error instanceof Error; });
    await source.drain(shutdownRequests); report.shutdown.sourceRequests = source.receipts.slice(shutdownRequests);
    assert.ok(report.shutdown.sourceRequests.every(value => value.finished && value.responseClosed && value.socketClosed));
    source.setGate(undefined); gate = undefined; pending = undefined; cancellation = undefined; await source.stop();
    const returned = await captureCurrentHttpSubtitles({ output: path.join(output, 'node-to-native'), inputFile: handoffFile, signal: t.signal });
    const returnedCase = returned.native.cases[0], returnedSrt = returnedCase.actions.find((value: { name: string }) => value.name === 'cold-native-srt'), returnedVtt = returnedCase.actions.find((value: { name: string }) => value.name === 'cold-native-vtt');
    compareWire(handoffSrt, returnedSrt.wire, { op: 'format', format: 'srt' }, 'Node-produced HTTP SRT asset consumed by cold offline Native');
    compareWire(handoffVtt, returnedVtt.wire, { op: 'format', format: 'vtt' }, 'Node-produced HTTP SRT asset converted by cold offline Native');
    assert.deepEqual(fileValue(returnedSrt.after.cache), fileValue(handoffState.cache)); assert.deepEqual(fileValue(returnedSrt.after.meta), fileValue(handoffState.meta));
    assert.equal(returnedSrt.after.sourceOnline, false); assert.equal(returnedVtt.after.sourceOnline, false);
    report.imports.push({ direction: 'Node-to-cold-Native', report: returned.report, input: await describeFile(handoffFile),
      node: { state: handoffState, srt: handoffSrt, vtt: handoffVtt }, native: returnedCase });
    for (const command of report.mediaCommands.filter(value => value.arguments.includes('-c:s'))) {
      assert.equal(command.arguments[command.arguments.indexOf('-c:s') + 1], 'srt');
      assert.ok(command.arguments.includes('-an') && command.arguments.includes('-vn') && command.arguments.includes('-dn'));
      assert.equal(command.arguments.some((value) => /^-(?:c:[av]|vf|af|filter|hwaccel)/u.test(value)), false);
      const input = command.arguments[command.arguments.indexOf('-i') + 1]; assert.ok(report.bridgeLeases.some(lease => lease.url === input), 'The actual text tool receives its own recorded VFS bridge lease.');
      await assert.rejects(fs.stat(command.arguments.at(-1)!), { code: 'ENOENT' });
    }
    report.componentAcceptance = true;
  } catch (error) { fail(error); }
  finally {
    cancellation?.abort(); gate?.release?.resolve();
    try { await close(); } catch (error) { fail(error); }
    if (pending) await pending.catch(() => {});
    try { await source?.stop(); report.cleanup.push({ sourceClosed: true }); } catch (error) { fail(error); }
    unsubscribe(processChannel, observe);
    unsubscribe(bridgeChannel, observeBridge);
    if (database ?? lastDatabase) try { await dropPostgresTestDatabase(database ?? lastDatabase); report.cleanup.push({ postgresSchemasRemoved: true }); } catch (error) { fail(error); }
    if (resource) try { await resource.release(); report.cleanup.push({ resourceReleased: true }); } catch (error) { fail(error); }
    if (failures.length) report.componentAcceptance = false;
    try { await fs.writeFile(path.join(output, 'node-report.json'), filterEvidenceJson(report, new Set([token, postgresTestConnectionString].filter((value): value is NonNullable<typeof value> => Boolean(value)))), { flag: 'wx' }); }
    catch (error) { throw new AggregateError([...failures, error], 'HTTP subtitle execution or report persistence failed.', { cause: failures[0] ?? error }); }
  }
  if (failures.length) throw new AggregateError(failures, 'Current HTTP subtitle consumer or resource closure failed.', { cause: failures[0] });
});
