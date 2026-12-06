import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { decodeNativeTextBytes } from '../database/native-text.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { queryPostgresNamedItemCounts } from './postgres-named-items-query.js';
import { idKey } from './records.js';
import { nativeItemDescriptor, nativeItemTypes } from './native-item-entity.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQueryOptions } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity.js';

const general = ['Audio', 'Episode', 'Movie', 'LiveTvProgram', 'MusicAlbum', 'MusicArtist', 'MusicVideo', 'Series', 'Trailer'];
export const dtoItemCountKinds = Object.freeze({
  Genre: general, Studio: general, Year: general,
  MusicArtist: ['Audio', 'MusicAlbum', 'MusicVideo'],
  MusicGenre: ['Audio', 'MusicAlbum', 'MusicArtist', 'MusicVideo'],
  Person: ['Audio', 'AudioBook', 'Book', 'Episode', 'Movie', 'LiveTvProgram', 'MusicAlbum', 'MusicArtist', 'MusicVideo', 'Series', 'Trailer'],
});
const countedTypes = { Movie: 'MovieCount', Series: 'SeriesCount', Episode: 'EpisodeCount', MusicArtist: 'ArtistCount',
  LiveTvProgram: 'ProgramCount', Trailer: 'TrailerCount', Audio: 'SongCount', MusicAlbum: 'AlbumCount',
  MusicVideo: 'MusicVideoCount', BoxSet: 'BoxSetCount', Book: 'BookCount', AudioBook: 'AudioBookCount' } as const;
type CountKind = keyof typeof dtoItemCountKinds;
type CountedType = keyof typeof countedTypes;
type CountField = (typeof countedTypes)[CountedType];
type CountOptions = Pick<ItemQueryOptions, 'scope' | 'userId' | 'visibility'>;
type CountValue = Record<string, number>;
type CountByKindRow = { Type: Buffer; Count: number };
type CountByItemRow = Record<CountField, number> & { Id: Buffer };
const hasCountKind = (kind: string): kind is CountKind => Object.hasOwn(dtoItemCountKinds, kind);
const hasCountedType = (type: string): type is CountedType => Object.hasOwn(countedTypes, type);
const publicNames = Object.values(countedTypes).filter(name => !['BoxSetCount', 'BookCount', 'AudioBookCount'].includes(name));
const emptyCounts = (): CountValue => Object.fromEntries([...publicNames.map(name => [name, 0]), ['ChildCount', 0]]);
const int32 = (expression: string) => `(((((${expression})::bigint + 2147483648) % 4294967296 + 4294967296) % 4294967296) - 2147483648)`;

const nativeCountFields = new Map<string, CountField>(nativeItemTypes.flatMap(type => {
  const name = nativeItemDescriptor(type).type;
  return hasCountedType(name) ? [[type, countedTypes[name]]] : [];
}));

export async function queryPostgresLibraryCounts(database: PostgresDatabase,
  { isFavorite, userId, visibility }: Omit<CountOptions, 'scope'> & { isFavorite?: boolean }) {
  const plan = buildPostgresItemPageQuery(database, { excludelocationtypes: ['Virtual'], isfavorite: isFavorite }, {
    userId, visibility, countByType: true, includePlaceholderRows: true,
  });
  const result = await database.client.query<CountByKindRow>({ text: plan.text, values: [...plan.values] });
  const counts: CountValue = Object.fromEntries(Object.values(countedTypes).map(field => [field, 0]));
  counts.ItemCount = 0;
  for (const row of result.rows) {
    const field = nativeCountFields.get(decodeNativeTextBytes(row.Type));
    if (field) counts[field] = row.Count;
    counts.ItemCount += row.Count;
  }
  return counts;
}

/** Count only the final selected DTO identities; all associations remain SQL. */
export async function queryPostgresDtoItemCounts(database: PostgresDatabase, items: readonly Pick<NativeItemEntity, 'Id' | 'Type'>[],
  { scope = {}, userId, visibility }: CountOptions = {}) {
  const groups = new Map<CountKind, Set<string>>(), counts = new Map<string, CountValue>();
  for (const item of items) {
    if (!hasCountKind(item.Type)) continue;
    counts.set(idKey(item.Id), emptyCounts());
    const requested = groups.get(item.Type);
    if (requested) requested.add(item.Id);
    else groups.set(item.Type, new Set([item.Id]));
  }
  for (const [kind, requested] of groups) {
    const ids = [...requested];
    const query = { includeitemtypes: dtoItemCountKinds[kind] };
    if (kind !== 'Person' && kind !== 'Year') {
      const values = await queryPostgresNamedItemCounts(database, { kind, ids, query, scope, userId, visibility, includeEmpty: true });
      for (const [id, value] of values) counts.set(id, value);
      continue;
    }
    const sql = nativeTextSql(database.schemaName);
    const table = (name: string) => `${q(database.schemaName)}.${q(name)}`;
    const same = (a: string, b: string) => `${sql.guidKey(a)} = ${sql.guidKey(b)}`;
    const plan = buildPostgresItemPageQuery(database, query, { scope, userId, visibility });
    const values = [...plan.values, ids.map(idKey)];
    const selected = `$${values.length}`;
    // Int32.TryParse(NumberStyles.Integer, InvariantCulture) trims only the
    // integer ASCII whitespace, accepts signs and final NULs, and rejects overflow.
    const yearText = `btrim(regexp_replace(${sql.projection('name."Name"')}, '(' || chr(1) || '0)*$', ''),
      chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || ' ')`;
    const year = sql.safeInt32(sql.fromProjection(yearText));
    const association = kind === 'Person'
      ? `JOIN ${table('Peoples')} person ON person."Name" = name."Name"
         JOIN ${table('PeopleBaseItemMap')} credit ON ${same('credit."PeopleId"', 'person."Id"')}
         JOIN sources item ON ${same('item."Id"', 'credit."ItemId"')}`
      : `JOIN sources item ON item."ProductionYear" = ${year}`;
    const result = await database.client.query<CountByItemRow>({
      text: `WITH source_ids AS (${plan.text}), sources AS (SELECT item.* FROM source_ids source
          JOIN ${table('BaseItems')} item ON ${same('item."Id"', 'source."Id"')}),
        requested AS (SELECT "Id", "Name" FROM ${table('BaseItems')}
          WHERE ${sql.guidKey('"Id"')} = ANY(${selected}::text[])),
        associated AS (SELECT DISTINCT name."Id" AS name_id, item."Id", item."Type"
          FROM requested name ${association})
        SELECT name."Id", ${Object.entries(countedTypes).map(([type, field]) =>
    `${int32(`count(*) FILTER (WHERE substring(${sql.projection('associated."Type"')} from '[^.]+$') = '${type}')`)} AS ${q(field)}`).join(', ')}
        FROM requested name LEFT JOIN associated ON ${same('associated.name_id', 'name."Id"')}
        GROUP BY name."Id"`, values,
    });
    for (const row of result.rows) {
      const value = Object.fromEntries(publicNames.map(name => [name, Number(row[name])]));
      value.ChildCount = Object.values(countedTypes).reduce((sum, name) => (sum + Number(row[name])) | 0, 0);
      counts.set(idKey(decodeNativeTextBytes(row.Id)), value);
    }
  }
  return counts;
}
