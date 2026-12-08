import test from 'node:test';
import assert from 'node:assert/strict';
import { planSeriesEpisodes } from '../../src/library/live-tv-series-schedule.js';
import { buildPostgresSeriesEpisodePageQuery } from '../../src/library/postgres-series-episodes-query.js';
import { visitPostgresPeople } from '../../src/library/postgres-people-query.js';
import { playlistStoredLinksPlan } from '../../src/library/postgres-playlist-membership.js';
import { sortName } from '../../src/library/dto.js';
import { normalizeSortNameFilter } from '../../src/library/sort-name-filter.js';
import { readProjectedSegmentFlags } from '../../src/library/media-segment-service.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';

test('§5.5: planSeriesEpisodes wraps UTC midnight in closeTime and suppresses TimerCreated for ShowId-deduped timers', async () => {
  const plan = await planSeriesEpisodes({
    Id: 'series-1',
    StartDate: '2026-06-01T23:55:00.0000000Z',
    RecordAnyTime: false,
    RecordAnyChannel: true,
    SkipEpisodesInLibrary: true,
    Days: [],
  }, [], visit => {
    visit({
      program: {
        ProgramId: 'p-sd',
        ChannelId: 'c1',
        StartDate: '2026-06-02T00:02:00.0000000Z',
        EndDate: '2026-06-02T01:02:00.0000000Z',
        ShowId: 'EP00010001',
        SeriesId: 's1',
      },
      channelHd: false,
      inLibrary: false,
    });
    visit({
      program: {
        ProgramId: 'p-hd',
        ChannelId: 'c2',
        StartDate: '2026-06-02T00:03:00.0000000Z',
        EndDate: '2026-06-02T01:03:00.0000000Z',
        ShowId: 'EP00010001',
        SeriesId: 's1',
      },
      channelHd: true,
      inLibrary: false,
    });
  }, { isActive: () => false, now: Date.parse('2026-06-01T00:00:00Z') });

  assert.equal(plan.append.length, 2);
  const hd = plan.append.find(t => t.ProgramId === 'p-hd');
  const sd = plan.append.find(t => t.ProgramId === 'p-sd');
  assert.equal(hd?.Status, 'New', '00:03 must match 23:55 across UTC midnight');
  assert.equal(sd?.Status, 'Cancelled', 'SD duplicate ShowId must be cancelled in favor of HD');
  assert.equal(plan.events.length, 1, 'TimerCreated must only fire for non-cancelled timers after ShowId dedupe');
  assert.equal(plan.events[0].data.Id, hd?.Id);
});

test('§5.5: SQL query fixes cover seriesScope with includeSpecials=false, People isFavorite=false, playlist excludeChildIds GUID normalization, and disabled segment providers', async () => {
  const db = { dialect: 'postgres' as const, schemaName: 'media' };

  const noSpecials = buildPostgresSeriesEpisodePageQuery(db, {
    seriesId: '11111111-1111-1111-1111-111111111111',
    includeSpecials: false,
    userId: null,
  } as never);
  assert.match(noSpecials.text, /episode_ranked AS \([\s\S]*AND [\s\S]*episode_item\."SeriesId"/u,
    'episode_ranked must scope to the requested series even when includeSpecials=false');

  const peopleQueries: string[] = [];
  const fakePeopleDb = {
    dialect: 'postgres' as const,
    schemaName: 'media',
    controlSchema: 'media__mm',
    client: {
      query: async (input: string | { text: string }) => {
        const text = typeof input === 'string' ? input : input.text;
        peopleQueries.push(text);
        return { rows: [], rowCount: 0 };
      },
    },
    transaction: async <R>(op: (tx: PostgresDatabase) => Promise<R>) => op(fakePeopleDb),
  } as unknown as PostgresDatabase;
  await visitPostgresPeople(fakePeopleDb, {
    isFavorite: false,
    personTypes: [],
    excludePersonTypes: [],
  }, { userId: '22222222-2222-2222-2222-222222222222' }, () => undefined);
  assert.ok(peopleQueries.some(q => q.includes('NOT EXISTS (SELECT 1 FROM "media"."UserData"')),
    'isFavorite=false must include people without UserData rows');

  const playlistPlan = playlistStoredLinksPlan(db, '33333333-3333-3333-3333-333333333333', {
    excludeChildIds: ['AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'],
  });
  assert.deepEqual(playlistPlan.values[1], ['aaaaaaaabbbbccccddddeeeeeeeeeeee']);

  peopleQueries.length = 0;
  await readProjectedSegmentFlags(fakePeopleDb, ['11111111-1111-1111-1111-111111111111'], {
    disabledProviderIds: ['44444444-4444-4444-4444-444444444444'],
    skipperDisabled: true,
  });
  assert.match(peopleQueries[0] ?? '', /NOT \([\s\S]*"SegmentProviderId"[\s\S]*= ANY\(\$3::text\[\]\)\)/u);
  assert.doesNotMatch(peopleQueries[0] ?? '', /intro_skipper_segments/u);
});

test('§5.5: sortName handles case-insensitive SortRemoveWords and empty SortReplaceCharacters', () => {
  assert.equal(
    sortName({ Name: 'The Matrix' }, { configuration: { SortRemoveWords: ['THE', ''] } }),
    'matrix',
  );
  assert.equal(
    normalizeSortNameFilter('Alpha.Beta', { SortRemoveCharacters: [''], SortReplaceCharacters: ['', '.'] }),
    'Alpha Beta',
  );
});
