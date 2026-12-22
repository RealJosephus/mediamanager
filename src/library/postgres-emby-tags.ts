import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { cleanValue, dtoId } from './records.js';
import type { ItemDto } from './dto-contracts.js';
import { linkedFieldName } from '../metadata/fields.js';
import type { EmbyTagPage } from './query.js';

interface TagRow { id: Buffer; name: Buffer }
const pair = (row: TagRow) => ({ Name: decodeNativeTextBytes(row.name), Id: dtoId(decodeNativeTextBytes(row.id)) });

// Emby uses linked records for tags. Resolve the real ItemValues keys once per
// visible page. Reading a DTO must not create missing relations in an imported library.
export async function attachEmbyMetadata(db: PostgresDatabase, items: readonly ItemDto[]) {
  const names = new Set<string>();
  const entries = new Map<ItemDto, string[]>();
  for (const item of items) {
    // Emby Web uses SortName as the editable title. Preserve the exact spelling
    // of an explicit override without changing Jellyfin's normalized sort key.
    if (item.ForcedSortName && Object.hasOwn(item, 'SortName')) item.SortName = item.ForcedSortName;
    if (item.LockedFields) item.LockedFields = item.LockedFields.map(linkedFieldName);
    if (item.Trickplay instanceof Map && item.Trickplay.size) item.HasThumbnailSet = true;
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
      JOIN ${schema}."ItemValuesMap" link ON ${sql.guidKey('link."ItemId"')} = ${sql.guidKey('visible."Id"')}
      JOIN ${schema}."ItemValues" tag ON ${sql.guidKey('tag."ItemValueId"')} = ${sql.guidKey('link."ItemValueId"')}
      WHERE ${conditions.join(' AND ')}
    )
    SELECT id, name FROM labels ORDER BY ${order} OFFSET ${bind(page.startIndex)} LIMIT ${bind(page.limit ?? null)}`;
  const { rows } = await db.client.query<TagRow>(text, values);
  // The 4.9.1.0 Tags endpoint always sends zero, even for EnableTotalRecordCount=true.
  return { Items: rows.map(pair), TotalRecordCount: 0 };
}
