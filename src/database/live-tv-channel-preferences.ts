import { quoteIdentifier as q } from './model.js';
import { nativeTextSql } from './native-text-sql.js';
import { nativeTextBytes } from './native-text.js';
import type { PostgresDatabase } from './postgres.js';

const disabledKey = 'liveTvChannelDisabled:';
const rankKey = 'liveTvChannelOrder:';
const noGuideKey = 'liveTvChannelNoGuide:';
const orderLock = 'liveTvChannelOrder';
const table = (schema: string) => `${q(schema)}.state`;

/** Keep tuning preferences outside the native channel and program entities.
 * Timers, guide refresh and an administrator's inventory still see the originals. */
export function liveChannelEnabled(schema: string, key: string) {
  return `NOT EXISTS (SELECT 1 FROM ${table(schema)} preference
    WHERE preference.key = '${disabledKey}' || ${key} AND preference.value = 'true')`;
}

export function liveChannelRank(schema: string, key: string) {
  return `(SELECT preference.value::bigint FROM ${table(schema)} preference
    WHERE preference.key = '${rankKey}' || ${key})`;
}

export async function channelDisabled(db: PostgresDatabase, key: string, signal?: AbortSignal) {
  return await db.getState(disabledKey + key, signal) === 'true';
}

export async function excludedGuides(db: PostgresDatabase, keys: string[], signal?: AbortSignal) {
  const { rows } = await db.client.query<{ key: string }>({
    text: `SELECT key FROM ${table(db.controlSchema)} WHERE key = ANY($1::text[]) AND value = 'true'`,
    values: [keys.map(key => noGuideKey + key)], signal,
  });
  return new Set(rows.map(({ key }) => key.slice(noGuideKey.length)));
}

export async function setGuideExcluded(db: PostgresDatabase, key: string, excluded: boolean, signal?: AbortSignal) {
  const state = table(db.controlSchema);
  const result = await db.client.query({ text: excluded
    ? `INSERT INTO ${state} (key, value) VALUES ($1, 'true') ON CONFLICT (key) DO NOTHING`
    : `DELETE FROM ${state} WHERE key = $1`, values: [noGuideKey + key], signal });
  return !!result.rowCount;
}

export interface ManagedChannelPage {
  start: number;
  limit?: number;
  search?: string;
  status?: string;
  descending?: boolean;
  id?: string;
}

export interface ManagedChannelKey {
  id: string;
  status: string;
}

export interface ManagedChannelRow {
  id: string;
  disabled: boolean;
  position: number;
  inventory: number;
  name: string | null;
}

function channelPlan(db: PostgresDatabase, keys: readonly ManagedChannelKey[]) {
  const sql = nativeTextSql(db.schemaName);
  const items = `${q(db.schemaName)}."BaseItems"`;
  const rank = liveChannelRank(db.controlSchema, 'station.id');
  const enabled = liveChannelEnabled(db.controlSchema, 'station.id');
  // Join against real, already materialized channels. A provider can report
  // a station before a guide refresh publishes the corresponding library item.
  return {
    text: `WITH ordered AS (
      SELECT station.id, station.status, NOT (${enabled}) AS disabled,
        ${sql.projection('item."Name"')} AS name,
        (count(*) OVER ())::int AS inventory,
        (row_number() OVER (ORDER BY ${rank} ASC NULLS LAST, item."SortName", item."Name", item."Id") - 1)::int AS position
      FROM unnest($1::text[], $2::text[]) station(id, status)
      JOIN ${items} item ON ${sql.guidKey('item."Id"')} = station.id
      WHERE item."Type" = $3
    )`,
    values: [keys.map(key => key.id), keys.map(key => key.status), nativeTextBytes('MediaBrowser.Controller.LiveTv.LiveTvChannel')],
  };
}

export async function managedChannels(db: PostgresDatabase, keys: readonly ManagedChannelKey[], page: ManagedChannelPage, signal?: AbortSignal) {
  const plan = channelPlan(db, keys);
  const { rows } = await db.client.query<ManagedChannelRow & { total: number }>({
    text: `${plan.text}, matching AS (
      SELECT * FROM ordered WHERE ($4::text IS NULL OR status = $4) AND ($5::text IS NULL OR id = $5)
        AND ($6::text IS NULL OR strpos(lower(name), lower($6)) > 0)
    ), windowed AS (
      SELECT * FROM matching ORDER BY position ${page.descending ? 'DESC' : 'ASC'} LIMIT $7 OFFSET $8
    )
    SELECT windowed.*, totals.total FROM (SELECT count(*)::int AS total FROM matching) totals
    LEFT JOIN windowed ON true ORDER BY position ${page.descending ? 'DESC' : 'ASC'}`,
    values: [...plan.values, page.status ?? null, page.id ?? null, page.search ?? null, page.limit ?? null, page.start], signal,
  });
  return { rows: rows.filter(row => row.id != null), total: rows[0]?.total ?? 0 };
}

export async function changeManagedChannel(db: PostgresDatabase, keys: readonly ManagedChannelKey[], id: string,
  change: { disabled: boolean } | { position: number }, signal?: AbortSignal) {
  return db.transaction(async tx => {
    const state = table(tx.controlSchema);
    await tx.setState(orderLock, '1', { ifAbsent: true });
    await tx.client.query({ text: `SELECT key FROM ${state} WHERE key = $1 FOR UPDATE`, values: [orderLock], signal });
    const selection = await managedChannels(tx, keys, { start: 0, id }, signal);
    const station = selection.rows[0];
    if (!station) return 'missing' as const;
    if ('disabled' in change) {
      if (change.disabled) await tx.setState(disabledKey + id, 'true');
      else await tx.client.query({ text: `DELETE FROM ${state} WHERE key = $1`, values: [disabledKey + id], signal });
    } else {
      if (change.position < 0 || !Number.isInteger(change.position)) return 'invalid' as const;
      const plan = channelPlan(tx, keys);
      const result = await tx.client.query({ text: `${plan.text},
        target AS (SELECT position AS previous FROM ordered WHERE id = $4 AND $5::int < inventory)
        INSERT INTO ${state} (key, value)
        SELECT '${rankKey}' || id, (CASE WHEN id = $4 THEN $5::int
          WHEN position BETWEEN previous AND $5 THEN position - 1
          WHEN position BETWEEN $5 AND previous THEN position + 1
          ELSE position END)::text
        FROM ordered CROSS JOIN target
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        values: [...plan.values, id, change.position], signal });
      if (!result.rowCount) return 'invalid' as const;
    }
    signal?.throwIfAborted();
    return 'saved' as const;
  }, { signal });
}
