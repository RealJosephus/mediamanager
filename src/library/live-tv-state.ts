import { nativeTextBytes } from '../database/native-text.js';
import { decodeNativeJsonArray, NativeItemJsonError, writeNativeDate } from './native-item-data.js';
import { dateTicks, MIN_DATE } from './records.js';
import { md5Guid, lowerInvariant } from '../core/identity.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import type { LiveTvStateKind } from '../database/live-tv-recording-retention.js';
import type { NativeJsonField } from './native-item-data.js';
import type { NativeDateJsonState } from './native-item-entity-contracts.js';

export const liveTvStateKey = 'liveTvNativeState';
export const liveTvStateVersion = 1;
const statuses = ['New', 'InProgress', 'Completed', 'Cancelled', 'ConflictedOk', 'ConflictedNotOk', 'Error'] as const;
const keepUntil = ['UntilDeleted', 'UntilSpaceNeeded', 'UntilWatched', 'UntilDate'] as const;
export type LiveTvTimerStatus = typeof statuses[number] | number;
export type LiveTvKeepUntil = typeof keepUntil[number] | number;
export type LiveTvWeekday = 'Sunday' | 'Monday' | 'Tuesday' | 'Wednesday' | 'Thursday' | 'Friday' | 'Saturday' | number;
type TextArray = (string | null)[] | null;
type TextDictionary = Record<string, string | null> | null;

export interface LiveTvTimerCommon {
  Id: string | null;
  ChannelId: string | null;
  ProgramId: string | null;
  Name: string | null;
  Overview: string | null;
  StartDate: string;
  EndDate: string;
  Priority: number;
  PrePaddingSeconds: number;
  PostPaddingSeconds: number;
  IsPrePaddingRequired: boolean;
  IsPostPaddingRequired: boolean;
  KeepUntil: LiveTvKeepUntil;
}

export interface LiveTvTimer extends LiveTvTimerCommon {
  ProviderIds: TextDictionary;
  SeriesProviderIds: TextDictionary;
  Tags: TextArray;
  Genres: TextArray;
  SeriesTimerId: string | null;
  ShowId: string | null;
  SeriesId: string | null;
  EpisodeTitle: string | null;
  HomePageUrl: string | null;
  OfficialRating: string | null;
  RecordingPath: string | null;
  Status: LiveTvTimerStatus;
  IsManual: boolean;
  IsMovie: boolean;
  IsSeries: boolean;
  IsProgramSeries: boolean;
  IsRepeat: boolean;
  RetryCount: number;
  SeasonNumber: number | null;
  EpisodeNumber: number | null;
  ProductionYear: number | null;
  OriginalAirDate: string | null;
  CommunityRating: number | null;
}

export interface LiveTvSeriesTimer extends LiveTvTimerCommon {
  ServiceName: string | null;
  SeriesId: string | null;
  RecordAnyTime: boolean;
  RecordAnyChannel: boolean;
  SkipEpisodesInLibrary: boolean;
  RecordNewOnly: boolean;
  KeepUpTo: number;
  Days: LiveTvWeekday[] | null;
  Status: 'New';
  SeriesTimerId: null;
}

type StateEntry = LiveTvTimer | LiveTvSeriesTimer;
export type StateText = string | Uint8Array;
type DocumentIssue = 'null-document' | 'invalid-json' | null;
type DecodedDocument<Entry> = { entries: (Entry | null)[]; issue: DocumentIssue };

const dateStates = new WeakMap<StateEntry, Record<string, NativeDateJsonState | undefined>>();
const property = (name: string, kind: string, nullable = false, enumValues?: NativeJsonField['enumValues']): NativeJsonField =>
  ({ name, kind, nullable, enumValues });
const properties = (names: string, kind: string, nullable = false) => names.split(' ').map(name => property(name, kind, nullable));
const common = [
  ...properties('Id ChannelId ProgramId Name Overview', 'string'),
  ...properties('StartDate EndDate', 'date'),
  ...properties('Priority PrePaddingSeconds PostPaddingSeconds', 'int'),
  ...properties('IsPrePaddingRequired IsPostPaddingRequired', 'bool'),
  property('KeepUntil', 'enum', false, keepUntil),
];
const contracts = {
  timers: [...common, ...properties('ProviderIds SeriesProviderIds', 'string-map', true),
    ...properties('Tags Genres', 'string[]'), ...properties('SeriesTimerId ShowId SeriesId EpisodeTitle HomePageUrl OfficialRating RecordingPath', 'string'),
    property('Status', 'enum', false, statuses), ...properties('IsManual IsMovie IsSeries IsProgramSeries IsRepeat', 'bool'),
    property('RetryCount', 'int'), ...properties('SeasonNumber EpisodeNumber ProductionYear', 'int', true),
    property('OriginalAirDate', 'date', true), property('CommunityRating', 'single', true)],
  seriesTimers: [...common, ...properties('ServiceName SeriesId', 'string'),
    ...properties('RecordAnyTime RecordAnyChannel SkipEpisodesInLibrary RecordNewOnly', 'bool'),
    property('KeepUpTo', 'int'), property('Days', 'DayOfWeek[]')],
};

function defaults(kind: LiveTvStateKind): StateEntry {
  const commonDefaults: LiveTvTimerCommon = {
    Id: null, ChannelId: null, ProgramId: null, Name: null, Overview: null,
    StartDate: MIN_DATE, EndDate: MIN_DATE, Priority: 0, PrePaddingSeconds: 0, PostPaddingSeconds: 0,
    IsPrePaddingRequired: false, IsPostPaddingRequired: false, KeepUntil: 'UntilDeleted',
  };
  if (kind === 'seriesTimers') return { ...commonDefaults, ServiceName: null, SeriesId: null,
    RecordAnyTime: false, RecordAnyChannel: false, SkipEpisodesInLibrary: true, RecordNewOnly: false,
    KeepUpTo: 0, Days: [], Status: 'New', SeriesTimerId: null };
  return { ...commonDefaults, ProviderIds: {}, SeriesProviderIds: {}, Tags: [], Genres: [],
    SeriesTimerId: null, ShowId: null, SeriesId: null, EpisodeTitle: null, HomePageUrl: null, OfficialRating: null,
    RecordingPath: null, Status: 'New', IsManual: false, IsMovie: false, IsSeries: false, IsProgramSeries: false,
    IsRepeat: false, RetryCount: 0, SeasonNumber: null, EpisodeNumber: null, ProductionYear: null,
    OriginalAirDate: null, CommunityRating: null };
}

/** Import only. The raw file remains untouched for native state exchange. */
export function decodeLiveTvDocument(kind: 'timers', text: StateText): DecodedDocument<LiveTvTimer>;
export function decodeLiveTvDocument(kind: 'seriesTimers', text: StateText): DecodedDocument<LiveTvSeriesTimer>;
export function decodeLiveTvDocument(kind: LiveTvStateKind, text: StateText): DecodedDocument<StateEntry>;
export function decodeLiveTvDocument(kind: LiveTvStateKind, text: StateText): DecodedDocument<StateEntry> {
  if (!Object.hasOwn(contracts, kind)) throw new TypeError('Unknown Live TV state document.');
  try {
    const entries = decodeNativeJsonArray(text, contracts[kind], () => defaults(kind), {
      onDateState: (entry, field, state) => {
        const fields = dateStates.get(entry) ?? {};
        fields[field] = state;
        dateStates.set(entry, fields);
      },
    });
    return { entries: entries ?? [], issue: entries === null ? 'null-document' : null };
  } catch (error) {
    if (!(error instanceof NativeItemJsonError)) throw error;
    return { entries: [], issue: 'invalid-json' };
  }
}

const bytes = (value: string | null) => value == null ? null : Buffer.from(nativeTextBytes(value)).toString('hex');
export const recordingRetentionKey = (id: unknown) => typeof id === 'string' ? `${id.length}:${bytes(ordinalIgnoreCaseKey(id))}` : null;
export const timerId = (value: string | null | undefined) => md5Guid(lowerInvariant('Emby' + (value ?? '') + '4'));
const itemId = (value: string | null, type: 'LiveTvChannel' | 'LiveTvProgram') =>
  md5Guid(`MediaBrowser.Controller.LiveTv.${type}` + lowerInvariant('Emby' + (value ?? '') + '4'));

export function timerDates(entry: StateEntry) {
  const states = dateStates.get(entry);
  return { StartDate: writeNativeDate(entry.StartDate, states?.StartDate), EndDate: writeNativeDate(entry.EndDate, states?.EndDate) };
}

function dto(entry: StateEntry) {
  const shared = { ...timerDates(entry),
    Priority: entry.Priority, PrePaddingSeconds: entry.PrePaddingSeconds, PostPaddingSeconds: entry.PostPaddingSeconds,
    IsPrePaddingRequired: entry.IsPrePaddingRequired, IsPostPaddingRequired: entry.IsPostPaddingRequired, KeepUntil: entry.KeepUntil };
  return 'Days' in entry ? { ...shared, RecordAnyTime: entry.RecordAnyTime, SkipEpisodesInLibrary: entry.SkipEpisodesInLibrary,
    RecordAnyChannel: entry.RecordAnyChannel, KeepUpTo: entry.KeepUpTo, RecordNewOnly: entry.RecordNewOnly, Days: entry.Days }
    : { ...shared, Status: entry.Status };
}

export function indexLiveTvDocument(kind: LiveTvStateKind, text: StateText) {
  const decoded = decodeLiveTvDocument(kind, text);
  return { issue: decoded.issue, rows: decoded.entries.map(entry => entry == null ? null : {
    internalId: timerId(entry.Id), channelInternalId: itemId(entry.ChannelId, 'LiveTvChannel'),
    programInternalId: itemId(entry.ProgramId, 'LiveTvProgram'), seriesTimerInternalId: timerId(entry.SeriesTimerId),
    id: bytes(entry.Id), name: bytes(entry.Name), programId: bytes(entry.ProgramId), seriesId: bytes(entry.SeriesId),
    channelId: bytes(entry.ChannelId), overview: bytes(entry.Overview),
    seriesTimerId: bytes(entry.SeriesTimerId), startDate: entry.StartDate, endDate: entry.EndDate, status: String(entry.Status),
    ...('Days' in entry ? { retentionKey: recordingRetentionKey(entry.Id) }
      : entry.Status === 'Completed' && entry.Id != null && clrTrim(entry.Id) && entry.RecordingPath != null && clrTrim(entry.RecordingPath)
        ? { retentionKey: recordingRetentionKey(entry.SeriesTimerId), recordingPath: bytes(entry.RecordingPath),
          recordingEndTicks: dateTicks(entry.EndDate).toString() } : {}),
    dto: dto(entry),
  }) };
}
