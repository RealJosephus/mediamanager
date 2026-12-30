import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { postgresExcludeAlternateVersions, postgresExcludeOwnedItems } from '../database/postgres-query-expressions.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage, visitPostgresItemPages,
  visitPostgresItemPlanPages } from '../database/postgres-item-query.js';
import { cleanValue, libraryError } from './records.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemPageOptions, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type EpisodeCandidate = Pick<NativeItemEntity, 'Name' | 'ParentIndexNumber' | 'IndexNumber'>;
type ProgramVisitor = Parameters<typeof visitPostgresItemPages>[3];
type LiveTvQueryScope = Pick<ItemPageOptions, 'userId' | 'visibility' | 'signal'> & { rootId?: string };
type ChannelQuery = PostgresItemQuery & { enablefavoritesorting?: boolean; addcurrentprogram?: boolean;
  guidecategories?: readonly string[] };
type RecommendedQueryScope = LiveTvQueryScope & { configuration?: { DisableLiveTvChannelUserDataName?: boolean } };

/** Match only this guide page against physical episodes under the named series. */
export async function queryPostgresExistingRecordingEpisodes(database: PostgresDatabase, programs: readonly EpisodeCandidate[],
  { signal }: { signal?: AbortSignal } = {}): Promise<Set<number>> {
  if (programs.length > 128) throw new TypeError('Recording episode checks require a batch of at most 128 programs.');
  const ordinals = [], names = [], seasons = [], episodes = [];
  for (const [ordinal, program] of programs.entries()) {
    if (program.ParentIndexNumber == null || program.IndexNumber == null) continue;
    ordinals.push(ordinal);
    names.push(program.Name && clrTrim(program.Name) ? nativeTextBytes(cleanValue(program.Name)) : null);
    seasons.push(program.ParentIndexNumber);
    episodes.push(program.IndexNumber);
  }
  if (!ordinals.length) return new Set();
  const sql = nativeTextSql(database.schemaName);
  const items = `${q(database.schemaName)}.${q('BaseItems')}`, ancestors = `${q(database.schemaName)}.${q('AncestorIds')}`;
  const leaf = (alias: string) => `substring(${sql.projection(`${alias}."Type"`)} from '[^.]+$')`;
  const eligible = (alias: string) => `${postgresExcludeOwnedItems(alias)} AND ${postgresExcludeAlternateVersions(database.schemaName, items, alias)}`;
  const result = await database.client.query<{ ordinal: number }>({ text: `SELECT request.ordinal
    FROM unnest($1::integer[], $2::bytea[], $3::integer[], $4::integer[]) AS request(ordinal, name, season, episode)
    WHERE EXISTS (
      SELECT 1 FROM ${items} episode
      JOIN ${ancestors} ancestor ON ${sql.guidLower('ancestor."ItemId"')} = ${sql.guidLower('episode."Id"')}
      JOIN ${items} series ON ${sql.guidKey('series."Id"')} = ${sql.guidKey('ancestor."ParentItemId"')}
      WHERE ${leaf('episode')} = 'Episode' AND episode."IsVirtualItem" IS FALSE
        AND episode."ParentIndexNumber" = request.season AND episode."IndexNumber" = request.episode
        AND ${eligible('episode')}
        AND ${leaf('series')} = 'Series' AND (request.name IS NULL OR series."CleanName" = request.name)
        AND ${eligible('series')}
    )`, values: [ordinals, names, seasons, episodes], signal });
  return new Set(result.rows.map(row => row.ordinal));
}

export function visitPostgresPrograms(database: PostgresDatabase, query: PostgresItemQuery,
  { rootId, userId, visibility, signal }: LiveTvQueryScope, visit: ProgramVisitor) {
  return visitPostgresItemPages(database, { ...query, includeitemtypes: ['LiveTvProgram'],
    startindex: Math.max(0, query.startindex ?? 0),
    sortby: query.sortby?.length ? query.sortby : ['StartDate'],
    sortorder: query.sortby?.length ? query.sortorder : ['Ascending'] }, {
    scope: { topParentIds: [rootId!] }, userId, visibility, signal, includeOwnedItems: true, includeAlternateVersions: true,
    liveTvSelection: { schema: database.controlSchema, key: 'ChannelId' },
  }, visit);
}

// The guide selects channels carrying any of the requested program categories.
// Apply program visibility before admitting a channel, and page channels only once.
function guideChannels(database: PostgresDatabase, categories: readonly string[], options: ItemPageOptions) {
  const filters: PostgresItemQuery[] = [];
  if (categories.includes('Movie')) filters.push({ ismovie: true });
  if (categories.includes('Series')) filters.push({ isseries: true });
  const tags = categories.filter(value => ['News', 'Sports', 'Kids'].includes(value));
  if (tags.length) filters.push({ tags });
  if (!filters.length) return null;
  const values: unknown[] = [];
  const plans = filters.map(filter => {
    const plan = buildPostgresItemPageQuery(database, { ...filter, includeitemtypes: ['LiveTvProgram'] }, options);
    const offset = values.length;
    values.push(...plan.values);
    const selected = plan.text.replace(/\$(\d+)/gu, (_, index: string) => `$${Number(index) + offset}`);
    return `SELECT item."ChannelId" AS "Id" FROM (${selected}) program
      JOIN ${q(database.schemaName)}.${q('BaseItems')} item ON program."Id" = item."Id"
      WHERE item."ChannelId" IS NOT NULL`;
  });
  return { text: plans.join(' UNION ALL '), values };
}

function channelSelection(database: PostgresDatabase, query: ChannelQuery,
  { rootId, userId, visibility, signal }: LiveTvQueryScope = {}) {
  const { enablefavoritesorting: _favoriteSorting, addcurrentprogram: _currentProgram, guidecategories, ...filters } = query;
  const options = { scope: { topParentIds: [rootId!] }, userId, visibility, signal, includeOwnedItems: true, includeAlternateVersions: true };
  return { filters: { ...filters, includeitemtypes: ['LiveTvChannel'] }, options: {
    liveTvSelection: { schema: database.controlSchema, key: 'Id' as const, orderIndex: query.sortby?.indexOf('DefaultChannelOrder') },
    ...options, itemIdsPlan: guidecategories?.length ? guideChannels(database, guidecategories, options) : null,
  } };
}

export function liveTvChannelTagPlan(database: PostgresDatabase, query: ChannelQuery, scope: LiveTvQueryScope) {
  // The list's sort and window belong to the distinct labels, not the channels.
  const { filters, options } = channelSelection(database, { tagids: query.tagids, guidecategories: query.guidecategories,
    isfavorite: query.isfavorite, likes: query.likes }, scope);
  return buildPostgresItemPageQuery(database, filters, options);
}

export async function queryPostgresChannels(database: PostgresDatabase, query: ChannelQuery, scope: LiveTvQueryScope = {}) {
  const sortby = [...(query.sortby ?? [])], sortorder = sortby.map(() => query.sortorder?.[0] ?? 'Ascending');
  if (query.enablefavoritesorting) { sortby.unshift('IsFavoriteOrLiked'); sortorder.unshift('Descending'); }
  sortby.push('SortName'); sortorder.push('Ascending');
  const { filters, options } = channelSelection(database, query, scope);
  const index = sortby.indexOf('DefaultChannelOrder');
  if (index >= 0) {
    options.liveTvSelection.orderIndex = index;
    for (let i = 0; i < sortby.length; i++) if (sortby[i] === 'DefaultChannelOrder') sortby[i] = 'SortName';
  }
  return queryPostgresItemPage(database, { ...filters, startindex: Math.max(0, query.startindex ?? 0), sortby, sortorder }, options);
}

/** The native manager limits one global program window before selecting each channel's first item. */
export async function queryPostgresCurrentPrograms(database: PostgresDatabase, channelIds: readonly string[],
  { rootId, userId, visibility, signal }: LiveTvQueryScope = {}) {
  if (!channelIds.length) return [];
  const now = new Date().toISOString().replace(/Z$/u, '0000Z');
  const window = buildPostgresItemPageQuery(database, { includeitemtypes: ['LiveTvProgram'], channelids: channelIds,
    minenddate: now, maxstartdate: now, sortby: ['StartDate'], sortorder: ['Ascending'], limit: channelIds.length }, {
    scope: { topParentIds: [rootId!] }, userId, visibility, signal, includeOwnedItems: true, includeAlternateVersions: true, includeOrdinal: true,
  });
  const sql = nativeTextSql(database.schemaName);
  const result = await database.client.query<{ Id: Buffer; ChannelId: Buffer }>({ text: `WITH candidates AS (${window.text}), first_programs AS (
    SELECT item."Id", item."ChannelId", row_number() OVER (PARTITION BY ${sql.guidKey('item."ChannelId"')}
      ORDER BY candidates."__ordinal") AS ordinal FROM candidates
    JOIN ${q(database.schemaName)}.${q('BaseItems')} item ON item."Id" = candidates."Id"
  ) SELECT "Id", "ChannelId" FROM first_programs WHERE ordinal = 1`, values: [...window.values], signal });
  return result.rows.map(row => ({ id: decodeNativeTextBytes(row.Id), channelId: decodeNativeTextBytes(row.ChannelId) }));
}

/** The repository window and recommendation manager's stable scoring stay in SQL. */
export function visitPostgresRecommendedPrograms(database: PostgresDatabase, query: PostgresItemQuery, {
  rootId, userId, visibility, signal, configuration = {},
}: RecommendedQueryScope, visit: ProgramVisitor) {
  const options = { scope: { topParentIds: [rootId!] }, userId, visibility, signal,
    liveTvSelection: { schema: database.controlSchema, key: 'ChannelId' as const },
    includeOwnedItems: true, includeAlternateVersions: true, includeOrdinal: true };
  const baseQuery = { ...query, includeitemtypes: ['LiveTvProgram'], sortby: ['StartDate'], sortorder: ['Ascending'] };
  if (query.isairing !== true) return visitPostgresItemPages(database, baseQuery, options, visit);
  const limitValue = query.limit, positiveLimit = limitValue !== undefined && limitValue > 0;
  const base = buildPostgresItemPageQuery(database, { ...baseQuery, startindex: 0,
    limit: positiveLimit ? Math.max((limitValue * 4) | 0, 200) : undefined }, options);
  const values = [...base.values], bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const sql = nativeTextSql(database.schemaName);
  const items = `${q(database.schemaName)}.${q('BaseItems')}`, data = `${q(database.schemaName)}.${q('UserData')}`;
  const same = (left: string, right: string) => `${sql.guidKey(left)} = ${sql.guidKey(right)}`;
  const guid = sql.guidKey('channel."Id"');
  const idKey = `substring(${guid} from 1 for 8) || '-' || substring(${guid} from 9 for 4) || '-'
    || substring(${guid} from 13 for 4) || '-' || substring(${guid} from 17 for 4) || '-' || substring(${guid} from 21 for 12)`;
  const namedKey = sql.fromProjection(`'TvChannel-' || COALESCE(${sql.projection('channel."Name"')}, '')`);
  const user = bind(userId ? nativeTextBytes(userId) : null);
  const channelNameKey = bind(configuration.DisableLiveTvChannelUserDataName === false);
  const tag = (name: string) => `EXISTS (SELECT 1 FROM unnest(string_to_array(${sql.projection('program."Tags"')}, '|')) tag(value)
    WHERE ${sql.ordinalIgnoreCaseKey(sql.fromProjection('tag.value'))} = ${sql.ordinalIgnoreCaseKey(bind(nativeTextBytes(name)))})`;
  const live = tag('Live');
  const rawScore = `(CASE WHEN ${live} THEN 1 ELSE 0 END
    + CASE WHEN program."IsSeries" IS TRUE AND program."IsRepeat" IS NOT TRUE THEN 1 ELSE 0 END
    + CASE WHEN channel."Id" IS NULL THEN 0 ELSE COALESCE(channel_data."PlayCount", 0)::bigint
      + CASE WHEN channel_data."Rating" IS NULL THEN 0 WHEN channel_data."Rating" >= 6.5 THEN 2 ELSE -2 END
      + CASE WHEN channel_data."IsFavorite" IS TRUE THEN 3 ELSE 0 END END)`;
  const limit = positiveLimit ? ` LIMIT ${bind(limitValue)}` : '';
  const text = `WITH source AS (${base.text}), scored AS (
      SELECT program."Id", source."__ordinal", substring(${sql.projection('program."StartDate"')} from 1 for 10) AS day,
        ${rawScore} AS raw_score, channel."Id" IS NOT NULL AS needs_user,
        COALESCE(${sql.guidKey('program."ChannelId"')}, '') IN ('', '${'0'.repeat(32)}') AS empty_channel,
        channel_data."Rating" < 0 OR channel_data."Rating" > 10 AS invalid_rating
      FROM source JOIN ${items} program ON program."Id" = source."Id"
      LEFT JOIN ${items} channel ON ${same('channel."Id"', 'program."ChannelId"')}
      LEFT JOIN LATERAL (SELECT entry."PlayCount", entry."Rating", entry."IsFavorite" FROM ${data} entry
        WHERE ${same('entry."ItemId"', 'channel."Id"')} AND ${same('entry."UserId"', user + '::bytea')}
        ORDER BY CASE WHEN ${channelNameKey}::boolean AND entry."CustomDataKey" = ${namedKey} THEN 0
          WHEN entry."CustomDataKey" = ${sql.fromProjection(idKey)} THEN 1 ELSE 2 END, entry."CustomDataKey" LIMIT 1
      ) channel_data ON TRUE
    ), ordered AS (
      SELECT "Id", row_number() OVER (ORDER BY day COLLATE "C", CASE WHEN raw_score > 2147483647 THEN raw_score - 4294967296
        WHEN raw_score < -2147483648 THEN raw_score + 4294967296 ELSE raw_score END DESC, "__ordinal") AS ordinal
      FROM scored
    ), page AS (SELECT * FROM ordered ORDER BY ordinal${limit}), total AS (
      SELECT count(*) AS "TotalRecordCount", bool_or(needs_user) AS needs_user, bool_or(empty_channel) AS empty_channel,
        bool_or(invalid_rating) AS invalid_rating FROM scored
    ) SELECT page."Id", total.* FROM total LEFT JOIN page ON TRUE ORDER BY page.ordinal NULLS LAST`;
  return visitPostgresItemPlanPages(database, { text, values,
    limit: positiveLimit ? limitValue : undefined, startIndex: query.startindex ?? 0 }, {
    ...options,
    validateSelection: selection => {
      if (selection?.empty_channel || selection?.invalid_rating || !userId && selection?.needs_user) {
        throw libraryError(400, 'Invalid recommendation user or channel data.');
      }
    },
  }, visit);
}
