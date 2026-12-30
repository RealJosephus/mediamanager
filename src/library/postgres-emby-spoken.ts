import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { ItemQuerySql, ItemVisibility } from '../database/postgres-item-query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { DtoState, ItemDto } from './dto-contracts.js';
import { dateText, guid, idKey, nonemptyId } from './records.js';
import { spokenClient } from '../sessions/spoken-preferences.js';
import { preferredAudioData } from './postgres-emby-continuation.js';

type Access = { userId?: string; visibility?: ItemVisibility; signal?: AbortSignal };
export type SpokenProjection = { dto: ItemDto; parentId: string; roots?: readonly string[] };

// A virtual album and its directory must remain separately addressable.
// Pair the keys reversibly for indexed lookups. A key alone confers no
// access. Native records take precedence and caller policy is checked below.
const albumMask = 0xe7b9a4d39c804e93864eff309edcd28an;
export function spokenAlbumKey(folder: string) {
  return (BigInt('0x' + idKey(folder)) ^ albumMask).toString(16).padStart(32, '0');
}

export async function spokenFolderCandidates(db: PostgresDatabase, ids: readonly (string | undefined)[], signal?: AbortSignal) {
  const keys = [...new Set(ids.filter(nonemptyId).map(idKey))];
  if (!keys.length) return [];
  const sql = nativeTextSql(db.schemaName);
  const { rows } = await db.client.query<{ key: string; folder: boolean }>({
    text: `SELECT ${sql.guidKey('"Id"')} AS key, substring(${sql.projection('"Type"')} from '[^.]+$') = 'Folder' AS folder
       FROM ${q(db.schemaName)}."BaseItems" WHERE ${sql.guidKey('"Id"')} = ANY($1::text[])`,
    values: [[...keys, ...keys.map(spokenAlbumKey)]], ...(signal && { signal }),
  });
  const records = new Map(rows.map(row => [row.key, row.folder]));
  return keys.filter(key => !records.has(key)).map(spokenAlbumKey).filter(key => records.get(key)).map(guid);
}

export async function authorizedSpokenFolders(db: PostgresDatabase, access: Access, ids: readonly string[]) {
  const folders = new Map<string, string>();
  if (!ids.length) return folders;
  const plan = embySpokenAlbumPlan(db, access, ids);
  const { rows } = await db.client.query<{ Id: Buffer }>({ text: plan.text, values: [...plan.values],
    ...(access.signal && { signal: access.signal }) });
  for (const row of rows) {
    const folder = guid(decodeNativeTextBytes(row.Id));
    folders.set(spokenAlbumKey(folder), folder);
  }
  return folders;
}

// Jellyfin stores a single-file book as AudioBook, and keeps a directory
// containing separate recordings as a Folder. Only group an actual parent
// of one multi-part book. Select parents and children under the same policy.
export function embySpokenAlbumPlan(db: PostgresDatabase, access: Access, ids?: readonly string[],
  userData = false): ItemQuerySql {
  const sql = nativeTextSql(db.schemaName);
  const items = q(db.schemaName) + '."BaseItems"';
  const candidates = buildPostgresItemPageQuery(db, { includeitemtypes: ['Folder', 'AudioBook', 'Book'] }, {
    ...access, itemIdsPlan: ids && {
      text: `SELECT "Id" FROM ${items} WHERE ${sql.guidKey('"Id"')} = ANY($1::text[])
        OR ${sql.guidKey('"ParentId"')} = ANY($1::text[])`, values: [ids.map(idKey)],
    },
  });
  const values = [...candidates.values];
  const bind = (value: unknown) => { values.push(value); return '$' + values.length; };
  const user = userData && access.userId ? bind(idKey(access.userId)) : undefined;
  const text = `WITH candidates AS (${candidates.text}),
    visible AS (
      SELECT i."Id", i."ParentId", i."TopParentId", i."Name", i."Album", i."RunTimeTicks", i."Artists", i."AlbumArtists",
        ${user ? `preferred."Played", preferred."PlayCount", ${sql.projection('preferred."LastPlayedDate"')} AS played_at,` : ''}
        substring(${sql.projection('i."Type"')} from '[^.]+$') AS kind
      FROM candidates c JOIN ${items} i ON i."Id" = c."Id"
      ${user ? preferredAudioData(db, user) : ''}
    )
    SELECT f."Id", COALESCE((array_agg(DISTINCT b."Album") FILTER (WHERE octet_length(b."Album") > 0))[1],
      f."Name") AS title, sum(b."RunTimeTicks") AS ticks, count(*)::integer AS parts,
      ${user ? `count(*) FILTER (WHERE b."Played" IS TRUE)::integer AS finished,
        min(COALESCE(b."PlayCount", 0)) AS play_count, max(b.played_at) AS last_played,
        (SELECT ${sql.projection('p."Value"')} FROM ${q(db.schemaName)}."CustomItemDisplayPreferences" p
          WHERE ${sql.guidKey('p."ItemId"')} = ${sql.guidKey('f."Id"')} AND ${sql.guidKey('p."UserId"')} = ${user}
            AND p."Client" = ${bind(nativeTextBytes(spokenClient))} AND p."Key" = ${bind(nativeTextBytes('IsFavorite'))}
          LIMIT 1) = 'true' AS favorite,
        (SELECT ${sql.projection('p."Value"')} FROM ${q(db.schemaName)}."CustomItemDisplayPreferences" p
          WHERE ${sql.guidKey('p."ItemId"')} = ${sql.guidKey('f."Id"')} AND ${sql.guidKey('p."UserId"')} = ${user}
            AND p."Client" = ${bind(nativeTextBytes(spokenClient))} AND p."Key" = ${bind(nativeTextBytes('Likes'))}
          LIMIT 1) = 'true' AS likes,` : ''}
      array_agg(DISTINCT b."Artists") FILTER (WHERE octet_length(b."Artists") > 0) AS artists,
      array_agg(DISTINCT b."AlbumArtists") FILTER (WHERE octet_length(b."AlbumArtists") > 0) AS authors
    FROM visible f JOIN visible b ON ${sql.guidLower('b."ParentId"')} = ${sql.guidLower('f."Id"')}
    WHERE f.kind = 'Folder' AND f."ParentId" IS NOT NULL
      AND ${sql.guidLower('f."Id"')} IS DISTINCT FROM ${sql.guidLower('f."TopParentId"')}
    GROUP BY f."Id", f."Name"
    HAVING count(*) > 1 AND bool_and(b.kind = 'AudioBook')
      AND count(DISTINCT b."Album") FILTER (WHERE octet_length(b."Album") > 0) <= 1`;
  return { text, values };
}

async function projectBookViews(db: PostgresDatabase, access: Access, views: readonly SpokenProjection[]) {
  const topParentIds = [...new Set(views.flatMap(view => view.roots ?? []))];
  if (!topParentIds.length) return;
  const sql = nativeTextSql(db.schemaName);
  const books = buildPostgresItemPageQuery(db, { includeitemtypes: ['AudioBook', 'Book'] },
    { ...access, scope: { topParentIds } });
  const { rows } = await db.client.query<{ root: string; spoken: boolean }>({ text: `WITH books AS (${books.text})
    SELECT ${sql.guidKey('i."TopParentId"')} AS root,
      bool_and(substring(${sql.projection('i."Type"')} from '[^.]+$') = 'AudioBook') AS spoken
    FROM books b JOIN ${q(db.schemaName)}."BaseItems" i ON i."Id" = b."Id" GROUP BY 1`,
    values: [...books.values], ...(access.signal && { signal: access.signal }) });
  const roots = new Map(rows.map(row => [row.root, row.spoken]));
  for (const { dto, roots: physical } of views) {
    const kinds = physical?.map(id => roots.get(idKey(id))) ?? [];
    if (kinds.includes(true) && !kinds.includes(false)) dto.CollectionType = 'audiobooks';
  }
}

// Work on an already authorized page. Do not write alternate items or
// identifiers into the shared library, even for an Emby-only request.
export async function attachEmbySpoken(db: PostgresDatabase, access: Access, page: readonly SpokenProjection[],
  getArtists?: DtoState['getDtoArtists']) {
  await projectBookViews(db, access, page.filter(item => item.roots?.length));
  const sources = page.filter(({ dto }) => dto.Type === 'Folder' || dto.Type === 'AudioBook');
  if (!sources.length) return;
  const key = ({ dto, parentId }: SpokenProjection) => idKey(dto.Type === 'Folder' ? dto.Id : parentId);
  const plan = embySpokenAlbumPlan(db, access, [...new Set(sources.map(key))],
    sources.some(({ dto }) => dto.Type === 'Folder' && dto.UserData));
  const { rows } = await db.client.query<{ Id: Buffer; title: Buffer | null; ticks: string | null; parts: number;
    favorite: boolean | null; likes: boolean | null; finished: number; play_count: number; last_played: string | null;
    artists: Buffer[] | null; authors: Buffer[] | null }>({
    text: plan.text, values: [...plan.values], ...(access.signal && { signal: access.signal }) });
  access.signal?.throwIfAborted();
  const names = (values: Buffer[] | null) => [...new Set((values ?? []).flatMap(value =>
    decodeNativeTextBytes(value).split('|').filter(name => name.trim())))];
  const albums = new Map(rows.map(row => [idKey(decodeNativeTextBytes(row.Id)),
    { ...row, artists: names(row.artists), authors: names(row.authors) }]));
  const artists = sources.some(source => source.dto.Type === 'Folder') && getArtists
    ? await getArtists([...new Set([...albums.values()].flatMap(album => [...album.artists, ...album.authors]))]) : null;
  const linked = (values: string[]) => values.flatMap(Name => {
    const item = artists?.get(Name)?.[0];
    return item ? [{ Name, Id: idKey(item.Id) }] : [];
  });
  for (const source of sources) {
    const id = key(source), album = albums.get(id);
    if (!album) continue;
    const { dto } = source;
    const title = album.title && decodeNativeTextBytes(album.title);
    if (dto.Type === 'Folder') {
      dto.Id = spokenAlbumKey(id);
      dto.Type = 'MusicAlbum';
      delete dto.ParentId;
      if (dto.UserData && access.userId) dto.UserData = { ...dto.UserData, ItemId: dto.Id, Key: dto.Id,
        IsFavorite: album.favorite === true, Likes: album.likes, Rating: album.likes == null ? null : album.likes ? 10 : 1,
        Played: album.finished === album.parts, UnplayedItemCount: album.parts - album.finished,
        PlayedPercentage: album.finished * 100 / album.parts, PlayCount: album.play_count,
        LastPlayedDate: dateText(album.last_played) ?? null };
      if (dto.CanDelete != null) dto.CanDelete = false;
      dto.SupportsResume = true;
      dto.Artists = album.artists;
      dto.ArtistItems = linked(album.artists);
      dto.AlbumArtists = linked(album.authors);
      if (album.authors.length) dto.AlbumArtist = album.authors[0];
      if (title) dto.Name = title;
      if (album.ticks != null) dto.RunTimeTicks = BigInt(album.ticks);
      if (dto.ChildCount != null) dto.ChildCount = album.parts;
    } else {
      dto.AlbumId = spokenAlbumKey(id);
      if (title) dto.Album = title;
    }
  }
}
