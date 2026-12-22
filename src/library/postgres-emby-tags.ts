import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { cleanValue, dtoId } from './records.js';
import type { ItemDto } from './dto-contracts.js';
import type { EmbyTagPage } from './query.js';

interface TagRow { id: Buffer; name: Buffer }
type PageRow = { total: number; id: Buffer | null; name: Buffer | null };
const pair = (row: TagRow) => ({ Name: decodeNativeTextBytes(row.name), Id: dtoId(decodeNativeTextBytes(row.id)) });

// Emby uses linked records for tags. Resolve the real ItemValues keys once per
// visible page. Reading a DTO must not create missing relations in an imported library.
export async function attachEmbyTags(db: PostgresDatabase, items: readonly ItemDto[]) {
  const names = new Set<string>();
  const entries = new Map<ItemDto, string[]>();
  for (const item of items) {
    if (!Array.isArray(item.Tags)) continue;
    const tags = item.Tags.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
    for (const tag of tags) names.add(tag);
    entries.set(item, tags);
  }
  const ids = new Map<string, string>();
  if (names.size) {
    const { rows } = await db.client.query<TagRow>(`SELECT "ItemValueId" AS id, "Value" AS name
      FROM ${q(db.schemaName)}."ItemValues" WHERE "Type" = 4 AND "Value" = ANY($1::bytea[])`,
    [Array.from(names, name => nativeTextBytes(name))]);
    for (const row of rows) {
      const { Id, Name } = pair(row);
      ids.set(Name, Id);
    }
  }
  for (const [item, tags] of entries) {
    item.TagItems = tags.map(Name => ids.has(Name) ? { Name, Id: ids.get(Name)! } : { Name });
  }
}

// The media plan already includes the requesting account's library and parental
// policies. Filter, group and page the linked tag values inside that same read.
export async function queryEmbyTags(db: PostgresDatabase, plan: ItemQuerySql, page: EmbyTagPage) {
  const sql = nativeTextSql(db.schemaName), schema = q(db.schemaName);
  const values = [...plan.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const clean = `${sql.projection('tag."CleanValue"')} COLLATE "C"`;
  const conditions = ['tag."Type" = 4', 'tag."Value" IS NOT NULL', 'octet_length(tag."Value") > 0'];
  if (page.searchTerm) conditions.push(`strpos(${clean}, ${bind(cleanValue(page.searchTerm))}) > 0`);
  if (page.startsWith) conditions.push(`starts_with(${clean}, ${bind(cleanValue(page.startsWith))})`);
  if (page.lowerBound) conditions.push(`${clean} >= ${bind(cleanValue(page.lowerBound))}`);
  if (page.upperBound) conditions.push(`${clean} < ${bind(cleanValue(page.upperBound))}`);
  const direction = page.descending ? 'DESC' : 'ASC';
  const order = `sort_name ${direction}, name ${direction}, id ${direction}`;
  const text = `WITH visible AS (${plan.text}), labels AS (
      SELECT DISTINCT tag."ItemValueId" AS id, tag."Value" AS name, ${clean} AS sort_name
      FROM visible
      JOIN ${schema}."ItemValuesMap" link ON link."ItemId" = visible."Id"
      JOIN ${schema}."ItemValues" tag ON tag."ItemValueId" = link."ItemValueId"
      WHERE ${conditions.join(' AND ')}
    )
    SELECT total, id, name FROM
      (${page.count ? 'SELECT count(*)::int AS total FROM labels' : 'SELECT 0 AS total'}) totals
    LEFT JOIN (SELECT * FROM labels ORDER BY ${order} OFFSET ${bind(page.startIndex)} LIMIT ${bind(page.limit ?? null)}) page ON true
    ORDER BY ${order}`;
  const { rows } = await db.client.query<PageRow>(text, values);
  return { Items: rows.flatMap(({ id, name }) => id && name ? [pair({ id, name })] : []),
    TotalRecordCount: rows[0]?.total ?? 0 };
}
