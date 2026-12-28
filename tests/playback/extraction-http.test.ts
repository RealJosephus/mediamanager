import { fixtureValue } from '../helpers/required-fixture.ts';

import type { ObservationVariants } from '../helpers/observation-variants.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { tableDefinition } from '../../src/database/model.js';
import { StorageError } from '../../src/storage/errors.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPlaybackState } from './runtime-state.ts';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { extractionFixture } from './extraction-fixture.ts';
import { bitmapCue } from './bitmap-cue.ts';
import reference from './fixtures/extraction-reference.json' with { type: 'json' };
import graphical from './fixtures/graphical-subtitle-reference.json' with { type: 'json' };
import remux from './fixtures/remux-reference.json' with { type: 'json' };
import errors from './fixtures/extraction-errors.json' with { type: 'json' };
import libraryFixture from '../library/fixtures/reference-media.json' with { type: 'json' };
import { parseLosslessJson } from '../../src/core/json.js';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

const itemId = '22222222-2222-2222-2222-222222222222';
const id = itemId.replaceAll('-', '');
const source = reference.sources[0].source;
const subtitlePath = `/Videos/${id}/${id}/Subtitles/1/0/Stream.srt`;
const attachmentPath = `/Videos/${id}/${id}/Attachments/3`;
const normalize = (text: string, status: number) => projectProblemTrace(parseLosslessJson(text), status);
async function seedLibrary(database: PostgresDatabase) {
  for (const [table, rows] of Object.entries(libraryFixture.tables)) {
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

async function seed(database: PostgresDatabase) {
  await seedLibrary(database);
  await database.update('BaseItems', { Id: itemId }, { Path: source.Path });
  for (const stream of source.MediaStreams) await database.insert('MediaStreamInfos', probeStreamRow(itemId, stream));
  for (const stream of source.MediaAttachments) await database.insert('AttachmentStreamInfos', Object.fromEntries(tableDefinition('AttachmentStreamInfos').columns.map(column => [column.name,
    ({ ...stream, ItemId: itemId, Filename: stream.FileName })[column.name] ?? null] as const)));
}

test('real embedded extraction, attachment MVC errors and controller disconnect preserve shared extraction on PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 60000,
}, async t => {
  const schema = `extraction_http_${randomBytes(8).toString('hex')}`;
  let fixture: Awaited<ReturnType<typeof extractionFixture>>, state: Awaited<ReturnType<typeof createPlaybackState>>, database: Awaited<ReturnType<typeof PostgresDatabase.open>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, inputGate: { entered: PromiseWithResolvers<{ signal: unknown; closed: boolean; }>; release: PromiseWithResolvers<void>; inputs: Array<{ signal: unknown; closed: boolean; }> } | undefined, originalRead: typeof fixture.adapter.openRead;
  t.after(async () => {
    inputGate?.release.resolve(); if (originalRead) fixture.adapter.openRead = originalRead;
    const cleanupErrors = [];
    for (const operation of [() => runtime ? runtime.close() : database?.close(),
      () => dropPostgresTestDatabase(database), () => fixture?.close(), () => state?.close()]) {
      try { await operation(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Extraction HTTP fixture cleanup failed.', { cause: cleanupErrors[0] });
  });
  try {
    fixture = await extractionFixture(Object.fromEntries(reference.sources.map(value => ['/' + value.name, Buffer.from(value.media, 'base64')] as const)));
    state = await createPlaybackState();
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await seed(database);
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: libraryFixture.serverId,
      programDataPath: state.root, vfs: fixture.vfs, identityMap: fixture.identityMap, onError: () => {} });
    const user = await runtime.users.createUser({ Name: 'ExtractionAdmin', Password: 'isolated-extraction-password' });
    await runtime.users.updatePolicy(user.Id, { ...libraryFixture.user.Policy });

    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Extraction Test", Device="Isolated", DeviceId="extraction-test", Version="1"' },
      body: JSON.stringify({ Username: 'ExtractionAdmin', Pw: 'isolated-extraction-password' }) });
    assert.equal(login.status, 200);
    const token = (await login.json()).AccessToken;
    const headers = { Authorization: `MediaBrowser Token="${token}"` };
    const before = fixture.requests.length;
    const linkedFont = origin + '/emby' + attachmentPath + '/Stream';
    assert.equal((await fetch(linkedFont)).status, 401);
    assert.equal((await fetch(origin + subtitlePath)).status, 401);
    assert.equal(fixture.requests.length, before, 'Unauthorized subtitle access must not open VFS.');
    for (const expected of errors) {
      const response = await fetch(origin + expected.path, { headers: { ...(!expected.anonymous ? headers : {}), ...(expected.accept ? { Accept: expected.accept } : {}) } });
      assert.equal(response.status, expected.status, expected.name);
      assert.equal(response.headers.get('content-type'), expected.contentType, expected.name);
      assert.equal(response.headers.get('content-length'), expected.length, expected.name);
      assert.deepEqual(normalize(await response.text(), response.status), normalize(expected.text, expected.status), expected.name);
    }
    assert.equal(fixture.requests.length, before, 'Missing item/source/attachment must not touch VFS.');
    for (const expected of reference.outputs.filter(value => value.source === 'media.mkv')) {
      const response = await fetch(origin + `/Videos/${id}/${id}/Subtitles/${expected.index}/0/Stream.${expected.format}`, { headers });
      assert.equal(response.status, 200);
      const bytes = Buffer.from(await response.arrayBuffer()), recorded = Buffer.from(expected.bytes, 'base64');
      if (expected.format === 'ass') {
        const lines = (value: Buffer<ArrayBuffer>) => value.toString('latin1').replace(/\r?\n/gu, '\n');
        assert.equal(lines(bytes), lines(recorded), 'ASS line terminators may differ; every other byte stays exact.');
      } else assert.deepEqual(bytes, recorded);
      assert.equal(response.headers.get('content-type'), expected.format === 'ass' ? 'text/x-ssa' : 'application/x-subrip');
    }
    const converted = await fetch(origin + `/Videos/${id}/${id}/Subtitles/1/15000000/Stream.vtt?endPositionTicks=26000000`, { headers });
    assert.equal(converted.status, 200);
    assert.match(await converted.text(), /00:00:00\.000 --> 00:00:01\.000/);
    const attachment = await fetch(origin + attachmentPath, { headers });
    assert.equal(attachment.status, 200);
    assert.equal(Buffer.from(await attachment.arrayBuffer()).toString('base64'), reference.attachment);
    assert.equal(attachment.headers.get('content-type'), source.MediaAttachments[0].MimeType);
    const linked = await fetch(linkedFont + '?api_key=' + encodeURIComponent(token));
    assert.equal(linked.status, 200);
    assert.equal(Buffer.from(await linked.arrayBuffer()).toString('base64'), reference.attachment);
    await runtime.users.updatePolicy(user.Id, { ...libraryFixture.user.Policy, EnableMediaPlayback: false });
    assert.equal((await fetch(linkedFont, { headers })).status, 403);
    await runtime.users.updatePolicy(user.Id, { ...libraryFixture.user.Policy, AllowedTags: ['not-present-in-fixture'] });
    const visibleReads = fixture.requests.length;
    assert.equal((await fetch(linkedFont, { headers })).status, 404);
    assert.equal((await fetch(origin + attachmentPath, { headers })).status, 404);
    assert.equal((await fetch(origin + subtitlePath, { headers })).status, 404);
    assert.equal(fixture.requests.length, visibleReads, 'Authenticated visibility checks must happen before cache and VFS access.');
    await runtime.users.updatePolicy(user.Id, { ...libraryFixture.user.Policy });
    fixture.replace('/media.mkv', Buffer.from(reference.sources[0].media, 'base64'));
    inputGate = { entered: Promise.withResolvers<{ signal: unknown; closed: boolean; }>(), release: Promise.withResolvers<void>(), inputs: [] };
    originalRead = fixture.adapter.openRead.bind(fixture.adapter);
    fixture.adapter.openRead = async (...arguments_) => {
      const handle = await originalRead(...arguments_), input = { signal: arguments_[1]?.signal, closed: false };
      inputGate!.inputs.push(input);
      return { ...handle, stream: (async function* () {
        for await (const chunk of handle.stream) {
          inputGate!.entered.resolve(input); await inputGate!.release.promise;
          input.signal?.throwIfAborted(); yield chunk;
        }
      })(), async close() { await handle.close(); input.closed = true; } };
    };
    const publicServer = runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.server;
    const requested = once(publicServer, 'request', { signal: t.signal });
    const controller = new AbortController();
    const pending = fetch(origin + subtitlePath, { headers, signal: AbortSignal.any([t.signal, controller.signal]) });
    const cancelled = assert.rejects(pending, { name: 'AbortError' });
    void cancelled.catch(() => {});
    const [incoming, outgoing] = await requested; assert.equal(incoming.url, subtitlePath);
    const closed = once(outgoing, 'close', { signal: t.signal });
    const input = await Promise.race([inputGate!.entered.promise, pending.then(() => { throw new Error('The extraction input was not held.'); })]);
    controller.abort(); await cancelled;
    await closed; assert.equal(outgoing.destroyed, true); assert.equal(outgoing.writableFinished, false);
    // The designated controller passes CancellationToken.None to its encoder.
    // A client disconnect does not cancel the admitted shared producer.
    assert.equal((fixtureValue(input, "signal") as Record<string, unknown>).aborted, false);
    const sharedRequested = once(publicServer, 'request', { signal: t.signal });
    const shared = fetch(origin + subtitlePath, { headers, signal: t.signal }); void shared.catch(() => {});
    const [sharedIncoming] = await sharedRequested; assert.equal(sharedIncoming.url, subtitlePath);
    assert.equal((fixtureValue(input, "signal") as Record<string, unknown>).aborted, false); inputGate!.release.resolve();
    const expected = reference.outputs.find(value => value.source === 'media.mkv' && value.type === 'subtitle' && value.index === 1);
    const sharedResponse = await shared; assert.equal(sharedResponse.status, 200);
    assert.deepEqual(Buffer.from(await sharedResponse.arrayBuffer()), Buffer.from(expected!.bytes, 'base64'));
    await runtime.playback.drainSubtitlePreparations();
    for (const owned of inputGate!.inputs) assert.equal(owned.closed, true, 'The actual source read handle closed after production drained.');
    // Keep the source version metadata available while its body is unavailable.
    // The completed producer must leave a usable cache for a later HTTP reader.
    fixture.adapter.openRead = async () => { throw new StorageError('unavailable', 'The source body is unavailable after the completed extraction.'); };
    const cached = await fetch(origin + subtitlePath, { headers, signal: t.signal }); assert.equal(cached.status, 200);
    assert.deepEqual(Buffer.from(await cached.arrayBuffer()), Buffer.from(expected!.bytes, 'base64'));
    assert.equal(fixture.requests.some(value => value.authorization), false, 'The private VFS bridge must never expose the user token upstream.');
  } finally {
    inputGate?.release.resolve();
  }
});

type Pair = 'text' | 'pgs' | 'mixed';

async function pairedMovie(root: string, pair: Pair) {
  const movie = remux.sources[0];
  const video = path.join(root, 'video.mkv'), file = path.join(root, 'paired.mkv');
  await writeFile(video, Buffer.from(movie.media, 'base64'));
  const inputs = ['-nostdin', '-v', 'error', '-copyts', '-i', video];
  let formats: string[], streams;
  if (pair === 'text') {
    // Keep the original packets and cue times. The extraction fixture alone has
    // no video stream and would not exercise video PlaybackInfo negotiation.
    const captions = path.join(root, 'captions.mkv');
    await writeFile(captions, Buffer.from(reference.sources[0].media, 'base64'));
    inputs.push('-i', captions);
    formats = ['srt', 'ass'];
    streams = source.MediaStreams.filter(stream => stream.Type === 'Subtitle');
  } else {
    const first = path.join(root, 'first.sup'), second = path.join(root, pair === 'pgs' ? 'second.sup' : 'vobsub.mks');
    await writeFile(first, bitmapCue(80, 45000, 180000));
    inputs.push('-f', 'sup', '-i', first);
    if (pair === 'pgs') {
      // Both graphics are visible at 1.5 s, with distinct positions and lifetimes.
      await writeFile(second, bitmapCue(160, 67500, 198000));
      inputs.push('-f', 'sup');
    } else {
      const sample = graphical.sources.find(value => value.name === 'vobsub.mks');
      assert.ok(sample);
      await writeFile(second, Buffer.from(sample.media, 'base64'));
    }
    inputs.push('-i', second);
    formats = ['pgssub', pair === 'pgs' ? 'pgssub' : 'dvdsub'];
    streams = formats.map((Codec, index) => ({ Type: 'Subtitle', Codec, Width: 720, Height: 480,
      IsDefault: !index, IsForced: false, IsExternal: false, IsTextSubtitleStream: false, SupportsExternalStream: true, TimeBase: '1/1000' }));
  }
  execFileSync(validationExecutable('ffmpeg'), [...inputs, '-map', '0:v:0', '-map', '0:a:0', '-map', '1:s:0', '-map',
    pair === 'text' ? '1:s:1' : '2:s:0', '-c', 'copy', '-avoid_negative_ts', 'disabled', file], { windowsHide: true });
  return { bytes: await readFile(file), formats, streams: [...movie.source.MediaStreams.slice(0, 2), ...streams],
    duration: BigInt(movie.source.RunTimeTicks) };
}

// Matroska does not carry the original SUP decoder timestamps. Preserve every
// presentation timestamp and complete segment, including the bitmap and clear.
function pgsSegments(bytes: Buffer) {
  const segments = [];
  for (let offset = 0; offset < bytes.length;) {
    assert.equal(bytes.toString('ascii', offset, offset + 2), 'PG');
    const end = offset + 13 + bytes.readUInt16BE(offset + 11);
    assert.ok(end <= bytes.length);
    segments.push({ pts: bytes.readUInt32BE(offset + 2), segment: bytes.subarray(offset + 10, end) });
    offset = end;
  }
  return segments;
}

function checkVobSub(bytes: Buffer) {
  const expected = graphical.outputs.find(entry => entry.source === 'vobsub.mks')?.packetProjection;
  assert.ok(expected);
  const actual = JSON.parse(execFileSync(validationExecutable('ffprobe'), [
    '-v', 'error', '-show_packets', '-show_streams', '-show_data_hash', 'sha256',
    '-show_entries', 'stream=codec_name,width,height:packet=pts,dts,size,data_hash', '-of', 'json', '-i', 'pipe:0',
  ], { input: bytes, windowsHide: true, encoding: 'utf8' }));
  assert.equal(actual.streams.length, 1);
  const { codec_name, width, height } = actual.streams[0];
  assert.deepEqual({ codec_name, width, height }, { codec_name: 'dvd_subtitle', width: 720, height: 480 });
  assert.deepEqual(actual.packets, expected.packets.map(({ pts, dts, size, data_hash }) => ({ pts, dts, size, data_hash })));
}

const pairOptions = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 90000 };
test('one playing MKV delivers overlapping SubRip and ASS tracks concurrently without changing the reported primary',
  pairOptions, t => playPair(t, 'text'));
test('one playing MKV preserves independent PGS pictures, timestamps and validators on two concurrent SUP deliveries',
  pairOptions, t => playPair(t, 'pgs'));
test('one playing MKV delivers concurrent PGS and VobSub as independent SUP and Matroska subtitle resources',
  pairOptions, t => playPair(t, 'mixed'));

async function playPair(t: import('node:test').TestContext, pair: Pair) {
  const state = await createPlaybackState();
  let fixture: Awaited<ReturnType<typeof extractionFixture>> | undefined, database: PostgresDatabase | undefined;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    const failures: unknown[] = [];
    for (const close of [() => runtime?.close(), () => dropPostgresTestDatabase(database),
      () => fixture?.close(), () => state.close()]) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Dual subtitle HTTP fixture cleanup failed.');
  });

  const { bytes, formats, streams, duration } = await pairedMovie(state.root, pair);
  fixture = await extractionFixture({ '/media.mkv': bytes });
  database = await createPostgresTestDatabase(null, 'dual_subtitles');
  await seedLibrary(database);
  await database.update('BaseItems', { Id: itemId }, { Path: source.Path, RunTimeTicks: duration,
    Size: BigInt(bytes.length), Data: JSON.stringify({ VideoType: 'VideoFile', Container: 'mkv', HasSubtitles: true, Size: bytes.length }) });
  for (const [Index, stream] of streams.entries()) {
    await database.insert('MediaStreamInfos', probeStreamRow(itemId, { ...stream, Index }));
  }
  const selections: string[] = [], errors: unknown[] = [];
  runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    serverId: libraryFixture.serverId, programDataPath: state.root, vfs: fixture.vfs, identityMap: fixture.identityMap,
    extractionOptions: { onProcess: ({ args }) => {
      if (args.includes('-map')) selections.push(args[args.indexOf('-map') + 1]);
    } }, onError: error => errors.push(error) });
  const user = await runtime.users.createUser({ Name: 'Subtitle viewer', Password: 'paired-subtitle-password' });
  await runtime.users.updatePolicy(user.Id, { ...libraryFixture.user.Policy });
  const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
  const headers = { 'Content-Type': 'application/json',
    Authorization: 'MediaBrowser Client="Subtitle Test", Device="Browser", DeviceId="paired-tracks", Version="1"' };
  const post = (route: string, body: object) => fetch(origin + route, {
    signal: t.signal, method: 'POST', headers, body: JSON.stringify(body),
  });
  const login = await post('/Users/AuthenticateByName', { Username: 'Subtitle viewer', Pw: 'paired-subtitle-password' });
  assert.equal(login.status, 200);
  const { AccessToken, SessionInfo } = await login.json();
  headers.Authorization += ', Token="' + AccessToken + '"';
  const playback = await post('/Items/' + id + '/PlaybackInfo', {
    MediaSourceId: id, SubtitleStreamIndex: 2, EnableDirectPlay: true, EnableDirectStream: false, EnableTranscoding: false,
    DeviceProfile: { MaxStreamingBitrate: 100000000,
      DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'aac' }],
      SubtitleProfiles: [...new Set(formats)].map(Format => ({ Format, Method: 'External',
        ...(Format === 'dvdsub' ? { Container: 'mks' } : {}) })) },
  });
  assert.equal(playback.status, 200);
  const { MediaSources, PlaySessionId } = await playback.json();
  assert.equal(MediaSources.length, 1);
  const media = MediaSources[0];
  assert.equal(media.Id, id);
  assert.equal(media.SupportsDirectPlay, true);
  assert.ok(!media.TranscodingUrl);
  assert.equal(media.DefaultSubtitleStreamIndex, 2);
  const tracks = media.MediaStreams.filter((stream: { Type: string }) => stream.Type === 'Subtitle');
  assert.equal(tracks.length, 2);
  const urls = formats.map((format, ordinal) => {
    const track = tracks[ordinal];
    assert.equal(track.Index, ordinal + 2);
    assert.equal(track.IsExternal, false);
    assert.equal(track.DeliveryMethod, 'External');
    const url = new URL(track.DeliveryUrl, origin);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, '/Videos/' + itemId + '/' + id + '/Subtitles/' + track.Index + '/0/Stream.' + format);
    assert.equal(url.searchParams.get('ApiKey'), AccessToken);
    return url;
  });
  const before = fixture.requests.length;
  await Promise.all(urls.map(async signed => {
    const anonymous = new URL(signed);
    anonymous.searchParams.delete('ApiKey');
    const response = await fetch(anonymous, { signal: t.signal, headers: { Range: 'bytes=0-7' } });
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }));
  assert.equal(fixture.requests.length, before, 'An unauthenticated range must not reach either media reader.');
  assert.deepEqual(selections, []);
  const playing = { ItemId: id, MediaSourceId: id, PlaySessionId, SubtitleStreamIndex: 2, PositionTicks: 15000000,
    AudioStreamIndex: 1, CanSeek: true, IsPaused: true, PlayMethod: 'DirectPlay' };
  assert.equal((await post('/Sessions/Playing', playing)).status, 204);
  const checkSession = async (primary: number) => {
    const response = await fetch(origin + '/Sessions', { headers, signal: t.signal });
    assert.equal(response.status, 200);
    const session = (await response.json()).find((value: { Id: string }) => value.Id === SessionInfo.Id);
    assert.equal(session.NowPlayingItem.Id, id);
    assert.equal(session.PlayState.MediaSourceId, id);
    assert.equal(session.PlayState.SubtitleStreamIndex, primary);
    assert.equal(Object.hasOwn(session.PlayState, 'SecondarySubtitleStreamIndex'), false);
  };
  const checkSelections = async (primary: number) => {
    const rows = await database!.rows('UserData', { where: { ItemId: itemId, UserId: nativeGuid(user.Id) },
      columns: ['AudioStreamIndex', 'SubtitleStreamIndex'] });
    assert.ok(rows.length > 0);
    for (const row of rows) assert.deepEqual(row, { AudioStreamIndex: 1, SubtitleStreamIndex: primary });
  };
  await checkSession(2);

  // Both independent FFmpeg jobs must reach their first source byte before
  // either one can finish. Promise.all alone would also pass for a serialized read.
  const ready = Promise.withResolvers<void>(), original = fixture.adapter.openRead.bind(fixture.adapter);
  let held = 0, closed = 0;
  fixture.adapter.openRead = async (...args) => {
    const handle = await original(...args);
    if (args[0] !== '/media.mkv') return handle;
    return { ...handle, stream: (async function* () {
      let first = true;
      for await (const chunk of handle.stream) {
        if (first) {
          first = false;
          if (++held === 2) ready.resolve();
          await release.promise;
        }
        yield chunk;
      }
    })(), async close() { await handle.close(); closed++; } };
  };
  const read = async (url: URL) => {
    const response = await fetch(url, { signal: t.signal });
    assert.equal(response.status, 200, url.pathname);
    return { type: response.headers.get('content-type'), tag: response.headers.get('etag'),
      bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const pending = urls.map(read);
  try {
    const admission = await Promise.race([ready.promise.then(() => 'both reading'),
      ...pending.map(task => task.then(() => 'reader returned early')), delay(20000, 'reader stalled', { ref: false })]);
    assert.equal(admission, 'both reading');
    assert.deepEqual(selections.toSorted(), ['0:2', '0:3']);
    assert.equal(closed, 0);
    assert.equal((await post('/Sessions/Playing/Progress', playing)).status, 204);
    await checkSession(2);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    fixture.adapter.openRead = original;
  }
  const [first, second] = await Promise.all(pending);
  await runtime.playback.drainSubtitlePreparations();
  assert.equal(held, closed);
  if (pair === 'text') {
    const srt = first.bytes.toString('utf8').replaceAll('\r\n', '\n');
    const ass = second.bytes.toString('utf8').replaceAll('\r\n', '\n');
    assert.equal(first.type, 'application/x-subrip');
    assert.equal(second.type, 'text/x-ssa');
    assert.match(srt, /00:00:01,000 --> 00:00:02,500\nEmbedded 中文 & <i>first<\/i>/u);
    assert.match(srt, /00:00:03,000 --> 00:00:04,000\nSecond/u);
    assert.match(ass, /^Dialogue: 0,0:00:01\.00,0:00:03\.00,Default,,0,0,0,,ASS text$/mu);
    assert.doesNotMatch(ass, /Embedded 中文/u);
    assert.doesNotMatch(srt, /ASS text/u);
  } else {
    assert.equal(first.type, 'application/octet-stream');
    assert.deepEqual(pgsSegments(first.bytes), pgsSegments(bitmapCue(80, 45000, 180000)));
    if (pair === 'pgs') {
      assert.equal(second.type, first.type);
      assert.deepEqual(pgsSegments(second.bytes), pgsSegments(bitmapCue(160, 67500, 198000)));
    } else {
      assert.equal(second.type, 'video/x-matroska');
      checkVobSub(second.bytes);
    }
    assert.notEqual(first.tag, second.tag);
    await Promise.all([first, second].map(async (track, index) => {
      const tag = '"' + createHash('sha256').update(track.bytes).digest('hex') + '"';
      assert.equal(track.tag, tag);
      const other = index === 0 ? second : first;
      assert.ok(other.tag);
      const range = (validator: string) => fetch(urls[index], { signal: t.signal,
        headers: { Range: 'bytes=8-47', 'If-Range': validator } });
      const [own, stale] = await Promise.all([range(tag), range(other.tag)]);
      assert.equal(own.status, 206);
      assert.equal(own.headers.get('etag'), tag);
      assert.equal(own.headers.get('content-range'), 'bytes 8-47/' + track.bytes.length);
      assert.deepEqual(Buffer.from(await own.arrayBuffer()), track.bytes.subarray(8, 48));
      assert.equal(stale.status, 200);
      assert.equal(stale.headers.get('etag'), tag);
      assert.equal(stale.headers.has('content-range'), false);
      assert.deepEqual(Buffer.from(await stale.arrayBuffer()), track.bytes);
    }));
  }
  await checkSession(2);
  await checkSelections(2);
  // Switching the reported primary is independent of request and cache order.
  assert.equal((await post('/Sessions/Playing/Progress', { ...playing, SubtitleStreamIndex: 3 })).status, 204);
  assert.deepEqual(await Promise.all(urls.toReversed().map(read)), [second, first]);
  assert.deepEqual(selections.toSorted(), ['0:2', '0:3']);
  await checkSession(3);
  await checkSelections(3);
  assert.equal((await post('/Sessions/Playing/Stopped', { ItemId: id, MediaSourceId: id, PlaySessionId, PositionTicks: 15000000 })).status, 204);
  assert.equal(fixture.requests.some(request => request.authorization), false);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ streams: selections, formats, positionTicks: playing.PositionTicks,
    overlapTicks: pair === 'text' ? [10000000, 25000000] : pair === 'pgs' ? [7500000, 20000000] : undefined,
    lengths: [first.bytes.length, second.bytes.length], primary: [2, 3], closed }));
}
