import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { liveTvStateKey, liveTvStateVersion } from './live-tv-state.js';
import { libraryError } from './records.js';
import { resolvePostgresSearchCollation, releasePostgresSearchCollation } from './postgres-search-provider.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { LiveTvStateKind } from '../database/live-tv-recording-retention.js';
import type { indexLiveTvDocument } from './live-tv-state.js';

export type LiveTvIndexRow = NonNullable<ReturnType<typeof indexLiveTvDocument>['rows'][number]>;
export interface LiveTvTimerQuery {
  isActive?: boolean | null;
  isScheduled?: boolean | null;
  channelId?: string | null;
  seriesTimerId?: string | null;
  sortBy?: string | null;
  sortOrder?: string | number | null;
}
type QueryWindow = { offset?: number; limit?: number; id?: string; lockedTarget?: boolean; signal?: AbortSignal };
type LiveTvTimerPageRow = { total: string | number | bigint; fault: boolean; invalid_format: boolean; value: LiveTvIndexRow | null; requested: boolean | null };

/** SQL owns every timer predicate, stable order, count and result window. */
export async function queryPostgresLiveTvTimerPage(database: PostgresDatabase, kind: LiveTvStateKind, query: LiveTvTimerQuery = {},
  { offset = 0, limit = 128, id, lockedTarget = false, signal }: QueryWindow = {}) {
  if (!['timers', 'seriesTimers'].includes(kind) || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new TypeError('Invalid Live TV timer query.');
  const table = `${q(database.controlSchema)}.state`, sql = nativeTextSql(database.schemaName);
  const values: unknown[] = [liveTvStateKey], bind = (value: unknown) => { values.push(value); return '$' + values.length; };
  const predicates = [], series = kind === 'seriesTimers';
  if (!series) {
    predicates.push("entry.value->>'status' <> 'Completed'");
    if (query.isActive != null) predicates.push(`(entry.value->>'status' = 'InProgress') = ${bind(query.isActive)}::boolean`);
    if (query.isScheduled != null) predicates.push(`(entry.value->>'status' = 'New') = ${bind(query.isScheduled)}::boolean`);
    if (query.channelId != null) predicates.push(`entry.value->>'channelInternalId' = ${bind(query.channelId)}`);
    if (query.seriesTimerId != null) predicates.push(`entry.value->>'seriesTimerInternalId' = ${bind(query.seriesTimerId)}`);
  }
  // GetTimer filters by ID. GetSeriesTimer first projects the complete ordered
  // result, including errors on subsequent pages, then takes the first match.
  const matchesId = id === undefined ? 'TRUE' : `lower(entry.value->>'internalId') = lower(${bind(id)}::text)`;
  // Conditional writes only need the locked target. Its identity must be unique,
  // so they do not sort or project every unrelated rule while holding the lock.
  if ((!series || lockedTarget) && id !== undefined) predicates.push(matchesId);
  const requested = series ? matchesId : 'TRUE';
  let collation: Awaited<ReturnType<typeof resolvePostgresSearchCollation>> | undefined, primaryError: unknown;
  try {
    let order = `entry.value->>'startDate' COLLATE "C" ASC, entry.ordinal`;
    if (series && !lockedTarget) {
      collation = await resolvePostgresSearchCollation(database, 'und', { numeric: true, signal });
      const name = `replace(replace(${sql.projection("decode(entry.value->>'name', 'hex')")}, chr(1) || '0', ''), chr(1) || '1', '')`;
      const descending = query.sortOrder === 'Descending';
      const byName = `${name} COLLATE ${q(collation.schema)}.${q(collation.name)} ${descending ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}`;
      order = `${typeof query.sortBy === 'string' && /^priority$/iu.test(query.sortBy)
        ? `(entry.value->'dto'->>'Priority')::integer ${descending ? 'ASC' : 'DESC'}, ` : ''}${byName}, entry.ordinal`;
    }
    const result = await database.client.query<LiveTvTimerPageRow>({ text: `/* live-tv-${kind}-page */
      WITH document AS (
        SELECT value::jsonb AS value FROM ${table} WHERE key = $1
      ), entries AS (
        SELECT entry.value, entry.ordinal FROM document,
          jsonb_array_elements(document.value->'${kind}'->'rows') WITH ORDINALITY entry(value, ordinal)
      ), selected AS (
        SELECT entry.value, ${requested} AS requested,
          row_number() OVER (ORDER BY ${order}) AS ordinal FROM entries entry
        ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''}
      ), metadata AS (
        SELECT (SELECT count(*) FROM selected) AS total,
          EXISTS (SELECT 1 FROM document WHERE value->'version' IS DISTINCT FROM '${liveTvStateVersion}'::jsonb) AS invalid_format,
          EXISTS (SELECT 1 FROM entries WHERE value = 'null'::jsonb) AS fault
      ), page AS (
        SELECT * FROM selected ORDER BY ordinal LIMIT ${bind(limit)} OFFSET ${bind(offset)}
      ) SELECT metadata.*, page.value, page.requested FROM metadata LEFT JOIN page ON TRUE ORDER BY page.ordinal`, values, signal });
    const metadata = result.rows[0];
    if (metadata?.invalid_format) throw libraryError(500, 'Unsupported Live TV state format.');
    if (metadata?.fault) throw libraryError(500, 'Invalid null Live TV state entry.');
    const total = Number(metadata?.total ?? 0);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid Live TV timer count.');
    return { total, rows: result.rows.filter((row): row is LiveTvTimerPageRow & { value: LiveTvIndexRow } => row.value != null)
      .map(row => ({ value: row.value, requested: row.requested })) };
  } catch (error) { primaryError = error; throw error; }
  finally { await releasePostgresSearchCollation(collation, primaryError); }
}
