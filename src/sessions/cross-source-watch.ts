import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { quoteIdentifier as q } from '../database/model.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresClient } from '../database/postgres-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import { idKey } from '../library/records.js';
import { domainError } from '../users/native.js';

const domains = new Set(['movie', 'series', 'episode', 'album', 'track', 'book', 'photo', 'channel']);
const providers = ['tmdb', 'imdb', 'tvdb', 'musicbrainz', 'anilist'] as const;
type WatchProvider = typeof providers[number];
type ProviderIds = Partial<Record<WatchProvider, string>>;
type ControlDatabase = { client: Pick<PostgresClient, 'query'>; controlSchema: string };

interface WatchIdentity {
  originServerId: string;
  originProfileId: string;
  originItemId: string;
  domain: string;
  editionKey: string;
}

interface CrossSourceEvent extends WatchIdentity {
  eventId: string;
  updatedAt: number;
  providerIds: ProviderIds;
  kind: 'playback' | 'favorite';
  played: boolean;
  positionSeconds: number;
  durationSeconds: number;
  favorite?: boolean;
}

interface WatchPlayback {
  eventId: string;
  updatedAt: number;
  played: boolean;
  positionSeconds: number;
  durationSeconds: number;
}

interface WatchSnapshot extends WatchIdentity {
  providerIds: ProviderIds;
  updatedAt: number;
  playback?: WatchPlayback;
  favorite?: { eventId: string; updatedAt: number; value: boolean };
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const stateTable = (db: ControlDatabase) => `${q(db.controlSchema)}.state`;
const watchPrefix = (userId: string) => `clientWatch:v1:${idKey(userId)}:`;

function object(value: unknown): Readonly<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw domainError(400, 'A watch event object is required.');
  return value as Record<string, unknown>;
}

function identifier(value: unknown, maximum: number, field: string) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum
    || value.trim() !== value || !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw domainError(400, `Invalid watch event ${field}.`);
  }
  return value;
}

function mediaDomain(value: unknown) {
  const parsed = identifier(value, 16, 'domain');
  if (!domains.has(parsed)) throw domainError(400, 'Invalid watch event domain.');
  return parsed;
}

function parseProviderIds(value: unknown): ProviderIds {
  const raw = object(value);
  const ids: ProviderIds = {};
  for (const name of providers) {
    const id = raw[name];
    if (id !== undefined) ids[name] = identifier(id, 96, name).toLowerCase();
  }
  return ids;
}

function nonnegative(value: unknown, field: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw domainError(400, `Invalid watch event ${field}.`);
  }
  return value;
}

function parseEvent(value: unknown): CrossSourceEvent {
  const raw = object(value);
  const providerIds = parseProviderIds(raw.providerIds);
  if (!Object.keys(providerIds).length) throw domainError(400, 'A watch event requires at least one provider identifier.');
  const kind = raw.kind ?? 'playback';
  if (kind !== 'playback' && kind !== 'favorite') throw domainError(400, 'Invalid watch event kind.');
  const updatedAt = nonnegative(raw.updatedAt, 'updatedAt');
  if (!Number.isSafeInteger(updatedAt) || typeof raw.played !== 'boolean'
    || ((raw.favorite !== undefined || kind === 'favorite') && typeof raw.favorite !== 'boolean')) {
    throw domainError(400, 'Invalid watch event state.');
  }
  return {
    eventId: identifier(raw.eventId, 512, 'eventId'),
    originServerId: identifier(raw.originServerId, 256, 'originServerId'),
    originProfileId: identifier(raw.originProfileId, 128, 'originProfileId'),
    originItemId: identifier(raw.originItemId, 256, 'originItemId'),
    domain: mediaDomain(raw.domain), editionKey: identifier(raw.editionKey, 256, 'editionKey'),
    providerIds, updatedAt, kind, played: raw.played, favorite: raw.favorite as boolean | undefined,
    positionSeconds: nonnegative(raw.positionSeconds, 'positionSeconds'),
    durationSeconds: nonnegative(raw.durationSeconds, 'durationSeconds'),
  };
}

function mergeSnapshot(identity: WatchIdentity, event: CrossSourceEvent, previous?: WatchSnapshot): WatchSnapshot {
  const { eventId, updatedAt, played, positionSeconds, durationSeconds, favorite } = event;
  const isNewer = (state?: { updatedAt: number; eventId: string }) => !state
    || updatedAt > state.updatedAt || updatedAt === state.updatedAt && eventId > state.eventId;
  return {
    ...identity,
    updatedAt: Math.max(updatedAt, previous?.updatedAt ?? 0),
    providerIds: !previous || updatedAt >= previous.updatedAt ? { ...previous?.providerIds, ...event.providerIds } : previous.providerIds,
    playback: event.kind === 'playback' && isNewer(previous?.playback)
      ? { eventId, updatedAt, played, positionSeconds, durationSeconds } : previous?.playback,
    favorite: favorite !== undefined && isNewer(previous?.favorite)
      ? { eventId, updatedAt, value: favorite } : previous?.favorite,
  };
}

// Only canonical summaries written by this store belong to a local handoff.
// Validate the identifier and both independently updated portions of the row.
export function verifyWatchSnapshot(checksum: string, value: string) {
  const saved = object(JSON.parse(value));
  const playback = saved.playback === undefined ? undefined : object(saved.playback);
  const favorite = saved.favorite === undefined ? undefined : object(saved.favorite);
  const event = (part: Readonly<Record<string, unknown>>, kind: 'favorite' | 'playback') =>
    parseEvent({ ...saved, kind, eventId: part.eventId, updatedAt: part.updatedAt,
      played: kind === 'playback' ? part.played : false, positionSeconds: kind === 'playback' ? part.positionSeconds : 0,
      durationSeconds: kind === 'playback' ? part.durationSeconds : 0, favorite: kind === 'favorite' ? part.value : undefined });
  let summary: WatchSnapshot | undefined;
  for (const entry of [playback && event(playback, 'playback'), favorite && event(favorite, 'favorite')]) {
    if (!entry) continue;
    const { originServerId, originProfileId, originItemId, domain, editionKey } = entry;
    const identity = { originServerId, originProfileId, originItemId, domain, editionKey };
    if (digest(JSON.stringify(identity)) !== checksum) throw new Error('Watch identity mismatch.');
    summary = mergeSnapshot(identity, entry, summary);
  }
  // Provider keys can arrive incrementally and in any order.
  if (!summary || !isDeepStrictEqual(saved, JSON.parse(JSON.stringify(summary))))
    throw new Error('Invalid watch summary.');
}

export async function deleteCrossSourceWatchStates(database: ControlDatabase, userId: string) {
  const prefix = watchPrefix(userId);
  await database.client.query(`DELETE FROM ${stateTable(database)} WHERE left(key, length($1)) = $1`, [prefix]);
}

export class CrossSourceWatchStore {
  readonly #store: PostgresStore<PostgresDatabase>;
  constructor(store: PostgresStore<PostgresDatabase>) { this.#store = store; }

  async ingest(userId: string, value: unknown, signal: AbortSignal) {
    if (!Array.isArray(value) || !value.length || value.length > 100) throw domainError(400, 'Supply between one and 100 watch events.');
    const events = value.map(parseEvent);
    const prefix = watchPrefix(userId);
    return this.#store.transaction(async database => {
      if (!(await database.rows('Users', { where: { Id: userId }, columns: ['Id'], limit: 1 })).length) {
        throw domainError(403, 'The account is no longer available.');
      }
      let inserted = 0;
      for (const event of events) {
        signal.throwIfAborted();
        const eventKey = prefix + 'event:' + digest(event.eventId);
        const checksum = digest(JSON.stringify(event));
        const existing = await database.getState(eventKey);
        if (existing === checksum) continue;
        if (existing !== undefined) throw domainError(409, 'A watch event ID was reused for different content.');
        const { originServerId, originProfileId, originItemId, domain, editionKey } = event;
        const identity = { originServerId, originProfileId, originItemId, domain, editionKey };
        const summaryKey = prefix + 'state:' + digest(JSON.stringify(identity));
        const saved = await database.getState(summaryKey);
        const previous = saved === undefined ? undefined : JSON.parse(saved) as WatchSnapshot;
        await database.setState(summaryKey, JSON.stringify(mergeSnapshot(identity, event, previous)));
        await database.setState(eventKey, checksum, { ifAbsent: true });
        inserted++;
      }
      return { Accepted: events.length, Inserted: inserted };
    }, { signal });
  }

  async list(userId: string, { domain, providerIds, offset, limit }: {
    domain?: string; providerIds: ProviderIds; offset: number; limit: number;
  }, signal: AbortSignal) {
    const prefix = watchPrefix(userId) + 'state:';
    const ids = parseProviderIds(providerIds);
    const selectedDomain = domain === undefined ? null : mediaDomain(domain);
    return this.#store.run(async database => {
      const { rows } = await database.client.query<{ snapshot: WatchSnapshot }>({
        text: `WITH states AS MATERIALIZED (
          SELECT key, value::jsonb AS snapshot FROM ${stateTable(database)} WHERE left(key, length($1)) = $1
        ) SELECT snapshot FROM states WHERE ($2::text IS NULL OR snapshot->>'domain' = $2)
          AND ($3::jsonb = '{}'::jsonb OR (
            EXISTS (SELECT 1 FROM jsonb_each_text($3::jsonb) requested WHERE snapshot->'providerIds'->>requested.key = requested.value)
            AND NOT EXISTS (SELECT 1 FROM jsonb_each_text($3::jsonb) requested WHERE snapshot->'providerIds'->>requested.key <> requested.value)
          ))
          ORDER BY (snapshot->>'updatedAt')::bigint DESC, key
          LIMIT $4 OFFSET $5`,
        values: [prefix, selectedDomain, JSON.stringify(ids), limit + 1, offset], signal,
      });
      return { Items: rows.slice(0, limit).map(row => row.snapshot), NextStartIndex: rows.length > limit ? offset + limit : null };
    }, { readOnly: true, signal });
  }
}
