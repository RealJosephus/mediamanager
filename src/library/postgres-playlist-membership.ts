import {quoteIdentifier as q} from '../database/model.js';
import {nativeTextBytes} from '../database/native-text.js';
import {nativeTextSql} from '../database/native-text-sql.js';
import {emptyLinkedChildrenPlan} from './postgres-linked-children.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { NativeLinkSequence, PostgresLinkedChildrenStore } from './postgres-linked-children.js';

type PlaylistLinkStore = Pick<PostgresLinkedChildrenStore, 'plan' | 'count' | 'createFromPlan'>;
type StoredLinksOptions = { resolvedOnly?: boolean; excludeChildIds?: readonly string[]; excludeSortOrders?: readonly string[] };
const fields='"ItemId","Type","Path","LibraryItemId"';
const offset=(plan: ItemQuerySql,size: number)=>plan.text.replace(/\$(\d+)\b/gu,(_,value: string)=>'$'+(Number(value)+size));
export function playlistStoredLinksPlan(database: Pick<PostgresDatabase, 'schemaName'>,id: string,
  { resolvedOnly=false, excludeChildIds=[], excludeSortOrders=[] }: StoredLinksOptions = {}): ItemQuerySql {
 const sql=nativeTextSql(database.schemaName),links=`${q(database.schemaName)}.${q('LinkedChildren')}`,items=`${q(database.schemaName)}.${q('BaseItems')}`;
 const values: unknown[]=[nativeTextBytes(id)],where=[`${sql.guidKey('link."ParentId"')}=${sql.guidKey('$1::bytea')}`];
 if(resolvedOnly)where.push(`EXISTS(SELECT 1 FROM ${items} item WHERE ${sql.guidKey('item."Id"')}=${sql.guidKey('link."ChildId"')})`);
 if(excludeChildIds.length){values.push(excludeChildIds.map(String));where.push(`(link."ChildId" IS NULL OR ${sql.guidKey('link."ChildId"')}<>ALL($2::text[]))`);}
 if (excludeSortOrders.length) {
   values.push(excludeSortOrders);
   where.push(`link."SortOrder"<>ALL($${values.length}::bigint[])`);
 }
 return {text:`SELECT row_number() OVER(ORDER BY link."SortOrder") AS "Ordinal",link."ChildId" AS "ItemId",link."ChildType"::integer AS "Type",NULL::bytea AS "Path",NULL::bytea AS "LibraryItemId"
   FROM ${links} link WHERE ${where.join(' AND ')} ORDER BY link."SortOrder"`,values};
}
export function newPlaylistLinks(database: Pick<PostgresDatabase, 'schemaName'>, store: PlaylistLinkStore,
  current: NativeLinkSequence, additions: NativeLinkSequence) {
  const left = store.plan(current), right = store.plan(additions), sql = nativeTextSql(database.schemaName);
  const key = sql.guidKey('incoming."ItemId"');
  return store.createFromPlan({ plan: { text: `WITH existing AS (${left.text}), incoming AS (${offset(right, left.values.length)}),
    ranked AS (SELECT incoming.*, row_number() OVER (PARTITION BY ${key} ORDER BY "Ordinal") AS priority
      FROM incoming WHERE NOT EXISTS (SELECT 1 FROM existing WHERE ${sql.guidKey('existing."ItemId"')} = ${key}))
    SELECT row_number() OVER (ORDER BY "Ordinal") AS "Ordinal", ${fields}
    FROM ranked WHERE priority = 1 ORDER BY "Ordinal"`, values: [...left.values, ...right.values] } });
}
export async function insertPlaylistLinks(store: PlaylistLinkStore, current: NativeLinkSequence, additions: NativeLinkSequence, position?: number | null) {
 const left=store.plan(current),right=store.plan(additions),count=await store.count(current),index=position==null?count:BigInt(Math.max(0,Math.min(Number(count),Math.trunc(position))));
 const values=[...left.values,...right.values,index],parameter='$'+values.length;
 return store.createFromPlan({plan:{text:`WITH current AS (${left.text}),added AS (${offset(right,left.values.length)}),ordered AS (
  SELECT CASE WHEN "Ordinal"<=${parameter}::bigint THEN 0 ELSE 2 END AS section,"Ordinal",${fields} FROM current
  UNION ALL SELECT 1,"Ordinal",${fields} FROM added)
  SELECT row_number() OVER(ORDER BY section,"Ordinal") AS "Ordinal",${fields} FROM ordered ORDER BY section,"Ordinal"`,values}});
}
export const emptyPlaylistLinks=(store: Pick<PlaylistLinkStore, 'createFromPlan'>)=>store.createFromPlan({plan:emptyLinkedChildrenPlan()});
export async function movePlaylistLink(store: PlaylistLinkStore, current: NativeLinkSequence,
  { movingOrdinal, insertionIndex }: { movingOrdinal: bigint; insertionIndex: bigint }) {
 const source=store.plan(current),values=[...source.values,movingOrdinal,insertionIndex],moving='$'+(values.length-1),index='$'+values.length;
 return store.createFromPlan({plan:{text:`WITH source AS (${source.text}),remaining AS (
   SELECT *,row_number() OVER(ORDER BY "Ordinal") AS position FROM source WHERE "Ordinal"<>${moving}::bigint),ordered AS (
   SELECT CASE WHEN position<=${index}::bigint THEN 0 ELSE 2 END AS section,position,${fields} FROM remaining
   UNION ALL SELECT 1,0::bigint,${fields} FROM source WHERE "Ordinal"=${moving}::bigint)
   SELECT row_number() OVER(ORDER BY section,position) AS "Ordinal",${fields} FROM ordered ORDER BY section,position`,values}});
}
