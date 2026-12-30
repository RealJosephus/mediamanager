import { requireFixture } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { tableDefinition } from '../../src/database/model.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { databaseFilename, portAvailable } from '../helpers/library-exchange-state.ts';
import { prepareNativeMediaSeed } from '../http/native-media-seed.ts';
import { movieId, originalBytes, subtitleBytes, recordPlayback } from './http-scenario.ts';
import { editionSeed, sessionEditions } from './session-source.ts';

interface NegotiationFixture {
  root: string;
  output: string;
  port: number | undefined;
  libraryFixture: typeof import('../library/fixtures/reference-media.json');
  streamsFixture: typeof import('../library/fixtures/reference-streams.json');
}

export async function selectionHistory(origin: string, accessToken: string, userId: string, configuration: object) {
  const headers = { Authorization: `MediaBrowser Client="PlaybackExpansion", Device="Isolated", DeviceId="playback-http", Version="1", Token="${accessToken}"`,
    'Content-Type': 'application/json' };
  const post = async (route: string, body: object) => {
    const response = await fetch(origin + route, { headers, method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 204, route + ' ' + await response.text());
  };
  const defaults = async () => {
    const response = await fetch(origin + '/Items/' + movieId + '/PlaybackInfo', { headers });
    assert.equal(response.status, 200);
    const { PlaySessionId, MediaSources } = await response.json();
    assert.match(PlaySessionId, /^[a-f0-9]{32}$/u);
    const [source] = MediaSources;
    assert.equal(source.Id, movieId);
    return { PlaySessionId, audio: source.DefaultAudioStreamIndex, subtitle: source.DefaultSubtitleStreamIndex };
  };
  const history = [];
  const negotiate = async (choice: object, query = '') => {
    const response = await fetch(origin + '/Items/' + movieId + '/PlaybackInfo' + query, {
      method: 'POST', headers, body: JSON.stringify({ DeviceProfile: {
        MaxStreamingBitrate: 50000000,
        DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', VideoCodec: 'hevc', AudioCodec: 'aac,eac3' }],
        SubtitleProfiles: [{ Format: 'subrip', Method: 'Embed' }, { Format: 'srt', Method: 'External' }],
      }, ...choice }),
    });
    assert.equal(response.status, 200);
    const { MediaSources } = await response.json();
    assert.equal(MediaSources.length, 1);
    const [source] = MediaSources;
    assert.equal(source.Id, movieId);
    return [source.DefaultAudioStreamIndex, source.DefaultSubtitleStreamIndex];
  };
  for (const [audio, subtitles] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    await post('/Users/' + userId + '/Configuration', { ...configuration, RememberAudioSelections: audio,
      RememberSubtitleSelections: subtitles, PlayDefaultAudioTrack: true, SubtitleMode: 'Always', SubtitleLanguagePreference: 'eng' });
    const { PlaySessionId } = await defaults();
    const report = { ItemId: movieId, MediaSourceId: movieId, PlaySessionId, PlayMethod: 'DirectPlay',
      AudioStreamIndex: 2, SubtitleStreamIndex: -1, PositionTicks: 0, IsPaused: true, CanSeek: true };
    for (const suffix of ['', '/Progress', '/Stopped']) await post('/Sessions/Playing' + suffix, report);
    const reopened = await defaults();
    const requested = { AudioStreamIndex: reopened.audio === 2 ? 1 : 2, SubtitleStreamIndex: reopened.subtitle === -1 ? 3 : -1 };
    const automatic = await negotiate({});
    const unpinned = await negotiate(requested);
    const queryOnly = await negotiate({}, '?AudioStreamIndex=' + requested.AudioStreamIndex + '&SubtitleStreamIndex=' + requested.SubtitleStreamIndex);
    const pinned = await negotiate({ ...requested, MediaSourceId: movieId });
    assert.deepEqual(unpinned, automatic);
    assert.deepEqual(queryOnly, automatic);
    assert.equal(pinned[0], requested.AudioStreamIndex);
    assert.notDeepEqual(pinned, automatic);
    history.push({ remember: [audio, subtitles], selected: [reopened.audio, reopened.subtitle], automatic, unpinned, queryOnly, pinned });
  }
  return history;
}

export async function recordCurrentNegotiation({ root, output, port, libraryFixture, streamsFixture }: NegotiationFixture) {
  const current = await currentNativeReference(), clone = path.join(root, 'current-reference');
  await cp(current.sourceRoot, clone, { recursive: true, errorOnExist: true, force: false });
  await current.prepareClone(clone, port!);
  const media = path.join(root, 'native-media');
  await prepareNativeMediaSeed(clone, media);
  const fixture = requireFixture(libraryFixture.tables.BaseItems.find(row => row.Id.startsWith('22222222-')), 'reference movie');
  const moviePath = path.join(media, 'retained', path.win32.basename(requireFixture(fixture.Path, 'reference movie path')));
  const subtitleRoot = path.join(media, 'sidecars');
  await mkdir(subtitleRoot);
  await writeFile(moviePath, originalBytes);
  await writeFile(path.join(subtitleRoot, 'fixture.srt'), subtitleBytes);
  const editions = editionSeed(libraryFixture, streamsFixture, path.dirname(moviePath));
  for (const row of editions.items) await writeFile(row.Path, originalBytes, { flag: 'wx' });
  const db = new SqliteDatabase(databaseFilename(clone), { requireMigrationHistory: true });
  try {
    db.transaction(() => {
      const { Id, ...recordedColumns } = fixture;
      const columns: Record<string, unknown> = recordedColumns;
      for (const column of tableDefinition('BaseItems').columns) {
        const value = columns[column.name];
        if (column.type === 'INTEGER' && typeof value === 'string') columns[column.name] = BigInt(value);
      }
      db.update('BaseItems', { Id }, { ...columns, Path: moviePath, TotalBitrate: null });
      for (const row of editions.items) db.insert('BaseItems', row);
      for (const row of editions.tracks) db.insert('MediaStreamInfos', row);
      db.insert('LinkedChildren', editions.link);
      for (const row of db.rows('MediaStreamInfos', { where: { ItemId: Id } })) {
        db.delete('MediaStreamInfos', { ItemId: Id, StreamIndex: row.StreamIndex });
      }
      for (const row of streamsFixture.rows) db.insert('MediaStreamInfos', row.StreamIndex === 5
        ? { ...row, Path: path.join(subtitleRoot, 'fixture.srt'), Codec: 'subrip' } : row);
    });
  } finally { db.close(); }
  const origin = 'http://127.0.0.1:' + port;
  const server = current.start({ referenceRoot: clone, outputRoot: output, label: 'current-playback', origin });
  const post = (route: string, body?: unknown) => fetch(origin + route, { method: 'POST', headers: {
    Authorization: 'MediaBrowser Token="' + current.accessToken + '"', ...((body && { 'Content-Type': 'application/json' }) as object),
  }, body: ((body && JSON.stringify(body) as NonNullable<Parameters<typeof fetch>[1]>["body"]) as NonNullable<Parameters<typeof fetch>[1]>["body"]) });
  try {
    await server.ready();
    for (const [field, value] of [['Policy', libraryFixture.user.Policy], ['Configuration', streamsFixture.user]] satisfies [unknown, unknown][]) {
      const response = await post('/Users/' + current.userId + '/' + field, value);
      assert.equal(response.status, 204, field + ' ' + await response.text());
    }
    const result = await recordPlayback(origin, { accessToken: current.accessToken, negotiationOnly: true });
    const history = await selectionHistory(origin, current.accessToken, current.userId, streamsFixture.user);
    const sessions = await sessionEditions(origin, current.accessToken);
    return { ...result, subtitleRoot, moviePath, preparation: current.preparation, history, sessions };
  } finally {
    const stopped = await server.stop(async () => (await post('/System/Shutdown')).status, () => portAvailable(port));
    assert.ok(stopped.cleanShutdown && stopped.pidGone && stopped.portAvailable, JSON.stringify(stopped));
    await current.finish();
  }
}
