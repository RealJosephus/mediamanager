import type { IncomingMessage, ServerResponse, OutgoingHttpHeader } from 'node:http';
import { fixtureObject, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { createPlaybackState } from './runtime-state.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { IdentityAccessMap } from '../../src/storage/index.js';
import { extractionFixture } from './extraction-fixture.ts';
import reference from './fixtures/hls-reference.json' with { type: 'json' };
import lifecycle from './fixtures/hls-lifecycle-reference.json' with { type: 'json' };
import masterVariants from './fixtures/hls-master-reference.json' with { type: 'json' };
import sessionReference from './fixtures/hls-session-reference.json' with { type: 'json' };
import library from '../library/fixtures/reference-media.json' with { type: 'json' };
import { hlsManifestProjection } from './layout-projection.ts';
import { readDeliveredHlsLayouts } from './hls-layout-reader.ts';
import { observeComparison } from '../comparison-observations.ts';
import { assertValidationOutputChild } from '../../tools/validation/paths.ts';
import { playbackTransportSummary, projectHlsRequestIdentities, withStreamDiagnostics } from '../helpers/playback-transport-projection.ts';

const id = '22222222222222222222222222222222';
const headersOf = (response: Response) => ({ status: response.status, headers: Object.fromEntries(['content-type', 'content-length', 'accept-ranges', 'expires', 'cache-control', 'etag', 'last-modified'].map(key => [key, response.headers.get(key)] as const)) });
const projection = (probe: { streams: Array<Record<string, unknown>>; packets: Array<Record<string, unknown>> }) => ({ streams: probe.streams?.map((value) => Object.fromEntries(['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'sample_rate', 'channels'].filter(key => value[key] != null).map(key => [key, value[key]] as const))),
  packets: probe.packets?.map((value) => Object.fromEntries(['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'data_hash', 'flags'].filter(key => value[key] != null).map(key => [key, value[key]] as const))) });

function holdLastResponseByte(response: ServerResponse, nextRequest: Promise<unknown>, sendTail: () => void) {
  const write: ServerResponse['write'] = response.write.bind(response);
  const end = response.end;
  let remaining: number | undefined, tail: Buffer | undefined;
  response.write = (chunk: unknown, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    if (response.statusCode === 206 && Buffer.isBuffer(chunk) && chunk.length) {
      remaining ??= Number(response.getHeader('Content-Length'));
      remaining -= chunk.length;
      if (remaining === 0) { tail = chunk.subarray(-1); chunk = chunk.subarray(0, -1); }
    }
    return typeof encoding === 'string' ? write(chunk, encoding, callback) : write(chunk, encoding);
  };
  response.end = (...args: [chunk?: unknown, encodingOrCallback?: BufferEncoding | (() => void), callback?: () => void]) => {
    if (!tail) return Reflect.apply(end, response, args) as ServerResponse;
    const finalByte = tail;
    // Keep an actual advertised byte off the wire. Delaying finish alone would
    // also let a reader that consumes each whole segment sequentially pass.
    void nextRequest.then(() => {
      if (!response.destroyed) { sendTail(); write(finalByte); Reflect.apply(end, response, args); }
    }).catch(error => response.destroy(error));
    return response;
  };
}

async function seed(database: PostgresDatabase) {
  for (const [table, rows] of Object.entries(reference.tables)) {
    const columns = tableDefinition(table).columns, pending = [...rows], inserted = new Set();
    while (pending.length) {
      const index = table === 'BaseItems' ? pending.findIndex(row => [(row as ObservationVariants<typeof row>).ParentId, (row as ObservationVariants<typeof row>).OwnerId].every(value => !value || inserted.has(value))) : 0;
      assert.notEqual(index, -1);
      const [row] = pending.splice(index, 1);
      await database.insert(table, Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value != null && typeof value === 'string' && columns.find(column => column.name === name)?.type === 'INTEGER' ? BigInt(value) : value] as const)));
      inserted.add((row as ObservationVariants<typeof row>).Id);
    }
  }
}

test('native HLS manifest semantics, reader delivery, copy packets, seek and task lifecycle on PostgreSQL', { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const schema = `hls_http_${randomBytes(8).toString('hex')}`;
  const fixture = await extractionFixture({ '/source.mkv': Buffer.from(reference.media, 'base64') });
  fixture.identityMap = new IdentityAccessMap(); fixture.identityMap.addPrefix({ identityRoot: 'Z:\\Hls', accessRoot: '/', style: 'windows', returnAccess: 'Isolated HTTP fixture.' });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-test-')), processes: Array<string[]> = [], errors: Array<{ message: unknown; code: unknown; details: unknown }> = [] as { message: unknown; code: unknown; details: unknown; }[];
  // This frozen recording covers Native's equal-segment branch. The actual
  // XML disables on-demand keyframes; their VFS path has a separate test.
  const state = await createPlaybackState({ TranscodingTempPath: directory, EnableSegmentDeletion: false,
    SegmentKeepSeconds: 720, AllowOnDemandMetadataBasedKeyframeExtractionForExtensions: [] });
  let database: Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try {
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await seed(database);
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: library.serverId, programDataPath: state.root,
      vfs: fixture.vfs, identityMap: fixture.identityMap, hlsOptions: { onProcess: entry => processes.push(entry.args) },
      onError: error => errors.push({ message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), details: failureProperty(error, 'details') }) });
    const user = await runtime.users.createUser({ Name: 'HlsReader', Password: 'isolated-hls-password' });
    const policy = { ...library.user.Policy, EnableAudioPlaybackTranscoding: false, EnableVideoPlaybackTranscoding: false, EnablePlaybackRemuxing: true };
    await runtime.users.updatePolicy(user.Id, policy);

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="HLS Fixture", Device="Isolated", DeviceId="hls-fixture", Version="1"' }, body: JSON.stringify({ Username: 'HlsReader', Pw: 'isolated-hls-password' }) });
    assert.equal(login.status, 200); const token = (await login.json()).AccessToken;
    const headers = { Authorization: `MediaBrowser Token="${token}"`, 'Content-Type': 'application/json' };
    const info = async (entry: { profile: unknown; options: unknown }) => { const response = await fetch(origin + `/Items/${id}/PlaybackInfo`, { method: 'POST', headers, body: JSON.stringify({ DeviceProfile: entry.profile, MediaSourceId: id, ...(entry.options as object) }) }); return { status: response.status, body: await response.json() }; };
    let lastSegment: URL | undefined, lastBytes: ReturnType<typeof Buffer.from>;
    for (const expected of reference.records) {
      const entry = reference.profiles.find(value => value.name === expected.name), actualInfo = await info(entry!);
      const expectedInfo = { ...expected.info, body: withStreamDiagnostics(expected.info.body, () => ['ContainerNotSupported']) };
      assert.deepEqual({ ...actualInfo, body: playbackTransportSummary(actualInfo.body, token) }, expectedInfo, expected.name + ' PlaybackInfo');
      const masterUrl = origin + actualInfo.body.MediaSources[0].TranscodingUrl, playSessionId = actualInfo.body.PlaySessionId;
      const master = await fetch(masterUrl, { headers }), masterText = await master.text();
      const compareManifest = (response: Response, text: string, wanted: typeof expected['master'] | typeof expected['main'], label: string) => {
        const actual = { ...headersOf(response), text: projectHlsRequestIdentities(text, { token, playSessionId }) };
        observeComparison(t, label + ' raw manifest', actual, wanted);
        assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(text));
        const project = ({ text, headers, ...value }: typeof actual) => {
          const { 'content-length': ignoredLength, ...remainingHeaders } = headers;
          return { ...value, headers: remainingHeaders, text: hlsManifestProjection(text) };
        };
        assert.deepEqual(project(actual), project(wanted), label);
      };
      compareManifest(master, masterText, expected.master, expected.name + ' master');
      assert.deepEqual(headersOf(await fetch(masterUrl, { headers, method: 'HEAD' })), expected.head);
      const variant = masterText.split(/\r?\n/).find(line => line && !line.startsWith('#')), mainUrl = new URL(variant!, masterUrl);
      const main = await fetch(mainUrl, { headers }), mainText = await main.text();
      compareManifest(main, mainText, expected.main, expected.name + ' main');
      assert.equal(runtime.hls!.hasJob(playSessionId), false, 'Manifests must not start a process.');
      let init = Buffer.alloc(0);
      for (const segment of expected.segments) {
        const url = new URL(segment.url.replaceAll('<token>', token).replaceAll('<session>', playSessionId), mainUrl);
        const response = await fetch(url, { headers }), bytes = Buffer.from(await response.arrayBuffer()), actualHeaders = headersOf(response);
        assert.equal(response.status, segment.status, `${expected.name} ${url.pathname}: ${JSON.stringify(errors)}`);
        assert.ok(Number.isFinite(Date.parse(actualHeaders.headers['last-modified']!))); actualHeaders.headers['last-modified'] = '<date>';
        const initialization = url.pathname.endsWith('/-1.mp4');
        const expectedHeaders = { ...segment.headers, ...(initialization ? { 'content-length': String(bytes.length) } : {}) };
        assert.deepEqual(actualHeaders, { status: segment.status, headers: expectedHeaders }, expected.name + ' ' + url.pathname);
        if (initialization) { init = bytes; continue; }
        assert.equal(bytes.length, segment.size);
        const file = path.join(directory, expected.name + '-' + path.basename(url.pathname)); await writeFile(file, Buffer.concat([init, bytes]));
        const probe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', file], { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        assert.equal(probe.status, 0, probe.stderr); const result = JSON.parse(probe.stdout);
        assert.equal(result.packets.length, segment.packetCount, expected.name + ' packet count');
        assert.equal(createHash('sha256').update(JSON.stringify(projection(result))).digest('hex'), segment.packetHash, expected.name + ' packet hash');
        lastSegment = url; lastBytes = bytes;
      }
      assert.equal(runtime.hls!.hasJob(playSessionId), true);
      if (expected === reference.records[0]) {
        // FFprobe opens the next unencrypted HTTP segment before it consumes
        // the current one. A loopback socket can buffer this whole fixture.
        const [firstPath, nextPath] = expected.segments.slice(0, 2).map(segment => new URL(segment.url, mainUrl).pathname);
        const prefetch = Promise.withResolvers<void>();
        interface SegmentRequest {
          url: string; method?: string; userAgent?: string; range?: string;
          receivedAt: number; receivedOrder: number; tailOrder?: number; finishedOrder?: number;
          status?: number; length?: OutgoingHttpHeader; finishedAt?: number;
        }
        let output: ReturnType<typeof assertValidationOutputChild> | undefined;
        let firstRequest: SegmentRequest | undefined, nextRequest: SegmentRequest | undefined, order = 0;
        const requests: SegmentRequest[] = [], observeRequest = (request: IncomingMessage, response: ServerResponse) => {
          assert.ok(request.url);
          const entry: SegmentRequest = { url: request.url, method: request.method, userAgent: request.headers['user-agent'],
            range: request.headers.range, receivedAt: Date.now(), receivedOrder: ++order };
          requests.push(entry);
          const pathname = new URL(entry.url, origin).pathname;
          if (request.method === 'GET' && !firstRequest && pathname === firstPath) {
            firstRequest = entry;
            holdLastResponseByte(response, prefetch.promise, () => { entry.tailOrder = ++order; });
          } else if (request.method === 'GET' && firstRequest && !nextRequest && pathname === nextPath) {
            nextRequest = entry;
            prefetch.resolve();
          }
          response.once('finish', () => Object.assign(entry, { status: response.statusCode, length: response.getHeader('Content-Length'), finishedAt: Date.now(), finishedOrder: ++order }));
        };
        for (const { server } of runtime.networkHost.listeners) server.prependListener('request', observeRequest);
        if (process.env.MEDIAMANAGER_HLS_LAYOUT_EVIDENCE) {
          output = assertValidationOutputChild(path.resolve(process.env.MEDIAMANAGER_HLS_LAYOUT_EVIDENCE)); await mkdir(output, { recursive: false });
        }
        let proof: Awaited<ReturnType<typeof readDeliveredHlsLayouts>>;
        try {
          proof = await readDeliveredHlsLayouts({ masterText, masterUrl, mainText, mainUrl, processCount: () => processes.length,
            onObservation: async (observed) => {
              if (output) await writeFile(path.join(output, 'reader-delivery.json'), JSON.stringify({ ...observed, runtimeRequests: requests }, null, 2), { flag: 'wx' });
            } });
        } finally {
          prefetch.resolve();
          for (const { server } of runtime.networkHost.listeners) server.removeListener('request', observeRequest);
          if (!nextRequest || firstRequest?.tailOrder == null) t.diagnostic(JSON.stringify({ segmentRequests: requests
            .filter((entry) => entry.url.includes('/hls1/')).map(({ url, receivedOrder, finishedOrder, status }) => ({
              path: new URL(url, origin).pathname, receivedOrder, finishedOrder, status })) }));
        }
        assert.equal(proof.serverStopped, true);
        const segmentRequests = requests.filter((entry) => entry.url.includes('/hls1/'));
        assert.ok(firstRequest && nextRequest && firstRequest.tailOrder != null && firstRequest.finishedOrder != null);
        assert.ok(firstRequest.receivedOrder < nextRequest.receivedOrder && nextRequest.receivedOrder < firstRequest.tailOrder
          && firstRequest.tailOrder < firstRequest.finishedOrder, 'The actual reader overlaps segment requests before receiving the previous segment in full.');
        assert.ok(segmentRequests.every(entry => fixtureValue(entry, "status") === 206 && fixtureValue(entry, "finishedAt") != null && Number(fixtureValue(entry, "length")) > 0));
        assert.equal(runtime.hls!.hasJob(playSessionId), true);
        for (const result of proof.results) {
          const baseline = proof.results.find(entry => entry.path === result.path && entry.layout === 'base');
          const value = (entry: { packetHash: unknown; packetCount: unknown }) => ({ packetHash: entry.packetHash, packetCount: entry.packetCount });
          observeComparison(t, result.path + '/' + result.layout + ' target reader', value(result), value(baseline!));
        }
      }
      assert.equal((await fetch(origin + `/Sessions/Playing/Ping?playSessionId=${playSessionId}`, { method: 'POST', headers })).status, expected.ping);
      const range = await fetch(lastSegment!, { headers: { ...headers, Range: 'bytes=10-99' } });
      assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), lastBytes!.subarray(10, 100));
      assert.equal((await fetch(origin + `/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=${playSessionId}`, { method: 'DELETE', headers })).status, expected.stop);
      assert.equal(runtime.hls!.hasJob(playSessionId), false);
    }
    // URL-only players do not replay the PlaybackInfo authorization header.
    // Follow every relative link through the Emby prefix down to media bytes.
    const embyInfo = await fetch(origin + `/emby/Items/${id}/PlaybackInfo?EnableDirectPlay=false&EnableDirectStream=true&EnableTranscoding=true`, {
      method: 'POST', headers, body: JSON.stringify({ DeviceProfile: { ...reference.profiles[0].profile,
        DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }] } }) });
    assert.equal(embyInfo.status, 200);
    const emby = await embyInfo.json();
    const converted = emby.MediaSources[0];
    assert.equal(converted.DirectStreamUrl, undefined);
    assert.equal(converted.TranscodingSubProtocol, 'hls');
    let address = new URL(origin + '/emby' + converted.TranscodingUrl);
    for (const kind of ['master', 'main', 'segment']) {
      assert.ok(address.pathname.startsWith('/emby/'), kind);
      assert.ok(address.searchParams.get('api_key') === token, kind);
      assert.equal(address.searchParams.has('ApiKey'), false);
      const response = await fetch(address);
      assert.equal(response.status, 200, kind);
      if (kind === 'segment') {
        assert.ok((await response.arrayBuffer()).byteLength > 0);
      } else {
        const next = (await response.text()).split(/\r?\n/u).find(line => line && !line.startsWith('#'));
        address = new URL(requireFixture(next, kind), address);
      }
    }
    assert.equal((await fetch(origin + `/emby/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=${emby.PlaySessionId}`,
      { method: 'DELETE', headers })).status, 204);
    for (const name of ['no-video-copy', 'wrong-codec']) assert.equal((await info(reference.profiles.find(value => value.name === name)!)).body.MediaSources[0].SupportsTranscoding, false);
    const currentInfo = await info(reference.profiles[0]), sessionId = currentInfo.body.PlaySessionId;
    const masterUrl = origin + currentInfo.body.MediaSources[0].TranscodingUrl;
    for (const expected of masterVariants) {
      const url = new URL(masterUrl);
      for (const [key, value] of Object.entries(expected.changes)) { if (value == null) url.searchParams.delete(key); else url.searchParams.set(key, value); }
      const response = await fetch(url, { headers });
      assert.equal(response.status, expected.status, expected.name);
      const text = await response.text();
      assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(text));
      assert.deepEqual(hlsManifestProjection(projectHlsRequestIdentities(text, { token, playSessionId: sessionId })), hlsManifestProjection(expected.text), expected.name);
    }
    const mainUrl = new URL((await (await fetch(masterUrl, { headers })).text()).split(/\r?\n/).find(line => line && !line.startsWith('#'))!, masterUrl);
    const segmentUrl = new URL((await (await fetch(mainUrl, { headers })).text()).split(/\r?\n/).find(line => line && !line.startsWith('#'))!, mainUrl);
    const full = await fetch(segmentUrl, { headers }), date = requireFixture(full.headers.get('last-modified'), 'segment Last-Modified'); await full.arrayBuffer();
    const cases: [name: string, url: URL | string, init?: RequestInit][] = [
      ['head-main', mainUrl, { method: 'HEAD' }], ['head-segment', segmentUrl, { method: 'HEAD' }],
    ];
    for (const [name, extra] of [['range', { Range: 'bytes=10-99' }], ['suffix', { Range: 'bytes=-32' }], ['beyond', { Range: 'bytes=999999999-' }], ['zero', { Range: 'bytes=-0' }], ['reversed', { Range: 'bytes=100-10' }], ['multiple', { Range: 'bytes=0-9,20-30' }], ['malformed', { Range: 'nonsense' }],
      ['if-range-current', { Range: 'bytes=0-9', 'If-Range': date }], ['if-range-old', { Range: 'bytes=0-9', 'If-Range': 'Sat, 01 Jan 2000 00:00:00 GMT' }], ['modified-current', { 'If-Modified-Since': date }], ['modified-future', { 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' }], ['unmodified-old', { 'If-Unmodified-Since': 'Sat, 01 Jan 2000 00:00:00 GMT' }], ['if-none-match', { 'If-None-Match': '*' }], ['if-match', { 'If-Match': '*' }]] satisfies [unknown, unknown][]) cases.push([name, segmentUrl, { headers: { ...headers, ...extra } }]);
    const missing = new URL(segmentUrl); missing.searchParams.delete('runtimeTicks'); missing.searchParams.delete('actualSegmentLengthTicks'); cases.push(['missing-ticks', missing]);
    const forbidden = new URL(segmentUrl); forbidden.searchParams.set('StartTimeTicks', '1'); cases.push(['forbidden-start', forbidden]);
    cases.push(['stop-missing-device', origin + '/Videos/ActiveEncodings?playSessionId=' + sessionId, { method: 'DELETE' }]);
    for (const [name, url, init] of cases) {
      const expected = requireFixture(lifecycle.find(value => value.name === name), name + ' native lifecycle response'),
        response = await fetch(url, { headers, ...init }), bytes = Buffer.from(await response.arrayBuffer());
      const initialActual = { name, status: response.status, headers: Object.fromEntries(Object.keys(expected.headers).map(key => [key, response.headers.get(key)] as const)), size: bytes.length };
      const actual: typeof initialActual & { body?: unknown } = initialActual;
      if (actual.headers['last-modified']) actual.headers['last-modified'] = '<date>';
      if (expected.body != null) actual.body = typeof expected.body === 'object' ? JSON.parse(bytes.toString()) : bytes.toString();
      observeComparison(t, name + ' raw lifecycle response', { ...actual, bodyBase64: bytes.toString('base64') }, expected);
      const declaredLength = response.headers.get('content-length');
      if (declaredLength !== null && init?.method !== 'HEAD') assert.equal(Number(declaredLength), bytes.length, name + ' actual Content-Length');
      if (expected.body != null && typeof expected.body === 'object') {
        const { traceId, ...body } = fixtureObject(actual.body);
        assert.equal(typeof traceId, 'string', name + ' opaque request trace');
        const { size: actualWireSize, ...envelope } = actual;
        const { size: recordedWireSize, ...recordedEnvelope } = expected;
        const withoutLength = <Envelope extends { headers: Record<string, unknown> }>({ headers, ...value }: Envelope) =>
          ({ ...value, headers: Object.fromEntries(Object.entries(headers).filter(([key]) => key !== 'content-length')) });
        assert.deepEqual(withoutLength({ ...envelope, body }), withoutLength(recordedEnvelope), name);
      } else assert.deepEqual(actual, expected, name);
    }
    const other = await runtime.users.createUser({ Name: 'HlsOther', Password: 'other-password' });
    await runtime.users.updatePolicy(other.Id, { ...policy, IsAdministrator: false });
    const otherLogin = await (await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="HLS Other", Device="Other", DeviceId="other-device", Version="1"' }, body: JSON.stringify({ Username: 'HlsOther', Pw: 'other-password' }) })).json();
    const otherHeaders = { Authorization: `MediaBrowser Token="${otherLogin.AccessToken}"`, 'Content-Type': 'application/json' }, otherUrl = new URL(segmentUrl); otherUrl.searchParams.delete('ApiKey');
    let processCount = processes.length;
    const shared = await fetch(otherUrl, { headers: otherHeaders }); assert.equal(shared.status, 200); await shared.arrayBuffer();
    assert.equal(processes.length, processCount, 'Native HLS cache identity is shared between authorized users.');
    const otherReport = { ItemId: id, MediaSourceId: id, PlaySessionId: sessionId, PlayMethod: 'Transcode', PositionTicks: 10000000 };
    const otherPlaying = await fetch(origin + '/Sessions/Playing', { method: 'POST', headers: otherHeaders, body: JSON.stringify(otherReport) });
    assert.equal(otherPlaying.status, 204);
    const otherSessions = await (await fetch(origin + '/Sessions', { headers: otherHeaders })).json();
    const otherPlayback = otherSessions.find((session: { DeviceId: string }) => session.DeviceId === 'other-device');
    assert.equal(otherPlayback.PlayState.PlayMethod, 'DirectPlay');
    assert.equal(otherPlayback.TranscodingInfo, undefined);
    for (const [route, method] of [['/Sessions/Playing/Stopped', 'POST'], ['/PlayingItems/' + id + '?playSessionId=' + sessionId, 'DELETE'],
      ['/emby/Users/' + other.Id + '/PlayingItems/' + id + '?playSessionId=' + sessionId, 'DELETE']] as const) {
      const response = await fetch(origin + route, { method, headers: otherHeaders,
        ...(method === 'POST' ? { body: JSON.stringify(otherReport) } : {}) });
      assert.equal(response.status, 403, route);
      await response.arrayBuffer();
      assert.equal(runtime.hls!.hasJob(sessionId), true);
    }
    await runtime.users.updatePolicy(other.Id, { ...policy, IsAdministrator: false, EnableMediaPlayback: false, EnablePlaybackRemuxing: false });
    const disabled = await fetch(otherUrl, { headers: otherHeaders }); assert.equal(disabled.status, 403); await disabled.arrayBuffer();
    await runtime.users.updatePolicy(other.Id, { ...policy, IsAdministrator: false, BlockUnratedItems: ['Movie'] });
    const hidden = await fetch(otherUrl, { headers: otherHeaders }); assert.equal(hidden.status, 404); await hidden.arrayBuffer();
    // SEC-5: non-admin user on another device cannot stop another user's active encoding job.
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?deviceId=wrong&playSessionId=' + sessionId, { method: 'DELETE', headers: otherHeaders })).status, 403);
    assert.equal(runtime.hls!.hasJob(sessionId), true);
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?deviceId=wrong&playSessionId=' + sessionId, { method: 'DELETE', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob(sessionId), false);
    await (await fetch(segmentUrl, { headers })).arrayBuffer();
    // Let the same authenticated player prebuffer another negotiated rendition.
    // Both encoders must stay visible to the player under their own session IDs.
    const preload = await info(reference.profiles.find(entry => entry.name === 'mp4')!);
    const preloadId = preload.body.PlaySessionId;
    assert.ok(preloadId && preloadId !== sessionId);
    let addressToLoad = new URL(origin + preload.body.MediaSources[0].TranscodingUrl);
    for (const stage of ['master', 'variant']) {
      const playlist = await fetch(addressToLoad, { headers });
      assert.equal(playlist.status, 200, stage);
      const next = (await playlist.text()).split(/\r?\n/u).find(line => line && !line.startsWith('#'));
      addressToLoad = new URL(requireFixture(next, stage + ' URI'), addressToLoad);
    }
    const loaded = await fetch(addressToLoad, { headers });
    assert.equal(loaded.status, 200);
    assert.ok((await loaded.arrayBuffer()).byteLength > 0);
    assert.ok(runtime.hls!.hasJob(sessionId) && runtime.hls!.hasJob(preloadId));
    const device = async (prefix = '') => {
      const response = await fetch(origin + prefix + '/Sessions?DeviceId=hls-fixture', { headers });
      assert.equal(response.status, 200);
      const list = await response.json();
      assert.equal(list.length, 1);
      assert.equal('ReportedPlaySessionId' in list[0], false);
      return list[0];
    };
    assert.equal((await device()).TranscodingInfo.Container, 'mp4');
    const starts: unknown[] = [];
    runtime.sessions.once('PlaybackStart', event => starts.push(event.Session.TranscodingInfo?.Container));
    const report = { ItemId: id, MediaSourceId: id, PlaySessionId: sessionId, PlayMethod: 'Transcode', PositionTicks: 10000000 };
    assert.equal((await fetch(origin + '/Sessions/Playing', { method: 'POST', headers, body: JSON.stringify(report) })).status, 204);
    assert.deepEqual(starts, ['ts']);
    assert.equal((await device('/emby')).TranscodingInfo.Container, 'ts');
    let sessions = await (await fetch(origin + '/Sessions', { headers })).json();
    assert.equal(sessions.find((session: { DeviceId: string }) => session.DeviceId === 'hls-fixture').PlayState.PlayMethod, 'Transcode');
    const actualTranscodingInfo = sessions.find((session: { DeviceId: string }) => session.DeviceId === 'hls-fixture').TranscodingInfo;
    const expectedTranscodingInfo = sessionReference.find(value => value.name === 'after-copy')!.TranscodingInfo;
    const { Framerate, CompletionPercentage, ...stableTranscodingInfo } = actualTranscodingInfo;
    assert.deepEqual(stableTranscodingInfo, expectedTranscodingInfo);
    if (Object.hasOwn(actualTranscodingInfo, 'Framerate')) {
      assert.equal(typeof Framerate, 'number');
      assert.ok(Number.isFinite(Framerate) && Framerate >= 0);
    }
    if (Object.hasOwn(actualTranscodingInfo, 'CompletionPercentage')) {
      assert.equal(typeof CompletionPercentage, 'number');
      assert.ok(Number.isFinite(CompletionPercentage) && CompletionPercentage >= 0);
    }
    assert.equal((await fetch(origin + '/Sessions/Playing/Progress', { method: 'POST', headers, body: JSON.stringify({ ...report, IsPaused: true }) })).status, 204);
    assert.equal(runtime.hls!.hasJob(sessionId), true);
    assert.equal((await device()).TranscodingInfo.Container, 'ts');
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?deviceId=another-device&playSessionId=' + sessionId.toUpperCase(), { method: 'DELETE', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob(sessionId), false, 'The native stop operation selects a play session across devices.');
    assert.equal((await device()).TranscodingInfo, undefined);
    assert.equal(runtime.hls!.hasJob(preloadId), true);
    for (const method of ['Transcode', 'DirectPlay', 'DirectStream']) {
      const next = { ...report, PlaySessionId: preloadId, PlayMethod: method, IsPaused: true };
      assert.equal((await fetch(origin + '/Sessions/Playing/Progress', { method: 'POST', headers, body: JSON.stringify(next) })).status, 204);
      const current = await device();
      assert.equal(current.PlayState.PlayMethod, method);
      assert.equal(current.TranscodingInfo?.Container, method === 'Transcode' ? 'mp4' : undefined);
    }
    assert.equal((await fetch(origin + '/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=' + preloadId, { method: 'DELETE', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob(preloadId), false);
    await (await fetch(segmentUrl, { headers })).arrayBuffer();
    const embyStop = origin + '/emby/Videos/ActiveEncodings/Delete?deviceId=hls-fixture';
    assert.equal(runtime.hls!.hasJob(sessionId), true);
    assert.equal((await fetch(embyStop, { method: 'POST', headers: otherHeaders })).status, 403);
    assert.equal(runtime.hls!.hasJob(sessionId), true);
    assert.equal((await fetch(embyStop, { method: 'POST', headers })).status, 204);
    assert.equal(runtime.hls!.hasJob(sessionId), false, 'The Emby device-only stop releases the active job.');
    await (await fetch(segmentUrl, { headers })).arrayBuffer();
    assert.equal((await fetch(origin + '/Sessions/Playing/Stopped', { method: 'POST', headers, body: JSON.stringify(report) })).status, 204);
    assert.equal(runtime.hls!.hasJob(sessionId), false);
    await fetch(origin + '/Sessions/Playing', { method: 'POST', headers, body: JSON.stringify(report) });
    sessions = await (await fetch(origin + '/Sessions', { headers })).json();
    assert.equal(sessions.find((session: { DeviceId: string }) => session.DeviceId === 'hls-fixture').PlayState.PlayMethod, 'DirectPlay');
    assert.equal(sessions.find((session: { DeviceId: string }) => session.DeviceId === 'hls-fixture').TranscodingInfo, undefined);
    const reads = fixture.requests.length;
    assert.equal((await fetch(lastSegment!.origin + lastSegment!.pathname)).status, 401);
    for (const query of ['VideoCodec=hevc', 'MaxWidth=64', 'SegmentLength=0', 'SubtitleStreamIndex=0&SubtitleMethod=Encode']) {
      assert.equal((await fetch(origin + `/Videos/${id}/master.m3u8?${query}`, { headers })).status, 400, query);
    }
    assert.equal(fixture.requests.length, reads);
    assert.ok(processes.length >= reference.records.length);
    for (const args of processes) {
      assert.equal(args[args.indexOf('-codec:v:0') + 1], 'copy'); assert.equal(args[args.indexOf('-codec:a:0') + 1], 'copy');
      assert.ok(!args.includes('-vf') && !args.includes('-af')); assert.equal(args[args.indexOf('-i') + 1], '[private source]');
    }

    // The Emby player retries the pinned edition progressively, first
    // repackaging it, then disabling video copy and finally audio copy.
    await runtime.users.updatePolicy(user.Id, { ...policy, EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true });
    const position = 172500000;
    const retrySessions = new Set<string>();
    for (const stage of ['remux', 'video', 'full']) {
      const query = new URLSearchParams({ MediaSourceId: id, AudioStreamIndex: '2', SubtitleStreamIndex: '-1', StartTimeTicks: String(position),
        EnableDirectPlay: 'false', EnableDirectStream: 'false', EnableTranscoding: 'true', MaxStreamingBitrate: '8000000' });
      if (stage !== 'remux') query.set('AllowVideoStreamCopy', 'false');
      if (stage === 'full') query.set('AllowAudioStreamCopy', 'false');
      const response = await fetch(origin + `/emby/Items/${id}/PlaybackInfo?${query}`, { method: 'POST', headers,
        body: JSON.stringify({ DeviceProfile: { MaxStreamingBitrate: 8000000,
          DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }],
          TranscodingProfiles: [{ Type: 'Video', Protocol: 'hls', Context: 'Streaming', Container: 'mp4',
            VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3, MinSegments: 1 }] } }) });
      assert.equal(response.status, 200);
      const result = await response.json(), source = result.MediaSources[0];
      assert.equal(retrySessions.has(result.PlaySessionId), false);
      retrySessions.add(result.PlaySessionId);
      assert.equal(source.Id, id);
      assert.equal(source.DefaultAudioStreamIndex, 2);
      assert.equal(source.DefaultSubtitleStreamIndex, -1);
      assert.equal(source.SupportsDirectStream, false);
      assert.equal(source.DirectStreamUrl, undefined);
      const master = new URL(origin + '/emby' + source.TranscodingUrl);
      master.searchParams.set('startTimeTicks', String(position));
      assert.equal(master.searchParams.get('allowVideoStreamCopy'), stage === 'remux' ? null : 'false');
      assert.equal(master.searchParams.get('allowAudioStreamCopy'), stage === 'full' ? 'false' : null);
      const uris = async (url: URL) => {
        const playlist = await fetch(url);
        assert.equal(playlist.status, 200);
        return (await playlist.text()).split(/\r?\n/u).filter(line => line && !line.startsWith('#')).map(line => new URL(line, url));
      };
      const [variant] = await uris(master);
      assert.ok(![...variant.searchParams.keys()].some(name => name.toLowerCase() === 'starttimeticks'));
      const segment = (await uris(variant)).find(entry => {
        const start = Number(entry.searchParams.get('runtimeTicks'));
        return start <= position && position < start + Number(entry.searchParams.get('actualSegmentLengthTicks'));
      });
      assert.ok(segment, stage);
      assert.equal(segment.searchParams.get('MediaSourceId'), id);
      assert.equal(segment.searchParams.get('AudioStreamIndex'), '2');
      assert.ok(segment.searchParams.get('api_key') === token);
      const before: number = processes.length;
      const media = await fetch(segment);
      assert.equal(media.status, 200, stage);
      assert.ok((await media.arrayBuffer()).byteLength > 0);
      const command = processes.slice(before).find(args => args.includes('-codec:v:0'));
      assert.ok(command && command.includes('-codec:a:0'), stage);
      assert.equal(command[command.indexOf('-codec:v:0') + 1] === 'copy', stage === 'remux', stage);
      assert.equal(command[command.indexOf('-codec:a:0') + 1] === 'copy', stage !== 'full', stage);
      const stop = `/emby/Videos/ActiveEncodings?deviceId=hls-fixture&playSessionId=${result.PlaySessionId}`;
      assert.equal((await fetch(origin + stop, { method: 'DELETE', headers })).status, 204);
      assert.equal(runtime.hls!.hasJob(result.PlaySessionId), false);
    }
  } finally {
    await runtime?.close(); await fixture.close(); await state.close();
    const cleanup = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema });
    try { await cleanup.client.query(`DROP SCHEMA IF EXISTS "${schema}", "${schema}__mm" CASCADE`); } finally { await cleanup.close(); }
    if (runtime) {
      assert.ok(runtime.networkHost.listeners.every(entry => !entry.server.listening));
      assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('mediamanager-hls-')), []);
    }
    assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
  }
});
