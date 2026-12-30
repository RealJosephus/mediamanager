import { nativeTextProjection, nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { postgresAllowedTagRoot } from '../database/postgres-query-expressions.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import path from 'node:path';
import { quoteIdentifier as q } from '../database/model.js';
import { postgresCleanValueFunctionName, postgresNativeJsonGuidKeyFunctionName,
  postgresSafeNativeItemDataFunctionName } from '../database/postgres-runtime-schema.js';
import { cleanValue, guid, idKey, mapRecord, nonemptyId, parentalTagKeys, sameId } from './records.js';
import { loadPostgresNavigationRows, loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { hasManagedPlaylistAccess, visibleLibrary } from './permissions.js';
import { nativePathWithin, sameNativePath } from './native-path.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LibraryRepositoryRow } from './postgres-library-query.js';
import type { LibraryAccessUser, RatedItem } from './permissions.js';
import type { LibraryOptionsMap } from './options.js';

type Text = string | null | undefined;
type PlaylistSqlDatabase = Pick<PostgresDatabase, 'schemaName' | 'dialect'>;
type SqlBind = (value: unknown) => string;
type PlaylistRepositoryItem = LibraryRepositoryRow | NativeItemEntity | null | undefined;
type PlaylistAccessItem = Pick<RatedItem, 'Id' | 'Type' | 'Path' | 'OpenAccess' | 'OwnerUserId' | 'Shares'> & {
  NativeType?: string | null;
};
type PlaylistAccessReference = PlaylistRepositoryItem | PlaylistAccessItem;
type PlaylistNavigationEntity = NativeItemEntity & {
  PhysicalFolderIds?: readonly string[] | null;
  PhysicalLocations?: readonly (string | null)[] | null;
  PhysicalLocationsList?: readonly (string | null)[] | null;
};
export interface PlaylistPathOptions {
  dataPath?: Text;
  alternateDataPaths?: readonly string[];
  programDataPath?: Text;
  metadataPath?: Text;
}
export interface PlaylistVisibility {
  userId: string;
  blockedChannelIds: readonly string[];
  enabledChannelIds: readonly string[] | null;
  allTopParentIds: readonly string[];
  allowedTopParentIds: readonly string[];
  collectionBlockedTopParentIds: readonly string[];
  collectionAllowedTopParentIds: readonly string[];
  blockedTags: readonly string[];
  allowedTags: readonly string[];
  requireAllowedTag?: boolean;
  maxRating: number | null;
  maxSubRating: number | null;
  blockUnratedTypes: readonly (string | number)[];
  checkParentUnrated?: boolean;
}
type PlaylistPageOptions = { visibility?: PlaylistVisibility | null; startIndex?: number | null; limit?: number | null;
  entryRevision?: string; signal?: AbortSignal };
type PlaylistAccessOptions = PlaylistPathOptions & { user?: LibraryAccessUser | null; visibility?: PlaylistVisibility | null; signal?: AbortSignal };
type SqlNumber = bigint | number | string;
type PlaylistPageRow = { ParentId: Buffer | null; SortOrder: SqlNumber | null; ChildId: Buffer | null; ChildType: number | null;
  TotalRecordCount: SqlNumber; EntryId?: string };
type DeletedUserCandidates = { userId?: Text; playlistFolderId?: Text; afterId?: string; limit?: number };
type DeletedUserRow = { Id: Buffer | null; OwnerUserId: string | null; OpenAccess: boolean; Shares: unknown };

function playlistEntity(row: PlaylistRepositoryItem): PlaylistNavigationEntity | null;
function playlistEntity(row: PlaylistAccessReference): PlaylistAccessItem | null;
function playlistEntity(row: PlaylistAccessReference): PlaylistAccessItem | null {
  if (!row) throw new TypeError('Expected a native repository row.');
  return 'NativeType' in row && row.NativeType ? row : mapRecord(row);
}

function table(database: PlaylistSqlDatabase, name: string) {
  if (database?.dialect !== 'postgres') throw new TypeError('PostgreSQL playlist queries require PostgreSQL.');
  return `${q(database.schemaName)}.${q(name)}`;
}

function uniqueIds(ids: readonly unknown[]) {
  return [...new Map(ids.filter(nonemptyId).map(id => [idKey(id), id])).values()];
}

function idVariants(id: unknown) {
  return [...new Set([guid(id), idKey(id)])];
}

const leafType = (database: PlaylistSqlDatabase, alias: string) => `substring(${nativeTextSql(database.schemaName).projection(`${alias}."Type"`)} from '[^.]+$')`;

export function editableListPredicate(database: PlaylistSqlDatabase, userId: Text, canManageCollections: boolean, bind: SqlBind) {
  const collection = canManageCollections ? `${leafType(database, 'i')} = 'BoxSet'` : 'FALSE';
  if (!userId) return collection;
  const user = bind(idKey(userId));
  const key = (expression: string) => `${q(database.schemaName)}.${q(postgresNativeJsonGuidKeyFunctionName)}(${expression})`;
  return `(${collection} OR (${leafType(database, 'i')} = 'Playlist' AND EXISTS (
    SELECT 1 FROM (SELECT ${q(database.schemaName)}.${q(postgresSafeNativeItemDataFunctionName)}(
      i."Type", i."Data") AS data) list
    WHERE ${key("list.data -> 'OwnerUserId'")} = ${user} OR EXISTS (
      SELECT 1 FROM json_array_elements(CASE WHEN json_typeof(list.data -> 'Shares') = 'array'
        THEN list.data -> 'Shares' ELSE '[]'::json END) share
      WHERE ${key("share -> 'UserId'")} = ${user} AND share ->> 'CanEdit' = 'true'
    )
  )))`;
}

/** Native managed-playlist sharing gate, embedded before SQL count and paging. */
export function postgresPlaylistSharingPredicate(database: PlaylistSqlDatabase, options: PlaylistPathOptions & { userId?: Text }, bind: SqlBind, alias = 'i') {
  const { roots, tokens, legacyRoots } = playlistPathRoots(options);
  if (!options.userId || !roots.length) return 'TRUE';
  const sql = nativeTextSql(database.schemaName);
  const rawPath = sql.projection(`${alias}."Path"`);
  const slash = tokens.length || legacyRoots.length ? bind('\\') : null;
  const branches = tokens.map(([token, root]) => {
    const suffix = `substring(${rawPath} from ${token.length + 1})`;
    return `WHEN lower(left(${rawPath}, ${token.length})) = ${bind(token)}::text
      AND (char_length(${rawPath}) = ${token.length} OR left(${suffix}, 1) IN ('/', ${slash}::text))
      THEN ${bind(nativeTextProjection(root))}::text || replace(${suffix}, ${slash}::text, '/')`;
  });
  for (const root of legacyRoots) {
    const prefix = bind(nativeTextProjection(root));
    const length = `char_length(${prefix}::text)`;
    const suffix = `substring(${rawPath} from ${length} + 1)`;
    branches.push(`WHEN left(${rawPath}, ${length}) = ${prefix}::text AND left(${suffix}, 1) = ${slash}::text
      THEN ${prefix}::text || replace(${suffix}, ${slash}::text, '/')`);
  }
  const expandedPath = branches.length ? `CASE ${branches.join('\n')} ELSE ${rawPath} END` : rawPath;
  const bytes = 'playlist_path.value';
  const managed = roots.map(root => {
    const parent = `${bind(nativeTextBytes(root))}::bytea`;
    return `(${sql.pathWithin(bytes, parent)} AND ${sql.pathKey(bytes)} <> ${sql.pathKey(parent)})`;
  }).join(' OR ');
  const user = bind(idKey(options.userId));
  const guidKey = (expression: string) => `${q(database.schemaName)}.${q(postgresNativeJsonGuidKeyFunctionName)}(${expression})`;
  return `(${leafType(database, alias)} <> 'Playlist' OR EXISTS (
    SELECT 1 FROM (SELECT ${sql.fromProjection(expandedPath)} AS value) playlist_path
    CROSS JOIN LATERAL (SELECT ${q(database.schemaName)}.${q(postgresSafeNativeItemDataFunctionName)}(
      ${alias}."Type", ${alias}."Data") AS data) playlist_document
    WHERE NOT COALESCE((${managed}), FALSE) OR CASE
      WHEN playlist_document.data ->> 'OpenAccess' = 'true' THEN TRUE
      WHEN ${guidKey("playlist_document.data -> 'OwnerUserId'")} = ${user} THEN TRUE
      ELSE EXISTS (SELECT 1 FROM json_array_elements(
          CASE WHEN json_typeof(playlist_document.data -> 'Shares') = 'array'
            THEN playlist_document.data -> 'Shares' ELSE '[]'::json END
        ) share
        WHERE ${guidKey("share -> 'UserId'")} = ${user})
    END
  ))`;
}

function physicalFolderIds(collection: PlaylistNavigationEntity, items: readonly PlaylistNavigationEntity[], byId: ReadonlyMap<string, PlaylistNavigationEntity>) {
  if (collection.PhysicalFolderIds?.length) return collection.PhysicalFolderIds;
  const locations = [...(collection.PhysicalLocations ?? []), ...(collection.PhysicalLocationsList ?? [])];
  const ids = [];
  for (const location of locations) {
    const matches = items.filter(candidate => candidate.IsFolder && candidate.Type !== 'CollectionFolder'
      && sameNativePath(candidate.Path, location));
    const physical = matches.find(candidate => byId.get(idKey(candidate.ParentId))?.Type === 'AggregateFolder')
      ?? matches.find(candidate => sameId(candidate.Id, candidate.TopParentId)) ?? matches[0];
    if (physical) ids.push(physical.Id);
  }
  return ids;
}

function searchIds(ids: readonly unknown[]) {
  return [...new Set(ids.filter(nonemptyId).flatMap(idVariants))];
}

/** Build the small policy frame consumed by the relational playlist selector. */
export function buildPostgresPlaylistVisibility(navigationRows: readonly PlaylistRepositoryItem[], user: LibraryAccessUser | null | undefined,
  libraryOptions?: LibraryOptionsMap): Readonly<PlaylistVisibility> | null {
  if (!user) return null;
  const items = navigationRows.map(row => playlistEntity(row)).filter(item => item !== null);
  const byId = new Map(items.map(item => [idKey(item.Id), item]));
  const collections = items.filter(item => item.Type === 'CollectionFolder');
  const allTopParentIds = [];
  const allowedTopParentIds = [];
  const collectionBlockedTopParentIds = [];
  const collectionAllowedTopParentIds = [];
  const blockedTags = parentalTagKeys(user.Policy!.BlockedTags);
  const allowedTags = parentalTagKeys(user.Policy!.AllowedTags);
  for (const collection of collections) {
    const scopeIds = [collection.Id, ...physicalFolderIds(collection, items, byId)];
    allTopParentIds.push(...scopeIds);
    if (visibleLibrary(collection, user, libraryOptions)) allowedTopParentIds.push(...scopeIds);
    const tags = (collection.Tags ?? []).map(cleanValue);
    if (blockedTags.some(tag => tags.includes(tag))) collectionBlockedTopParentIds.push(...scopeIds);
    if (allowedTags.some(tag => tags.includes(tag))) collectionAllowedTopParentIds.push(...scopeIds);
  }
  const policy = user.Policy!;
  return Object.freeze({
    userId: user.Id,
    blockedChannelIds: (policy.BlockedChannels ?? []).filter(nonemptyId).map(idKey),
    enabledChannelIds: policy.EnableAllChannels === true ? null : (policy.EnabledChannels ?? []).filter(nonemptyId).map(idKey),
    allTopParentIds: searchIds(allTopParentIds),
    allowedTopParentIds: searchIds(allowedTopParentIds),
    collectionBlockedTopParentIds: searchIds(collectionBlockedTopParentIds),
    collectionAllowedTopParentIds: searchIds(collectionAllowedTopParentIds),
    blockedTags,
    allowedTags,
    requireAllowedTag: Boolean(policy.AllowedTags?.length),
    maxRating: user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating ?? null,
    maxSubRating: user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore ?? policy.MaxParentalSubRating ?? null,
    blockUnratedTypes: policy.BlockUnratedItems ?? [],
  });
}

/**
 * Load the finite graph used by playlist operations. The graph contains only
 * navigation entities, explicit operation seeds, requested playlists and the
 * playlists' linked children; it never reads the complete BaseItems table.
 */
export async function loadPostgresPlaylistStateRows(database: PostgresDatabase, {
  ids = [],
}: { ids?: readonly unknown[] } = {}) {
  const requestedIds = uniqueIds(ids);
  const requestedRows = await loadPostgresRowsByIds(database, requestedIds);
  const navigationRows = await loadPostgresNavigationRows(database);
  return loadPostgresPageGraph(database, requestedRows, navigationRows, { includeManualLinks: true });
}

export async function postgresPlaylistItemExists(database: PostgresDatabase, id: Text) {
  const result = await database.client.query({
    text: `SELECT 1 FROM ${table(database, 'BaseItems')}
      WHERE ${nativeTextSql(database.schemaName).guidLower("\"Id\"")} = ANY($1::text[]) LIMIT 1`,
    values: [idVariants(id)],
  });
  return result.rowCount! > 0;
}

/** Reload a bounded candidate batch as playlist shells in one statement. */
export async function queryPostgresPlaylistShellBatch(database: PostgresDatabase, ids: readonly unknown[]): Promise<PostgresRow[]> {
  const requested = uniqueIds(ids).map(idKey);
  if (!requested.length) return [];
  const result = await database.client.query({
    text: `SELECT playlist.*
      FROM ${table(database, 'BaseItems')} playlist
      WHERE ${leafType(database, 'playlist')} = 'Playlist'
        AND replace(${nativeTextSql(database.schemaName).guidLower("playlist.\"Id\"")}, '-', '') = ANY($1::text[])
      ORDER BY playlist."Id"`,
    values: [requested],
  });
  return result.rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
    const column = tableDefinition(Object.hasOwn(row, 'Type') ? 'BaseItems' : 'LinkedChildren').columns.find(column => column.name === key);
    return [key, column ? decodeValue(column, value) : value];
  })));
}

function playlistVisibilityPredicate(database: PlaylistSqlDatabase, visibility: PlaylistVisibility | null | undefined,
  bind: SqlBind, alias = 'selected', {
  partitionByPlaylist = false,
} = {}) {
  if (!visibility) return 'TRUE';
  const itemValues = table(database, 'ItemValues');
  const itemValuesMap = table(database, 'ItemValuesMap');
  const predicates = [];
  if (visibility.blockedChannelIds?.length || visibility.enabledChannelIds != null) {
    const sql = nativeTextSql(database.schemaName);
    const channel = `(CASE WHEN ${leafType(database, alias)} = 'Channel' THEN ${sql.guidKey(`${alias}."Id"`)}
      ELSE NULLIF(NULLIF(${sql.guidKey(`${alias}."ChannelId"`)}, ''), '00000000000000000000000000000000') END)`;
    const allowed = visibility.blockedChannelIds?.length
      ? `${channel} <> ALL(${bind(visibility.blockedChannelIds)}::text[])`
      : `${channel} = ANY(${bind(visibility.enabledChannelIds)}::text[])`;
    predicates.push(`(${channel} IS NULL OR ${allowed})`);
  }
  const relatedOccurrence = (ancestryAlias: string) => `${ancestryAlias}."__SortOrder" = ${alias}."__SortOrder"${partitionByPlaylist
    ? ` AND ${ancestryAlias}."__PlaylistKey" = ${alias}."__PlaylistKey"` : ''}`;
  const scopeId = `COALESCE(${nativeTextSql(database.schemaName).guidLower(`${alias}."TopParentId"`)}, ${nativeTextSql(database.schemaName).guidLower(`${alias}."Id"`)})`;
  const scopeMatches = (parameter: string) => `(${scopeId} = ANY(${parameter}) OR ${nativeTextSql(database.schemaName).guidLower(`${alias}."Id"`)} = ANY(${parameter})
    OR EXISTS (SELECT 1 FROM ancestry scope_ancestor
      WHERE ${relatedOccurrence('scope_ancestor')}
        AND ${nativeTextSql(database.schemaName).guidLower("scope_ancestor.\"Id\"")} = ANY(${parameter})))`;
  if (visibility.allTopParentIds.length) {
    const all = `${bind(visibility.allTopParentIds)}::text[]`;
    const allowed = `${bind(visibility.allowedTopParentIds)}::text[]`;
    predicates.push(`(NOT ${scopeMatches(all)} OR ${scopeMatches(allowed)})`);
  }
  if (visibility.collectionBlockedTopParentIds.length) {
    const blocked = `${bind(visibility.collectionBlockedTopParentIds)}::text[]`;
    predicates.push(`NOT ${scopeMatches(blocked)}`);
  }
  const inheritedTagExists = (tags: readonly string[]) => {
    const parameter = `${bind(tags.map(nativeTextBytes))}::bytea[]`;
    const normalized = `${q(database.schemaName)}.${q(postgresCleanValueFunctionName)}(${nativeTextSql(database.schemaName).fromProjection('raw_tag')})`;
    return `EXISTS (
      SELECT 1 FROM ancestry tag_ancestor
      WHERE ${relatedOccurrence('tag_ancestor')} AND (
        EXISTS (SELECT 1 FROM regexp_split_to_table(COALESCE(${nativeTextSql(database.schemaName).projection('tag_ancestor."Tags"')}, ''), '[|]') raw_tag
          WHERE raw_tag <> '' AND ${normalized} = ANY(${parameter}))
        OR EXISTS (
          SELECT 1 FROM ${itemValuesMap} tag_map
          JOIN ${itemValues} tag_value ON ${nativeTextSql(database.schemaName).guidLower("tag_value.\"ItemValueId\"")} = ${nativeTextSql(database.schemaName).guidLower("tag_map.\"ItemValueId\"")}
          WHERE ${nativeTextSql(database.schemaName).guidLower("tag_map.\"ItemId\"")} = ${nativeTextSql(database.schemaName).guidLower("tag_ancestor.\"Id\"")}
            AND tag_value."Type" = 4 AND tag_value."CleanValue" = ANY(${parameter})
        )
      )
    )`;
  };
  if (visibility.blockedTags.length) predicates.push(`NOT ${inheritedTagExists(visibility.blockedTags)}`);
  if (visibility.requireAllowedTag ?? (visibility.allowedTags.length > 0)) {
    const collectionAllowed = visibility.collectionAllowedTopParentIds.length
      ? ` OR ${scopeMatches(`${bind(visibility.collectionAllowedTopParentIds)}::text[]`)}`
      : '';
    const parentExempt = postgresAllowedTagRoot(database.schemaName, alias);
    predicates.push(`(${leafType(database, alias)} = 'Person' OR ${parentExempt}
      OR ${inheritedTagExists(visibility.allowedTags)}${collectionAllowed})`);
  }
  if (visibility.maxRating != null) {
    const maximum = bind(visibility.maxRating);
    const subScore = visibility.maxSubRating == null ? null : bind(visibility.maxSubRating);
    predicates.push(`NOT EXISTS (
      SELECT 1 FROM ancestry rating_ancestor
      WHERE ${relatedOccurrence('rating_ancestor')}
        AND rating_ancestor."InheritedParentalRatingValue" IS NOT NULL
        AND (rating_ancestor."InheritedParentalRatingValue" > ${maximum}
          ${subScore == null ? '' : `OR (rating_ancestor."InheritedParentalRatingValue" = ${maximum}
            AND COALESCE(rating_ancestor."InheritedParentalRatingSubValue", 0) > ${subScore})`})
    )`);
  }
  if (visibility.blockUnratedTypes.length) {
    const blocked = `${bind(visibility.blockUnratedTypes.map(nativeTextBytes))}::bytea[]`;
    const nameTypes = `${bind(['Person', 'Genre', 'MusicGenre', 'MusicArtist', 'Studio'])}::text[]`;
    predicates.push(`NOT EXISTS (
      SELECT 1 FROM ancestry unrated_ancestor
      WHERE ${relatedOccurrence('unrated_ancestor')}
        ${visibility.checkParentUnrated === false ? `AND ${nativeTextSql(database.schemaName).guidLower("unrated_ancestor.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower(`${alias}."Id"`)}` : ''}
        AND unrated_ancestor."InheritedParentalRatingValue" IS NULL
        AND unrated_ancestor."UnratedType" = ANY(${blocked})
        AND ((unrated_ancestor."IsFolder" IS NOT TRUE AND ${leafType(database, 'unrated_ancestor')} <> ALL(${nameTypes}))
          OR ${leafType(database, 'unrated_ancestor')} = ANY(${bind(['BoxSet', 'Series', 'MusicAlbum'])}::text[]))
    )`);
  }
  return predicates.length ? predicates.map(predicate => `(${predicate})`).join('\n        AND ') : 'TRUE';
}

/** The same ancestry, parental policy and physical library checks govern
 * Jellyfin pages, Emby list projections and per-occurrence mutations. */
export function buildPostgresPlaylistMembers(database: PostgresDatabase, playlistId: string,
  visibility?: PlaylistVisibility | null, entryRevision?: string) {
  const values: unknown[] = [];
  const bind: SqlBind = value => { values.push(value); return `$${values.length}`; };
  const parentIds = `${bind(idVariants(playlistId))}::text[]`;
  const visibilityPredicate = playlistVisibilityPredicate(database, visibility, bind);
  // LinkedChildren has no persistent per-link ID. Bind a handle to the saved
  // playlist, the exact stored position and its media. Recompute it inside
  // the membership write lock to reject stale and cross-playlist requests.
  const entry = entryRevision === undefined ? '' : `, 'p' || left(encode(sha256(convert_to(
    ${bind(idKey(playlistId) + '/' + entryRevision + '/')}::text || selected."__SortOrder"::text || '/' ||
    ${nativeTextSql(database.schemaName).guidKey('selected."__ChildId"')}, 'UTF8')), 'hex'), 32) AS "__EntryId"`;
  const baseItems = table(database, 'BaseItems');
  const links = table(database, 'LinkedChildren');
  return {
    text: `WITH RECURSIVE selected AS (
        SELECT item.*, link."ParentId" AS "__LinkParentId", link."SortOrder" AS "__SortOrder",
          link."ChildId" AS "__ChildId", link."ChildType" AS "__ChildType"
        FROM ${links} link
        JOIN ${baseItems} item ON ${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("link.\"ChildId\"")}
        WHERE ${nativeTextSql(database.schemaName).guidLower("link.\"ParentId\"")} = ANY(${parentIds})
      ), ancestry AS (
        SELECT selected."__SortOrder", selected."Id", selected."ParentId", selected."Tags",
          selected."InheritedParentalRatingValue", selected."InheritedParentalRatingSubValue",
          selected."UnratedType", selected."Type", selected."IsFolder",
          ARRAY[${nativeTextSql(database.schemaName).guidLower("selected.\"Id\"")}]::text[] AS "__Visited"
        FROM selected
        UNION ALL
        SELECT ancestry."__SortOrder", parent."Id", parent."ParentId", parent."Tags",
          parent."InheritedParentalRatingValue", parent."InheritedParentalRatingSubValue",
          parent."UnratedType", parent."Type", parent."IsFolder",
          ancestry."__Visited" || ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}
        FROM ancestry
        JOIN ${baseItems} parent ON ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("ancestry.\"ParentId\"")}
        WHERE NOT ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")} = ANY(ancestry."__Visited")
      )
      SELECT selected.*${entry} FROM selected WHERE ${visibilityPredicate}`,
    values,
  };
}

/**
 * Apply the playlist occurrence filter, stable link order, count and paging in
 * PostgreSQL. SortOrder identifies an occurrence, so duplicate ChildIds remain
 * observable exactly as stored.
 */
export async function queryPostgresPlaylistPage(database: PostgresDatabase, playlistId: string, {
  visibility,
  startIndex,
  limit,
  entryRevision,
  signal,
}: PlaylistPageOptions = {}) {
  signal?.throwIfAborted();
  const offset = startIndex == null ? 0 : Math.max(0, startIndex);
  const pageLimit = limit == null ? null : Math.max(0, limit);
  const { text, values } = buildPostgresPlaylistMembers(database, playlistId, visibility, entryRevision);
  const bind: SqlBind = value => { values.push(value); return `$${values.length}`; };
  let pagination = '';
  if (pageLimit != null) {
    pagination += ` LIMIT ${bind(pageLimit)}`;
  }
  if (offset) pagination += ` OFFSET ${bind(offset)}`;
  const result = await database.client.query<PlaylistPageRow>({
    text: `WITH visible AS (${text}), page AS (
        SELECT "__LinkParentId", "__SortOrder", "__ChildId", "__ChildType"${entryRevision === undefined ? '' : ', "__EntryId"'}
        FROM visible ORDER BY "__SortOrder" ASC${pagination}
      ), total AS (
        SELECT count(*)::bigint AS "TotalRecordCount" FROM visible
      )
      SELECT page."__LinkParentId" AS "ParentId", page."__SortOrder" AS "SortOrder",
        page."__ChildId" AS "ChildId", page."__ChildType" AS "ChildType", total."TotalRecordCount"
        ${entryRevision === undefined ? '' : ', page."__EntryId" AS "EntryId"'}
      FROM total LEFT JOIN page ON TRUE
      ORDER BY page."__SortOrder" ASC NULLS LAST`,
    values, signal,
  });
  const total = result.rows.length ? Number(result.rows[0].TotalRecordCount) : 0;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('PostgreSQL returned an invalid playlist item count.');
  return {
    links: result.rows.filter(row => row.ChildId != null).map(row => ({
      ParentId: decodeNativeTextBytes(row.ParentId),
      SortOrder: row.SortOrder,
      ...(row.EntryId ? { EntryId: row.EntryId } : {}),
      ChildId: decodeNativeTextBytes(row.ChildId),
      ChildType: row.ChildType,
    })),
    total,
    startIndex: startIndex ?? 0,
  };
}

function playlistPathRoots({ dataPath, alternateDataPaths = [], programDataPath, metadataPath }: PlaylistPathOptions = {}) {
  const effectiveDataPath = dataPath ?? (programDataPath && path.join(programDataPath, 'data'));
  const effectiveMetadataPath = metadataPath ?? (programDataPath && path.join(programDataPath, 'metadata'));
  const roots = [...new Set([effectiveDataPath, ...alternateDataPaths].filter((value): value is string => Boolean(value)))];
  const candidates: [string, Text][] = [['%appdatapath%', effectiveDataPath], ['%metadatapath%', effectiveMetadataPath]];
  const tokens = candidates.filter((entry): entry is [string, string] => Boolean(entry[1]));
  const legacyRoots = roots.filter(root => root.startsWith('/') && !root.startsWith('//'))
    .map(root => root.replace(/\/+$/u, '')).filter(Boolean);
  return { roots, tokens, legacyRoots };
}

export function isManagedPlaylistPath(playlistPath: unknown, options?: PlaylistPathOptions) {
  if (typeof playlistPath !== 'string' || !playlistPath) return false;
  const { roots, tokens, legacyRoots } = playlistPathRoots(options);
  let expanded = playlistPath;
  const lowered = playlistPath.toLowerCase();
  for (const [token, root] of tokens) {
    if (!lowered.startsWith(token)) continue;
    const suffix = playlistPath.slice(token.length);
    if (!suffix || /^[\\/]/u.test(suffix)) expanded = root + suffix.replaceAll('\\', '/');
    break;
  }
  for (const root of legacyRoots) {
    if (!expanded.startsWith(root + '\\')) continue;
    expanded = root + expanded.slice(root.length).replaceAll('\\', '/');
    break;
  }
  return roots.some(root => nativePathWithin(expanded, root) && !sameNativePath(expanded, root));
}

/**
 * Evaluate the native managed-playlist visibility gate without hydrating its
 * members. A rating-limited user may see a playlist only when it is empty or
 * at least one resolved child passes the parental checks.
 */
export async function queryPostgresPlaylistAccess(database: PostgresDatabase, playlistRow: PlaylistAccessReference, {
  signal,
  user,
  dataPath,
  alternateDataPaths = [],
  programDataPath,
  metadataPath,
  visibility,
}: PlaylistAccessOptions = {}) {
  signal?.throwIfAborted();
  const playlist = playlistEntity(playlistRow);
  if (!playlist || playlist.Type !== 'Playlist') return false;
  if (!user) return true;
  const shared = isManagedPlaylistPath(playlist.Path, { dataPath, alternateDataPaths, programDataPath, metadataPath });
  if (shared && !hasManagedPlaylistAccess(playlist, user)) return false;
  // Non-managed playlists use the ordinary standalone-item policy. The SQL
  // selector below applies that policy to their members; the playlist shell is
  // still bounded and its normal ancestor checks are handled by the caller.
  if (visibility?.maxRating == null) return true;
  const parentalVisibility = {
    ...visibility,
    allTopParentIds: [],
    allowedTopParentIds: [],
    allowedTags: [],
    requireAllowedTag: false,
    checkParentUnrated: false,
  };
  const allowed = await queryPostgresPlaylistPage(database, playlist.Id, {
    visibility: parentalVisibility, signal,
    limit: 1,
  });
  if (allowed.total > 0) return true;
  const result = await database.client.query({
    text: `SELECT EXISTS (
      SELECT 1 FROM ${table(database, 'LinkedChildren')} link
      JOIN ${table(database, 'BaseItems')} child ON ${nativeTextSql(database.schemaName).guidLower("child.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("link.\"ChildId\"")}
      WHERE ${nativeTextSql(database.schemaName).guidLower("link.\"ParentId\"")} = ANY($1::text[])
    ) AS "HasResolvedChild"`,
    values: [idVariants(playlist.Id)], signal,
  });
  return result.rows[0]?.HasResolvedChild !== true;
}

/**
 * Evaluate the managed-playlist shell gate and parental member gate for a
 * bounded page of playlists in one relational query.
 */
export async function queryPostgresPlaylistAccessBatch(database: PostgresDatabase, playlistRows: readonly PlaylistAccessReference[], {
  signal,
  user,
  dataPath,
  alternateDataPaths = [],
  programDataPath,
  metadataPath,
  visibility,
}: PlaylistAccessOptions = {}): Promise<Map<string, boolean>> {
  signal?.throwIfAborted();
  if (!Array.isArray(playlistRows)) throw new TypeError('Playlist rows must be an array.');
  const access = new Map<string, boolean>();
  const pending = new Map<string, PlaylistAccessItem>();
  const rows: readonly PlaylistAccessReference[] = playlistRows;
  for (const row of rows) {
    const playlist = playlistEntity(row);
    const key = idKey(playlist?.Id);
    if (!playlist || playlist.Type !== 'Playlist') {
      if (key) access.set(key, false);
      continue;
    }
    if (!user) {
      access.set(key, true);
      continue;
    }
    const shared = isManagedPlaylistPath(playlist.Path, { dataPath, alternateDataPaths, programDataPath, metadataPath });
    if (shared && !hasManagedPlaylistAccess(playlist, user)) {
      access.set(key, false);
      continue;
    }
    if (visibility?.maxRating == null) {
      access.set(key, true);
      continue;
    }
    if (!pending.has(key)) pending.set(key, playlist);
  }
  if (!pending.size) return access;

  const parentalVisibility = {
    ...visibility!,
    allTopParentIds: [],
    allowedTopParentIds: [],
    allowedTags: [],
    requireAllowedTag: false,
    checkParentUnrated: false,
  };
  const values: unknown[] = [];
  const bind: SqlBind = value => { values.push(value); return `$${values.length}`; };
  const requestedIds = [...pending.keys()];
  const requested = `${bind(requestedIds)}::text[]`;
  const visibilityPredicate = playlistVisibilityPredicate(database, parentalVisibility, bind,
    'selected', { partitionByPlaylist: true });
  const baseItems = table(database, 'BaseItems');
  const links = table(database, 'LinkedChildren');
  const result = await database.client.query<{ PlaylistKey: string; HasAllowedChild: boolean; HasResolvedChild: boolean }>({
    text: `WITH RECURSIVE requested("PlaylistKey") AS (
        SELECT DISTINCT value COLLATE "C" FROM unnest(${requested}) value
      ), selected AS (
        SELECT requested."PlaylistKey" AS "__PlaylistKey", item.*,
          link."SortOrder" AS "__SortOrder"
        FROM requested
        JOIN ${links} link
          ON replace(${nativeTextSql(database.schemaName).guidLower("link.\"ParentId\"")}, '-', '') = requested."PlaylistKey"
        JOIN ${baseItems} item ON ${nativeTextSql(database.schemaName).guidLower("item.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("link.\"ChildId\"")}
      ), ancestry AS (
        SELECT selected."__PlaylistKey", selected."__SortOrder", selected."Id",
          selected."ParentId", selected."Tags", selected."InheritedParentalRatingValue",
          selected."InheritedParentalRatingSubValue", selected."UnratedType", selected."Type",
          selected."IsFolder", ARRAY[${nativeTextSql(database.schemaName).guidLower("selected.\"Id\"")}]::text[] AS "__Visited"
        FROM selected
        UNION ALL
        SELECT ancestry."__PlaylistKey", ancestry."__SortOrder", parent."Id",
          parent."ParentId", parent."Tags", parent."InheritedParentalRatingValue",
          parent."InheritedParentalRatingSubValue", parent."UnratedType", parent."Type",
          parent."IsFolder", ancestry."__Visited" || ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")}
        FROM ancestry
        JOIN ${baseItems} parent ON ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")} = ${nativeTextSql(database.schemaName).guidLower("ancestry.\"ParentId\"")}
        WHERE NOT ${nativeTextSql(database.schemaName).guidLower("parent.\"Id\"")} = ANY(ancestry."__Visited")
      ), visible AS (
        SELECT selected."__PlaylistKey", selected."__SortOrder"
        FROM selected
        WHERE ${visibilityPredicate}
      )
      SELECT requested."PlaylistKey",
        EXISTS (SELECT 1 FROM visible
          WHERE visible."__PlaylistKey" = requested."PlaylistKey") AS "HasAllowedChild",
        EXISTS (SELECT 1 FROM selected
          WHERE selected."__PlaylistKey" = requested."PlaylistKey") AS "HasResolvedChild"
      FROM requested
      ORDER BY requested."PlaylistKey" COLLATE "C"`,
    values, signal,
  });
  for (const row of result.rows) {
    access.set(row.PlaylistKey, row.HasAllowedChild === true || row.HasResolvedChild !== true);
  }
  return access;
}

/** Select one stable batch of managed playlists visible to a deleted user. */
export async function queryPostgresDeletedUserPlaylistBatch(database: PostgresDatabase, {
  userId,
  playlistFolderId,
  afterId = '',
  limit = 32,
}: DeletedUserCandidates = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Playlist cleanup batch size must be positive.');
  const guidKey = (expression: string) => `${table(database, postgresNativeJsonGuidKeyFunctionName)}(${expression})`;
  const result = await database.client.query<DeletedUserRow>({
    text: `SELECT playlist."Id",
        CASE WHEN json_typeof(document.data -> 'OwnerUserId') = 'string'
          THEN document.data ->> 'OwnerUserId' ELSE NULL END AS "OwnerUserId",
        CASE WHEN json_typeof(document.data -> 'OpenAccess') = 'boolean'
          THEN (document.data ->> 'OpenAccess')::boolean ELSE FALSE END AS "OpenAccess",
        CASE WHEN json_typeof(document.data -> 'Shares') = 'array'
          THEN document.data -> 'Shares' ELSE '[]'::json END AS "Shares"
      FROM ${table(database, 'BaseItems')} playlist
      CROSS JOIN LATERAL (SELECT ${table(database, postgresSafeNativeItemDataFunctionName)}(
        playlist."Type", playlist."Data") AS data) document
      WHERE ${leafType(database, 'playlist')} = 'Playlist'
        AND ${nativeTextSql(database.schemaName).guidLower("playlist.\"ParentId\"")} = ANY($1::text[])
        AND replace(${nativeTextSql(database.schemaName).guidLower("playlist.\"Id\"")}, '-', '') > $2
        AND (
          ${guidKey("document.data -> 'OwnerUserId'")} = $3
          OR EXISTS (
            SELECT 1
            FROM json_array_elements(CASE WHEN json_typeof(document.data -> 'Shares') = 'array'
              THEN document.data -> 'Shares' ELSE '[]'::json END) share
            WHERE ${guidKey("share -> 'UserId'")} = $3
          )
        )
      ORDER BY replace(${nativeTextSql(database.schemaName).guidLower("playlist.\"Id\"")}, '-', '') ASC
      LIMIT $4`,
    values: [idVariants(playlistFolderId), idKey(afterId), idKey(userId), limit],
  });
  return result.rows.filter(row => row.Id != null).map(row => ({
    Id: decodeNativeTextBytes(row.Id),
    OwnerUserId: row.OwnerUserId ?? null,
    OpenAccess: row.OpenAccess === true,
    Shares: row.Shares,
  }));
}
