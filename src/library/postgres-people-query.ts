import { lowerInvariant } from '../core/identity.js';
import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery, visitPostgresRowPlanPages } from '../database/postgres-item-query.js';
import { clrTrim } from '../metadata/whitespace.js';
import { idKey, nonemptyId } from './records.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemVisibility } from '../database/postgres-item-query-contracts.js';

export type PeopleDiscoveryInput = {
  personTypes: readonly string[];
  excludePersonTypes: readonly string[];
  parentId?: string | null;
  appearsInItemId?: string | null;
  isFavorite?: boolean;
  searchTerm?: string | null;
  nameStartsWith?: string | null;
  nameLessThan?: string | null;
  nameStartsWithOrGreater?: string | null;
  startIndex?: number | null;
  limit?: number | null;
};
type Culture = Parameters<string['toLocaleUpperCase']>[0];
type PeopleDiscoveryOptions = { userId?: string | null; visibility?: ItemVisibility | null; excludedSearchRoots?: readonly string[];
  culture?: Culture; signal?: AbortSignal };
type PersonNameRow = { Name: Buffer | null; TotalRecordCount: bigint };

const personType = nativeTextBytes('MediaBrowser.Controller.Entities.Person');
const validType = (name: string) => name.length > 0 && name.split('').every(character => /^[\p{L}\p{N}]$/u.test(character));
// CLR casing uses a simple mapping. Locale-specific full-string expansions
// such as sharp S into SS do not appear in the SQLite query parameter.
const upper = (text: string, culture: Culture) => Array.from(text, character => {
  const mapped = character.toLocaleUpperCase(culture);
  return [...mapped].length === 1 ? mapped : character;
}).join('');

/** Page the repository's credited names that have a by-name Person entity. */
export function visitPostgresPeople(database: PostgresDatabase, input: PeopleDiscoveryInput,
  { userId, visibility, excludedSearchRoots, culture, signal }: PeopleDiscoveryOptions, visit: (names: readonly string[]) => unknown) {
  const sql = nativeTextSql(database.schemaName);
  const table = (name: string) => `${q(database.schemaName)}.${q(name)}`;
  const ctes: string[] = [], predicates: string[] = [], values: unknown[] = [];
  const bind = (value: unknown) => { values.push(value); return '$' + values.length; };
  const same = (left: string, right: string) => `${sql.guidKey(left)} = ${sql.guidKey(right)}`;
  const related = `${table('PeopleBaseItemMap')} relation`;
  const credit = same('relation."PeopleId"', 'person."Id"');
  const scoped = !!visibility || !!excludedSearchRoots?.length;
  if (scoped) {
    const { topParentIds, ...access } = visibility ?? {};
    const accessible = buildPostgresItemPageQuery(database, {}, {
      userId, scope: { topParentIds }, visibility: access, excludedSearchRoots,
      includeOwnedItems: true, includeAlternateVersions: true, includePlaceholderRows: true, omitTotal: true,
    });
    ctes.push(`accessible AS (${accessible.text})`);
    values.push(...accessible.values);
    predicates.push(`EXISTS (SELECT 1 FROM ${related} JOIN accessible ON ${same('accessible."Id"', 'relation."ItemId"')} WHERE ${credit})`);
  }
  const namedPerson = `named."Type" = ${bind(personType)} AND named."Name" = person."Name"`;
  if (userId && input.isFavorite !== undefined) {
    if (input.isFavorite) {
      predicates.push(`EXISTS (SELECT 1 FROM ${table('BaseItems')} named
        JOIN ${table('UserData')} data ON ${same('data."ItemId"', 'named."Id"')}
        WHERE ${namedPerson}
          AND ${sql.guidKey('data."UserId"')} = ${bind(idKey(userId))} AND data."IsFavorite" IS TRUE)`);
    } else {
      predicates.push(`EXISTS (SELECT 1 FROM ${table('BaseItems')} named
        WHERE ${namedPerson}
          AND NOT EXISTS (SELECT 1 FROM ${table('UserData')} data
            WHERE ${same('data."ItemId"', 'named."Id"')}
              AND ${sql.guidKey('data."UserId"')} = ${bind(idKey(userId))} AND data."IsFavorite" IS TRUE))`);
    }
  } else {
    predicates.push(`EXISTS (SELECT 1 FROM ${table('BaseItems')} named WHERE ${namedPerson})`);
  }
  const accessibleJoin = scoped ? `JOIN accessible ON ${same('accessible."Id"', 'relation."ItemId"')}` : '';
  if (input.parentId !== undefined) predicates.push(`EXISTS (SELECT 1 FROM ${related}
    ${accessibleJoin}
    JOIN ${table('AncestorIds')} ancestor ON ${same('ancestor."ItemId"', 'relation."ItemId"')}
    WHERE ${credit} AND ${sql.guidKey('ancestor."ParentItemId"')} = ${bind(idKey(input.parentId))})`);
  if (nonemptyId(input.appearsInItemId)) predicates.push(`EXISTS (SELECT 1 FROM ${related}
    ${accessibleJoin}
    WHERE ${credit} AND ${sql.guidKey('relation."ItemId"')} = ${bind(idKey(input.appearsInItemId))})`);
  const includedTypes = input.personTypes.filter(validType).map(nativeTextBytes);
  const excludedTypes = input.excludePersonTypes.filter(validType).map(nativeTextBytes);
  if (includedTypes.length) predicates.push(`person."PersonType" = ANY(${bind(includedTypes)}::bytea[])`);
  if (excludedTypes.length) predicates.push(`(person."PersonType" IS NULL OR NOT person."PersonType" = ANY(${bind(excludedTypes)}::bytea[]))`);
  const searchTerm = input.searchTerm ?? '';
  if (clrTrim(searchTerm)) {
    const upperName = sql.fromProjection(`translate(${sql.projection('person."Name"')},
      'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')`);
    predicates.push(`position(${bind(nativeTextBytes(upper(searchTerm, culture)))}::bytea in ${upperName}) > 0`);
  }
  const key = sql.sqliteAsciiLowerKey('person."Name"');
  const nameStartsWith = input.nameStartsWith ?? '';
  const nameLessThan = input.nameLessThan ?? '';
  const nameStartsWithOrGreater = input.nameStartsWithOrGreater ?? '';
  if (clrTrim(nameStartsWith)) {
    const prefix = lowerInvariant(nameStartsWith).replace(/[\\%_]/gu, '\\$&');
    predicates.push(sql.sqliteLike('person."Name"', bind(nativeTextBytes(prefix + '%')), `E'\\\\'`));
  }
  if (clrTrim(nameLessThan)) predicates.push(`${key} < ${bind(nativeTextBytes(lowerInvariant(nameLessThan)))}`);
  if (clrTrim(nameStartsWithOrGreater)) predicates.push(`${key} >= ${bind(nativeTextBytes(lowerInvariant(nameStartsWithOrGreater)))}`);
  const startIndex = input.startIndex ?? 0;
  const limit = input.limit != null && input.limit > 0 ? input.limit : undefined;
  ctes.push(`names AS (SELECT DISTINCT ON (${key}) person."Name", ${key} AS "OrderName"
    FROM ${table('Peoples')} person ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''}
    ORDER BY ${key}, person."Id")`,
  `page AS (SELECT * FROM names ORDER BY "OrderName" ${limit === undefined ? '' : 'LIMIT ' + bind(limit)}
    OFFSET ${bind(Math.max(startIndex, 0))})`,
  'total AS (SELECT count(*) AS "TotalRecordCount" FROM names)');
  return visitPostgresRowPlanPages<PersonNameRow>(database, {
    text: `WITH ${ctes.join(',\n')}
      SELECT page."Name", total."TotalRecordCount" FROM total LEFT JOIN page ON TRUE ORDER BY page."OrderName"`,
    values, limit, startIndex,
  }, { signal }, rows => visit(rows.filter(row => row.Name != null).map(row => decodeNativeTextBytes(row.Name))));
}
