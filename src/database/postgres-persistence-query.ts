import { nativeTextSql, postgresColumnType } from './native-text-sql.js';
import { nativeTextBytes } from './native-text.js';
import { lowerInvariant } from '../core/identity.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import type { UserDataRow } from '../sessions/user-data-contracts.js';
import { randomUUID } from 'node:crypto';
import { columnDefinition, quoteIdentifier as q, tableDefinition } from './model.js';
import { postgresInvariantLowerFunctionName } from './postgres-runtime-schema.js';
import { decodeValue, encodeValue } from './values.js';
import type { PostgresParameter } from './values.js';
import type { PostgresDatabase } from './postgres.js';
import type { PostgresClient, PostgresRow } from './postgres-contracts.js';

export interface PersistenceDatabase {
  readonly dialect: 'postgres';
  readonly schemaName: string;
  client: Pick<PostgresClient, 'query'>;
}

type ItemDeletionSession = PersistenceDatabase & Pick<PostgresDatabase, 'connectionSession' | 'inTransaction' | 'discardConnection'>;
type ScopedUserDataDatabase = PersistenceDatabase & Pick<PostgresDatabase, 'rows'>;
interface RelationalDeletionPlan {
  text: string;
  values: unknown[];
}
interface RetainedUserDataOptions {
  retainedItemId: string;
  retentionDate: string | null;
}
interface ReattachUserDataOptions {
  placeholderId?: string;
  signal?: AbortSignal;
}
export interface PersistedPersonRow {
  Id: string;
  Name: string;
  PersonType: string | null;
}

declare module './postgres-contracts.js' {
  interface PostgresRuntimeTables {
    UserData: UserDataRow;
    Peoples: PersistedPersonRow;
  }
}

function postgresTable(database: Pick<PersistenceDatabase, 'dialect' | 'schemaName'>, name: string) {
  if (database?.dialect !== 'postgres'
    || !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/u.test(database.schemaName ?? '')) {
    throw new TypeError('A PostgreSQL database with an explicit schema is required.');
  }
  return `${q(database.schemaName)}.${q(name)}`;
}

function decodeRows(name: 'UserData', rows: readonly PostgresRow[]): UserDataRow[];
function decodeRows(name: 'Peoples', rows: readonly PostgresRow[]): PersistedPersonRow[];
function decodeRows(name: string, rows: readonly PostgresRow[]): object[] {
  const table = tableDefinition(name);
  return rows.map(row => Object.fromEntries(table.columns.map(column => [
    column.name,
    decodeValue(column, row[column.name], 'postgres'),
  ])));
}

const normalizedGuid = (database: Pick<PersistenceDatabase, 'schemaName'>, expression: string) =>
  nativeTextSql(database.schemaName).guidKey(expression);

export async function loadPostgresScopedUserData(database: ScopedUserDataDatabase, itemIds: readonly string[], userId?: string | null,
  signal?: AbortSignal): Promise<UserDataRow[]> {
  if (!itemIds.length) return [];
  if (userId == null) return database.rows('UserData', { whereIn: { ItemId: itemIds }, ...(signal && { signal }) });
  const text = `SELECT * FROM ${postgresTable(database, 'UserData')}
    WHERE "ItemId"=ANY($1::bytea[]) AND ${normalizedGuid(database, '"UserId"')}=$2
    ORDER BY "ItemId", "UserId", "CustomDataKey"`;
  const values = [itemIds.map(nativeTextBytes), String(userId).replaceAll('-', '').toLowerCase()];
  const { rows } = await (signal ? database.client.query({ text, values, signal }) : database.client.query(text, values));
  return decodeRows('UserData', rows);
}

export async function collectPostgresItemDeletionKeys(database: PersistenceDatabase, ids: readonly string[]): Promise<string[]> {
  const requested = [...new Set(ids.map(id => String(id).replaceAll('-', '').toLowerCase()))];
  const plan = buildPostgresItemDeletionPlan(database, {
    text: 'SELECT DISTINCT value AS "Key" FROM unnest($1::text[]) value', values: [requested],
  });
  const result = await database.client.query<{ Key: string }>(plan.text, plan.values);
  return result.rows.map(row => row.Key);
}

function requireScopePlan(plan: RelationalDeletionPlan): void {
  if (!plan || typeof plan.text !== 'string' || !Array.isArray(plan.values)) {
    throw new TypeError('A relational deletion scope requires SQL and bound values.');
  }
}

/** Expand a normalized Key relation without transferring its roots or closure
 * into Node. The caller can materialize this plan at the persistence boundary. */
export function buildPostgresItemDeletionPlan(database: Pick<PersistenceDatabase, 'dialect' | 'schemaName'>,
  requestedPlan: RelationalDeletionPlan): RelationalDeletionPlan {
  requireScopePlan(requestedPlan);
  const ancestor = postgresTable(database, 'AncestorIds');
  const items = postgresTable(database, 'BaseItems');
  return { text: `
    WITH RECURSIVE
    requested("Key") AS (
      SELECT DISTINCT requested."Key" FROM (${requestedPlan.text}) requested
      WHERE requested."Key" IS NOT NULL
    ),
    ancestor_direct("Key") AS (
      SELECT DISTINCT ${normalizedGuid(database, 'ancestor."ItemId"')}
      FROM requested
      JOIN ${ancestor} ancestor
        ON ${normalizedGuid(database, 'ancestor."ParentItemId"')} = requested."Key"
    ),
    ancestor_indirect("Key") AS (
      SELECT DISTINCT ${normalizedGuid(database, 'ancestor."ItemId"')}
      FROM ancestor_direct
      JOIN ${ancestor} ancestor
        ON ${normalizedGuid(database, 'ancestor."ParentItemId"')} = ancestor_direct."Key"
    ),
    initial("Key") AS (
      SELECT "Key" FROM requested
      UNION
      SELECT "Key" FROM ancestor_direct
      UNION
      SELECT "Key" FROM ancestor_indirect
    ),
    related("Key") AS (
      SELECT "Key" FROM initial
      UNION
      SELECT child."Key"
      FROM related parent
      CROSS JOIN LATERAL (
        SELECT ${normalizedGuid(database, 'item."Id"')} AS "Key"
        FROM ${items} item
        WHERE ${normalizedGuid(database, 'item."ParentId"')} = parent."Key"
        UNION
        SELECT ${normalizedGuid(database, 'item."Id"')} AS "Key"
        FROM ${items} item
        WHERE item."OwnerId" IS NOT NULL
          AND ${normalizedGuid(database, 'item."OwnerId"')} = parent."Key"
      ) child
    )
    SELECT "Key"
    FROM related
    ORDER BY "Key" COLLATE "C"`, values: requestedPlan.values };
}

export async function deletePostgresItemRows(database: PersistenceDatabase, relatedIds: readonly string[], {
  retainedItemId, retentionDate
}: RetainedUserDataOptions): Promise<void> {
  const scope = [...new Set(relatedIds.map(id => String(id).replaceAll('-', '').toLowerCase()))];
  return deletePostgresItemRowsFromStableScope(database, {
    text: 'SELECT value AS "Key" FROM unnest($1::text[]) value', values: [scope],
  }, { retainedItemId, retentionDate });
}

/** Keep native retained-data and relation cleanup in the caller's transaction.
 * A scope relation lets maintenance delete one complete batch with bounded IO. */
export async function deletePostgresItemRowsFromPlan(database: ItemDeletionSession, scope: RelationalDeletionPlan, {
  retainedItemId, retentionDate
}: RetainedUserDataOptions): Promise<void> {
  requireScopePlan(scope);
  const relation = q('mm_delete_' + randomUUID().replaceAll('-', ''));
  let failure: unknown;
  try {
    await database.client.query({
      text: `CREATE TEMP TABLE ${relation} AS SELECT DISTINCT scope_keys."Key" FROM (${scope.text}) scope_keys WHERE scope_keys."Key" IS NOT NULL`,
      values: scope.values,
    });
    await database.client.query(`CREATE INDEX ON pg_temp.${relation} ("Key")`);
    return await deletePostgresItemRowsFromStableScope(database, {
      text: `SELECT "Key" FROM pg_temp.${relation}`, values: [],
    }, { retainedItemId, retentionDate });
  } catch (error) { failure = error; throw error; }
  finally {
    try { await database.client.query(`DROP TABLE IF EXISTS pg_temp.${relation}`); }
    catch (cleanupError) {
      if (database.connectionSession && !database.inTransaction) database.discardConnection(cleanupError);
      if (failure) {
        if (failureProperty(cleanupError, 'code') !== '25P02') {
          throw operationFailure([failure, cleanupError], 'PostgreSQL item deletion cleanup failed.');
        }
      } else {
        throw cleanupError;
      }
    }
  }
}

async function deletePostgresItemRowsFromStableScope(database: PersistenceDatabase, scope: RelationalDeletionPlan, {
  retainedItemId, retentionDate
}: RetainedUserDataOptions): Promise<void> {
  const parameter = (offset: number) => `$${scope.values.length + offset}`;
  const userData = postgresTable(database, 'UserData');
  const dateOrder = `CASE WHEN data."LastPlayedDate" IS NULL THEN NULL ELSE
    substring(${nativeTextSql(database.schemaName).projection('data."LastPlayedDate"')} from 1 for 10)
    || substring(${nativeTextSql(database.schemaName).projection('data."LastPlayedDate"')} from 12 for 8)
    || rpad(COALESCE(substring(${nativeTextSql(database.schemaName).projection('data."LastPlayedDate"')} from '\\.([0-9]{1,7})'), ''), 7, '0') END`;

  await database.client.query(`
    WITH scope AS (${scope.text}),
    ranked AS (
      SELECT data."ItemId", data."UserId", data."CustomDataKey",
        row_number() OVER (
          PARTITION BY ${normalizedGuid(database, 'data."UserId"')}, data."CustomDataKey"
          ORDER BY ${dateOrder} COLLATE "C" DESC NULLS LAST,
            data."PlayCount" DESC,
            data."ItemId" ASC,
            data."UserId" ASC
        ) AS position
      FROM ${userData} data
      JOIN scope ON ${normalizedGuid(database, 'data."ItemId"')} = scope."Key"
    )
    DELETE FROM ${userData} data
    USING ranked
    WHERE ranked.position > 1
      AND data."ItemId" = ranked."ItemId"
      AND data."UserId" = ranked."UserId"
      AND data."CustomDataKey" = ranked."CustomDataKey"`, scope.values);

  const retainedKey = String(retainedItemId).replaceAll('-', '').toLowerCase();
  const itemColumn = columnDefinition(tableDefinition('UserData'), 'ItemId');
  const retainedId = encodeValue(itemColumn, retainedItemId, 'postgres');
  // Jellyfin seeds this row through EF. A schema created without the seed still
  // needs the FK target before the first detach. Preserve any imported row.
  await database.client.query(`
    WITH scope AS (${scope.text}),
    incoming AS (
      SELECT DISTINCT ${normalizedGuid(database, 'data."UserId"')} AS "UserKey", data."CustomDataKey"
      FROM ${userData} data
      JOIN scope ON ${normalizedGuid(database, 'data."ItemId"')} = scope."Key"
    ),
    seed AS (
      INSERT INTO ${postgresTable(database, 'BaseItems')}
        ("Id", "Type", "Name", "IsFolder", "IsInMixedFolder", "IsLocked", "IsMovie", "IsRepeat", "IsSeries", "IsVirtualItem")
      SELECT ${parameter(2)}, ${parameter(3)}, ${parameter(4)}, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE
      WHERE EXISTS (SELECT 1 FROM incoming)
      ON CONFLICT ("Id") DO NOTHING
    )
    DELETE FROM ${userData} retained
    USING incoming
    WHERE ${normalizedGuid(database, 'retained."ItemId"')} = ${parameter(1)}
      AND ${normalizedGuid(database, 'retained."UserId"')} = incoming."UserKey"
      AND retained."CustomDataKey" = incoming."CustomDataKey"`, [
    ...scope.values, retainedKey, retainedId, nativeTextBytes('PLACEHOLDER'),
    nativeTextBytes('This is a placeholder item for UserData that has been detached from its original item'),
  ]);

  const retentionColumn = columnDefinition(tableDefinition('UserData'), 'RetentionDate');
  await database.client.query(`
    WITH scope AS (${scope.text})
    UPDATE ${userData} data
    SET "ItemId" = ${parameter(1)}, "RetentionDate" = ${parameter(2)}
    FROM scope
    WHERE ${normalizedGuid(database, 'data."ItemId"')} = scope."Key"`, [
    ...scope.values,
    retainedId,
    encodeValue(retentionColumn, retentionDate, 'postgres'),
  ]);

  for (const table of ['CustomItemDisplayPreferences', 'ItemDisplayPreferences']) {
    await database.client.query(`
      WITH scope AS (${scope.text})
      DELETE FROM ${postgresTable(database, table)} data
      USING scope
      WHERE ${normalizedGuid(database, 'data."ItemId"')} = scope."Key"`, scope.values);
  }

  const linked = postgresTable(database, 'LinkedChildren');
  await database.client.query(`
    WITH scope AS (${scope.text})
    DELETE FROM ${linked} link
    USING scope
    WHERE ${normalizedGuid(database, 'link."ParentId"')} = scope."Key"
      OR ${normalizedGuid(database, 'link."ChildId"')} = scope."Key"`, scope.values);

  const peopleMap = postgresTable(database, 'PeopleBaseItemMap');
  const people = postgresTable(database, 'Peoples');
  await database.client.query(`
    WITH scope AS (${scope.text}),
    candidates AS MATERIALIZED (
      SELECT DISTINCT map."PeopleId"
      FROM ${peopleMap} map
      JOIN scope ON ${normalizedGuid(database, 'map."ItemId"')} = scope."Key"
    )
    DELETE FROM ${people} person
    USING candidates
    WHERE person."Id" = candidates."PeopleId"
      AND NOT EXISTS (
        SELECT 1
        FROM ${peopleMap} remaining
        WHERE remaining."PeopleId" = person."Id"
          AND NOT EXISTS (SELECT 1 FROM scope remaining_scope
            WHERE remaining_scope."Key" = ${normalizedGuid(database, 'remaining."ItemId"')})
      )`, scope.values);

  const items = postgresTable(database, 'BaseItems');
  await database.client.query(`
    WITH scope AS (${scope.text})
    UPDATE ${items} item
    SET "OwnerId" = NULL
    FROM scope
    WHERE ${normalizedGuid(database, 'item."Id"')} = scope."Key"
      AND item."OwnerId" IS NOT NULL`, scope.values);
  await database.client.query(`
    WITH scope AS (${scope.text})
    DELETE FROM ${items} item
    USING scope
    WHERE ${normalizedGuid(database, 'item."Id"')} = scope."Key"`, scope.values);

  // Deleting BaseItems cascades their ItemValuesMap rows before this sweep.
  await deletePostgresOrphanItemValues(database);

  for (const table of ['MediaSegments', 'TrickplayInfos']) {
    await database.client.query(`
      WITH scope AS (${scope.text})
      DELETE FROM ${postgresTable(database, table)} data
      USING scope
      WHERE ${normalizedGuid(database, 'data."ItemId"')} = scope."Key"`, scope.values);
  }
}

export async function findPostgresPeople(database: PersistenceDatabase, people: Iterable<{ Name: string; Type: string | number | null }>): Promise<PersistedPersonRow[]> {
  const table = tableDefinition('Peoples');
  const nameColumn = columnDefinition(table, 'Name');
  const typeColumn = columnDefinition(table, 'PersonType');
  const requested = new Map<string, { nameKey: string; personType: string | number | null }>();
  for (const person of people) {
    encodeValue(nameColumn, person.Name, 'postgres');
    encodeValue(typeColumn, person.Type, 'postgres');
    const personType = person.Type;
    const nameKey = lowerInvariant(person.Name);
    requested.set(JSON.stringify([nameKey, personType]), { nameKey, personType });
  }
  if (!requested.size) return [];
  const entries = [...requested.values()];
  const result = await database.client.query(`
    WITH requested("NameKey", "PersonType") AS (
      SELECT * FROM unnest($1::${postgresColumnType(nameColumn)}[], $2::${postgresColumnType(typeColumn)}[])
    )
    SELECT person."Id", person."Name", person."PersonType"
    FROM requested
    JOIN ${postgresTable(database, 'Peoples')} person
      ON ${q(database.schemaName)}.${q(postgresInvariantLowerFunctionName)}(person."Name") = requested."NameKey"
      AND person."PersonType" IS NOT DISTINCT FROM requested."PersonType"
    ORDER BY person."Id" ASC NULLS FIRST`, [
    entries.map(entry => encodeValue(nameColumn, entry.nameKey, 'postgres')),
    entries.map(entry => encodeValue(typeColumn, entry.personType, 'postgres')),
  ]);
  const rows = decodeRows('Peoples', result.rows);
  return rows.filter(row => entries.some(entry => entry.personType === row.PersonType
    && entry.nameKey === lowerInvariant(row.Name)));
}

function changedRows(count: number | null): bigint {
  if (count === null) throw new TypeError('Cannot convert null to a BigInt');
  return BigInt(count);
}

export async function deletePostgresOrphanItemValues(database: PersistenceDatabase): Promise<bigint> {
  const result = await database.client.query(`
    DELETE FROM ${postgresTable(database, 'ItemValues')} value
    WHERE NOT EXISTS (
      SELECT 1
      FROM ${postgresTable(database, 'ItemValuesMap')} map
      WHERE map."ItemValueId" = value."ItemValueId"
    )`);
  return changedRows(result.rowCount);
}

export async function deletePostgresInheritedItemValueMaps(database: PersistenceDatabase): Promise<bigint> {
  const type = encodeValue(columnDefinition(tableDefinition('ItemValues'), 'Type'), 6, 'postgres');
  const result = await database.client.query(`
    DELETE FROM ${postgresTable(database, 'ItemValuesMap')} map
    USING ${postgresTable(database, 'ItemValues')} value
    WHERE value."ItemValueId" = map."ItemValueId"
      AND value."Type" = $1`, [type]);
  return changedRows(result.rowCount);
}

function normalizedUserDataDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?/u.exec(value);
  return match ? `${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(7, '0')}Z` : value;
}

function compareUserDataWinner(left: UserDataRow, right: UserDataRow): number {
  const leftDate = normalizedUserDataDate(left.LastPlayedDate);
  const rightDate = normalizedUserDataDate(right.LastPlayedDate);
  if (leftDate !== rightDate) {
    if (leftDate === null) return 1;
    if (rightDate === null) return -1;
    return leftDate > rightDate ? -1 : 1;
  }
  const leftCount = Number(left.PlayCount ?? 0), rightCount = Number(right.PlayCount ?? 0);
  if (leftCount !== rightCount) return rightCount - leftCount;
  const leftPos = BigInt(left.PlaybackPositionTicks ?? 0n), rightPos = BigInt(right.PlaybackPositionTicks ?? 0n);
  if (leftPos !== rightPos) return leftPos > rightPos ? -1 : 1;
  return 0;
}

export async function reattachPostgresUserDataRows(database: PersistenceDatabase & { inTransaction?: boolean },
  itemId: string, customDataKeys: Iterable<string>, {
  placeholderId = '00000000-0000-0000-0000-000000000001',
  signal,
}: ReattachUserDataOptions = {}): Promise<UserDataRow[]> {
  signal?.throwIfAborted();
  const table = tableDefinition('UserData');
  const userData = postgresTable(database, 'UserData');
  const columnsSql = table.columns.map(column => q(column.name)).join(', ');
  const itemColumn = columnDefinition(table, 'ItemId');
  const itemType = postgresColumnType(itemColumn);
  const keyColumn = columnDefinition(table, 'CustomDataKey');
  const keyType = postgresColumnType(keyColumn);
  const itemKey = String(itemId).replaceAll('-', '').toLowerCase();
  const placeholderKey = String(placeholderId).replaceAll('-', '').toLowerCase();
  const uniqueKeys = [...new Set(customDataKeys)];
  const encodedKeys = uniqueKeys.map(key => encodeValue(keyColumn, key, 'postgres'));
  const query = (text: string, values: unknown[]) => signal
    ? database.client.query({ text, values, signal }) : database.client.query(text, values);
  if (encodedKeys.length) {
    const encodedItem = encodeValue(itemColumn, itemId, 'postgres');
    const useSavepoint = database.inTransaction === true;
    const savepoint = 'mm_reattach_user_data';
    let conflict = false;
    if (useSavepoint) {
      await database.client.query(`SAVEPOINT ${savepoint}`);
    }
    try {
      signal?.throwIfAborted();
      await query(`
        UPDATE ${userData} data
        SET "ItemId" = $1::${itemType},
          "RetentionDate" = NULL
        WHERE ${normalizedGuid(database, 'data."ItemId"')} = $2
          AND data."CustomDataKey" = ANY($3::${keyType}[])`,
        [encodedItem, placeholderKey, encodedKeys]);
      if (useSavepoint) await database.client.query(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      if (useSavepoint) {
        try {
          await database.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await database.client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Savepoint rollback failed after reattach error.', { cause: error });
        }
      }
      if (failureProperty(error, 'code') !== '23505') throw error;
      conflict = true;
    }
    if (conflict) {
      signal?.throwIfAborted();
      const detachedResult = await query(`
        SELECT ${columnsSql}
        FROM ${userData} data
        WHERE ${normalizedGuid(database, 'data."ItemId"')} = $1
          AND data."CustomDataKey" = ANY($2::${keyType}[])
        ORDER BY data."ItemId", data."UserId", data."CustomDataKey"`, [placeholderKey, encodedKeys]);
      signal?.throwIfAborted();
      const detached = decodeRows('UserData', detachedResult.rows);
      if (detached.length) {
        const existingResult = await query(`
          SELECT ${columnsSql}
          FROM ${userData} data
          WHERE ${normalizedGuid(database, 'data."ItemId"')} = $1
          ORDER BY data."ItemId", data."UserId", data."CustomDataKey"`, [itemKey]);
        signal?.throwIfAborted();
        const existing = decodeRows('UserData', existingResult.rows);
        const byUser = new Map<string, UserDataRow[]>();
        for (const row of [...detached, ...existing]) {
          const userKey = String(row.UserId).replaceAll('-', '').toLowerCase();
          const group = byUser.get(userKey);
          if (group) group.push(row);
          else byUser.set(userKey, [row]);
        }
        const reconciled: (UserDataRow & PostgresRow)[] = [];
        for (const group of byUser.values()) {
          const [winner] = [...group].sort(compareUserDataWinner);
          const mergedKeys = [...new Set([...uniqueKeys, ...group.map(row => row.CustomDataKey)])];
          for (const key of mergedKeys) {
            reconciled.push({
              ...winner,
              ItemId: itemId,
              CustomDataKey: key,
              RetentionDate: null,
            });
          }
        }
        await query(`
          DELETE FROM ${userData} data
          WHERE ${normalizedGuid(database, 'data."ItemId"')} = $1
            AND data."CustomDataKey" = ANY($2::${keyType}[])`, [placeholderKey, encodedKeys]);
        signal?.throwIfAborted();
        if (existing.length) {
          await query(`
            DELETE FROM ${userData} data
            WHERE ${normalizedGuid(database, 'data."ItemId"')} = $1`, [itemKey]);
          signal?.throwIfAborted();
        }
        if (reconciled.length) {
          const chunkSize = 500;
          for (let offset = 0; offset < reconciled.length; offset += chunkSize) {
            signal?.throwIfAborted();
            const batch = reconciled.slice(offset, offset + chunkSize);
            const values: PostgresParameter[] = [];
            const tuples = batch.map(row => `(${table.columns.map(column => {
              values.push(encodeValue(column, row[column.name], 'postgres'));
              return `$${values.length}`;
            }).join(', ')})`);
            await query(`
              INSERT INTO ${userData} (${columnsSql})
              VALUES ${tuples.join(', ')}`, values);
          }
        }
      }
    }
  }
  signal?.throwIfAborted();
  const attached = await query(`
    SELECT ${columnsSql}
    FROM ${userData} data
    WHERE ${normalizedGuid(database, 'data."ItemId"')} = $1
    ORDER BY data."ItemId", data."UserId",
      data."CustomDataKey"`, [itemKey]);
  signal?.throwIfAborted();
  return decodeRows('UserData', attached.rows);
}
