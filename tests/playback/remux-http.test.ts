import { requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { createPlaybackState } from './runtime-state.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { IdentityAccessMap } from '../../src/storage/index.js';
import { extractionFixture } from './extraction-fixture.ts';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { mediaFrames } from '../../src/plugins/media-frames.js';
import { TrickplayGeneration } from '../../src/library/trickplay-generation.js';
import { trickplayDirectory } from '../../src/playback/trickplay.js';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import reference from './fixtures/remux-reference.json' with { type: 'json' };
import extracted from './fixtures/extraction-reference.json' with { type: 'json' };
import library from '../library/fixtures/reference-media.json' with { type: 'json' };
import { playbackTransportSummary, withStreamDiagnostics } from '../helpers/playback-transport-projection.ts';

const itemId = '22222222-2222-2222-2222-222222222222';
const id = itemId.replaceAll('-', '');
const headersOf = (response: Response) => ({ status: response.status, contentType: response.headers.get('content-type'), acceptRanges: response.headers.get('accept-ranges'), length: response.headers.get('content-length') });
const packetProjection = (probe: { streams: Array<Record<string, unknown>>; packets: Array<Record<string, unknown>> }) => ({ streams: probe.streams?.map((value) => Object.fromEntries(['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'sample_rate', 'channels'].filter(key => value[key] != null).map(key => [key, value[key]] as const))),
  packets: probe.packets?.map((value) => Object.fromEntries(['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'data_hash', 'flags'].filter(key => value[key] != null).map(key => [key, value[key]] as const))) });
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
async function eventually(condition: () => boolean) { for (let index = 0; index < 300; index++) { if (condition()) return; await delay(10); } assert.fail('Expected the asynchronous operation to finish.'); }

test('native progressive remux HTTP, packet hashes, shared output, multi-version access and cancellation on PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const schema = `remux_http_${randomBytes(8).toString('hex')}`;
  const fixture = await extractionFixture(Object.fromEntries(reference.sources.map(source => ['/' + source.name, Buffer.from(source.media, 'base64')] as const)));
  fixture.identityMap = new IdentityAccessMap();
  fixture.identityMap.addPrefix({ identityRoot: 'Z:\\Remux', accessRoot: '/', style: 'windows', returnAccess: 'Isolated HTTP fixture.' });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-remux-'));
  const processes: Array<string[]> = [];
  const state = await createPlaybackState();
  let database: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try {
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await seed(database);
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true, EnableLegacyAuthorization: false }, serverId: library.serverId, programDataPath: state.root,
      vfs: fixture.vfs, identityMap: fixture.identityMap, remuxOptions: { onProcess: entry => processes.push(entry.args) }, onError: () => {} });
    const user = await runtime.users.createUser({ Name: 'RemuxReader', Password: 'isolated-remux-password' });
    const policy = { ...library.user.Policy, EnableAudioPlaybackTranscoding: false, EnableVideoPlaybackTranscoding: false, EnablePlaybackRemuxing: true };
    await runtime.users.updatePolicy(user.Id, policy);

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Remux Fixture", Device="Isolated", DeviceId="remux-fixture", Version="1"' }, body: JSON.stringify({ Username: 'RemuxReader', Pw: 'isolated-remux-password' }) });
    assert.equal(login.status, 200);
    const token = (await login.json()).AccessToken, headers = { Authorization: `MediaBrowser Token="${token}"`, 'Content-Type': 'application/json' };
    const normalize = (body: { PlaySessionId: { length: number; }; }) => playbackTransportSummary(body, token);
    const expectedInfo = (body: { MediaSources: Array<{ MediaStreams: unknown[]; }>; }) => withStreamDiagnostics(body, () => ['ContainerNotSupported']);
    const info = async (entry: { profile: unknown; options: unknown }, sourceId = id) => {
      const response = await fetch(origin + `/Items/${sourceId}/PlaybackInfo`, { method: 'POST', headers, body: JSON.stringify({ DeviceProfile: entry.profile, MediaSourceId: sourceId, ...(entry.options as object) }) });
      assert.equal(response.status, 200); return response.json();
    };
    const directProfile = { ...reference.profiles[0].profile,
      DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }] };
    const embyInfo = async (query: string, profile = directProfile) => {
      const response = await fetch(origin + `/emby/Items/${id}/PlaybackInfo?UserId=${user.Id}&IsPlayback=true&AutoOpenLiveStream=false&${query}`, {
        method: 'POST', headers: { 'X-Emby-Authorization': `Emby Client="Emby Android", Token="${token}"`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ DeviceProfile: profile }) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      return response.json();
    };
    const original = Buffer.from(reference.sources[0].media, 'base64');
    const checkRange = async (url: string, start: number, bytes = original, auth: Record<string, string> = {}) => {
      const end = start + 31;
      const response = await fetch(url, { headers: { ...auth, Range: `bytes=${start}-${end}` } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(start, end + 1));
    };
    const direct = (await embyInfo('EnableDirectPlay=true&EnableDirectStream=true&AudioStreamIndex=2&SubtitleStreamIndex=-1')).MediaSources[0];
    assert.equal(direct.DefaultAudioStreamIndex, 2);
    assert.equal(direct.DefaultSubtitleStreamIndex, -1);
    assert.equal(direct.SupportsDirectPlay, true);
    assert.equal(direct.SupportsDirectStream, true);
    const staticUrl = origin + '/emby' + direct.DirectStreamUrl;
    const media = new URL(staticUrl);
    assert.equal(media.pathname, `/emby/Videos/${id}/stream.mkv`);
    assert.equal(media.searchParams.get('Static'), 'true');
    assert.equal(media.searchParams.get('mediaSourceId'), id);
    assert.equal(media.searchParams.get('deviceId'), 'remux-fixture');
    assert.ok(media.searchParams.get('api_key') === token);
    assert.ok(direct.ETag);
    assert.equal(media.searchParams.get('Tag'), direct.ETag);
    assert.equal(media.searchParams.has('PlaySessionId'), false);
    const head = await fetch(staticUrl, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(original.length));
    for (const start of [0, original.length - 32, 128]) await checkRange(staticUrl, start);
    const jellyfin = await info({ profile: directProfile, options: { MediaSourceId: itemId, AudioStreamIndex: 2 } });
    assert.equal(jellyfin.MediaSources[0].DirectStreamUrl, undefined);
    assert.equal(jellyfin.MediaSources[0].DefaultAudioStreamIndex, 2);
    const file = origin + `/Videos/${id}/stream?Static=true&MediaSourceId=${itemId}&DeviceId=remux-fixture&PlaySessionId=${jellyfin.PlaySessionId}`;
    for (const name of ['ApiKey', 'api_key', 'X-Emby-Token']) await checkRange(file + '&' + name + '=' + token, 32);
    await checkRange(file, 64, original, { Authorization: `MediaBrowser Client="Jellyfin Android", Token="${token}"` });
    await checkRange(file, 96, original, { 'X-Emby-Token': token });
    const originalPath = `/Videos/${id}/original`;
    const embyOriginal = origin + '/emby' + originalPath + `.mkv?MediaSourceId=${id}&api_key=${token}`;
    const originalHead = await fetch(embyOriginal, { method: 'HEAD' });
    assert.equal(originalHead.status, 200);
    assert.equal(originalHead.headers.get('content-length'), String(original.length));
    await checkRange(embyOriginal, original.length - 32);
    await checkRange(origin + '/mediabrowser' + originalPath, 128, original, { 'X-Emby-Token': token });
    await checkRange(origin + originalPath, 0, original, headers);
    const pastEnd = await fetch(embyOriginal, { headers: { Range: `bytes=${original.length}-` } });
    assert.equal(pastEnd.status, 416);
    const initialReads = fixture.requests.length;
    assert.equal((await fetch(origin + originalPath + '?Static=true')).status, 401);
    assert.equal((await fetch(origin + originalPath + '?api_key=expired')).status, 401);
    for (const name of ['ApiKey', 'api_key', 'X-Emby-Token']) assert.equal((await fetch(file + '&' + name + '=expired')).status, 401);
    await runtime.users.updatePolicy(user.Id, { ...policy, EnableMediaPlayback: false });
    assert.equal((await fetch(staticUrl)).status, 403);
    assert.equal((await fetch(embyOriginal)).status, 403);
    await runtime.users.updatePolicy(user.Id, policy);
    assert.equal(fixture.requests.length, initialReads);
    const processCount = () => processes.length;
    assert.equal(processCount(), 0, 'Reading the original bytes must not start an encoder.');
    const streamOnly = { EnableDirectPlay: false, EnableDirectStream: true, EnableTranscoding: false, AudioStreamIndex: 2 };
    const onlyQuery = 'EnableDirectPlay=false&EnableDirectStream=true&EnableTranscoding=false&AudioStreamIndex=2';
    const embyStream = (await embyInfo(onlyQuery)).MediaSources[0];
    assert.equal(embyStream.SupportsDirectPlay, false);
    assert.equal(embyStream.SupportsDirectStream, true);
    assert.equal(embyStream.SupportsTranscoding, false);
    await checkRange(origin + '/emby' + embyStream.DirectStreamUrl, 512);
    assert.equal(processCount(), 0);
    for (const extra of ['AllowVideoStreamCopy=false', 'AllowAudioStreamCopy=false', 'MaxStreamingBitrate=1000']) {
      const declined = (await embyInfo(onlyQuery + '&' + extra)).MediaSources[0];
      assert.equal(declined.SupportsDirectStream, false, extra);
      assert.equal(declined.DirectStreamUrl, undefined, extra);
    }
    const conversion = (await embyInfo('EnableDirectPlay=false&EnableDirectStream=true&EnableTranscoding=true')).MediaSources[0];
    assert.equal(conversion.SupportsDirectStream, false);
    assert.equal(conversion.DirectStreamUrl, undefined);
    assert.ok(new URL(conversion.TranscodingUrl, origin).searchParams.get('api_key') === token);
    const remux = await info({ profile: directProfile, options: streamOnly });
    const version = remux.MediaSources[0];
    assert.equal(version.SupportsDirectPlay, false);
    assert.equal(version.SupportsDirectStream, true);
    assert.equal(version.SupportsTranscoding, false);
    assert.equal(version.DirectStreamUrl, undefined);
    const progressive = await fetch(origin + `/Videos/${id}/stream.mkv?MediaSourceId=${itemId}&DeviceId=remux-fixture`
      + `&PlaySessionId=${remux.PlaySessionId}&AudioStreamIndex=2&ApiKey=${token}`);
    assert.equal(progressive.status, 200);
    assert.ok((await progressive.arrayBuffer()).byteLength > 0);
    assert.equal(processCount(), 1);
    assert.ok(processes[0].includes('0:2'), 'The Jellyfin container endpoint must map the selected audio track.');
    const recovery = { ...streamOnly, EnableTranscoding: true, StartTimeTicks: 185000000, SubtitleStreamIndex: -1,
      MediaSourceId: itemId, MaxStreamingBitrate: 8000000 };
    const retryProfile = { ...directProfile, TranscodingProfiles: [{ Type: 'Video', Protocol: 'hls', Context: 'Streaming',
      Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3, MinSegments: 1 }] };
    const sessions = new Set([jellyfin.PlaySessionId, remux.PlaySessionId]);
    for (const EnableDirectStream of [true, false]) {
      const retry = await info({ profile: retryProfile, options: { ...recovery, EnableDirectStream } });
      assert.equal(sessions.has(retry.PlaySessionId), false);
      sessions.add(retry.PlaySessionId);
      const candidate = retry.MediaSources[0];
      assert.equal(candidate.SupportsDirectPlay, false);
      assert.equal(candidate.SupportsDirectStream, EnableDirectStream);
      assert.equal(candidate.SupportsTranscoding, true);
      assert.equal(candidate.DefaultAudioStreamIndex, 2);
      assert.equal(candidate.DefaultSubtitleStreamIndex, -1);
      const fallback = new URL(candidate.TranscodingUrl, origin);
      assert.ok(fallback.pathname.endsWith('/master.m3u8'));
      assert.equal(fallback.searchParams.get('MediaSourceId'), id);
      assert.equal(fallback.searchParams.get('AudioStreamIndex'), '2');
      assert.equal(fallback.searchParams.get('PlaySessionId'), retry.PlaySessionId);
      assert.ok(fallback.searchParams.get('ApiKey') === token);
    }
    let remuxUrl: string | URL | undefined;
    for (const expected of reference.http) {
      const entry = reference.profiles.find(value => value.name === expected.name);
      if (entry!.mediaType === 'Audio') {
        assert.deepEqual(normalize(await info(entry!, expected.body.MediaSources[0].Id)), expectedInfo(reference.audioDisabled));
        await runtime.users.updatePolicy(user.Id, { ...policy, EnableAudioPlaybackTranscoding: true });
      }
      const body = await info(entry!, expected.body.MediaSources[0].Id);
      assert.deepEqual(normalize(body), expectedInfo(expected.body), expected.name + ' PlaybackInfo');
      const url = body.MediaSources[0].TranscodingUrl; remuxUrl ??= url;
      const beforeHead: number = processes.length, beforeReads = fixture.requests.length;
      assert.deepEqual(headersOf(await fetch(origin + url, { method: 'HEAD', headers })), expected.head);
      assert.equal(processes.length, beforeHead); assert.equal(fixture.requests.length, beforeReads, 'HEAD must not open the input.');
      const streamUrl = new URL(url, origin);
      if (entry!.mediaType === 'Audio') streamUrl.searchParams.set('AudioCodec', 'copy');
      else streamUrl.searchParams.set('h264-rangetype', 'HDR10');
      const response = await fetch(streamUrl, { headers });
      assert.deepEqual(headersOf(response), expected.headers);
      const file = path.join(directory, expected.name + '.' + body.MediaSources[0].TranscodingContainer);
      await writeFile(file, Buffer.from(await response.arrayBuffer()));
      const probe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', file], { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      assert.equal(probe.status, 0, probe.stderr);
      const result = JSON.parse(probe.stdout);
      assert.equal(result.packets.length, expected.packetCount);
      assert.equal(createHash('sha256').update(JSON.stringify(packetProjection(result))).digest('hex'), expected.packetHash, expected.name + ' native packet timeline and bytes');
      if (entry!.mediaType === 'Audio') await runtime.users.updatePolicy(user.Id, policy);
    }
    for (const name of ['no-video-copy', 'wrong-codec', 'bitrate']) {
      const body = await info(reference.profiles.find(value => value.name === name)!);
      assert.equal(body.MediaSources[0].SupportsTranscoding, false, name); assert.equal(body.MediaSources[0].TranscodingUrl, undefined);
    }
    const reads = fixture.requests.length;
    assert.equal((await fetch(origin + `/Videos/${id}/stream.mp4`)).status, 401);
    for (const parameters of ['VideoCodec=hevc', 'MaxWidth=64', 'SubtitleStreamIndex=0&SubtitleMethod=Encode', 'StartTimeTicks=-1', 'h264-level=1']) {
      assert.equal((await fetch(origin + `/Videos/${id}/stream.mp4?${parameters}`, { headers })).status, 400, parameters);
    }
    assert.equal(fixture.requests.length, reads, 'Rejected requests must not reach VFS.');
    await runtime.users.updatePolicy(user.Id, { ...policy, EnablePlaybackRemuxing: false });
    assert.equal((await fetch(origin + remuxUrl, { headers })).status, 403);
    assert.equal((await info(reference.profiles[0])).MediaSources[0].SupportsTranscoding, false);
    assert.equal((await embyInfo(onlyQuery)).MediaSources[0].DirectStreamUrl, undefined);
    assert.equal((await info({ profile: directProfile, options: streamOnly })).MediaSources[0].SupportsDirectStream, false);
    await runtime.users.updatePolicy(user.Id, policy);

    // A selected version supplies its own path and streams and must pass visibility checks.
    const alternateId = '77777777-7777-7777-7777-777777777777', alternate = alternateId.replaceAll('-', '');
    const primary = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
    await database.insert('BaseItems', { ...primary, Id: alternateId, Path: 'Y:\\Original\\version.mkv', Tags: 'restricted-version', Data: JSON.stringify({ ...JSON.parse(primary.Data!), PrimaryVersionId: itemId }) });
    fixture.identityMap.bind(alternateId, '/version.mkv');
    await database.insert('LinkedChildren', { ParentId: itemId, ChildId: alternateId, ChildType: 2, SortOrder: 0 });
    fixture.replace('/version.mkv', Buffer.from(extracted.sources[0].media, 'base64'));
    for (const stream of extracted.sources[0].source.MediaStreams) await database.insert('MediaStreamInfos', probeStreamRow(alternateId, stream));
    for (const stream of extracted.sources[0].source.MediaAttachments) await database.insert('AttachmentStreamInfos', Object.fromEntries(tableDefinition('AttachmentStreamInfos').columns.map(column => [column.name, ({ ...stream, ItemId: alternateId, Filename: stream.FileName })[column.name] ?? null] as const)));
    const edition = await info({ profile: directProfile, options: { MediaSourceId: alternate, EnableTranscoding: false } });
    assert.equal(edition.MediaSources.length, 1);
    assert.equal(edition.MediaSources[0].Id, alternate);
    const tracks = async (choice: object) => {
      const { MediaSources } = await info({ profile: directProfile, options: { MediaSourceId: undefined, ...choice } });
      return MediaSources.map((source: { Id: string; DefaultAudioStreamIndex?: number; DefaultSubtitleStreamIndex?: number }) =>
        [source.Id, source.DefaultAudioStreamIndex, source.DefaultSubtitleStreamIndex]);
    };
    const automaticTracks = await tracks({});
    assert.deepEqual(automaticTracks.map(([source]: string[]) => source), [id, alternate]);
    assert.deepEqual(await tracks({ AudioStreamIndex: 2, SubtitleStreamIndex: -1 }), automaticTracks);
    assert.deepEqual(await tracks({ MediaSourceId: id, AudioStreamIndex: 2, SubtitleStreamIndex: -1 }), [[id, 2, -1]]);
    const [attachment] = edition.MediaSources[0].MediaAttachments;
    const recorded = extracted.sources[0].source.MediaAttachments[0];
    assert.equal(attachment.FileName, recorded.FileName);
    assert.equal(attachment.MimeType, recorded.MimeType);
    assert.equal(attachment.Index, recorded.Index);
    assert.equal(Object.hasOwn(attachment, 'Filename'), false);
    assert.equal(Object.hasOwn(attachment, 'ItemId'), false);
    assert.equal(attachment.DeliveryUrl, `/Videos/${itemId}/${alternate}/Attachments/${recorded.Index}`);
    const advertised = await fetch(origin + attachment.DeliveryUrl, { headers });
    assert.equal(advertised.status, 200);
    assert.equal(Buffer.from(await advertised.arrayBuffer()).toString('base64'), extracted.attachment);
    const { playback, probe, configuration } = runtime;
    assert.ok(probe);
    const frames = mediaFrames({ playback, probe, getConfiguration: () => configuration });
    assert.deepEqual((await frames.open(alternate, t.signal))?.MediaAttachments,
      [{ ordinal: 0, FileName: recorded.FileName, MimeType: recorded.MimeType }]);
    assert.deepEqual((await frames.open(id, t.signal))?.MediaAttachments, []);
    const versionPaths = [`/Videos/${id}/stream.mkv?static=true&mediaSourceId=${alternate}`, `/Videos/${id}/${alternate}/Subtitles/1/0/Stream.srt`, `/Videos/${id}/${alternate}/Attachments/3`];
    for (const url of versionPaths) { const response = await fetch(origin + url, { headers }); assert.equal(response.status, 200, url); await response.arrayBuffer(); }
    // Use the AV version for a genuine remux and the extraction version for subtitle/attachment reads.
    for (const row of await database.rows('MediaStreamInfos', { where: { ItemId: alternateId } })) await database.delete('MediaStreamInfos', { ItemId: alternateId, StreamIndex: row.StreamIndex });
    for (const stream of reference.sources[0].source.MediaStreams) await database.insert('MediaStreamInfos', probeStreamRow(alternateId, stream));
    fixture.replace('/version.mkv', Buffer.from(reference.sources[0].media, 'base64'));
    const pinned = await embyInfo(`MediaSourceId=${alternateId}&AudioStreamIndex=2`);
    assert.deepEqual(pinned.MediaSources.map((source: { Id: string }) => source.Id), [alternate]);
    assert.equal(pinned.MediaSources[0].DefaultAudioStreamIndex, 2);
    const versionUrl = origin + '/emby' + pinned.MediaSources[0].DirectStreamUrl;
    assert.equal(new URL(versionUrl).searchParams.get('mediaSourceId'), alternate);
    const beforeVersion = fixture.requests.length;
    await checkRange(versionUrl, 256);
    assert.ok(fixture.requests.slice(beforeVersion).some(entry => entry.path === '/version.mkv' && entry.method === 'GET'));
    const originalVersion = origin + '/emby' + originalPath + `?mediaSourceId=${alternateId}&api_key=${token}`;
    const beforeOriginal = fixture.requests.length;
    await checkRange(originalVersion, 320);
    assert.ok(fixture.requests.slice(beforeOriginal).some(entry => entry.path === '/version.mkv' && entry.method === 'GET'));
    const downloadPath = '/Items/' + id + '/Download?mediaSourceId=' + alternateId;
    const downloadVersion = origin + '/emby' + downloadPath + '&api_key=' + token;
    const selectedHead = await fetch(downloadVersion, { method: 'HEAD' });
    assert.equal(selectedHead.status, 200);
    assert.match(selectedHead.headers.get('content-disposition') ?? '', /filename=version\.mkv/u);
    const beforeDownload = fixture.requests.length;
    await checkRange(downloadVersion, 64);
    assert.ok(fixture.requests.slice(beforeDownload).some(entry => entry.path === '/version.mkv' && entry.method === 'GET'));
    const ordinary = await fetch(origin + downloadPath, { headers, method: 'HEAD' });
    assert.equal(ordinary.status, 200);
    assert.doesNotMatch(ordinary.headers.get('content-disposition') ?? '', /version\.mkv/u);
    const beforeDenied = fixture.requests.length;
    for (const method of ['GET', 'HEAD']) for (const empty of ['', '%20%09']) {
      const response = await fetch(downloadVersion.replace(alternateId, empty), { method });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('content-disposition'), null);
      assert.equal(response.headers.get('content-range'), null);
    }
    assert.equal((await fetch(downloadVersion + '&MediaSourceId=' + id)).status, 400);
    assert.equal((await fetch(downloadVersion.replace(alternateId, user.Id))).status, 404);
    await runtime.users.updatePolicy(user.Id, { ...policy, EnableContentDownloading: false });
    // The administrator clears the route policy but the item still denies the download.
    assert.equal((await fetch(downloadVersion)).status, 400);
    await runtime.users.updatePolicy(user.Id, policy);
    assert.equal(fixture.requests.length, beforeDenied);
    await database.update('BaseItems', { Id: itemId }, { TotalBitrate: 50000000 });
    const automatic = await embyInfo('MaxStreamingBitrate=10000000');
    assert.deepEqual(automatic.MediaSources.map((source: { Id: string }) => source.Id), [alternate, id]);
    assert.equal(automatic.MediaSources[0].SupportsDirectStream, true);
    assert.equal(automatic.MediaSources[1].DirectStreamUrl, undefined);
    const primaryOnly = await embyInfo(`MediaSourceId=${id}&MaxStreamingBitrate=10000000`);
    assert.deepEqual(primaryOnly.MediaSources.map((source: { Id: string }) => source.Id), [id]);
    assert.deepEqual(primaryOnly.MediaSources[0].MediaAttachments, []);
    await database.update('BaseItems', { Id: itemId }, { TotalBitrate: primary.TotalBitrate });
    const selectedRemux = `/Videos/${id}/stream.mp4?mediaSourceId=${alternate}`;
    const selectedResponse = await fetch(origin + selectedRemux, { headers }); assert.equal(selectedResponse.status, 200); await selectedResponse.arrayBuffer();
    assert.ok(fixture.requests.some(request => request.path === '/version.mkv' && request.method === 'GET'));
    await runtime.users.updatePolicy(user.Id, { ...policy, BlockedTags: ['restricted-version'] });
    const restrictedReads = fixture.requests.length;
    assert.equal((await fetch(versionUrl)).status, 404);
    assert.equal((await fetch(originalVersion)).status, 404);
    assert.equal((await fetch(downloadVersion)).status, 404);
    assert.equal((await fetch(downloadVersion, { method: 'HEAD' })).status, 404);
    for (const url of [...versionPaths, selectedRemux]) assert.equal((await fetch(origin + url, { headers })).status, 404, url);
    const unavailable = await fetch(origin + `/Items/${id}/PlaybackInfo`, { method: 'POST', headers, body: JSON.stringify({ DeviceProfile: reference.profiles[0].profile, MediaSourceId: alternate }) });
    assert.deepEqual(await unavailable.json(), { MediaSources: [], ErrorCode: 'NoCompatibleStream' });
    assert.equal(fixture.requests.length, restrictedReads, 'Restricted versions must not open storage or extraction caches.');

    const transcodeRoot = await runtime.encodingPaths.getTranscodePath();
    const otherSession = (suffix: string) => {
      const url = new URL(remuxUrl!, origin);
      url.searchParams.set('PlaySessionId', `progressive-${suffix}`);
      return url;
    };
    const stop = async (url: URL) => {
      const query = new URLSearchParams({
        deviceId: requireFixture(url.searchParams.get('DeviceId'), 'remux device'),
        playSessionId: requireFixture(url.searchParams.get('PlaySessionId'), 'remux session')
      });
      const response = await fetch(origin + '/Videos/ActiveEncodings?' + query, { method: 'DELETE', headers });
      assert.equal(response.status, 204);
      return response.status;
    };
    const bytes = async (response: Response) => {
      assert.equal(response.status, 200);
      return Buffer.from(await response.arrayBuffer());
    };
    await t.test('a disconnect during source lookup drains the request without acquiring an encoder', { timeout: 10000 }, async t => {
      const url = otherSession('early-disconnect'), cancelled = new AbortController();
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), disconnected = Promise.withResolvers();
      const server = runtime!.networkHost.listeners.find((listener) => listener.scheme === 'http')!.server;
      const observe = (request: { url: string }, response: { once: (arg1: string, arg2: (value: unknown) => void) => unknown }) => {
        if (request.url === url.pathname + url.search) response.once('close', disconnected.resolve);
      };
      server.prependListener('request', observe);
      const playback = runtime!.playback, sources = playback.sources.bind(playback);
      const lookup = t.mock.method(playback, 'sources', async (...args: Parameters<typeof sources>) => {
        const selected = await sources(...args);
        entered.resolve(); await resume.promise;
        return selected;
      });
      const stream = t.mock.method(runtime!.remux!, 'stream', async () => {});
      const abandoned = assert.rejects(fetch(url, { headers, signal: cancelled.signal }), { name: 'AbortError' });
      try {
        await entered.promise;
        cancelled.abort();
        await Promise.all([abandoned, disconnected.promise]);
        resume.resolve();
        await runtime!.drainRequests();
        assert.equal(fixtureValue(fixtureValue(lookup.mock.calls[0].arguments[2], "signal"), "aborted"), true);
        assert.equal(stream.mock.callCount(), 0);
      } finally {
        server.off('request', observe);
        cancelled.abort(); resume.resolve();
        await abandoned;
      }
    });
    await t.test('stopping a disconnected encoder waits for its slot while three other sessions keep playing', async t => {
      assert.equal(runtime!.remux!.maxConcurrentRemuxes, 4);
      const bridge = runtime!.remux!.bridge, lease = bridge.lease;
      const releasing = Promise.withResolvers<void>(), finishRelease = Promise.withResolvers<void>(), resumePeers = Promise.withResolvers<void>();
      let released = false, releasedAtStop;
      t.mock.method(bridge, 'lease', async function (this: typeof bridge, ...args: Parameters<(typeof bridge)['lease']>) {
        const acquired = await lease.apply(this, args);
        return { ...acquired, async release() {
          await acquired.release(); releasing.resolve(); await finishRelease.promise; released = true;
        } };
      }, { times: 1 });
      const cancelled = new AbortController(), old = otherSession('disconnect-at-capacity');
      const beforeReads = fixture.requests.length, beforeProcesses = processes.length;
      fixture.setDelay(30000);
      const abandoned = assert.rejects(fetch(old, { headers, signal: cancelled.signal }), { name: 'AbortError' });
      const peers: Array<Promise<Buffer<ArrayBuffer>>> = [];
      let stopping: Promise<number> | undefined;
      try {
        await eventually(() => fixture.requests.slice(beforeReads).some(request => request.method === 'GET'));
        fixture.setDelay(0);
        const openRead = fixture.adapter.openRead;
        const heldReads = t.mock.method(fixture.adapter, 'openRead', async function (this: typeof fixture.adapter, ...args: Parameters<(typeof fixture.adapter)['openRead']>) {
          await resumePeers.promise;
          return openRead.apply(this, args);
        }, { times: 3 });
        for (const index of [1, 2, 3]) peers.push(fetch(otherSession('peer-' + index), { headers }).then(bytes));
        await eventually(() => heldReads.mock.callCount() === 3);
        assert.equal(processes.length - beforeProcesses, 4);
        const atCapacity = await fetch(otherSession('fifth'), { headers });
        assert.equal(atCapacity.status, 429); await atCapacity.arrayBuffer();
        cancelled.abort(); await abandoned;
        await releasing.promise;

        const jobs = runtime!.remux!.jobs, stopJob = jobs.stop.bind(jobs), stopEntered = Promise.withResolvers<void>();
        t.mock.method(jobs, 'stop', async (...args: Parameters<typeof stopJob>) => {
          stopEntered.resolve(); await stopJob(...args); releasedAtStop = released;
        });
        let acknowledged = false;
        stopping = stop(old).then(status => { acknowledged = true; return status; });
        await stopEntered.promise;
        const duringCleanup = await fetch(otherSession('still-at-capacity'), { headers });
        assert.equal(duringCleanup.status, 429); await duringCleanup.arrayBuffer();
        assert.equal(acknowledged, false);
        finishRelease.resolve();
        const stopStatus = await stopping;
        assert.equal(releasedAtStop, true, 'the matching stop joined the retiring source');
        const response = await fetch(otherSession('replacement'), { headers });
        const replacement = await bytes(response);
        assert.ok(replacement.length > 0);
        resumePeers.resolve();
        const outputs = await Promise.all(peers);
        for (const output of outputs) assert.deepEqual(output, replacement);
        assert.equal(processes.length - beforeProcesses, 5);
        t.diagnostic(JSON.stringify({ limit: runtime!.remux!.maxConcurrentRemuxes, fullStatus: atCapacity.status,
          duringReleaseStatus: duringCleanup.status, releasedAtStop, stopStatus, replacementStatus: response.status,
          replacementBytes: replacement.length, peerBytes: outputs.map(output => output.length) }));
      } finally {
        fixture.setDelay(0); cancelled.abort(); finishRelease.resolve(); resumePeers.resolve();
        await Promise.allSettled([abandoned, stopping, ...peers]);
      }
    });
    (runtime.remux! as WritableTestDouble<NonNullable<typeof runtime.remux>>).maxConcurrentRemuxes = 1;
    const sharedUrl = otherSession('shared'), differentOptions = new URL(sharedUrl);
    differentOptions.searchParams.set('CopyTimestamps', 'true');
    fixture.setDelay(1000);
    const getCount = fixture.requests.filter(request => request.method === 'GET').length;
    const firstProcess = processes.length;
    const firstRequest = fetch(sharedUrl, { headers }).then(bytes);
    await eventually(() => fixture.requests.filter(request => request.method === 'GET').length > getCount);
    const follower = fetch(differentOptions, { headers }).then(bytes);
    const overlapping = await fetch(otherSession('concurrency-limit'), { headers });
    assert.equal(overlapping.status, 429, 'A different session needs a separate encoder.');
    await overlapping.arrayBuffer();
    const [shared, overlappingBytes] = await Promise.all([firstRequest, follower]);
    assert.ok(shared.length > 0);
    assert.deepEqual(overlappingBytes, shared);
    assert.deepEqual(await fetch(differentOptions, { headers }).then(bytes), shared);
    assert.equal(processes.length, firstProcess + 1, 'Both followers read the first encoder output.');

    fixture.setDelay(0);
    const source = reference.sources.find(source => source.name === 'source.mkv');
    fixture.replace('/' + source!.name, Buffer.from(source!.media, 'base64'));
    await fetch(sharedUrl, { headers }).then(bytes);
    assert.equal(processes.length, firstProcess + 2, 'A changed VFS version needs a new job.');
    await fetch(sharedUrl, { headers: { ...headers, 'User-Agent': 'Remux fixture second client' } }).then(bytes);
    assert.equal(processes.length, firstProcess + 3, 'A different user agent needs a new job.');
    const alternateCache = path.join(directory, 'alternate-transcodes');
    await mkdir(alternateCache);
    const encoding = runtime.namedConfiguration!.getCurrentConfiguration('encoding');
    await runtime.namedConfiguration!.saveConfiguration('encoding', { ...encoding, TranscodingTempPath: alternateCache });
    await fetch(sharedUrl, { headers: { ...headers, 'User-Agent': 'Remux fixture second client' } }).then(bytes);
    assert.equal(processes.length, firstProcess + 4, 'The current transcode root participates in job identity.');
    await stop(sharedUrl);
    assert.equal((await readdir(alternateCache)).some(name => name.startsWith('mediamanager-progressive-')), false);

    fixture.setDelay(1000);
    const abandonedUrl = otherSession('abandoned'), stoppedClient = new AbortController();
    const closedBefore = fixture.closedReads, beforeStop = fixture.requests.length;
    const abandoned = assert.rejects(fetch(abandonedUrl, { headers, signal: stoppedClient.signal }), { name: 'AbortError' });
    await eventually(() => fixture.requests.slice(beforeStop).some(request => request.method === 'GET'));
    stoppedClient.abort(); await abandoned;
    await stop(abandonedUrl);
    await eventually(() => fixture.closedReads > closedBefore);
    const timeoutMs = runtime.remux!.timeoutMs;
    (runtime.remux! as WritableTestDouble<NonNullable<typeof runtime.remux>>).timeoutMs = 100;
    const timedOut = await fetch(otherSession('timeout'), { headers });
    assert.equal(timedOut.status, 504, 'The whole read must obey the remux timeout.');
    await timedOut.arrayBuffer();
    (runtime.remux! as WritableTestDouble<NonNullable<typeof runtime.remux>>).timeoutMs = timeoutMs;
    fixture.setDelay(0);
    await fetch(otherSession('timeout'), { headers }).then(bytes);
    assert.ok(processes.every(args => args[args.indexOf('-c') + 1] === 'copy' && !args.some((arg) => ['-vf', '-af', '-filter_complex'].includes(arg))));
    assert.equal(fixture.requests.some(request => request.authorization), false);
    fixture.setDelay(1000);
    const beforeShutdown = fixture.requests.filter(request => request.method === 'GET').length;
    const draining = fetch(otherSession('shutdown'), { headers }).then(response => response.arrayBuffer()).catch(() => undefined);
    await eventually(() => fixture.requests.filter(request => request.method === 'GET').length > beforeShutdown);
    await runtime.remux!.close(); await draining;
    assert.equal(runtime.remux!.supports(reference.sources[0].source, { Container: 'mp4' }), false);
    for (const root of [transcodeRoot, alternateCache]) assert.equal((await readdir(root!)).some(name => name.startsWith('mediamanager-progressive-')), false);
  } finally {
    if (database) { await database.client.query(`DROP SCHEMA "${schema}" CASCADE`); await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`); }
    if (runtime) await runtime.close(); else await database?.close();
    await fixture.close(); await state.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('mediamanager-remux-'));
    await rm(directory, { recursive: true, force: true });
  }
});

test('external sidecar streams shifting public MediaStream indexes still decode correctly across Remux, HLS and Trickplay', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const schema = `remux_ext_${randomBytes(8).toString('hex')}`;
  const fixture = await extractionFixture({
    ...Object.fromEntries(reference.sources.map(source => ['/' + source.name, Buffer.from(source.media, 'base64')] as const)),
    '/source.en.srt': Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHello\n'),
  });
  fixture.identityMap = new IdentityAccessMap();
  fixture.identityMap.addPrefix({ identityRoot: 'Z:\\Remux', accessRoot: '/', style: 'windows', returnAccess: 'Isolated external-stream fixture.' });
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-remux-ext-'));
  const state = await createPlaybackState();
  let database: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  let trickplay: TrickplayGeneration | undefined;
  try {
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await seed(database);
    const existingStreams = (await database.rows('MediaStreamInfos', { where: { ItemId: itemId }, orderBy: [{ column: 'StreamIndex', direction: 'ASC' }] }));
    await database.deleteWhere('MediaStreamInfos', { ItemId: itemId });
    await database.insertBatch('MediaStreamInfos', [
      probeStreamRow(itemId, { Type: 'Subtitle', Index: 0, Codec: 'subrip', IsExternal: true, IsTextSubtitleStream: true, Path: 'Z:\\Remux\\source.en.srt' }),
      probeStreamRow(itemId, { Type: 'Audio', Index: 1, Codec: 'aac', IsExternal: true, Path: 'Z:\\Remux\\source.fr.mka' }),
      ...existingStreams.map(row => ({ ...row, StreamIndex: row.StreamIndex + 2 })),
    ]);
    const [baseItem] = await database.rows('BaseItems', { where: { Id: itemId } });
    const parsedData = JSON.parse(baseItem.Data ?? '{}');
    parsedData.DefaultVideoStreamIndex = 2;
    await database.update('BaseItems', { Id: itemId }, { Data: JSON.stringify(parsedData) });

    runtime = await createTestRuntime({
      database,
      configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
      serverId: library.serverId,
      programDataPath: state.root,
      vfs: fixture.vfs,
      identityMap: fixture.identityMap,
      onError: () => {},
    });
    const user = await runtime.users.createUser({ Name: 'ExternalStreamReader', Password: 'isolated-ext-password' });
    await runtime.users.updatePolicy(user.Id, { ...library.user.Policy, EnablePlaybackRemuxing: true, EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true });

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const login = await fetch(origin + '/Users/AuthenticateByName', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Ext Fixture", Device="Isolated", DeviceId="ext-fixture", Version="1"' },
      body: JSON.stringify({ Username: 'ExternalStreamReader', Pw: 'isolated-ext-password' }),
    });
    assert.equal(login.status, 200);
    const token = (await login.json()).AccessToken;
    const headers = { Authorization: `MediaBrowser Token="${token}"` };

    // 1. Remux with public VideoStreamIndex=2, AudioStreamIndex=3 must map physical 0:0 and 0:1.
    const remuxResponse = await fetch(`${origin}/Videos/${id}/stream.mp4?MediaSourceId=${id}&VideoStreamIndex=2&AudioStreamIndex=3&VideoCodec=copy&AudioCodec=copy&PlaySessionId=ext-remux`, { headers });
    assert.equal(remuxResponse.status, 200);
    const remuxFile = path.join(directory, 'remux.mp4');
    await writeFile(remuxFile, Buffer.from(await remuxResponse.arrayBuffer()));
    const remuxProbe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-of', 'json', remuxFile], { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(remuxProbe.status, 0, remuxProbe.stderr);
    const remuxStreams = JSON.parse(remuxProbe.stdout).streams as Array<{ codec_type: string; codec_name: string }>;
    assert.ok(remuxStreams.some(s => s.codec_type === 'video' && s.codec_name === 'h264'));
    assert.ok(remuxStreams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac'));

    // 2. HLS main playlist + first segment with public indexes 2 and 3.
    const hlsQuery = `MediaSourceId=${id}&VideoStreamIndex=2&AudioStreamIndex=3&VideoCodec=copy&AudioCodec=copy&SegmentContainer=ts&PlaySessionId=ext-hls`;
    const playlistResponse = await fetch(`${origin}/Videos/${id}/main.m3u8?${hlsQuery}`, { headers });
    assert.equal(playlistResponse.status, 200);
    const playlistText = await playlistResponse.text();
    const segmentLine = playlistText.split(/\r?\n/u).find(line => line && !line.startsWith('#'));
    assert.ok(segmentLine, 'Expected at least one HLS segment entry.');
    const segmentResponse = await fetch(new URL(segmentLine, `${origin}/Videos/${id}/main.m3u8`), { headers });
    assert.equal(segmentResponse.status, 200);
    const segmentFile = path.join(directory, 'segment0.ts');
    await writeFile(segmentFile, Buffer.from(await segmentResponse.arrayBuffer()));
    const segmentProbe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-of', 'json', segmentFile], { windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(segmentProbe.status, 0, segmentProbe.stderr);
    const hlsStreams = JSON.parse(segmentProbe.stdout).streams as Array<{ codec_type: string; codec_name: string }>;
    assert.ok(hlsStreams.some(s => s.codec_type === 'video' && s.codec_name === 'h264'));
    assert.ok(hlsStreams.some(s => s.codec_type === 'audio' && s.codec_name === 'aac'));

    // 3. Trickplay generation with shifted public video index 2 must map physical 0:0.
    const trickplayStorage = await localStateStorage(state.root);
    const previewErrors: unknown[] = [];
    let widths = [160], tileHeight = 2;
    try {
      trickplay = new TrickplayGeneration({
        playback: runtime.playback!,
        probe: runtime.probe!,
        fileSystem: trickplayStorage.fileSystem,
        onError: error => previewErrors.push(error),
        getConfiguration: () => ({
          TrickplayOptions: {
            EnableHwAcceleration: false,
            EnableHwEncoding: false,
            EnableKeyFrameOnlyExtraction: false,
            ScanBehavior: 'NonBlocking',
            ProcessPriority: 'Normal',
            Interval: 500,
            WidthResolutions: widths,
            TileWidth: 2,
            TileHeight: tileHeight,
            Qscale: 4,
            JpegQuality: 85,
            ProcessThreads: 1,
          },
        }),
      });
      const record = await runtime.library.getItemRecord(itemId);
      const regenerate = { replace: true, libraryOptions: { EnableTrickplayImageExtraction: true, SaveTrickplayWithMedia: false } };
      await trickplay.refresh(record, regenerate);
      assert.deepEqual(previewErrors, []);
      const trickplayRows = await database.rows('TrickplayInfos', { where: { ItemId: itemId } });
      assert.equal(trickplayRows.length, 1);
      assert.ok(trickplayRows[0].ThumbnailCount > 0);
      const files = trickplayStorage.fileSystem;
      const folder = trickplayDirectory(record, runtime.library.options.dataPath);
      assert.ok(folder);
      const first = path.join(folder, '160 - 2x2', '0.jpg');
      const original = await files.readFile(first);
      const intact = async () => {
        assert.deepEqual(await database!.rows('TrickplayInfos', { where: { ItemId: itemId } }), trickplayRows);
        assert.deepEqual(await files.readdir(folder), ['160 - 2x2']);
        assert.deepEqual(await files.readFile(first), original);
      };
      // The decoded height determines the full sheet size. Reject an unsafe
      // canvas before allocating it, with the old sheet still available.
      tileHeight = 256;
      await trickplay.refresh(record, regenerate);
      assert.equal(previewErrors.length, 1);
      assert.match(String(previewErrors.pop()), /image dimensions/i);
      await intact();
      tileHeight = 2;
      widths = [160, 80];
      await database.client.query('ALTER TABLE "TrickplayInfos" ADD CONSTRAINT reject_second_sheet CHECK ("Width" <> 80)');
      try {
        await trickplay.refresh(record, regenerate);
        assert.equal(previewErrors.length, 1);
        assert.match(String(previewErrors.pop()), /reject_second_sheet/);
        await intact();
      } finally { await database.client.query('ALTER TABLE "TrickplayInfos" DROP CONSTRAINT reject_second_sheet'); }
      await trickplay.refresh(record, regenerate);
      assert.deepEqual(previewErrors, []);
      assert.deepEqual((await files.readdir(folder)).sort(), ['160 - 2x2', '80 - 2x2']);
      assert.deepEqual((await database.rows('TrickplayInfos', { where: { ItemId: itemId }, orderBy: [{ column: 'Width' }] }))
        .map(row => row.Width), [80, 160]);
      widths = [80, 81];
      tileHeight = 3;
      await trickplay.refresh(record, regenerate);
      assert.deepEqual(previewErrors, []);
      assert.deepEqual(await files.readdir(folder), ['80 - 2x3']);
      assert.deepEqual((await database.rows('TrickplayInfos', { where: { ItemId: itemId } }))
        .map(row => [row.Width, row.TileHeight]), [[80, 3]]);
    } finally {
      await trickplay?.close();
      trickplay = undefined;
      await trickplayStorage.close();
    }
  } finally {
    await trickplay?.close();
    if (database) { await database.client.query(`DROP SCHEMA "${schema}" CASCADE`); await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`); }
    if (runtime) await runtime.close(); else await database?.close();
    await fixture.close(); await state.close();
    await rm(directory, { recursive: true, force: true });
  }
});
