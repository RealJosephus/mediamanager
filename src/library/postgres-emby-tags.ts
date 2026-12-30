import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import { queryNamePrefixes } from '../database/postgres-name-prefixes.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { quoteIdentifier as q } from '../database/model.js';
import { cleanValue, dtoId, idKey } from './records.js';
import type { ItemDto } from './dto-contracts.js';
import { linkedFieldName } from '../metadata/fields.js';
import type { EmbyTagPage } from './query.js';

interface TagRow { id: Buffer; name: Buffer }
const pair = (row: TagRow) => ({ Name: decodeNativeTextBytes(row.name), Id: dtoId(decodeNativeTextBytes(row.id)) });

// Emby uses linked records for tags. Resolve the real ItemValues keys once per
// visible page. Reading a DTO must not create missing relations in an imported library.
export async function attachEmbyMetadata(db: PostgresDatabase, items: readonly ItemDto[], signal?: AbortSignal) {
  signal?.throwIfAborted();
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
    const { rows } = await db.client.query<TagRow>({ text: `SELECT "ItemValueId" AS id, "Value" AS name
      FROM ${q(db.schemaName)}."ItemValues" WHERE "Type" = 4 AND "Value" = ANY($1::bytea[])`,
    values: [Array.from(names, name => nativeTextBytes(name))], signal });
    for (const row of rows) {
      const { Id, Name } = pair(row);
      ids.set(Name, Id);
    }
  }
  for (const [item, tags] of entries) {
    item.TagItems = tags.map(Name => ids.has(Name) ? { Name, Id: ids.get(Name)! } : { Name });
  }
}

// The linked label is a non-folder name with no media streams, tags, genres,
// release date or play state. Parent and item-type restrictions instead scope
// the set of linked media, and must still pass through the user's item plan.
const mediaScope = new Set(['userid', 'parentid', 'includeitemtypes', 'excludeitemtypes']);
const missingLists = new Set(['genres', 'studios', 'tags', 'years', 'officialratings', 'mediatypes', 'artists', 'albums']);
const missingIds = new Set(['tagids', 'genreids', 'studioids', 'artistids', 'albumids', 'personids']);
const absent = new Set(['isfolder', 'isplayed', 'isfavorite', 'hasoverview', 'hasofficialrating', 'hasparentalrating']);

export function embyTagScope(input: URLSearchParams) {
  const media = new URLSearchParams();
  let matches = true, nested = false;
  for (const [name, raw] of input) {
    const key = name.toLowerCase(), value = raw.trim();
    if (!value) continue;
    if (key === 'includeitemtypes') {
      const types = value.split(',').filter(type => type.trim().toLowerCase() !== 'tag');
      if (types.length) media.append(key, types.join(','));
    } else if (mediaScope.has(key)) media.append(key, value);
    else if (key === 'recursive') nested = value.toLowerCase() === 'true';
    else if (missingLists.has(key) || key === 'isairing') matches = false;
    else if (missingIds.has(key) && value.split(',').some(id => !/^(?:0|-|\s)*$/.test(id))) matches = false;
    else if (absent.has(key) && value.toLowerCase() === 'true') matches = false;
    else if (key === 'filters' && value.split(',').some(state =>
      /^(?:isfolder|isplayed|isfavorite|isresumable|likes|dislikes|isfavoriteorlikes)$/i.test(state.trim()))) matches = false;
  }
  // Label records are not direct children of an individual folder.
  if (media.has('parentid') && !nested) matches = false;
  return { media, matches };
}

// The media plan already includes the requesting account's library and parental
// policies. Filter, group and page the linked tag values inside that same read.
function tagSelection(db: PostgresDatabase, plan: ItemQuerySql, page: EmbyTagPage) {
  const sql = nativeTextSql(db.schemaName), schema = q(db.schemaName);
  const values = [...plan.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const clean = `${sql.projection('tag."CleanValue"')} COLLATE "C"`;
  const conditions = ['tag."Type" = 4', 'tag."Value" IS NOT NULL', 'octet_length(tag."Value") > 0'];
  if (page.ids) conditions.push(`${sql.guidKey('tag."ItemValueId"')} = ANY(${bind(page.ids.map(idKey))}::text[])`);
  if (page.mediaIds?.length) conditions.push(`${sql.guidKey('link."ItemId"')} = ANY(${bind(page.mediaIds.map(idKey))}::text[])`);
  if (page.searchTerm) {
    // The full-text endpoint needs two characters in the whole query.
    // A one-letter prefix still participates alongside another word.
    if (page.searchTerm.length < 2) return null;
    const terms = [...new Set(cleanValue(page.searchTerm).split(' ').filter(Boolean))];
    if (!terms.length) return null;
    // Match every word prefix, in any order. Padding the value also matches
    // the first word without making punctuation into a LIKE pattern.
    conditions.push(`NOT EXISTS (SELECT 1 FROM unnest(${bind(terms)}::text[]) word(prefix)
      WHERE strpos(' ' || ${clean}, ' ' || word.prefix) = 0)`);
  }
  if (page.startsWith) conditions.push(`starts_with(${clean}, ${bind(cleanValue(page.startsWith))})`);
  if (page.lowerBound) conditions.push(`${clean} >= ${bind(cleanValue(page.lowerBound))}`);
  if (page.upperBound) conditions.push(`${clean} < ${bind(cleanValue(page.upperBound))}`);
  return { text: `WITH visible AS (${plan.text})
    SELECT DISTINCT tag."ItemValueId" AS id, tag."Value" AS name, ${clean} AS sort_name,
      creation.position AS label_position
    FROM visible
    JOIN ${schema}."ItemValuesMap" link ON ${sql.guidKey('link."ItemId"')} = ${sql.guidKey('visible."Id"')}
    JOIN ${schema}."ItemValues" tag ON ${sql.guidKey('tag."ItemValueId"')} = ${sql.guidKey('link."ItemValueId"')}
    JOIN ${q(db.controlSchema)}."item_value_order" creation ON creation.value_id = tag."ItemValueId"
    WHERE ${conditions.join(' AND ')}`, values };
}

export async function queryEmbyTagPrefixes(db: PostgresDatabase, plan: ItemQuerySql, page: EmbyTagPage, signal?: AbortSignal) {
  const selection = tagSelection(db, plan, page);
  return selection ? queryNamePrefixes(db, selection, signal) : [];
}

export async function queryEmbyTags(db: PostgresDatabase, plan: ItemQuerySql, page: EmbyTagPage, signal?: AbortSignal) {
  const selection = tagSelection(db, plan, page);
  if (!selection) return { Items: [], TotalRecordCount: 0 };
  const { values } = selection;
  const bind = (value: unknown) => '$' + values.push(value);
  const direction = page.descending ? 'DESC' : 'ASC';
  const sorted = !page.searchTerm && (page.sortBy === 'sortname' || page.sortBy === 'name');
  const order = sorted ? `sort_name ${direction}, name ${direction}, label_position` : 'label_position';
  const start = bind(page.startIndex), limit = bind(page.limit ?? null);
  // 4.9 derives an unpaged total from the result, regardless of the count
  // switch. A paginated full-text search never issues a separate count.
  const unpaged = page.startIndex === 0 && page.limit == null;
  const count = !unpaged && page.enableTotalRecordCount && !page.searchTerm;
  const text = `WITH labels AS (${selection.text}), requested AS (
      SELECT * FROM labels ORDER BY ${order} OFFSET ${start} LIMIT ${limit}
    ), counts AS (SELECT ${count ? 'count(*)::integer AS total FROM labels' : '0::integer AS total'})
    SELECT id, name, CASE WHEN total > ${start} THEN total ELSE 0 END AS total
    FROM counts LEFT JOIN requested ON true ORDER BY ${order}`;
  const { rows } = await db.client.query<{ id: Buffer | null; name: Buffer | null; total: number }>({ text, values, signal });
  const items = rows.flatMap(({ id, name }) => id && name ? [pair({ id, name })] : []);
  return { Items: items, TotalRecordCount: unpaged ? items.length : rows[0]?.total ?? 0 };
}
