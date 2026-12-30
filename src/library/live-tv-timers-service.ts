import { buildPostgresItemPageQuery, visitPostgresRowPlanPages } from '../database/postgres-item-query.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { reconcileLiveTvStateFiles, type LiveTvProjectionFileSystem } from '../database/live-tv-state-import.js';
import { readRecordingKeepUpTo, recordingRetentionPlan, refreshRecordingRetention } from '../database/live-tv-recording-retention.js';
import { stageLiveTvStateFile, publishLiveTvStateFile, removeUnpublishedLiveTvStateFiles, liveTvStateFileFailure } from '../database/live-tv-state-files.js';
import { readNativeImageRows } from '../database/native-relation-order.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { cloneNativeValue, stringifyNativeJson } from '../core/json.js';
import { tokenizeJson } from '../core/json-tokens.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeGuid } from '../users/native.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { loadPostgresRowsByIds } from './postgres-library-query.js';
import { queryPostgresLiveTvTimerPage } from './postgres-live-tv-timers-query.js';
import { imageTagAndBlurHash } from './dto-inherited-images.js';
import { decodeLiveTvDocument, indexLiveTvDocument, liveTvStateKey, liveTvStateVersion, recordingRetentionKey, timerId } from './live-tv-state.js';
import { guideProgramId } from './live-tv-guide-program.js';
import { planSeriesEpisodes, recordingPadding as padding, selectTimerFields as select, seriesTimerSettings } from './live-tv-series-schedule.js';
import { writeNativeDate } from './native-item-data.js';
import { EMPTY_ID, MIN_DATE, dateText, dateTicks, dtoId, idKey, libraryError, mapRecord } from './records.js';
import { clrTrim } from '../metadata/whitespace.js';
import { jsonDateTimeUtcTicks } from '../http/json-date-time.js';
import { formatUtcTicks } from '../syncplay/time.js';
import type { JsonToken } from '../core/json-tokens.js';
import type { LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { DomainStore } from '../database/domain-store.js';
import type { LiveTvStateKind } from '../database/live-tv-recording-retention.js';
import type { LiveTvStateFileReplacement } from '../database/live-tv-state-files.js';
import type { NativeImageRow } from '../database/native-relation-order.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemCountRow, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { LiveTvTimerBody } from '../http/live-tv-timer-binding.js';
import type { UserService } from '../users/user-service.js';
import type { RecordingEpisode, RecordingProgram, RecordingSeries, RecordingTimerEdit, TimerEvent } from './live-tv-series-schedule.js';
import type { LiveTvIndexRow, LiveTvTimerQuery } from './postgres-live-tv-timers-query.js';
import type { LiveTvSeriesTimer, LiveTvTimer, LiveTvWeekday } from './live-tv-state.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Text = string | null | undefined;
type Work<Result> = Result | PromiseLike<Result>;
type StateSnapshot = Record<string, unknown>;
type TimerStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'serializeWrites' | 'runBackgroundSession'>;
type SourceEdits = { remove?: ReadonlySet<number>; changes?: ReadonlyMap<number, object>; append?: readonly object[] };
type TimerMutation = { document: StateSnapshot; files: Map<LiveTvStateKind, Buffer>; events: TimerEvent[] };
type CaptureEvent = { type: 'RecordingStarted' | 'RecordingEnded'; data: { TimerId: string } };
type LiveEvent = TimerEvent | CaptureEvent;
type TimerMutationPlan = (document: unknown, database: PostgresDatabase) => Work<TimerMutation | null>;
type TimerCondition = { id: string; check(current: TimerDto): void };
type SeriesPlanOptions = Pick<Parameters<typeof planSeriesEpisodes>[3], 'adopt' | 'updateSettings' | 'deleteInvalid'>;
type TimerDto = Record<string, unknown> & {
  Id: string; ExternalId: string | null; Type: 'Timer' | 'SeriesTimer'; ExternalSeriesTimerId?: string | null;
  ExternalProgramId?: string | null; ProgramInfo?: Record<string, unknown>;
};
type TimerPage = { Items: TimerDto[]; TotalRecordCount: number; StartIndex: number };
export type TimerIdentity = { Id: Text; RecordingPath?: Text };
type RetainedRecording = { Id: string | null; RecordingPath: string | null };
type RecordingRetention = { keepPrevious: number; visitTimers(visit: (timers: RetainedRecording[]) => unknown): Work<unknown> };
type RetentionRow = ItemCountRow & RetainedRecording;
type PictureRequest = { row: Pick<LiveTvIndexRow, 'name' | 'seriesId'>; index: number };
type PictureSlot = 'thumb' | 'seriesPrimary' | 'programPrimary';
type PictureQuery = PostgresItemQuery & { index: number; slot: PictureSlot };
type PictureFields = Record<string, unknown> & { ParentBackdropImageTags?: string[] };
type ProgramDefaults = {
  item: { Name?: Text; ExternalId?: Text; IsRepeat?: boolean; StartDate?: Text; EndDate?: Text; Overview?: Text };
  channel: { Id: string };
  dto: { Id: string; ChannelId?: Text; ChannelName?: Text } | null;
};
export type RecordingTimer = LiveTvTimer & { Id: string };
export interface RecordingTimerDvr { syncTimers(timers: readonly RecordingTimer[]): void; isActive(id: Text): boolean }
interface TimersOptions {
  store: TimerStore;
  serverId?: string;
  loadProgramDtos(database: PostgresDatabase, ids: string[], signal?: AbortSignal): Work<ReadonlyMap<string, Record<string, unknown>>>;
  liveTv?: Pick<LiveTvConfigurationStore, 'getConfiguration'>;
  loadProgram?(id: string, signal?: AbortSignal): Work<ProgramDefaults | null>;
  resolveRecordingTimer?(dto: LiveTvTimerBody, options?: { series?: boolean }): Work<RecordingProgram>;
  loadRecordingPrograms?(ids: readonly string[], signal?: AbortSignal): Work<ReadonlyMap<string, RecordingProgram>>;
  visitRecordingSeriesPrograms?(series: RecordingSeries, now: number, options: { signal?: AbortSignal }, visit: (episode: RecordingEpisode) => void): Work<unknown>;
  users?: Pick<UserService, 'getLiveTvUserIds'>;
  sessions?: { sendMessageToUserSessions(users: readonly string[], type: LiveEvent['type'], data: LiveEvent['data'],
    options?: { embyOnly: boolean }): unknown };
  dataPath?: string;
  stateFileSystem?: LiveTvProjectionFileSystem;
  onError?(error: unknown): unknown;
}

function stateText(value: unknown) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new TypeError('Expected indexed native Live TV text.');
  return decodeNativeTextBytes(Buffer.from(value, 'hex'));
}
const text = stateText;
const present = (value: Text): value is string => value != null && value !== '';
const days: readonly LiveTvWeekday[] = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const filenames: Record<LiveTvStateKind, string> = { timers: 'timers.json', seriesTimers: 'seriestimers.json' };
const nonblank = (value: unknown): value is string => typeof value === 'string' && clrTrim(value) !== '';
const timerDate = (value: LiveTvTimerBody['StartDate']) => {
  if (typeof value === 'string') return writeNativeDate(value);
  const canonical = formatUtcTicks(value!.ticks);
  return writeNativeDate(canonical, { value: canonical, kind: value!.kind,
    offsetMinutes: value!.kind === 'Local' ? Number((value!.ticks - jsonDateTimeUtcTicks(value!)) / 600000000n) : null });
};

const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const stateKinds = ['timers', 'seriesTimers'] as const;
const stateRecord = (value: unknown): StateSnapshot => Object(value);

function stateFailure(message: string, cause?: unknown) {
  const error = libraryError(500, message);
  if (arguments.length > 1) error.cause = cause;
  return error;
}

function sourceBytes(document: unknown, kind: LiveTvStateKind, { allowMissing = false }: { allowMissing?: boolean } = {}) {
  const source = stateRecord(stateRecord(document)[kind]);
  const hex = source.sourceHex, expectedHash = source.sourceSha256;
  if (allowMissing && hex === null && expectedHash === null) return Buffer.from('[]');
  if (typeof hex !== 'string' || !/^([a-f0-9]{2})*$/u.test(hex)
    || typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedHash)) {
    throw stateFailure(`The authoritative Live TV ${kind} source is unavailable.`);
  }
  const bytes = Buffer.from(hex, 'hex');
  if (sha256(bytes) !== expectedHash) throw stateFailure(`The authoritative Live TV ${kind} source hash is invalid.`);
  return bytes;
}

// Preserve the raw tokens for fields and entries that a mutation does not own.
function rewriteDocument(sourceBytesValue: Buffer, { remove = new Set(), changes = new Map(), append = [] }: SourceEdits = {}) {
  const source = sourceBytesValue.toString('latin1'), root = tokenizeJson(source);
  if (!root.items) throw stateFailure('The authoritative Live TV state is not an array.');
  const encode = (value: unknown) => Buffer.from(stringifyNativeJson([value])!.slice(1, -1)).toString('latin1');
  const rewriteTimer = (node: JsonToken, edited: object) => {
    const update = stateRecord(edited);
    if (!node.properties) throw stateFailure('The authoritative Live TV timer is not an object.');
    const properties = [], seen = new Set();
    for (const [name, value, span] of node.properties) {
      seen.add(name);
      if (!Object.hasOwn(update, name)) properties.push(source.slice(span.start, value.end));
      else if (update[name] != null) properties.push(source.slice(span.start, value.start) + encode(update[name]));
    }
    for (const [name, value] of Object.entries(update)) {
      if (!seen.has(name) && value != null) properties.push(JSON.stringify(name) + ':' + encode(value));
    }
    return '{' + properties.join(',') + '}';
  };
  const entries = [];
  for (const [index, node] of root.items.entries()) {
    if (remove.has(index)) continue;
    entries.push(changes.has(index) ? rewriteTimer(node, changes.get(index)!) : source.slice(node.start, node.end));
  }
  entries.push(...append.map(encode));
  return Buffer.from('[' + entries.join(',') + ']', 'latin1');
}

function updatedDocument(previous: unknown, kind: LiveTvStateKind, bytes: Buffer) {
  const indexed = indexLiveTvDocument(kind, bytes);
  if (indexed.issue) throw stateFailure(`The updated Live TV ${kind} source is invalid.`);
  return { ...stateRecord(previous), ...indexed, sourceHex: bytes.toString('hex'), sourceSha256: sha256(bytes) };
}

function timerMutation(document: unknown, edits: SourceEdits, events: TimerEvent[] = []): TimerMutation {
  const bytes = rewriteDocument(sourceBytes(document, 'timers', { allowMissing: true }), edits);
  const previous = stateRecord(document);
  return { document: { ...previous, timers: updatedDocument(previous.timers, 'timers', bytes) },
    files: new Map([['timers', bytes]]), events };
}

function recordingEntries(document: unknown, kind: 'timers'): (LiveTvTimer | null)[];
function recordingEntries(document: unknown, kind: 'seriesTimers'): (LiveTvSeriesTimer | null)[];
function recordingEntries(document: unknown, kind: LiveTvStateKind) {
  const { entries, issue } = decodeLiveTvDocument(kind, sourceBytes(document, kind, { allowMissing: true }));
  if (issue) throw stateFailure('The authoritative Live TV timer entries are invalid.');
  return entries;
}

function recordingTimers(document: unknown): RecordingTimer[] {
  return recordingEntries(document, 'timers').filter((timer): timer is RecordingTimer => nonblank(timer?.Id));
}

function sameSources(actual: unknown, expected: unknown) {
  return stateKinds.every(kind => {
    const current = stateRecord(stateRecord(actual)[kind]), previous = stateRecord(stateRecord(expected)[kind]);
    return current.sourceHex === previous.sourceHex && current.sourceSha256 === previous.sourceSha256;
  });
}

function indexedRows(document: unknown, kind: LiveTvStateKind): readonly unknown[] | undefined {
  const rows = stateRecord(stateRecord(document)[kind]).rows;
  return Array.isArray(rows) ? rows : undefined;
}

function timerRows(document: unknown) {
  const rows = indexedRows(document, 'timers');
  if (!rows) throw stateFailure('The authoritative Live TV timer index is invalid.');
  return rows;
}

function findTimerRow(document: unknown, id: Text) {
  const rows = timerRows(document);
  const normalized = String(id).toLowerCase();
  const index = rows.findIndex(value => {
    const row = stateRecord(value);
    return value && row.status !== 'Completed' && typeof row.internalId === 'string' && row.internalId.toLowerCase() === normalized;
  });
  return { index, row: index < 0 ? null : stateRecord(rows[index]) };
}

function planTimerCancellation(document: unknown, id: Text) {
  const { index, row } = findTimerRow(document, id);
  if (!row) return null;
  const externalId = stateText(row.id), linked = Boolean(clrTrim(stateText(row.seriesTimerId) ?? ''));
  return timerMutation(document, linked
    ? { changes: new Map([[index, { Status: 'Cancelled', IsManual: true }]]) } : { remove: new Set([index]) },
  row.status === 'Cancelled' ? [] : [{ type: 'TimerCancelled', data: { Id: externalId } }]);
}

function planSeriesTimerCancellation(document: unknown, id: Text): TimerMutation | null {
  const seriesRows = indexedRows(document, 'seriesTimers'), timerRows = indexedRows(document, 'timers');
  if (!seriesRows || !timerRows) {
    throw stateFailure('The authoritative Live TV series timer index is invalid.');
  }
  const normalized = String(id).toLowerCase();
  const seriesIndex = seriesRows.findIndex(value => {
    const row = stateRecord(value);
    return value && typeof row.internalId === 'string' && row.internalId.toLowerCase() === normalized;
  });
  if (seriesIndex < 0) return null;
  const seriesSource = sourceBytes(document, 'seriesTimers');
  const externalId = stateText(stateRecord(seriesRows[seriesIndex]).id), removedTimers = new Set<number>(), events: TimerEvent[] = [];
  for (const [index, value] of timerRows.entries()) {
    if (!value) continue;
    const row = stateRecord(value);
    const candidate = stateText(row.seriesTimerId);
    if (externalId == null || candidate == null || !ordinalIgnoreCaseEquals(candidate, externalId)) continue;
    removedTimers.add(index);
    if (row.status !== 'Cancelled') events.push({ type: 'TimerCancelled',
      data: { Id: stateText(row.id) } });
  }
  const seriesBytes = rewriteDocument(seriesSource, { remove: new Set([seriesIndex]) });
  const previous = stateRecord(document);
  const files = new Map<LiveTvStateKind, Buffer>([['seriesTimers', seriesBytes]]), next: StateSnapshot = {
    ...previous, seriesTimers: updatedDocument(previous.seriesTimers, 'seriesTimers', seriesBytes)
  };
  if (removedTimers.size) {
    const timerBytes = rewriteDocument(sourceBytes(document, 'timers'), { remove: removedTimers });
    next.timers = updatedDocument(previous.timers, 'timers', timerBytes); files.set('timers', timerBytes);
  }
  events.push({ type: 'SeriesTimerCancelled', data: { Id: id } });
  return { document: next, files, events };
}

export function liveTvDayPattern(values: readonly LiveTvWeekday[]) {
  if (values.length === 7) return 'Daily';
  if (values.length === 2 && values.includes('Saturday') && values.includes('Sunday')) return 'Weekends';
  if (values.length === 5 && days.slice(1, 6).every(day => values.includes(day))) return 'Weekdays';
  return null;
}

/** PostgreSQL-owned native timer documents and their public DTOs. */
export class LiveTvTimersService {
  #mutationTail: Promise<unknown> = Promise.resolve();
  #notifications = Promise.resolve();
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #poisoned: Error | undefined;

  declare readonly store: TimerStore;
  declare readonly serverId: TimersOptions['serverId'];
  declare readonly loadProgramDtos: TimersOptions['loadProgramDtos'];
  declare readonly liveTv: TimersOptions['liveTv'];
  declare readonly loadProgram: TimersOptions['loadProgram'];
  declare readonly resolveRecordingTimer: TimersOptions['resolveRecordingTimer'];
  declare readonly loadRecordingPrograms: TimersOptions['loadRecordingPrograms'];
  declare readonly visitRecordingSeriesPrograms: TimersOptions['visitRecordingSeriesPrograms'];
  declare readonly users: TimersOptions['users'];
  declare readonly sessions: TimersOptions['sessions'];
  declare readonly dataPath: TimersOptions['dataPath'];
  declare readonly stateFileSystem: LiveTvProjectionFileSystem;
  declare readonly onError: NonNullable<TimersOptions['onError']>;
  declare dvr: RecordingTimerDvr | undefined;
  readonly stateDirectory: string | undefined;

  constructor({ store, serverId, loadProgramDtos, liveTv, loadProgram, resolveRecordingTimer, loadRecordingPrograms, visitRecordingSeriesPrograms, users, sessions, dataPath,
    stateFileSystem = fs, onError = () => {} }: Partial<TimersOptions> = {}) {
    if (!store || typeof loadProgramDtos !== 'function') throw new TypeError('Timer reads require PostgreSQL and program DTO projection.');
    Object.assign(this, { store, serverId, loadProgramDtos, liveTv, loadProgram, resolveRecordingTimer, loadRecordingPrograms, visitRecordingSeriesPrograms, users, sessions, dataPath,
      stateFileSystem, onError });
    this.stateDirectory = dataPath && path.join(dataPath, 'livetv');
  }

  #report(error: unknown) { try { void Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* Image errors are diagnostic. */ } }

  #guid(value: Text) {
    if (!present(value)) return undefined;
    try { return idKey(nativeGuid(value)); }
    catch { throw libraryError(500, 'Invalid Live TV timer query identifier.'); }
  }

  getTimers(query: LiveTvTimerQuery = {}, signal?: AbortSignal) {
    return this.#read('timers', { ...query, channelId: this.#guid(query.channelId), seriesTimerId: this.#guid(query.seriesTimerId) }, { signal });
  }
  async getTimer(id: string, signal?: AbortSignal) { return this.#read('timers', {}, { id, scalar: true, signal }); }
  getSeriesTimers(query: LiveTvTimerQuery = {}, signal?: AbortSignal) { return this.#read('seriesTimers', query, { signal }); }
  getSeriesTimer(id: string, signal?: AbortSignal) { return this.#read('seriesTimers', {}, { id, scalar: true, signal }); }

  cancelTimer(id: string, condition?: TimerCondition) {
    return this.#mutate(async (document, database) => {
      if (condition) await this.#checkLocked(database, 'timers', condition, id);
      return planTimerCancellation(document, id);
    });
  }
  cancelSeriesTimer(id: string, condition?: TimerCondition) {
    return this.#mutate(async (document, database) => {
      if (condition) await this.#checkLocked(database, 'seriesTimers', condition, id);
      return planSeriesTimerCancellation(document, id);
    });
  }

  async #checkLocked(database: PostgresDatabase, kind: LiveTvStateKind, condition: TimerCondition, internal: Text,
    update?: { external: Text }) {
    const page = await queryPostgresLiveTvTimerPage(database, kind, {}, { id: condition.id, limit: 1, lockedTarget: true });
    const row = page.total === 1 && page.rows[0]?.value;
    if (!row || nonblank(internal) && !ordinalIgnoreCaseEquals(row.internalId, internal)
      || update && (!nonblank(update.external) || !ordinalIgnoreCaseEquals(text(row.id) ?? '', update.external))) {
      throw libraryError(412, 'The Live TV timer no longer matches the requested revision.');
    }
    const [current] = await this.#projectPage(database, kind, [row]);
    condition.check(current!);
  }

  async createTimer(input: LiveTvTimerBody | null | undefined) {
    this.#assertRecorder(input!.ServiceName);
    const dto = { ...input, StartDate: timerDate(input!.StartDate), EndDate: timerDate(input!.EndDate) };
    const resolved = await this.resolveRecordingTimer!(dto);
    const series = !nonblank(dto.ExternalSeriesTimerId) && nonblank(dto.SeriesTimerId) ? await this.getSeriesTimer(dto.SeriesTimerId) : null;
    const timer = { ProviderIds: {}, SeriesProviderIds: {}, Tags: [], Genres: [], Id: randomUUID().replaceAll('-', ''),
      ...select(dto, ['Name', 'Overview', 'StartDate', 'EndDate', 'Status', 'KeepUntil', ...padding]),
      ...resolved, SeriesTimerId: dto.ExternalSeriesTimerId || series?.ExternalId, IsManual: true, Priority: 0, RetryCount: 0,
      IsMovie: resolved.IsMovie ?? false, IsSeries: resolved.IsSeries ?? false, IsProgramSeries: resolved.IsProgramSeries ?? false,
      IsRepeat: resolved.IsRepeat ?? false };
    return this.#mutate(document => {
      const rows = nonblank(timer.ProgramId) ? timerRows(document) : [];
      const index = rows.findIndex(row => row && ordinalIgnoreCaseEquals(stateText(stateRecord(row).programId), timer.ProgramId));
      if (index >= 0) {
        const status = stateRecord(rows[index]).status;
        if (status !== 'Cancelled' && status !== 'Completed') {
          throw libraryError(400, 'A scheduled recording already exists for this program.');
        }
        return timerMutation(document, { changes: new Map([[index, { Status: 'New', IsManual: true }]]) });
      }
      return timerMutation(document, { append: [timer] },
        [{ type: 'TimerCreated', data: { Id: timer.Id, ProgramId: guideProgramId(timer.ProgramId) } }]);
    });
  }

  async updateTimer(dto: LiveTvTimerBody | null | undefined, condition?: TimerCondition) {
    this.#assertRecorder(dto!.ServiceName);
    const existingTimer = !nonblank(dto!.ExternalId) && nonblank(dto!.Id) ? await this.getTimer(dto!.Id) : null;
    const id = dto!.ExternalId || existingTimer?.ExternalId;
    return this.#mutate(async (document, database) => {
      if (condition) await this.#checkLocked(database, 'timers', condition, dto!.Id, { external: id });
      const index = timerRows(document).findIndex(row => row && nonblank(id) && ordinalIgnoreCaseEquals(stateText(stateRecord(row).id), id));
      if (index < 0) throw libraryError(404, 'The Live TV timer was not found.');
      if (this.dvr!.isActive(id)) return { document: stateRecord(document), files: new Map(), events: [] };
      return timerMutation(document, { changes: new Map([[index, select(dto!, padding)]]) });
    });
  }

  async createSeriesTimer(dto: LiveTvTimerBody | null | undefined) {
    this.#assertRecorder(dto!.ServiceName);
    const series = await this.#seriesFromDto(dto!);
    if (!Object.hasOwn(series, 'SeriesId')) throw libraryError(500, 'SeriesId for program not found.');
    Object.assign(series, { Id: randomUUID().replaceAll('-', ''), Priority: 0 });
    return this.#mutate(async document => {
      const plan = await this.#seriesEpisodes(document, series, { adopt: true, updateSettings: true });
      const bytes = rewriteDocument(sourceBytes(document, 'seriesTimers', { allowMissing: true }), { append: [series] });
      plan.files.set('seriesTimers', bytes);
      plan.document.seriesTimers = updatedDocument(stateRecord(document).seriesTimers, 'seriesTimers', bytes);
      plan.events.push({ type: 'SeriesTimerCreated', data: { Id: timerId(series.Id), ProgramId: guideProgramId(series.ProgramId) } });
      return plan;
    });
  }

  async updateSeriesTimer(dto: LiveTvTimerBody | null | undefined, condition?: TimerCondition) {
    this.#assertRecorder(dto!.ServiceName);
    const previous = !nonblank(dto!.ExternalId) && nonblank(dto!.Id) ? await this.getSeriesTimer(dto!.Id) : null;
    const id = dto!.ExternalId || previous?.ExternalId;
    const updated = select(await this.#seriesFromDto(dto!), seriesTimerSettings);
    return this.#mutate(async (document, database) => {
      if (condition) await this.#checkLocked(database, 'seriesTimers', condition, dto!.Id, { external: id });
      const existing = recordingEntries(document, 'seriesTimers');
      const index = existing.findIndex(series => series && nonblank(id) && ordinalIgnoreCaseEquals(series.Id, id));
      if (index < 0) return null;
      const bytes = rewriteDocument(sourceBytes(document, 'seriesTimers'), { changes: new Map([[index, updated]]) });
      const plan = await this.#seriesEpisodes(document, { ...existing[index], ...updated }, { updateSettings: true, deleteInvalid: true });
      plan.files.set('seriesTimers', bytes);
      plan.document.seriesTimers = updatedDocument(stateRecord(document).seriesTimers, 'seriesTimers', bytes);
      return plan;
    });
  }

  async #seriesFromDto(dto: LiveTvTimerBody): Promise<RecordingSeries> {
    if (!Array.isArray(dto.Days)) throw libraryError(400, 'Days are required.');
    const references = await this.resolveRecordingTimer!(dto, { series: true });
    return { ...select(dto, ['Name', 'Overview', ...seriesTimerSettings]), ...references,
      StartDate: timerDate(dto.StartDate), EndDate: timerDate(dto.EndDate) };
  }

  async #seriesEpisodes(document: unknown, series: RecordingSeries, options: SeriesPlanOptions, signal?: AbortSignal): Promise<TimerMutation> {
    signal?.throwIfAborted();
    const now = Date.now();
    const { changes, append, events } = await planSeriesEpisodes(series, recordingEntries(document, 'timers'),
      visit => this.visitRecordingSeriesPrograms!(series, now, { signal }, visit),
      { ...options, now, isActive: id => this.dvr!.isActive(id) });
    signal?.throwIfAborted();
    if (!changes.size && !append.length) return { document: { ...stateRecord(document) }, files: new Map(), events };
    return timerMutation(document, { changes, append }, events);
  }

  refreshSeriesTimers(signal?: AbortSignal) {
    if (!this.dvr || signal?.aborted) return Promise.resolve();
    return this.#mutate(async document => {
      const seriesTimers = recordingEntries(document, 'seriesTimers').filter((timer): timer is LiveTvSeriesTimer => nonblank(timer?.Id));
      if (!seriesTimers.length) return null;
      const files = new Map<LiveTvStateKind, Buffer>(), events: TimerEvent[] = [];
      let next = stateRecord(document);
      for (const series of seriesTimers) {
        const plan = await this.#seriesEpisodes(next, series, { deleteInvalid: true }, signal);
        next = plan.document;
        for (const [kind, bytes] of plan.files) files.set(kind, bytes);
        events.push(...plan.events);
      }
      return files.size ? { document: next, files, events } : null;
    });
  }

  async refreshGuideTimers(signal?: AbortSignal) {
    if (!this.dvr) return;
    await this.refreshSeriesTimers(signal);
    signal?.throwIfAborted();
    return this.#mutate(async document => {
      const timers = recordingEntries(document, 'timers'), remove = new Set<number>(), changes = new Map<number, RecordingTimerEdit>();
      const now = Date.now();
      for (let offset = 0; offset < timers.length; offset += 128) {
        signal?.throwIfAborted();
        const scheduled: [index: number, programId: string, channelId: string][] = [];
        for (const [i, timer] of timers.slice(offset, offset + 128).entries()) {
          if (!timer?.Id || timer.Status === 'Completed' || this.dvr!.isActive(timer.Id)) continue;
          if (Date.parse(timer.EndDate) < now) remove.add(offset + i);
          else if (nonblank(timer.ProgramId) && nonblank(timer.ChannelId)) scheduled.push([offset + i, timer.ProgramId, timer.ChannelId]);
        }
        if (!scheduled.length) continue;
        const programs = await this.loadRecordingPrograms!([...new Set(scheduled.map(([, programId]) => programId))], signal);
        const programsByKey = new Map([...programs].map(([id, value]) => [ordinalIgnoreCaseKey(id), value]));
        for (const [index, programId, channelId] of scheduled) {
          const program = programs.get(programId) ?? programsByKey.get(ordinalIgnoreCaseKey(programId));
          if (program) changes.set(index, { ...program, ChannelId: program.ChannelId || channelId });
          else remove.add(index);
        }
      }
      signal?.throwIfAborted();
      if (!changes.size && !remove.size) return null;
      const plan = timerMutation(document, { changes, remove });
      return sameSources(document, plan.document) ? null : plan;
    });
  }

  #assertRecorder(service: Text) {
    if (!this.dvr) throw libraryError(409, 'Live TV timer mutation requires a recording provider.');
    if (!ordinalIgnoreCaseEquals(service, 'Emby')) throw libraryError(404, 'The Live TV service was not found.');
  }

  #readRecordingState<Result>(read: (document: unknown) => Work<Result>): Promise<Result> {
    return this.store.run(async database => {
      const { rows } = await database.client.query<{ value: string }>({ text: `SELECT value FROM ${q(database.controlSchema)}.state WHERE key = $1`,
        values: [liveTvStateKey] });
      if (rows.length !== 1) throw stateFailure('The authoritative recording timers are unavailable.');
      const document: unknown = JSON.parse(rows[0].value);
      if (stateRecord(document).version !== liveTvStateVersion) throw stateFailure('Unsupported Live TV state format.');
      return read(document);
    });
  }

  readRecordingTimers() { return this.#readRecordingState(recordingTimers); }

  withRecordingRetention<Result>(seriesId: Text, { signal }: { signal?: AbortSignal }, operation: (retention: RecordingRetention) => Work<Result>) {
    return this.store.runBackgroundSession('recording-retention', async database => {
      const keep = await readRecordingKeepUpTo(database, seriesId);
      if (keep <= 0) return;
      const plan = recordingRetentionPlan(database, seriesId);
      return operation({ keepPrevious: keep - 1, visitTimers: visit => visitPostgresRowPlanPages<RetentionRow>(database, plan, { signal },
        rows => visit(rows.map(row => ({ Id: stateText(row.Id), RecordingPath: stateText(row.RecordingPath) })))) });
    }, { signal });
  }

  removeCompletedRecordings(timers: readonly TimerIdentity[]) {
    if (!timers.length) return Promise.resolve(false);
    return this.#mutate(document => {
      const pending = new Map<string | null, Set<Text>>();
      for (const timer of timers) {
        const key = recordingRetentionKey(timer.Id);
        if (!pending.has(key)) pending.set(key, new Set());
        pending.get(key)!.add(timer.RecordingPath);
      }
      const remove = new Set<number>();
      for (const [index, value] of timerRows(document).entries()) {
        const entry = stateRecord(value);
        if (entry?.status === 'Completed' && entry.recordingPath != null
          && pending.get(recordingRetentionKey(stateText(entry.id)))?.delete(stateText(entry.recordingPath))) remove.add(index);
      }
      return remove.size ? timerMutation(document, { remove }) : null;
    }, { syncTimers: false });
  }

  updateRecordingTimer(timer: TimerIdentity, change: RecordingTimerEdit | null, { finish = false }: { finish?: boolean } = {}) {
    return this.#mutate(document => {
      const rows = timerRows(document);
      const index = rows.findIndex(row => row && ordinalIgnoreCaseEquals(stateText(stateRecord(row).id), timer.Id));
      if (index < 0) return finish ? timerMutation(document, { append: [{ ...timer, ...change }] }) : null;
      const { status } = stateRecord(rows[index]);
      if (status === 'Completed' || status === 'Cancelled' && !finish) return null;
      return timerMutation(document, change ? { changes: new Map([[index, change]]) } : { remove: new Set([index]) });
    });
  }

  #mutate(plan: TimerMutationPlan, { syncTimers = true }: { syncTimers?: boolean } = {}) {
    if (this.#poisoned) return Promise.reject(this.#poisoned);
    if (this.#closing) return Promise.reject(libraryError(503, 'Live TV timer persistence is closing.'));
    const stateDirectory = this.stateDirectory;
    if (!stateDirectory) return Promise.reject(libraryError(409, 'Live TV timer persistence requires a native data path.'));
    const operation = this.#mutationTail.then(async () => {
      if (this.#poisoned) throw this.#poisoned;
      let plannedResult: TimerMutation | undefined, result: TimerMutation | null, callbackCompleted = false, transactionCompleted = false, sourcesChanged = false;
      try {
        result = await this.store.serializeWrites(async database => {
          const result = await database.transaction(async database => {
            const table = `${q(database.controlSchema)}.state`;
            const selected = await database.client.query<{ value: unknown }>({ text: `SELECT value FROM ${table} WHERE key = $1 FOR UPDATE`,
              values: [liveTvStateKey] });
            if (selected.rows.length !== 1 || typeof selected.rows[0].value !== 'string') {
              throw stateFailure('The authoritative Live TV state is unavailable.');
            }
            let document: unknown;
            try { document = JSON.parse(selected.rows[0].value); }
            catch (error) { throw stateFailure('The authoritative Live TV state is invalid.', error); }
            if (stateRecord(document).version !== liveTvStateVersion) throw stateFailure('Unsupported Live TV state format.');
            const planned = await plan(document, database);
            if (!planned) return null;
            plannedResult = planned;
            sourcesChanged = !sameSources(document, planned.document);
            const replacements: LiveTvStateFileReplacement[] = [], errors: unknown[] = [];
            try {
              for (const [kind, bytes] of planned.files) replacements.push(await stageLiveTvStateFile(
                stateDirectory, filenames[kind], bytes, this.stateFileSystem));
              await database.client.query({ text: `UPDATE ${table} SET value = $2 WHERE key = $1`,
                values: [liveTvStateKey, JSON.stringify(planned.document)] });
              await refreshRecordingRetention(database, planned.files.keys());
              for (const replacement of replacements) await publishLiveTvStateFile(replacement, this.stateFileSystem);
            } catch (error) { errors.push(error); }
            errors.push(...await removeUnpublishedLiveTvStateFiles(replacements, this.stateFileSystem));
            if (errors.length) throw liveTvStateFileFailure(errors);
            callbackCompleted = true;
            return planned;
          });
          transactionCompleted = true;
          return result;
        });
      } catch (error) {
        let authoritative: unknown;
        try {
          authoritative = await this.store.serializeWrites(async database => {
            const table = `${q(database.controlSchema)}.state`;
            const selected = await database.client.query<{ value: unknown }>({ text: `SELECT value FROM ${table} WHERE key = $1`,
              values: [liveTvStateKey] });
            if (selected.rows.length !== 1 || typeof selected.rows[0].value !== 'string') {
              throw stateFailure('The authoritative Live TV state is unavailable.');
            }
            let document: unknown;
            try { document = JSON.parse(selected.rows[0].value); }
            catch (parseError) { throw stateFailure('The authoritative Live TV state is invalid.', parseError); }
            await reconcileLiveTvStateFiles(document, { dataPath: this.dataPath, fileSystem: this.stateFileSystem });
            return document;
          });
        } catch (recoveryError) {
          const fatal = stateFailure('Live TV timer persistence could not restore its PostgreSQL-owned files.',
            liveTvStateFileFailure([error, recoveryError]));
          this.#poisoned ??= fatal;
          throw this.#poisoned;
        }
        // Equal bytes cannot prove a failed no-op publication committed, nor
        // turn a known callback or post-commit cleanup failure into success.
        if (!callbackCompleted || transactionCompleted || !sourcesChanged
          || !plannedResult || !sameSources(authoritative, plannedResult.document)) throw error;
        result = plannedResult;
      }
      if (result) {
        this.#queueNotifications(result.events);
        if (syncTimers && this.dvr && result.files.has('timers')) {
          try { this.dvr.syncTimers(recordingTimers(result.document)); } catch (error) { this.#report(error); }
        }
      }
      return result !== null;
    });
    this.#mutationTail = operation.catch(() => {});
    return operation;
  }

  recordingChanged(id: string, active: boolean) {
    if (id && !this.#closing) this.#queueNotifications([{
      type: active ? 'RecordingStarted' : 'RecordingEnded', data: { TimerId: timerId(id) },
    }]);
  }

  #queueNotifications(events: readonly LiveEvent[]) {
    if (!events.length) return;
    // Keep the writer's transitions ordered even if looking up eligible
    // recipients for the first event takes longer than the recording.
    this.#notifications = this.#notifications.then(async () => {
      if (!this.users?.getLiveTvUserIds || !this.sessions?.sendMessageToUserSessions) return;
      for (const event of events) try {
        const users = await this.users.getLiveTvUserIds();
        const capture = event.type === 'RecordingStarted' || event.type === 'RecordingEnded';
        await this.sessions.sendMessageToUserSessions(users, event.type, event.data, capture ? { embyOnly: true } : undefined);
      } catch (error) { this.#report(error); }
    });
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = (async () => {
      await this.#mutationTail;
      await this.#notifications;
      if (this.#poisoned) throw this.#poisoned;
    })();
    return this.#closePromise;
  }

  #read(kind: LiveTvStateKind, query: LiveTvTimerQuery, options: { id: string; scalar: true; signal?: AbortSignal }): Promise<TimerDto | null>;
  #read(kind: LiveTvStateKind, query: LiveTvTimerQuery, options: { signal?: AbortSignal }): Promise<TimerPage>;
  #read(kind: LiveTvStateKind, query: LiveTvTimerQuery, { id, scalar = false, signal }: { id?: string; scalar?: boolean; signal?: AbortSignal }): Promise<TimerDto | TimerPage | null> {
    return this.store.run(async database => {
      const result: TimerDto[] = [];
      let selected: TimerDto | null = null, total = 0;
      for (let offset = 0; ; offset += 128) {
        const page = await queryPostgresLiveTvTimerPage(database, kind, query, { offset, id, signal });
        total = page.total;
        const projected = await this.#projectPage(database, kind, page.rows.map(row => row.value), signal);
        for (let index = 0; index < projected.length; index++) {
          if (scalar) { if (page.rows[index].requested && selected === null) selected = projected[index]; }
          else result.push(projected[index]);
        }
        if (offset + page.rows.length >= total || !page.rows.length) break;
      }
      return scalar ? selected : { Items: result, TotalRecordCount: total, StartIndex: 0 };
    }, { signal });
  }

  async #projectPage(database: PostgresDatabase, kind: LiveTvStateKind, rows: readonly LiveTvIndexRow[], signal?: AbortSignal): Promise<TimerDto[]> {
    if (!rows.length) return [];
    const series = kind === 'seriesTimers';
    const channelIds = [...new Set(rows.filter(row => present(text(row.channelId))).map(row => row.channelInternalId))];
    const channelRows: object[] = await loadPostgresRowsByIds(database, channelIds, { signal });
    const channels = new Map(channelRows.map(row => [idKey(stateRecord(row).Id), mapRecord(row)!]));
    const channelImages = await readNativeImageRows(database, [...channels.values()].map(item => item.Id), signal);
    const programIds = series ? [] : [...new Set(rows.filter(row => present(text(row.programId))).map(row => row.programInternalId))];
    const programs = programIds.length ? await this.loadProgramDtos(database, programIds, signal) : new Map<string, Record<string, unknown>>();
    const selectors = rows.map((row, index) => ({ row, index })).filter(({ row }) => series
      || programs.has(idKey(row.programInternalId)) && present(text(row.seriesTimerId)));
    const pictures = await this.#pictures(database, selectors, series, signal);
    return rows.map((row, index) => {
      const dto: TimerDto = { ...row.dto, Id: row.internalId, Type: series ? 'SeriesTimer' : 'Timer', ServerId: this.serverId,
        ExternalId: text(row.id), Name: text(row.name), Overview: text(row.overview), ServiceName: 'Emby',
        ExternalChannelId: text(row.channelId), ExternalProgramId: text(row.programId),
        ChannelId: series && !present(text(row.channelId)) ? dtoId(EMPTY_ID) : row.channelInternalId };
      if (present(text(row.programId))) dto.ProgramId = row.programInternalId;
      const channel = present(text(row.channelId)) && channels.get(idKey(row.channelInternalId));
      if (channel) dto.ChannelName = channel.Name;
      if (series) {
        const savedDays = 'Days' in row.dto ? row.dto.Days : undefined;
        if (savedDays === null) throw libraryError(500, 'The saved series timer days are null.');
        const days = [...savedDays!];
        dto.Days = days;
        dto.DayPattern = liveTvDayPattern(days);
        dto.ImageTags = new Map();
        Object.assign(dto, pictures.get(index));
      } else {
        dto.ExternalSeriesTimerId = text(row.seriesTimerId);
        dto.SeriesTimerId = present(dto.ExternalSeriesTimerId) ? row.seriesTimerInternalId : null;
        dto.RunTimeTicks = dateTicks(row.endDate) - dateTicks(row.startDate);
        if (channel) {
          const primary = channelImages.find(image => idKey(image.ItemId) === idKey(channel.Id) && image.ImageType === 0);
          if (primary) try { dto.ChannelPrimaryImageTag = imageTagAndBlurHash({}, channel, primary); }
          catch (error) { this.#report(error); }
        }
        const program = programs.get(idKey(row.programInternalId));
        if (program && present(dto.ExternalProgramId)) {
          dto.ProgramInfo = cloneNativeValue(program);
          if (!['Cancelled', 'Error'].includes(row.status)) {
            dto.ProgramInfo.TimerId = dto.Id; dto.ProgramInfo.Status = row.status;
          }
          dto.ProgramInfo.SeriesTimerId = dto.SeriesTimerId;
          if (present(dto.ExternalSeriesTimerId)) Object.assign(dto.ProgramInfo, pictures.get(index));
        }
      }
      return dto;
    });
  }

  async #pictures(database: PostgresDatabase, requests: readonly PictureRequest[], series: boolean, signal?: AbortSignal): Promise<Map<number, PictureFields>> {
    if (!requests.length) return new Map();
    const select = async (queries: readonly PictureQuery[]) => {
      if (!queries.length) return [];
      const plans: string[] = [], values: unknown[] = [];
      for (const { index, slot, ...query } of queries) {
        const plan = buildPostgresItemPageQuery(database, { ...query, limit: 1 });
        const offset = values.length;
        values.push(...plan.values);
        plans.push(`SELECT ${index}::integer AS request, '${slot}'::text AS slot, selected."Id" FROM (${plan.text.replace(/\$(\d+)/gu,
          (_match, number) => '$' + (Number(number) + offset))}) selected WHERE selected."Id" IS NOT NULL`);
      }
      return (await database.client.query<{ request: number; slot: PictureSlot; Id: Buffer }>({ text: plans.join(' UNION ALL '), values, signal })).rows;
    };
    const programQuery = ({ row, index }: PictureRequest): PictureQuery => {
      const Name = text(row.name), SeriesId = text(row.seriesId);
      return { index, slot: 'programPrimary', includeitemtypes: ['LiveTvProgram'], externalseriesid: SeriesId,
        name: present(SeriesId) ? null : Name, imagetypes: ['Primary'] };
    };
    const winners = await select(requests.flatMap((request): PictureQuery[] => {
      const { row, index } = request, Name = text(row.name);
      return [{ index, slot: 'thumb', includeitemtypes: ['Series'], name: Name, imagetypes: ['Thumb'] },
        series ? { index, slot: 'seriesPrimary', includeitemtypes: ['Series'], name: Name, imagetypes: ['Primary'] }
          : programQuery(request)];
    }));
    if (series) {
      const primaryRequests = new Set(winners.filter(row => row.slot === 'seriesPrimary').map(row => row.request));
      // Native only queries the program fallback when the Series primary is
      // absent. Unused program rows must not be hydrated or fail the request.
      winners.push(...await select(requests.filter(request => !primaryRequests.has(request.index)).map(programQuery)));
    }
    const itemRows: object[] = await loadPostgresRowsByIds(database, winners.map(row => decodeNativeTextBytes(row.Id)), { signal });
    const items = new Map(itemRows.map(row => [idKey(stateRecord(row).Id), mapRecord(row)!]));
    const images = await readNativeImageRows(database, [...items.values()].map(item => item.Id), signal);
    const result = new Map<number, PictureFields>();
    for (const { index } of requests) {
      const selected = new Map(winners.filter(row => row.request === index).map(row => [row.slot, items.get(idKey(decodeNativeTextBytes(row.Id)))]));
      const value: PictureFields = {}, thumb = selected.get('thumb');
      const primary = series ? selected.get('seriesPrimary') ?? selected.get('programPrimary') : selected.get('programPrimary');
      const first = (item: NativeItemEntity | undefined, type: number) => item && images.find(image => idKey(image.ItemId) === idKey(item.Id) && image.ImageType === type);
      const assign = (item: NativeItemEntity | undefined, image: NativeImageRow | undefined, tag: string, itemField: string, array = false) => {
        if (!image) return;
        try {
          const cacheTag = imageTagAndBlurHash({}, item!, image);
          value[tag] = array ? [cacheTag] : cacheTag; value[itemField] = dtoId(item!.Id);
        } catch (error) { this.#report(error); }
      };
      assign(thumb, first(thumb, 5), 'ParentThumbImageTag', 'ParentThumbItemId');
      assign(thumb, first(thumb, 2), 'ParentBackdropImageTags', 'ParentBackdropItemId', true);
      assign(primary, first(primary, 0), 'ParentPrimaryImageTag', 'ParentPrimaryImageItemId');
      if (!value.ParentBackdropImageTags?.length) assign(primary, first(primary, 2), 'ParentBackdropImageTags', 'ParentBackdropItemId', true);
      result.set(index, value);
    }
    return result;
  }

  async getNewTimerDefaults(programId?: string | null, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.liveTv) throw new TypeError('Timer defaults require live configuration.');
    // Reserve the read before awaiting program SQL so an admitted request can
    // finish after configuration shutdown freezes new operations. Observe a
    // fast rejection immediately, but preserve native program-error priority.
    let configurationRead: ReturnType<LiveTvConfigurationStore['getConfiguration']>;
    try { configurationRead = Promise.resolve(this.liveTv.getConfiguration()); }
    catch (error) { configurationRead = Promise.reject(error); }
    void configurationRead.catch(() => {});
    const source = present(programId) ? await this.loadProgram!(programId, signal) : null;
    const configuration = await configurationRead;
    signal?.throwIfAborted();
    const dto = { Id: timerId(null), Type: 'SeriesTimer', ServerId: this.serverId, ExternalId: null, ChannelId: dtoId(EMPTY_ID),
      Name: source?.item.Name ?? null, Overview: null, StartDate: MIN_DATE, EndDate: MIN_DATE, ServiceName: 'Emby',
      Priority: 0, PrePaddingSeconds: Math.max(configuration!.PrePaddingSeconds!, 0),
      PostPaddingSeconds: Math.max(configuration!.PostPaddingSeconds!, 0), IsPrePaddingRequired: false, IsPostPaddingRequired: false,
      KeepUntil: 'UntilDeleted', RecordAnyTime: true, RecordAnyChannel: false, RecordNewOnly: source ? !source.item.IsRepeat : true,
      SkipEpisodesInLibrary: source ? !source.item.IsRepeat : true, KeepUpTo: 0, Days: [...days], DayPattern: 'Daily', ImageTags: new Map(),
      ExternalChannelId: null, ExternalProgramId: source?.item.ExternalId ?? null };
    if (source) {
      if (!source.item || !source.channel) throw libraryError(500, 'The timer default program or channel was not found.');
      if (!source.dto) throw new TypeError("Cannot read properties of null (reading 'ChannelId')");
      Object.assign(dto, { Name: source.item.Name, ChannelId: source.dto.ChannelId ?? dtoId(EMPTY_ID), ChannelName: source.dto.ChannelName,
        StartDate: dateText(source.item.StartDate), Overview: source.item.Overview, ProgramId: source.dto.Id,
        ...(source.item.EndDate != null && { EndDate: dateText(source.item.EndDate) }) });
    }
    const row = { name: source?.item.Name == null ? null : Buffer.from(source.item.Name, 'utf8').toString('hex'), seriesId: null };
    Object.assign(dto, await this.store.run(async database => (await this.#pictures(database, [{ row, index: 0 }], true)).get(0)));
    return dto;
  }
}
