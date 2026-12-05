import { nativeTextSql } from './native-text-sql.js';

const postgresEmptyGuidKey = '00000000000000000000000000000000';

export function postgresExcludeOwnedItems(alias: string) {
  return `(${alias}."OwnerId" IS NULL OR ${alias}."ExtraType" IS NOT NULL)`;
}

export function postgresExcludeAlternateVersions(schema: string, items: string, alias: string) {
  const sql = nativeTextSql(schema);
  return `(${alias}."PrimaryVersionId" IS NULL OR NOT EXISTS (SELECT 1 FROM ${items} primary_item
    WHERE ${sql.guidKey('primary_item."Id"')} = ${sql.guidKey(`${alias}."PrimaryVersionId"`)}
    AND ${sql.guidLower('primary_item."TopParentId"')} IS NOT DISTINCT FROM ${sql.guidLower(`${alias}."TopParentId"`)}))`;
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
