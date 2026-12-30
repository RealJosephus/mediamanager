import { quoteIdentifier } from './model.js';
import { nativeTextSql } from './native-text-sql.js';
import { ecmaWhitespaceCharacters } from '../metadata/whitespace.js';

const postgresEmptyGuidKey = '00000000000000000000000000000000';

// Match the source plugins' String.trim() without changing the imported TEXT
// cells or the native provider comparisons used outside discovery.
export function postgresCatalogValue(schema: string, provider: string, value: string) {
  const sql = nativeTextSql(schema);
  const trimmed = sql.fromProjection(`pg_catalog.btrim(${sql.projection(value)}, '${ecmaWhitespaceCharacters}')`);
  const name = sql.invariantLower(provider);
  return `CASE WHEN ${name} IN ('imdb'::bytea, 'musicbrainz'::bytea)
    THEN ${sql.invariantLower(trimmed)} ELSE ${trimmed} END`;
}

export function postgresExcludeOwnedItems(alias: string) {
  return `(${alias}."OwnerId" IS NULL OR ${alias}."ExtraType" IS NOT NULL)`;
}

export function postgresExcludeAlternateVersions(schema: string, items: string, alias: string) {
  const sql = nativeTextSql(schema);
  return `(${alias}."PrimaryVersionId" IS NULL OR NOT EXISTS (SELECT 1 FROM ${items} primary_item
    WHERE ${sql.guidKey('primary_item."Id"')} = ${sql.guidKey(`${alias}."PrimaryVersionId"`)}
    AND ${sql.guidKey('primary_item."TopParentId"')} IS NOT DISTINCT FROM ${sql.guidKey(`${alias}."TopParentId"`)}))`;
}

// The repository tests an item's own inherited score and, independently,
// whether at least one of its manual links resolves to an allowed member.
// Shortcut and version links do not make an item a manual collection.
export function postgresRatingLimit(schema: string, alias: string, maximum: string, subScore: string) {
  const namespace = quoteIdentifier(schema);
  const sql = nativeTextSql(schema);
  const within = (row: string) => `(${row}."InheritedParentalRatingValue" IS NULL
    OR ${row}."InheritedParentalRatingValue" < ${maximum}
    OR (${row}."InheritedParentalRatingValue" = ${maximum}
      AND COALESCE(${row}."InheritedParentalRatingSubValue", 0) <= ${subScore}))`;
  const manual = `${sql.guidKey('rating_link."ParentId"')} = ${sql.guidKey(`${alias}."Id"`)} AND rating_link."ChildType" = 0`;
  return {
    own: within(alias),
    members: `(NOT EXISTS (SELECT 1 FROM ${namespace}."LinkedChildren" rating_link WHERE ${manual})
      OR EXISTS (SELECT 1 FROM ${namespace}."LinkedChildren" rating_link
        JOIN ${namespace}."BaseItems" rating_child ON ${sql.guidKey('rating_child."Id"')} = ${sql.guidKey('rating_link."ChildId"')}
        WHERE ${manual} AND ${within('rating_child')}))`,
  };
}

export function postgresAllowedTagRoot(schema: string, alias: string) {
  const sql = nativeTextSql(schema);
  const parentType = `(SELECT p."Type" FROM ${quoteIdentifier(schema)}."BaseItems" p
    WHERE ${sql.guidKey('p."Id"')} = ${sql.guidKey(`${alias}."ParentId"`)} LIMIT 1)`;
  // IsVisibleViaTags uses the item itself if GetParents yields no parent.
  return `substring(${sql.projection(`COALESCE(${parentType}, ${alias}."Type")`)} from '[^.]+$')
    IN ('UserRootFolder', 'AggregateFolder', 'UserView')`;
}

export function postgresInheritedTagExists(schema: string, alias: string, tags: string) {
  const namespace = quoteIdentifier(schema);
  const sql = nativeTextSql(schema);
  const owner = sql.guidKey('permission_map."ItemId"');
  const item = sql.guidKey(`${alias}."Id"`);
  return `EXISTS (SELECT 1 FROM ${namespace}."ItemValuesMap" permission_map
    JOIN ${namespace}."ItemValues" permission_value ON permission_value."ItemValueId" = permission_map."ItemValueId"
    WHERE permission_value."Type" = 4 AND permission_value."CleanValue" = ANY(${tags}) AND (
      ${owner} IN (${item}, ${sql.guidKey(`${alias}."TopParentId"`)}, ${sql.guidKey(`${alias}."SeriesId"`)})
      OR ${owner} IN (SELECT ${sql.guidKey('permission_ancestor."ParentItemId"')} FROM ${namespace}."AncestorIds" permission_ancestor
        WHERE ${sql.guidKey('permission_ancestor."ItemId"')} = ${item})))`;
}

// CLR integer format strings specify a minimum width, while PostgreSQL lpad
// truncates to its requested width. Widen before abs to support Int32.MinValue.
export function postgresSignedPaddedInteger(expression: string, width: number) {
  const digits = `abs((${expression})::bigint)::text`;
  return `(CASE WHEN ${expression} < 0 THEN '-' ELSE '' END || lpad(${digits}, greatest(${width}, length(${digits})), '0'))`;
}

export function postgresWrappedInt32(expression: string) {
  return `(mod(mod((${expression})::bigint + 2147483648, 4294967296) + 4294967296, 4294967296) - 2147483648)`;
}

export function postgresRegularEpisodeOrder(alias: string) {
  return postgresWrappedInt32(`COALESCE(${alias}."ParentIndexNumber", -1)::bigint * 1000 + COALESCE(${alias}."IndexNumber", -1)::bigint`);
}

export function postgresVersionFamilyKey(schema: string, idExpression: string, primaryVersionIdExpression: string) {
  if (typeof idExpression !== 'string' || !idExpression
    || typeof primaryVersionIdExpression !== 'string' || !primaryVersionIdExpression) {
    throw new TypeError('PostgreSQL version-family expressions are required');
  }
  const text = nativeTextSql(schema);
  return `CASE WHEN ${primaryVersionIdExpression} IS NULL OR ${text.guidKey(primaryVersionIdExpression)} = '${postgresEmptyGuidKey}' THEN ${text.guidKey(idExpression)} ELSE ${text.guidKey(primaryVersionIdExpression)} END`;
}

export function postgresAliasedVersionFamilyKey(schema: string, alias: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(alias ?? '')) {
    throw new TypeError('A safe PostgreSQL table alias is required');
  }
  return postgresVersionFamilyKey(schema, `${alias}."Id"`, `${alias}."PrimaryVersionId"`);
}
