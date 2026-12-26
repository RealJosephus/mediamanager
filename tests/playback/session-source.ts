import assert from 'node:assert/strict';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { nativeGuid } from '../../src/users/native.js';
import { requireFixture } from '../helpers/required-fixture.ts';

const primary = nativeGuid('8f010001-3a4b-4c5d-8e15-3208e002165d');
const alternate = nativeGuid('8f010002-3a4b-4c5d-8e15-3208e002165d');
const compact = (value: string) => value.replaceAll('-', '').toLowerCase();

export function editionSeed(library: typeof import('../library/fixtures/reference-media.json'),
  streams: typeof import('../library/fixtures/reference-streams.json'), directory: string) {
  const source = requireFixture(library.tables.BaseItems.find(row => row.Id.startsWith('22222222-')), 'reference movie');
  const columns: Record<string, unknown> = { ...source };
  for (const { name, type } of tableDefinition('BaseItems').columns) {
    const value = columns[name];
    if (type === 'INTEGER' && typeof value === 'string') columns[name] = BigInt(value);
  }
  const api = directory.startsWith('Z:') ? path.win32 : path;
  const items = [primary, alternate].map((Id, index) => {
    const Name = index ? 'Extended cut' : 'Theatrical cut';
    return { ...columns, Id, Name, SortName: Name, CleanName: Name.toLowerCase(), Path: api.join(directory, Name + '.mkv'),
      PrimaryVersionId: index ? primary : null, RunTimeTicks: index ? 88000000000n : 76000000000n };
  });
  const tracks = [primary, alternate].flatMap((ItemId, index) =>
    (index ? [[0, 0], [2, 7], [4, 13]] : [[0, 0], [1, 1], [3, 3]]).map(([row, StreamIndex]) => ({
      ...requireFixture(streams.rows.find(entry => entry.StreamIndex === row), 'edition track'), ItemId, StreamIndex,
    })));
  return { items, tracks, link: { ParentId: primary, ChildId: alternate, ChildType: 3, SortOrder: 0 } };
}

export async function sessionEditions(origin: string, accessToken: string) {
  const headers = { Authorization: `MediaBrowser Client="PlaybackExpansion", Device="Isolated", DeviceId="playback-http", Version="1", Token="${accessToken}"`,
    'Content-Type': 'application/json' };
  const results = [];
  for (const source of [compact(primary), compact(alternate).toUpperCase(), 'f'.repeat(32)]) {
    const playing = { ItemId: compact(primary), MediaSourceId: source, PlaylistItemId: 'entry-' + source, PlayMethod: 'DirectPlay',
      CanSeek: true, PositionTicks: 0, IsPaused: true, AudioStreamIndex: source === compact(primary) ? 1 : 7, SubtitleStreamIndex: -1 };
    const post = async (suffix: string) => {
      const response = await fetch(origin + '/Sessions/Playing' + suffix, { headers, method: 'POST', body: JSON.stringify(playing) });
      assert.equal(response.status, 204, source + ' ' + suffix + ' ' + await response.text());
    };
    await post('');
    try {
      await post('/Progress');
      const response = await fetch(origin + '/Sessions', { headers });
      assert.equal(response.status, 200);
      const rows: Array<{ PlaylistItemId?: string; PlayState: { MediaSourceId: string; AudioStreamIndex: number };
        NowPlayingItem: { Id: string; Name: string; RunTimeTicks: number; MediaStreams?: { Index: number; Type: string; Codec: string }[] } }> = await response.json();
      const session = requireFixture(rows.find(row => row.PlaylistItemId === playing.PlaylistItemId), 'playing edition');
      const item = session.NowPlayingItem;
      assert.equal(compact(item.Id), compact(primary));
      assert.equal(compact(session.PlayState.MediaSourceId), compact(source));
      results.push({ name: item.Name, duration: item.RunTimeTicks, audio: session.PlayState.AudioStreamIndex,
        tracks: item.MediaStreams?.map(track => [track.Type, track.Index, track.Codec]) ?? null });
    } finally { await post('/Stopped'); }
  }
  return results;
}
