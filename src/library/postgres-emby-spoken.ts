import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import type { ItemQuerySql, ItemVisibility } from '../database/postgres-item-query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { DtoState, ItemDto } from './dto-contracts.js';
import { idKey } from './records.js';

type Access = { userId?: string; visibility?: ItemVisibility };
export type SpokenProjection = { dto: ItemDto; parentId: string; roots?: readonly string[] };

// Jellyfin stores a single-file book as AudioBook, and keeps a directory
// containing separate recordings as a Folder. Only promote an actual parent
// of one multi-part book. Select parents and children under the same policy.
export function embySpokenAlbumPlan(db: PostgresDatabase, access: Access, ids?: readonly string[]): ItemQuerySql {
  const sql = nativeTextSql(db.schemaName);
  const items = q(db.schemaName) + '."BaseItems"';
  const candidates = buildPostgresItemPageQuery(db, { includeitemtypes: ['Folder', 'AudioBook', 'Book'] }, {
    ...access, itemIdsPlan: ids && {
      text: `SELECT "Id" FROM ${items} WHERE ${sql.guidKey('"Id"')} = ANY($1::text[])
        OR ${sql.guidKey('"ParentId"')} = ANY($1::text[])`, values: [ids.map(idKey)],
    },
  });
  const text = `WITH candidates AS (${candidates.text}),
    visible AS (
      SELECT i."Id", i."ParentId", i."TopParentId", i."Name", i."Album", i."RunTimeTicks", i."Artists", i."AlbumArtists",
        substring(${sql.projection('i."Type"')} from '[^.]+$') AS kind
      FROM candidates c JOIN ${items} i ON i."Id" = c."Id"
    )
    SELECT f."Id", COALESCE((array_agg(DISTINCT b."Album") FILTER (WHERE octet_length(b."Album") > 0))[1],
      f."Name") AS title, sum(b."RunTimeTicks") AS ticks, count(*)::integer AS parts,
      array_agg(DISTINCT b."Artists") FILTER (WHERE octet_length(b."Artists") > 0) AS artists,
      array_agg(DISTINCT b."AlbumArtists") FILTER (WHERE octet_length(b."AlbumArtists") > 0) AS authors
    FROM visible f JOIN visible b ON ${sql.guidLower('b."ParentId"')} = ${sql.guidLower('f."Id"')}
    WHERE f.kind = 'Folder' AND f."ParentId" IS NOT NULL
      AND ${sql.guidLower('f."Id"')} IS DISTINCT FROM ${sql.guidLower('f."TopParentId"')}
    GROUP BY f."Id", f."Name"
    HAVING count(*) > 1 AND bool_and(b.kind = 'AudioBook')
      AND count(DISTINCT b."Album") FILTER (WHERE octet_length(b."Album") > 0) <= 1`;
  return { text, values: candidates.values };
}

async function projectBookViews(db: PostgresDatabase, access: Access, views: readonly SpokenProjection[]) {
  const topParentIds = [...new Set(views.flatMap(view => view.roots ?? []))];
  if (!topParentIds.length) return;
  const sql = nativeTextSql(db.schemaName);
  const books = buildPostgresItemPageQuery(db, { includeitemtypes: ['AudioBook', 'Book'] },
    { ...access, scope: { topParentIds } });
  const { rows } = await db.client.query<{ root: string; spoken: boolean }>(`WITH books AS (${books.text})
    SELECT ${sql.guidKey('i."TopParentId"')} AS root,
      bool_and(substring(${sql.projection('i."Type"')} from '[^.]+$') = 'AudioBook') AS spoken
    FROM books b JOIN ${q(db.schemaName)}."BaseItems" i ON i."Id" = b."Id" GROUP BY 1`, [...books.values]);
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
  const plan = embySpokenAlbumPlan(db, access, [...new Set(sources.map(key))]);
  const { rows } = await db.client.query<{ Id: Buffer; title: Buffer | null; ticks: string | null; parts: number;
    artists: Buffer[] | null; authors: Buffer[] | null }>(
    plan.text, [...plan.values]);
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
      dto.Type = 'MusicAlbum';
      dto.SupportsResume = true;
      dto.Artists = album.artists;
      dto.ArtistItems = linked(album.artists);
      dto.AlbumArtists = linked(album.authors);
      if (album.authors.length) dto.AlbumArtist = album.authors[0];
      if (title) dto.Name = title;
      if (album.ticks != null) dto.RunTimeTicks = BigInt(album.ticks);
      if (dto.ChildCount != null) dto.ChildCount = album.parts;
    } else {
      dto.AlbumId = id;
      if (title) dto.Album = title;
    }
  }
}
