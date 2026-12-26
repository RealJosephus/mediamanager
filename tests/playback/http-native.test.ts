import { fixtureObject, fixtureRows, fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';

import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertValidationOutputChild, validationOutputRoot } from '../../tools/validation/paths.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { createPlaybackState } from './runtime-state.ts';
import { recordCurrentNegotiation, selectionHistory } from './current-negotiation.ts';
import { editionSeed, sessionEditions } from './session-source.ts';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { createMediaFixture, recordPlayback, movieId, originalBytes } from './http-scenario.ts';
import libraryFixture from '../library/fixtures/reference-media.json' with { type: 'json' };
import streamsFixture from '../library/fixtures/reference-streams.json' with { type: 'json' };
import { subtitleLayoutProjection } from './layout-projection.ts';
import { observeComparison } from '../comparison-observations.ts';
import { projectPlaybackTransportBody } from '../helpers/playback-transport-projection.ts';
// The original capture still describes the controlled upstream byte and sidecar responses.
const historical = parseLosslessJson(await readFile(new URL('./fixtures/http-reference.json', import.meta.url), 'utf8')) as typeof import('./fixtures/http-reference.json');
export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE);
const nativeCallback = declareNativeHttpTestFile({ enabled, port: 21672 });
const readerFixture = new URL('../consumer-contracts/fixtures/readers/input.json', import.meta.url);
const readerInput = await readFile(readerFixture);
const readerOutput = path.join(validationOutputRoot(), 'playback-consumer-readers-' + randomUUID());
const readerRecord = await recordOracle({ project: 'tests/consumer-contracts/fixtures/readers/Oracle.csproj', output: readerOutput,
  args: [fileURLToPath(readerFixture), '{output}/native.json'] });
const readers = { input: JSON.parse(readerInput.toString('utf8')), native: JSON.parse(await readFile(path.join(readerOutput, 'native.json'), 'utf8')) };
assert.equal(readers.native.inputSha256, createHash('sha256').update(readerInput).digest('hex'));
const subtitleRoot = 'Z:\\PlaybackSidecars';

async function seed(database: PostgresDatabase) {
  for (const [table, rows] of Object.entries(libraryFixture.tables)) {
    const columns = tableDefinition(table).columns;
    const pending = [...rows], inserted = new Set();
    while (pending.length) {
      const index = table === 'BaseItems' ? pending.findIndex(row => [(row as ObservationVariants<typeof row>).ParentId, (row as ObservationVariants<typeof row>).OwnerId].every(id => !id || inserted.has(id))) : 0;
      assert.notEqual(index,-1);
      const [row] = pending.splice(index,1);
      await database.insert(table,Object.fromEntries(Object.entries(row).map(([name,value])=>[name,value!=null && columns.find(column=>column.name===name)?.type==='INTEGER' && typeof value==='string' ? BigInt(value):value] as const)));
      inserted.add((row as ObservationVariants<typeof row>).Id);
    }
  }
  for (const row of streamsFixture.rows) await database.insert('MediaStreamInfos',row.StreamIndex===5 ? {...row,Path:subtitleRoot+'\\fixture.srt',Codec:'subrip'}:row);
  await database.update('BaseItems',{Id:'22222222-2222-2222-2222-222222222222'},{TotalBitrate:null});
  const editions = editionSeed(libraryFixture, streamsFixture, 'Z:\\CoreFlow\\Movies');
  for (const row of editions.items) await database.insert('BaseItems', row);
  for (const row of editions.tracks) await database.insert('MediaStreamInfos', row);
  await database.insert('LinkedChildren', editions.link);
}

test('native HTTP original bytes, complete negotiation and generated subtitle semantics on PostgreSQL',{skip:!enabled},nativeCallback(async (t, port)=>{
  const schema = `playback_http_${Date.now()}`;
  let database: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, recorded: Awaited<ReturnType<typeof recordPlayback>>, runtimePort: NonNullable<typeof runtime>['networkHost']['listeners'][number]['port'], fixturePort: ReturnType<typeof listeningPort>;
  const delivered: Array<{ route: undefined | string; method: undefined | string; status: number; contentType: undefined | string | number | string[]; contentLength: undefined | string | number | string[]; length: number }> = [], layouts: Array<{ name: string; layout: string; status: unknown; contentType: unknown; contentLength: unknown; body: string; reader: unknown }> = [], substitutions: Array<{ name: string; status: number; body?: unknown; contentRange?: null | string; bytes?: string }> = [];
  const state = await createPlaybackState();
  t.after(() => state.close());
  const current = await recordCurrentNegotiation({ root: state.root, output: readerOutput, port, libraryFixture, streamsFixture });
  assert.equal(current.records.length, 7);
  const expected = { ...historical, records: historical.records.map(record => record.name.startsWith('info-')
    ? current.records.find(entry => entry.name === record.name) : record) };
  const fixture = await createMediaFixture({subtitleRoot});
  try {
    database=await PostgresDatabase.open({connectionString:process.env.MEDIAMANAGER_TEST_POSTGRES,schema,create:true});await seed(database);
    runtime=await createTestRuntime({database,configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},serverId:libraryFixture.serverId,
      programDataPath:state.root,configurationDirectoryPath:path.join(state.root,'config'),vfs:fixture.vfs,identityMap:fixture.identityMap});
    const user=await runtime.users.createUser({Name:'CoreFlowAdmin',Password:'isolated-core-flow-password'});
    await runtime.users.updatePolicy(user.Id,{...libraryFixture.user.Policy});
    await runtime.users.updateConfiguration(user.Id,{...streamsFixture.user});

    for (const { server } of runtime.networkHost.listeners) server.prependListener('request', (request, response) => {
      let length = 0, rewritten = false;
      response.write = new Proxy(response.write, { apply(target, receiver, args) {
        const [chunk, encoding, callback]: [string | Uint8Array, BufferEncoding | (() => void) | undefined, (() => void) | undefined]
          = [args[0], args[1], args[2]];
        let bytes = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string'
          ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(chunk);
        const layout = request.headers['x-test-layout'];
        if (layout && !rewritten && /\/Stream\.(?:vtt|subrip)(?:\?|$)/u.test(request.url!) && response.statusCode === 200) {
          const text = bytes.toString('utf8'), lines = text.split(/\r\n|\r|\n/u);
          bytes = Buffer.from(lines.join(layout === 'cr' ? '\r' : '\n') + (layout === 'lf-tail' ? '\n\n' : ''));
          response.setHeader('Content-Length', bytes.length); rewritten = true;
        }
        length += bytes.length;
        return Reflect.apply(target, receiver, [bytes, typeof encoding === 'function' ? encoding : callback]);
      } });
      response.end = new Proxy(response.end, { apply(target, receiver, args) {
        const [chunk, encoding] = args;
        if (typeof chunk === 'string') length += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
        else if (chunk instanceof Uint8Array) length += chunk.byteLength;
        return Reflect.apply(target, receiver, args);
      } });
      response.once('finish', () => delivered.push({ route: request.url, method: request.method, status: response.statusCode,
        contentType: response.getHeader('Content-Type'), contentLength: response.getHeader('Content-Length'), length }));
    });
    runtimePort = runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
    fixturePort = listeningPort(fixture.server);
    const actual=await recordPlayback(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`);
    recorded = actual;
    assert.equal(actual.records.length,expected.records.length);
    const nativeSessions = new Set(), candidateSessions = new Set();
    const generated = new Map([['subtitle-vtt', 'vtt'], ['subtitle-offset', 'vtt'], ['subtitle-copy', 'vtt'], ['subtitle-time-map', 'vtt'],
      ['subtitle-query-offset', 'vtt'], ['subtitle-alias-subrip', 'srt'], ['subtitle-alias-subrip-offset', 'srt'], ['subtitle-alias-webvtt', 'vtt']] satisfies [unknown, unknown][]);
    const contract = (record: typeof expected['records'][number], sessions: Set<unknown>, identities: { moviePath?: string; subtitleRoot: { length: number | undefined }; token: unknown }) => {
      if (generated.has(record!.name)) {
        const { 'content-length': ignoredLength, ...headers } = record!.headers;
        return { ...record, headers, body: subtitleLayoutProjection(Buffer.from((record!.body.base64 as string), 'base64').toString('utf8'), generated.get(record!.name)!) };
      }
      if (!record!.name.startsWith('info-')) return record;
      if (record!.body && Object.hasOwn(record!.body, 'PlaySessionId')) {
        assert.equal(record!.status, 200);
        assert.match(observationVariants(record!.body).PlaySessionId!, /^[a-f0-9]{32}$/u);
        assert.equal(sessions.has(observationVariants(record!.body).PlaySessionId!), false); sessions.add(observationVariants(record!.body).PlaySessionId!);
      }
      const path = (value: string) => {
        if (value === identities.moviePath) return requireFixture(libraryFixture.tables.BaseItems.find(item => item.Id.replaceAll('-', '') === movieId)?.Path, 'fixture movie identity');
        if (value === identities.subtitleRoot || value.startsWith(identities.subtitleRoot + '\\') || value.startsWith(identities.subtitleRoot + '/'))
          return '<subtitle-root>' + value.slice(identities.subtitleRoot.length).replaceAll('\\', '/');
        return value;
      };
      return { ...record, body: projectPlaybackTransportBody(record!.body, { status: record!.status, token: identities.token, path }) };
    };
    for(let index=0;index<expected.records.length;index++) {
      const nativeRecord = expected.records[index]!;
      if (nativeRecord.name === 'file-head') {
        assert.equal(nativeRecord.status, 405);
        const get = actual.records.find(record => record.name === 'full')!;
        assert.deepEqual(actual.records[index], { ...nativeRecord, status: 200, headers: get.headers });
        continue;
      }
      if (generated.has(nativeRecord.name)) observeComparison(t, nativeRecord.name + ' generated delivery', actual.records[index], nativeRecord);
      // The VFS preserves a valid upstream date for If-Range. File also
      // exposes the strong ETag. Check each extension before native comparison.
      let candidate = actual.records[index];
      if (['full', 'range', 'suffix', 'seek', 'if-range-match', 'if-range-stale', 'static-full', 'static-head', 'static-range'].includes(nativeRecord.name)) {
        const { 'last-modified': modified, ...headers } = candidate.headers;
        assert.equal(modified, 'Sat, 26 Sep 2026 00:00:00 GMT', nativeRecord.name);
        candidate = { ...candidate, headers };
      }
      if (['full', 'range', 'suffix', 'seek', 'if-range-match', 'if-range-stale'].includes(nativeRecord.name)) {
        const { etag, ...headers } = candidate.headers;
        assert.equal(etag, '"fixture-v1"', nativeRecord.name);
        candidate = { ...candidate, headers };
      }
      assert.deepEqual(contract(candidate, candidateSessions, { token: actual.accessToken, subtitleRoot }),
        contract(nativeRecord, nativeSessions,
          { token: current.accessToken, subtitleRoot: current.subtitleRoot, moviePath: current.moviePath }), nativeRecord.name);
    }
    const sub = `/Videos/${movieId}/${movieId}/Subtitles/5`;
    for (const [name, route, format] of [['subtitle-vtt', sub + '/Stream.vtt', 'vtt'],
      ['subtitle-time-map', sub + '/Stream.vtt?addVttTimeMap=true', 'vtt'], ['subtitle-alias-subrip', sub + '/Stream.subrip', 'srt']] satisfies [unknown, unknown, unknown][]) {
      const original = actual.records.find(record => record.name === name);
      for (const layout of format === 'vtt' ? ['lf', 'cr', 'lf-tail'] : ['lf', 'cr']) {
        const response = await fetch(`http://127.0.0.1:${runtimePort}${route}`, { headers: { Authorization: `MediaBrowser Token="${actual.accessToken}"`, 'X-Test-Layout': layout } });
        const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString('utf8');
        assert.equal(response.status, original!.status); assert.equal(response.headers.get('content-type'), original!.headers['content-type']);
        assert.equal(Number(response.headers.get('content-length')), bytes.length);
        const proof = readers.input.subtitles.find((sample: { name: string }) => sample.name === name + '--' + layout);
        assert.ok(proof, name + '/' + layout + ' must have an actual reader observation');
        assert.deepEqual(subtitleLayoutProjection(text, format), subtitleLayoutProjection(proof.text, format));
        assert.deepEqual(subtitleLayoutProjection(text, format), subtitleLayoutProjection(Buffer.from(fixtureString(original?.body, 'base64'), 'base64').toString('utf8'), format));
        layouts.push({ name, layout, status: response.status, contentType: response.headers.get('content-type'),
          contentLength: response.headers.get('content-length'), body: bytes.toString('base64'), reader: readers.native.subtitles.find((sample: { name: unknown }) => sample.name === proof.name) });
      }
    }
    const identityRoot = 'Z:\\CoreFlow\\Movies';
    const identityPath = libraryFixture.tables.BaseItems.find(item => item.Id.replaceAll('-', '').toLowerCase() === movieId)!.Path;
    runtime.configuration.PathSubstitutions = [{ From: identityRoot, To: 'smb://client/Movies' }];
    const mappedPath = 'smb://client/Movies' + identityPath!.slice(identityRoot.length);
    for (const [name, method, body] of [['info-get', 'GET'], ['info-profile', 'POST', {
      DeviceProfile: { MaxStreamingBitrate: 50000000,
        DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'hevc', AudioCodec: 'aac,eac3' }],
        SubtitleProfiles: [{ Format: 'subrip', Method: 'Embed' }, { Format: 'srt', Method: 'External' }] },
      MediaSourceId: movieId, SubtitleStreamIndex: -1,
    }]] satisfies [unknown, unknown, unknown?][]) {
      const response = await fetch(`http://127.0.0.1:${runtimePort}/Items/${movieId}/PlaybackInfo`, {
        method, headers: { Authorization: `MediaBrowser Token="${actual.accessToken}"`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, 200);
      const mapped = parseLosslessJson(await response.text()) as { PlaySessionId: string };
      assert.match(mapped!.PlaySessionId, /^[a-f0-9]{32}$/u);
      assert.ok(!candidateSessions.has(mapped!.PlaySessionId));
      const baseline = fixtureObject(structuredClone(actual.records.find(record => record.name === name)?.body));
      for (const source of fixtureRows(baseline, 'MediaSources')) source.Path = mappedPath;
      const projection = (value: typeof mapped | typeof baseline) => projectPlaybackTransportBody(value, { status: response.status, token: actual.accessToken });
      assert.deepEqual(projection(mapped), projection(baseline));
      assert.equal((await runtime.library.getMediaSources(movieId))[0].Path, identityPath);
      substitutions.push({ name, status: response.status, body: mapped });
    }
    const mappedRead = await fetch(`http://127.0.0.1:${runtimePort}/Items/${movieId}/File`, {
      headers: { Authorization: `MediaBrowser Token="${actual.accessToken}"`, Range: 'bytes=121-239' },
    });
    const mappedBytes = Buffer.from(await mappedRead.arrayBuffer());
    assert.equal(mappedRead.status, 206);
    assert.deepEqual(mappedBytes, originalBytes.subarray(121, 240));
    substitutions.push({ name: 'identity range after client substitution', status: mappedRead.status,
      contentRange: mappedRead.headers.get('content-range'), bytes: mappedBytes.toString('base64') });
    for (const result of delivered) if (result.method !== 'HEAD' && result.status !== 304 && result.contentLength != null)
      assert.equal(Number(result.contentLength), result.length, result.route + ' actual Content-Length');
    assert.equal(candidateSessions.size, 6); assert.equal(nativeSessions.size, 6);
    assert.equal(fixture.requests.filter(request=>request.url!.startsWith('/d/')).every(request=>request.method==='GET'&&!request.authorization),true);
    const before=fixture.requests.length;
    assert.equal((await fetch(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}/Items/${movieId}/File`)).status,401);
    assert.equal(fixture.requests.length,before,'Unauthorized callers must not open storage.');
    const origin = 'http://127.0.0.1:' + runtimePort;
    const history = await selectionHistory(origin, actual.accessToken, user.Id, streamsFixture.user);
    observeComparison(t, 'reopened playback selections with independent account preferences', history, current.history);
    assert.deepEqual(history, current.history);
    assert.deepEqual(history.map(entry => entry.selected), [[2, -1], [1, 3], [1, 3], [1, 3]]);
    const sessions = await sessionEditions(origin, actual.accessToken);
    observeComparison(t, 'remote controls see only the playing edition in Sessions', sessions, current.sessions);
    assert.deepEqual(sessions, current.sessions);
    assert.deepEqual(sessions.map(entry => entry.duration), [76000000000, 88000000000, 76000000000]);
    assert.deepEqual(sessions.map(entry => entry.tracks?.map(track => track[1]) ?? null), [[0, 1, 3], [0, 7, 13], null]);
    assert.ok(sessions.every(entry => entry.name === 'Theatrical cut'));
    fixture.setSlow(true);
    const movieRowId = streamsFixture.rows[0].ItemId;
    for (const StreamIndex of [2, 3]) {
      await database.update('MediaStreamInfos', { ItemId: movieRowId, StreamIndex }, { Language: 'por' });
    }
    const headers = { Authorization: 'MediaBrowser Token="' + actual.accessToken + '"', 'Content-Type': 'application/json' };
    const configured = await fetch(origin + '/Users/Configuration', { method: 'POST', headers,
      body: JSON.stringify({ ...streamsFixture.user, RememberAudioSelections: false, RememberSubtitleSelections: false,
        PlayDefaultAudioTrack: false, AudioLanguagePreference: 'pt-br', SubtitleLanguagePreference: 'pt-br', SubtitleMode: 'Always' }) });
    assert.equal(configured.status, 204);
    const preferred = await fetch(origin + '/Items/' + movieId + '/PlaybackInfo', { headers });
    assert.equal(preferred.status, 200);
    const [selected] = (await preferred.json()).MediaSources;
    assert.deepEqual([selected.DefaultAudioStreamIndex, selected.DefaultSubtitleStreamIndex], [2, 3]);

    const response=await fetch(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}/Items/${movieId}/File`,{headers:{Authorization:`MediaBrowser Token="${actual.accessToken}"`}});
    assert.equal(response.status,200);
    const reader=response.body!.getReader();assert.equal((await reader.read()).done,false);await reader.cancel();
    for(let attempt=0;attempt<100&&!fixture.cancelledReads;attempt++) await delay(10);
    assert.equal(fixture.cancelledReads,1,'Client cancellation must close the upstream original-byte stream.');
  } finally {
    await fixture.close();
    if(database) {await database.client.query(`DROP SCHEMA "${schema}" CASCADE`);await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`);}
    if(runtime) await runtime.close();else await database?.close();
  }
  {
    const output = assertValidationOutputChild(process.env.MEDIAMANAGER_PLAYBACK_HTTP_EVIDENCE
      ? path.resolve(process.env.MEDIAMANAGER_PLAYBACK_HTTP_EVIDENCE) : path.join(validationOutputRoot(), 'playback-http-' + schema));
    await mkdir(output, { recursive: false });
    await writeFile(path.join(output, 'postgres.json'), JSON.stringify({ actual: recorded, schema, subtitleRoot,
      runtimePort, fixturePort, delivered, layouts, substitutions, readerOutput, readerRecord,
      historicalByteCapture: historical.source, currentNegotiation: current.preparation, selectionHistory: current.history, sessions: current.sessions,
      upstreamRequests: fixture.requests, cancelledReads: fixture.cancelledReads,
      runtimeStopped: runtime.networkHost.listeners.every(entry => !entry.server.listening), fixtureStopped: fixture.server.listening === false },
      (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2) + '\n', { flag: 'wx' });
  }
}));
