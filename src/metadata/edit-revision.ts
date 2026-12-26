import { quoteIdentifier } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { queryPostgresLibraryStatement } from '../database/postgres.js';
import { libraryError } from '../library/records.js';
import type { PostgresDatabase } from '../database/postgres.js';

// The editor response describes choices. Bind its validator to the stored
// values as well, including credits committed before a native metadata save.
// Hash binary rows inside PostgreSQL to retain Int64 and native text values.
// Each relation aggregates fixed-width digests independent of the query plan.
export async function metadataEditRevision(database: PostgresDatabase, itemId: string, operation: 'edit' | 'delete' = 'edit') {
  const schema = quoteIdentifier(database.schemaName);
  const related = (selection: string) => `(SELECT encode(sha256(string_agg(digest, ''::bytea ORDER BY digest)), 'hex')
    FROM (${selection}) rows_to_hash)`;
  const { rows: [revision] } = await queryPostgresLibraryStatement(database, {
    text: `SELECT encode(sha256(record_send(item)), 'hex') AS item,
        ${related(`SELECT sha256(record_send(provider)) AS digest
          FROM ${schema}."BaseItemProviders" provider WHERE provider."ItemId"=$1`)} AS providers,
        ${related(`SELECT sha256(record_send(field)) AS digest
          FROM ${schema}."BaseItemMetadataFields" field WHERE field."ItemId"=$1`)} AS fields,
        ${related(`SELECT sha256(record_send(track)) AS digest
          FROM ${schema}."MediaStreamInfos" track WHERE track."ItemId"=$1 AND track."StreamType" IN (2, 5)`)} AS sidecars,
        ${operation === 'delete' ? related(`SELECT sha256(record_send(member)) AS digest
          FROM ${schema}."LinkedChildren" member WHERE member."ParentId"=item."Id"`) + ' AS members,' : ''}
        ${related(`SELECT sha256(record_send(link)) AS digest
          FROM ${schema}."LinkedChildren" link WHERE link."ParentId"=COALESCE(item."PrimaryVersionId", item."Id")
          AND link."ChildType" IN (2, 3)`)} AS versions,
        ${related(`SELECT sha256(record_send(ROW(credit.*, person."Name", person."PersonType"))) AS digest
          FROM ${schema}."PeopleBaseItemMap" credit
          LEFT JOIN ${schema}."Peoples" person ON person."Id"=credit."PeopleId" WHERE credit."ItemId"=$1`)} AS credits,
        ${related(`SELECT sha256(record_send(ROW(link.*, entry.*))) AS digest
          FROM ${schema}."ItemValuesMap" link
          LEFT JOIN ${schema}."ItemValues" entry ON entry."ItemValueId"=link."ItemValueId" WHERE link."ItemId"=$1`)} AS entries
      FROM ${schema}."BaseItems" item WHERE item."Id"=$1`,
    values: [nativeTextBytes(itemId)],
  });
  if (!revision) throw libraryError(404, 'Item not found.');
  return revision;
}
