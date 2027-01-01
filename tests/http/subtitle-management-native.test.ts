import { fixtureNumber, fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import type { ConfigurationValues } from '../../src/core/configuration-contract.js';
import { failureProperty } from '../../src/core/operation-failure.js';

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { getNewItemId, md5Guid } from '../../src/core/identity.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { idKey } from '../../src/library/records.js';
import { getMimeType } from '../../src/http/mime-types.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { nativeGuid } from '../../src/users/native.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput, filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { portAvailable } from './fixtures/lyrics-management/scenario.mts';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES);
const nativeCase = declareNativeHttpTestFile({ enabled });
const mediaLease = declareFileTestResource('native-media-5244', { enabled });
const entity = (type: string) => 'MediaBrowser.Controller.Entities.' + type;
const movieId = nativeGuid('83200000-0000-0000-0000-000000000001');
const date = '2026-01-02 03:04:05';
const authorization = 'MediaBrowser Client="Subtitle fixture", Device="Isolated", DeviceId="subtitle-writer", Version="1"';
const primary = Buffer.from('1\r\n00:00:00,000 --> 00:00:01,500\r\nFirst line\r\n\r\n');
const secondary = Buffer.from('1\n00:00:00,000 --> 00:00:01,500\nSecond line\n\n');
const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

function seed(settings: { configuration: ConfigurationValues; networkConfiguration: ConfigurationValues | null; serverId: string; configurationDirectoryPath: string; programDataPath: string; dataPath: string; logDirectoryPath: string; metadataPath: string; serverName: string; }, media: string, collection: string, filename: string) {
  const { programDataPath, configuration, dataPath } = settings;
  const pathId = (type: string, filename: string) => nativeGuid(getNewItemId(filename, entity(type), {
    programDataPath, enableCaseSensitiveItemIds: (configuration.EnableCaseSensitiveItemIds as undefined | boolean),
  }));
  const sqlite = new SqliteDatabase(path.join(dataPath, 'jellyfin.db'), { requireMigrationHistory: true });
  const folderId = pathId('Folder', media), collectionId = pathId('CollectionFolder', collection);
  const userRootPath = path.dirname(collection);
  const insert = (type: string, fields: { Id: string; ParentId?: string; TopParentId?: string; Path: string; Name: string; MediaType?: string; IsMovie?: boolean; Data?: string;  IsFolder?: boolean; }) => sqlite.insert('BaseItems', postgresTestRow('BaseItems', {
    Type: entity(type), MediaType: 'Unknown', CleanName: fields.Name.toLowerCase(), SortName: fields.Name.toLowerCase(),
    ChannelId: nativeGuid('0'.repeat(32)), PresentationUniqueKey: idKey(fields.Id),
    ...fields.IsMovie && { RunTimeTicks: 15000000n },
    DateCreated: date, DateModified: date, DateLastSaved: date, Data: '{}', ...fields,
  }));
  try {
    const aggregate = sqlite.rows('BaseItems', { where: { Type: entity('AggregateFolder') } })[0];
    const userRoot = sqlite.rows('BaseItems', { where: { Type: entity('UserRootFolder') } })[0];
    const rootId = userRoot?.Id ?? pathId('UserRootFolder', userRootPath);
    sqlite.transaction(() => {
      if (!userRoot) insert('UserRootFolder', { Id: (rootId as string), Path: userRootPath, Name: 'default', IsFolder: true, Data: '{"IsRoot":true}' });
      insert('CollectionFolder', { Id: collectionId, ParentId: (rootId as undefined | string), Path: collection, Name: 'Subtitle Library',
        IsFolder: true, Data: JSON.stringify({ CollectionType: 'movies', PhysicalFolderIds: [folderId], PhysicalLocationsList: [media] }) });
      insert('Folder', { Id: folderId, ParentId: (aggregate.Id as undefined | string), TopParentId: folderId, Path: media, Name: 'Media', IsFolder: true });
      insert('Movies.Movie', { Id: movieId, ParentId: folderId, TopParentId: folderId, Path: filename, Name: 'Subtitle fixture',
        MediaType: 'Video', IsMovie: true, Data: '{"VideoType":"VideoFile","Container":"mkv"}' });
      for (const [ItemId, ParentItemId] of [[folderId, aggregate.Id], [movieId, folderId], [movieId, aggregate.Id]] satisfies [unknown, unknown][]) {
        sqlite.insert('AncestorIds', { ItemId, ParentItemId });
      }
    });
    sqlite.preflight();
  } finally { sqlite.close(); }
}

test('Native and Node upload and remove external subtitles through real storage and published stream metadata', {
  skip: !enabled, timeout: 360000,
}, nativeCase((t, port) => mediaLease.run(async () => {
  const output = await createPrivateFilterOutput(path.join(validationOutputRoot(), 'subtitle-management-' + randomUUID()));
  await mkdir(output.root);
  const reference = path.join(output.root, 'reference'), report = { native: [], node: [], cleanup: [] as Array<{ name: string | (() => unknown); closed: boolean; }> };
  const nativeOrigin = 'http://127.0.0.1:' + port;
  let current: Awaited<ReturnType<typeof currentNativeReference>>, native: ReturnType<typeof current.start> | undefined, runtime: Awaited<ReturnType<typeof createTestRuntime>>, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, proxy: Awaited<ReturnType<typeof startOwnedMediaProxy>>, primaryError: ReturnType<typeof output.publicError> | undefined;
  const stopNative = async () => {
    if (!native) return;
    const process = native;
    native = undefined;
    (report as typeof report & { stop: unknown }).stop = await process.stop(async () => {
      const response = await fetch(nativeOrigin + '/System/Shutdown', { method: 'POST',
        headers: { Authorization: authorization + ', Token="' + current.accessToken + '"', Connection: 'close' } });
      await response.arrayBuffer();
      return response.status;
    }, () => portAvailable(port));
    assert.ok(fixtureValue(report, "stop", "cleanShutdown") && fixtureValue(report, "stop", "portAvailable") && fixtureValue(report, "stop", "pidGone"));
  };
  try {
    current = await currentNativeReference();
    output.addSecret(current.accessToken);
    output.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
    (report as typeof report & { sources: Array<{ path: string; sha256: string; }> }).sources = await current.sourceBindings(['Jellyfin.Api/Controllers/SubtitleController.cs',
      'MediaBrowser.Providers/Subtitles/SubtitleManager.cs', 'Emby.Naming/Common/NamingOptions.cs']);
    await cp(current.sourceRoot, reference, { recursive: true });
    await current.prepareClone(reference, port);
    const settings = await readInstanceConfiguration(reference);
    const media = path.join(settings.programDataPath, 'subtitle-fixture-media');
    const collection = path.join(settings.programDataPath, 'root/default/Subtitle Library');
    const filename = path.join(media, 'Title.mkv'), stem = path.join(media, 'Title.en.forced.sdh');
    const destinations = [stem + '.srt', stem + '.0.srt'];
    await mkdir(media, { recursive: true });
    await mkdir(collection, { recursive: true });
    await writeFile(path.join(collection, 'movies.collection'), '');
    await writeFile(path.join(collection, 'media.mblink'), media);
    await writeFile(path.join(collection, 'options.xml'), '<LibraryOptions><SaveSubtitlesWithMedia>true</SaveSubtitlesWithMedia><EnableRealtimeMonitor>false</EnableRealtimeMonitor></LibraryOptions>');
    const video = await readFile(new URL('../playback/fixtures/vobsub-delivery/source.mkv', import.meta.url));
    await writeFile(filename, video);
    seed(settings, media, collection, filename);
    const snapshot = path.join(settings.dataPath, 'jellyfin.db');
    database = await createPostgresTestDatabase(null, 'subtitle_management');
    const sqlite = new SqliteDatabase(snapshot, { readOnly: true, requireMigrationHistory: true });
    try {
      await transferDatabase(sqlite, database, { instanceBinding: {
        serverId: settings.serverId, originIdentityDigest: sha(await readFile(snapshot)),
      } });
    } finally { sqlite.close(); }
    proxy = await startOwnedMediaProxy(([[filename, video, 'video/x-matroska'],
      [destinations[0], primary, 'text/plain'], [destinations[1], secondary, 'text/plain']] satisfies [unknown, unknown, unknown][])
      .map(([filename, bytes, contentType]) => ({ filename, contentType, expected: { bytes: bytes.length, sha256: sha(bytes) } })));
    (report as typeof report & { proxy: unknown }).proxy = proxy.report;
    const execute = async (origin: string, observations: Array<{ name: string; status?: number; contentType?: null | string; flags?: unknown[][] | unknown[]; bytes?: string[] | string }>, persistentRows: () => unknown) => {
      const item = idKey(movieId), route = '/Videos/' + item + '/Subtitles';
      const request = async (label: string, method: string, target: string, { token = current.accessToken, authentication, body }: { token?: string | null; authentication?: string; body?: unknown } = {}) => {
        const response = await fetch(origin + target, { method, body: body === undefined ? undefined : JSON.stringify(body),
          headers: { Connection: 'close', Accept: 'application/json',
            ...(authentication ? { Authorization: authentication } : token ? { Authorization: authorization + ', Token="' + token + '"' } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(30000)]) });
        const text = await response.text();
        observations.push({ name: label, status: response.status, contentType: response.headers.get('content-type') });
        return { status: response.status, body: text };
      };
      const upload = (bytes: Buffer<ArrayBuffer>) => ({ Language: 'EN', Format: 'SRT', IsForced: true, IsHearingImpaired: true, Data: bytes.toString('base64') });
      const flags = (row: { IsExternal: unknown; IsForced?: unknown; IsHearingImpaired?: unknown }) => [row.IsExternal, row.IsForced, row.IsHearingImpaired];
      const handlerRows = async () => ((await persistentRows()) as Array<unknown>).filter((row) => fixtureValue(row, "StreamType") === 2 && fixtureValue(row, "IsExternal"));
      const waitFor = async (count: number) => {
        const deadline = Date.now() + 55000;
        for (;;) {
          const result = await handlerRows();
          if (result.length === count) return result;
          assert.ok(Date.now() < deadline, JSON.stringify(result));
          await delay(75, undefined, { signal: t.signal });
        }
      };
      const send = async (name: string, bytes: Buffer<ArrayBuffer>, token?: string | null) => {
        const response = await request(name, 'POST', route, { body: upload(bytes), token });
        assert.equal(response.status, 204, response.body);
      };
      assert.equal((await request('anonymous upload', 'POST', route, { body: upload(primary), token: null })).status, 401);
      assert.equal((await request('unsupported format', 'POST', route, { body: { ...upload(primary), Format: 'idx' } })).status, 400);
      const name = 'Subtitle Manager', password = randomUUID();
      output.addSecret(password);
      const created = await request('create an ordinary account', 'POST', '/Users/New', { body: { Name: name, Password: password } });
      assert.equal(created.status, 200);
      const { Id, Policy } = JSON.parse(created.body);
      const login = await request('ordinary client login', 'POST', '/Users/AuthenticateByName', { token: null,
        authentication: authorization.replace('subtitle-writer', 'subtitle-reader'), body: { Username: name, Pw: password } });
      assert.equal(login.status, 200);
      const managerToken = JSON.parse(login.body).AccessToken;
      output.addSecret(managerToken);
      const setPermission = async (enabled: boolean) => {
        const decision = await request(enabled ? 'grant subtitle management' : 'deny subtitle management', 'POST', '/Users/' + Id + '/Policy',
          { body: { ...Policy, IsAdministrator: false, EnableAllFolders: true, EnableSubtitleManagement: enabled } });
        assert.equal(decision.status, 204);
      };
      await setPermission(false);
      assert.equal((await request('ordinary upload denied', 'POST', route, { body: upload(primary), token: managerToken })).status, 403);
      await setPermission(true);
      const search = await request('search with no subtitle extension', 'GET', '/Items/' + item + '/RemoteSearch/Subtitles/eng',
        { token: managerToken });
      assert.equal(search.status, 200);
      assert.deepEqual(JSON.parse(search.body), []);
      assert.equal((await request('unknown subtitle provider bytes', 'GET', '/Providers/Subtitles/Subtitles/unknown_id',
        { token: managerToken })).status, 500);
      assert.equal((await request('unknown subtitle download settles', 'POST', '/Items/' + item + '/RemoteSearch/Subtitles/unknown_id',
        { token: managerToken })).status, 204);
      await send('permitted subtitle manager upload', primary, managerToken);
      const initial = await waitFor(1);
      assert.deepEqual(flags((initial[0] as Parameters<typeof flags>[0])), [true, true, true]);
      await send('repeat upload', secondary);
      const streams = await waitFor(2);
      assert.ok((streams as ReadonlyArray<{ Codec: string; Language: string; }>).every((row: { Codec: string; Language: string; }) => row.Codec === 'subrip' && row.Language === 'eng'));
      const playback = await request('read selected media streams', 'GET', '/Items/' + item + '/PlaybackInfo');
      assert.equal(playback.status, 200);
      const publicStreams = JSON.parse(playback.body).MediaSources.flatMap((source: { MediaStreams: unknown }) => source.MediaStreams)
        .filter((row: { Type: string; IsExternal: unknown }) => row.Type === 'Subtitle' && row.IsExternal);
      assert.equal(publicStreams.length, 2);
      assert.ok(publicStreams.every((row: { Codec: string; Language: string }) => row.Codec === 'subrip' && row.Language === 'eng'));
      const stream = (streams as ReadonlyArray<{ Path: string; }>).find((row: { Path: string; }) => typeof row.Path === 'string' && row.Path.endsWith('.sdh.srt'));
      assert.ok(stream);
      const selected = fixtureNumber(stream, 'StreamIndex');
      const subtitle = '/Videos/' + item + '/' + item + '/Subtitles/';
      const vtt = async (label: string, suffix: string) => {
        const result = await request(label, 'GET', subtitle + suffix);
        assert.equal(result.status, 200, result.body);
        assert.match(result.body, /First line/u);
        assert.doesNotMatch(result.body, /Second line/u);
        observations.push({ name: label + ' bytes', bytes: sha(Buffer.from(result.body)) });
        return result.body;
      };
      const url = selected + '/5000000/Stream.vtt';
      const shifted = await vtt('subtitle route offset', url);
      assert.match(shifted, /00:00:00\.000 --> 00:00:01\.000/u);
      assert.equal(await vtt('empty legacy subtitle parameters', url +
        '?itemId=&mediaSourceId=&index=&startPositionTicks='), shifted);
      assert.equal(await vtt('nullable subtitle track on the default route', selected +
        '/Stream.vtt?IndEX=%20&ItemId=&startPositionTicks=5000000'), shifted);
      const unshifted = await vtt('explicit zero overrides the route offset', url + '?startPositionTicks=0');
      assert.match(unshifted, /00:00:00\.000 --> 00:00:01\.500/u);
      assert.equal(await vtt('explicit legacy subtitle selection', '9999/Stream.srt?format=vtt&index=' + selected), unshifted);
      assert.equal(await vtt('nullable end of the subtitle window', url + '?endPositionTicks=%20%20'), shifted);
      const unknownWriter = await request('unsupported subtitle writer', 'GET', subtitle + selected + '/Stream.unknown');
      assert.equal(unknownWriter.status, 400);
      assert.equal(unknownWriter.body, 'Error processing request.');
      const playlist = subtitle + selected + '/subtitles.m3u8';
      for (const seconds of [86401, 2147483647]) {
        const manifest = await request('long subtitle segment ' + seconds, 'GET',
          playlist + '?SegmentLength=' + seconds + '&VttTimestampMapMpegts=0');
        assert.equal(manifest.status, 200);
        const rows = manifest.body.trim().split(/\r?\n/u);
        assert.ok(rows.includes('#EXT-X-TARGETDURATION:' + seconds));
        const segments = rows.filter(line => line && !line.startsWith('#'));
        assert.equal(segments.length, 1);
        const segment = new URL(segments[0], origin + playlist);
        assert.equal(segment.pathname, subtitle + selected + '/stream.vtt');
        assert.equal(segment.searchParams.get('StartPositionTicks'), '0');
        assert.ok(BigInt(segment.searchParams.get('EndPositionTicks')!) > 0n);
        assert.equal(segment.searchParams.get('VttTimestampMapMpegts'), '0');
        assert.equal(segment.searchParams.get('CopyTimestamps'), 'true');
        assert.equal(segment.searchParams.get('AddVttTimeMap'), 'true');
        assert.ok(segment.searchParams.get('ApiKey') === current.accessToken);
        const body = await request('read advertised subtitle segment ' + seconds, 'GET', segment.pathname + segment.search, { token: null });
        assert.equal(body.status, 200);
        assert.equal(body.body, unshifted.replace('WEBVTT', 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000'));
      }
      for (const [label, target, keys] of [
        ['mixed route and query errors', subtitle + 'invalid/overflow/Stream.vtt?index=2&endPositionTicks=x&CopyTimestamps=x',
          ['routeIndex', 'routeStartPositionTicks', 'endPositionTicks', 'copyTimestamps']],
        ['empty non-nullable parameters', subtitle + selected + '/Stream.vtt?startPositionTicks=&copyTimestamps=&addVttTimeMap=&vttTimestampMapMpegts=',
          ['startPositionTicks', 'copyTimestamps', 'addVttTimeMap', 'vttTimestampMapMpegts']],
        ['invalid subtitle playlist', playlist + '?SegmentLength=2147483648&VttTimestampMapMpegts=bad',
          ['segmentLength', 'vttTimestampMapMpegts']],
      ] as const) {
        const invalid = await request(label, 'GET', target);
        assert.equal(invalid.status, 400, invalid.body);
        const errors = JSON.parse(invalid.body).errors;
        assert.deepEqual(Object.keys(errors).sort(), [...keys].sort());
        observations.push({ name: label + ' errors', bytes: keys.map(key => JSON.stringify(errors[key])) });
      }
      for (const [parameter, target] of [
        ['routeItemId', '/Videos/invalid/' + item + '/Subtitles/' + url + '?itemId=' + item],
        ['routeIndex', subtitle + 'invalid/Stream.vtt?index=' + selected],
        ['routeStartPositionTicks', subtitle + selected + '/9223372036854775808/Stream.vtt?startPositionTicks=0'],
        ['startPositionTicks', subtitle + url + '?startPositionTicks=9223372036854775808'],
      ] as const) {
        const invalid = await request('invalid subtitle ' + parameter, 'GET', target);
        assert.equal(invalid.status, 400, invalid.body);
        assert.deepEqual(Object.keys(JSON.parse(invalid.body).errors), [parameter]);
      }
      assert.equal(sha(await readFile(destinations[0])), sha(primary));
      assert.equal(sha(await readFile(destinations[1])), sha(secondary));
      observations.push({ name: 'committed subtitle streams', flags: (streams as Array<{ IsExternal: unknown; IsForced?: unknown; IsHearingImpaired?: unknown }>).map(flags), bytes: await Promise.all(destinations.map(async filename => sha(await readFile(filename)))) });
      assert.equal((await request('subtitle manager cannot delete without elevation', 'DELETE', route + '/' + fixtureNumber(stream, 'StreamIndex'),
        { token: managerToken })).status, 403);
      const deleted = await request('delete selected index', 'DELETE', route + '/' + fixtureNumber(stream, 'StreamIndex'));
      assert.equal(deleted.status, 204, deleted.body);
      await assert.rejects(readFile(destinations[0]), { code: 'ENOENT' });
      const remaining = await waitFor(1);
      assert.ok((remaining[0] as { Path: string }).Path.endsWith('.sdh.0.srt'));
      assert.equal(sha(await readFile(destinations[1])), sha(secondary));
      observations.push({ name: 'remaining subtitle', flags: flags((remaining[0] as Parameters<typeof flags>[0])), bytes: sha(secondary) });
      assert.equal(sha(await readFile(filename)), sha(video));
    };
    const where = { ItemId: movieId };
    native = current.start({ referenceRoot: reference, outputRoot: output.root, label: 'native', origin: nativeOrigin });
    await native.ready();
    await execute(nativeOrigin, report.native, () => {
      const db = new SqliteDatabase(snapshot, { readOnly: true, requireMigrationHistory: true });
      try { return db.rows('MediaStreamInfos', { where }); }
      finally { db.close(); }
    });
    await stopNative();
    await rm(destinations[1]);
    await writeFile(path.join(reference, 'config/network.xml'), '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><AutoDiscovery>false</AutoDiscovery><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>');
    runtime = await createTestRuntime({ ...await readInstanceConfiguration(reference), database,
      mediaEncoderOptions: { startupFFmpegPath: current.ffmpeg }, onError: error => { (((report as typeof report & { runtimeErrors: unknown }).runtimeErrors ??= []) as Array<unknown>).push(failureProperty(error, 'message')); } });
    const nodeOrigin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    await execute(nodeOrigin, report.node, () => database.rows('MediaStreamInfos', { where }));
    assert.deepEqual(report.node, report.native);

    const addon = path.join(output.root, 'subtitle-extension');
    const addonId = 'subtitle-fixture';
    await mkdir(addon);
    await writeFile(path.join(addon, 'package.json'), JSON.stringify({
      name: addonId, version: '1.0.0', type: 'module', license: 'GPL-3.0-only',
      mediamanager: { id: addonId, name: 'Fixture Subtitles', entry: 'index.js' },
    }));
    await writeFile(path.join(addon, 'index.js'), [
      'export async function activate(context) {',
      '  await context.register("subtitle", { name: "Fixture Subtitles", supportedMediaTypes: ["Movie"],',
      '    async search(request, { signal }) {',
      '      signal.throwIfAborted();',
      '      if (request.TwoLetterISOLanguageName !== "ja" || !request.IsPerfectMatch) throw new Error("Incorrect lookup.");',
      '      return [{ id: "matched_track", Format: "srt", Name: request.Name, ThreeLetterISOLanguageName: "jpn", IsHashMatch: true, Forced: false, HearingImpaired: false }];',
      '    },',
      '    async getSubtitles(id, { signal }) {',
      '      signal.throwIfAborted();',
      '      if (id !== "matched_track") throw new Error("Incorrect subtitle.");',
      '      return { format: "srt", language: "ja", bytes: Buffer.from("' + primary.toString('base64') + '", "base64") };',
      '    },',
      '  });',
      '}',
      '',
    ].join('\n'));
    assert.equal((await runtime.plugins.install(addon)).status, 'active');
    (report as typeof report & { provider: { installed: boolean; } }).provider = { installed: true };
    const providerBase = '/Items/' + idKey(movieId) + '/RemoteSearch/Subtitles/';
    const ownedFetch = (route: string, method = 'GET') => fetch(nodeOrigin + route, { method,
      headers: { Authorization: authorization + ', Token="' + current.accessToken + '"' },
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(30000)]) });
    const [remaining] = (await database.rows('MediaStreamInfos', { where })).filter(row => row.StreamType === 2 && row.IsExternal);
    const remove = `/emby/Videos/${idKey(movieId)}/Subtitles/${remaining.StreamIndex}/Delete?MediaSourceId=`;
    assert.equal((await ownedFetch(remove + md5Guid('other source'), 'POST')).status, 404);
    assert.equal(sha(await readFile(destinations[1])), sha(secondary));
    assert.equal((await ownedFetch(remove + idKey(movieId), 'POST')).status, 204);
    await assert.rejects(readFile(destinations[1]), { code: 'ENOENT' });
    assert.equal((await database.rows('MediaStreamInfos', { where })).some(row => row.StreamType === 2 && row.IsExternal), false);
    assert.equal(sha(await readFile(filename)), sha(video));
    const found = await ownedFetch(providerBase + 'jpn?isPerfectMatch=true');
    (fixtureValue(report, "provider") as { searchStatus: number }).searchStatus = found.status;
    assert.equal(found.status, 200);
    const result = await found.json();
    (fixtureValue(report, "provider") as { search: unknown }).search = result;
    const addonTrack = md5Guid('fixture subtitles') + '_matched_track';
    const [savedMovie] = await database.rows('BaseItems', { where: { Id: movieId }, columns: ['Name'] });
    assert.deepEqual(result, [{ Id: addonTrack, ProviderName: 'Fixture Subtitles', Name: savedMovie.Name,
      Format: 'srt', ThreeLetterISOLanguageName: 'jpn', IsHashMatch: true, Forced: false, HearingImpaired: false }]);
    const preview = await ownedFetch('/Providers/Subtitles/Subtitles/' + addonTrack);
    (fixtureValue(report, "provider") as { preview: number }).preview = preview.status;
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), getMimeType('file.srt'));
    assert.equal(sha(Buffer.from(await preview.arrayBuffer())), sha(primary));
    const download = await ownedFetch(providerBase + addonTrack, 'POST');
    await download.arrayBuffer();
    (fixtureValue(report, "provider") as { download: number }).download = download.status;
    assert.equal(download.status, 204);
    (fixtureValue(report, "provider") as { sidecarSha256: string }).sidecarSha256 = sha(await readFile(path.join(media, 'Title.ja.srt')));
    assert.equal(fixtureValue(report, "provider", "sidecarSha256"), sha(primary));
    await runtime.metadata!.drain();
    const source = idKey(movieId), emby = '/emby' + providerBase;
    const matches = emby + 'jpn?IsPerfectMatch=true&MediaSourceId=' + source;
    assert.deepEqual(await (await ownedFetch(matches + '&IsForced=true')).json(), []);
    assert.deepEqual(await (await ownedFetch(matches + '&IsHearingImpaired=false')).json(), [{
      Id: addonTrack, ProviderName: 'Fixture Subtitles', Name: savedMovie.Name, Format: 'srt',
      ThreeLetterISOLanguageName: 'jpn', Language: 'jpn', IsHashMatch: true, IsForced: false, IsHearingImpaired: false,
    }]);
    assert.equal((await ownedFetch(emby + addonTrack + '?MediaSourceId=' + md5Guid('other source'), 'POST')).status, 404);
    const imported = await ownedFetch(emby + addonTrack + '?MediaSourceId=' + source, 'POST');
    assert.equal(imported.status, 200);
    const saved = path.join(media, 'Title.ja.0.srt');
    assert.equal(sha(await readFile(saved)), sha(primary));
    const external = (await database.rows('MediaStreamInfos', { where })).filter(row => row.StreamType === 2 && row.IsExternal);
    assert.equal(external.length, 2);
    const added = external.find(row => row.Path === saved);
    assert.ok(added);
    assert.deepEqual(await imported.json(), { NewIndex: added.StreamIndex });
    const playback = await ownedFetch('/emby/Items/' + source + '/' + source + '/Subtitles/' + added.StreamIndex + '/Stream.srt');
    assert.equal(playback.status, 200);
    assert.match(await playback.text(), /First line/u);
    const removeNew = '/emby/Items/' + source + '/Subtitles/' + added.StreamIndex + '/Delete?MediaSourceId=' + source;
    assert.equal((await ownedFetch(removeNew, 'POST')).status, 204);
    await assert.rejects(readFile(saved), { code: 'ENOENT' });
    assert.equal(sha(await readFile(path.join(media, 'Title.ja.srt'))), sha(primary));
    await runtime.plugins.setEnabled(addonId, false);
    assert.deepEqual(await (await ownedFetch(providerBase + 'jpn?isPerfectMatch=true')).json(), []);
    (fixtureValue(report, "provider") as { disabled: boolean }).disabled = true;
  } catch (error) { primaryError = output.publicError(error); throw primaryError; }
  finally {
    const failures: Array<Error & { name: {}; code: unknown; }> = [];
    for (const [name, close] of [['native', stopNative], ['node', () => runtime?.close()], ['proxy', () => proxy?.close()],
      ['postgres', () => dropPostgresTestDatabase(database)], ['source', () => current?.finish()]] satisfies [unknown, unknown][]) {
      try { await close(); report.cleanup.push({ name, closed: true }); }
      catch (error) { failures.push(output.publicError(error)); }
    }
    try {
      await writeFile(path.join(output.root, 'observations.json'), filterEvidenceJson(report));
      await output.publishAndClose();
    } catch (error) { failures.push(output.publicError(error)); }
    if (failures.length) throw new AggregateError(primaryError ? [primaryError, ...failures] : failures, 'Subtitle fixture cleanup failed.');
  }
}, { signal: t.signal })));
