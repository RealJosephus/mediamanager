import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { withPostgresNativeQueryJitOff } from '../database/postgres-native-query-jit.js';
import { nativeGuid } from '../users/native.js';
import { makeNativeAbsolutePath } from '../metadata/playlist-items.js';
import { acquireNativeItemLinkOwner, publishNativeItemLinks } from './native-item-entity.js';
import { EMPTY_ID, idKey, libraryError } from './records.js';
import { nativeItemQueryColumns } from './postgres-native-item-query-projection.js';
import { createPostgresFolderLinksQuery } from './postgres-folder-links-query.js';
import { findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresQueryConfig } from '../database/postgres-contracts.js';
import type { ItemQueryOptions, ItemQuerySql, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { FolderWork } from './postgres-folder-contracts.js';
import type { FolderQueryLibrary, FolderSlotSource, PostgresFolderLinksQuery, PrepareFolderVisibility } from './postgres-folder-links-query.js';

type CollapseLibrary = FolderQueryLibrary & { rootHost?: { getAggregateFolder(): FolderWork<NativeItemEntity> } };
type CollapseOptions = {
  session: PostgresDatabase;
  library: CollapseLibrary;
  source: Pick<FolderSlotSource, 'withSlot'>;
  sourcePlan: ItemQuerySql;
  query: PostgresItemQuery;
  options: ItemQueryOptions;
  user?: unknown;
  prepareVisibility?: PrepareFolderVisibility;
};
type CollectionSlot = { Id: Buffer; __SlotKey: string; __SourceOrdinal: bigint };
type GroupingCandidate = CollectionSlot & { SupportsGrouping: boolean; Video: boolean };
type LinkMatch = { Ordinal: bigint; ItemId: Buffer | null; Path: Buffer | null; LibraryItemId: Buffer | null };
type LinkSummary = { has_null: boolean; matched: string[] | null };
type CollapsedFolderSource = FolderSlotSource & { readonly plan: ItemQuerySql };

const movie = nativeTextBytes('MediaBrowser.Controller.Entities.Movies.Movie');
const series = nativeTextBytes('MediaBrowser.Controller.Entities.TV.Series');
const boxSet = nativeTextBytes('MediaBrowser.Controller.Entities.Movies.BoxSet');

/** Materialize Folder's already filtered input before observing the collection
 * catalogue. PostgreSQL owns the dictionary, membership, replacement order and
 * final page; Node only resolves the next raw null-ID link selected by SQL.
 * Every repository/cohort read crossing into Node is bounded to 128 entries. */
export async function createPostgresFolderCollectionCollapse({ session, library, source, sourcePlan,
  query, options, user, prepareVisibility }: CollapseOptions): Promise<CollapsedFolderSource> {
  const sql = nativeTextSql(session.schemaName), { linkedChildren } = library.options;
  const { itemCreation } = library;
  const prefix = 'mm_folder_collapse_' + randomUUID().replaceAll('-', '');
  const input = q(prefix + '_input'), result = q(prefix + '_result'), matches = q(prefix + '_matches');
  if (!options.collapseTypes) throw new TypeError('Folder collection collapse requires the selected item types.');
  const tables: string[] = [], groupedTypes = options.collapseTypes.map(type => type === 'Movie' ? movie : series);
  if (!linkedChildren) throw new TypeError('Folder collection collapse requires the relation owner.');
  let root: PostgresFolderLinksQuery | undefined, catalogue: PostgresFolderLinksQuery | undefined;
  let cataloguePlan: ItemQuerySql | undefined;
  let relationScope: ReturnType<CohortLinkStore['admitScope']> | undefined, closing: Promise<void> | undefined;
  const close: FolderSlotSource['close'] = (primary, { failed = primary !== undefined } = {}) => closing ??= (async () => {
    const failures: unknown[] = [];
    for (const release of [() => catalogue?.close(primary, { failed: false }), () => root?.close(primary, { failed: false }),
      () => relationScope?.release(),
      ...tables.toReversed().map(table => () => session.client.query(`DROP TABLE ${table}`).catch((error: unknown) => { if (error instanceof Error) session.discardConnection?.(error); throw error; }))]) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (!failures.length) return;
    const reasons = failed ? [primary, ...failures] : failures;
    if (reasons.length === 1) throw reasons[0];
    let message = 'Collection collapse cleanup failed.';
    try { const detail = failureProperty(reasons[0], 'message'); if (typeof detail === 'string') message = detail; } catch { /* Keep the actual failure. */ }
    const failure: AggregateError & Partial<Record<'code' | 'status' | 'statusCode', unknown>> =
      new AggregateError(reasons, message, { cause: reasons[0] });
    for (const key of ['code', 'status', 'statusCode'] as const) {
      try { if (reasons[0] != null && Object.hasOwn(reasons[0], key)) failure[key] = failureProperty(reasons[0], key); } catch { /* Diagnostic reads cannot replace the reason. */ }
    }
    throw failure;
  })();
  const queryLinks = <Row extends object>(handle: unknown, build: (raw: ItemQuerySql, offset: number) => PostgresQueryConfig) => {
    const revision = handle === null ? null : linkedChildren.retain(handle);
    return withCleanup(() => {
      const raw = linkedChildren.plan(revision);
      const query = (db: Pick<PostgresDatabase, 'client'>) => db.client.query<Row>(build(raw, raw.values.length));
      return relationScope ? relationScope.run(query) : query(session);
    }, [() => revision && linkedChildren.release(revision, { session })], 'Collection link read failed to close.');
  };
  const activeCatalogue = () => {
    if (!catalogue) throw new TypeError('The Folder collection catalogue is unavailable.');
    return catalogue;
  };
  try {
    if (session.inTransaction) relationScope = linkedChildren.admitScope();
    const beforeCollapse = { ...query, sortby: [], startindex: 0 };
    delete beforeCollapse.limit; delete beforeCollapse.adjacentto;
    const filter = buildPostgresItemPageQuery(session, beforeCollapse, { ...options,
      nativeItemsPlan: sourcePlan, visibility: undefined, collapseTypes: null, memoryPresort: null });
    await withPostgresNativeQueryJitOff(session, db => db.client.query({ text: `CREATE TEMP TABLE ${input} AS
      SELECT item.* FROM (${sourcePlan.text}) item WHERE EXISTS (
        SELECT 1 FROM (${filter.text.replace(/\$(\d+)\b/gu, (_match: string, n: string) => '$' + (Number(n) + sourcePlan.values.length))}) selected
        WHERE selected."__SlotKey"=item."__SlotKey")`, values: [...sourcePlan.values, ...filter.values] }));
    tables.push(input);
    await session.client.query(`CREATE TEMP TABLE ${result} ("Key" text PRIMARY KEY,"SlotKey" uuid NOT NULL,
      "Collection" boolean NOT NULL,"Position" bigint GENERATED ALWAYS AS IDENTITY)`);
    tables.push(result);
    await session.client.query(`CREATE TEMP TABLE ${matches} ("Ordinal" bigint PRIMARY KEY,"SlotKey" uuid NOT NULL,"Id" bytea NOT NULL)`);
    tables.push(matches);
    const allTypes = groupedTypes.length === 2;
    const hasGrouped = allTypes || (await session.client.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${input}
      WHERE "Type"=ANY($1::bytea[])) AS present`, [groupedTypes])).rows[0].present;
    if (hasGrouped && options.collapseCollectionPath !== null) {
      if (!library.rootHost) throw libraryError(500, 'Folder grouping requires the aggregate root host.');
      const aggregate = await library.rootHost.getAggregateFolder();
      root = await createPostgresFolderLinksQuery({ session, library, item: aggregate, user: null });
      const rootPlan = await root.prepare({}, { ...options, visibility: undefined, collapseTypes: null });
      const parent = (await session.client.query<Pick<CollectionSlot, '__SlotKey'>>({ text: `SELECT item."__SlotKey" FROM (${rootPlan.text}) item
        WHERE item."IsFolder" IS TRUE AND ${sql.pathWithin(`$${rootPlan.values.length + 1}::bytea`, 'item."Path"')}
        ORDER BY item."__SourceOrdinal" LIMIT 1`, values: [...rootPlan.values, nativeTextBytes(options.collapseCollectionPath)] })).rows[0];
      if (parent) await root.withSlot(parent.__SlotKey, async item => {
        catalogue = await createPostgresFolderLinksQuery({ session, library, item, user });
        cataloguePlan = await catalogue.prepare({}, { ...options, collapseTypes: null }, { prepareVisibility });
      });
    }

    // The native loop visits source items, then every visible collection. A
    // positive cached ID never loads its target; only an earlier null-ID link
    // can trigger lookup and publish a cache prefix before a later failure.
    const visitCollection = async (candidate: GroupingCandidate, collection: CollectionSlot) => {
      const candidateKey = idKey(decodeNativeTextBytes(candidate.Id));
      const match = () => session.client.query(`INSERT INTO ${matches}("Ordinal","SlotKey","Id") VALUES ($1,$2,$3)`,
        [collection.__SourceOrdinal, collection.__SlotKey, collection.Id]);
      await activeCatalogue().withSlot(collection.__SlotKey, async item => {
        const owner = acquireNativeItemLinkOwner(item);
        let operation: ReturnType<typeof linkedChildren.admitHandleOperation> | undefined;
        try {
          if (!item.LinkedChildrenLoaded) publishNativeItemLinks(item, await linkedChildren.load(session, item.Id));
          const admitted = operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
          let after = 0n;
          for (;;) {
            const next = (await queryLinks<LinkMatch>(admitted.handle, (raw, offset) => ({ text: `SELECT link.* FROM (${raw.text}) link
              WHERE link."Ordinal">$${offset + 2} AND (link."ItemId" IS NULL
                OR ${sql.guidKey('link."ItemId"')}=${sql.guidKey(`$${offset + 1}::bytea`)})
              ORDER BY link."Ordinal" LIMIT 1`, values: [...raw.values, candidate.Id, after] }))).rows[0];
            if (!next) return;
            if (next.ItemId !== null) return match();
            after = BigInt(next.Ordinal);
            const path = next.Path == null ? null : decodeNativeTextBytes(next.Path);
            const libraryId = next.LibraryItemId == null ? null : decodeNativeTextBytes(next.LibraryItemId);
            const publish = async (child: NativeItemEntity | null) => {
              const resolvedId = child?.Id;
              await linkedChildren.recordResolution(admitted.handle, after, resolvedId ?? EMPTY_ID, { session });
              return resolvedId != null && idKey(resolvedId) === candidateKey;
            };
            let matched: boolean;
            if (path) {
              if (!itemCreation) throw new TypeError('Resolving a collection member requires the item creation service.');
              matched = await publish(await findPostgresLinkedChildByPath({ library, store: library.store, itemCreation },
                makeNativeAbsolutePath(item.Path, path)));
            } else if (libraryId) {
              let id: string;
              try { id = nativeGuid(libraryId); }
              catch (error) {
                if (failureProperty(error, 'status') !== 400) throw error;
                throw Object.assign(libraryError(500, 'Unrecognized Guid format.'), { cause: error });
              }
              if (!itemCreation) throw new TypeError('Resolving a collection member requires the item creation service.');
              matched = await itemCreation.withItem(id, publish);
            } else matched = await publish(null);
            if (matched) return match();
          }
        } finally {
          try { await operation?.release(); }
          finally { owner.release(); await linkedChildren.flushReleases({ session }); }
        }
      });
    };

    const resolvedMatchesByCandidate = async (batchCandidates: readonly GroupingCandidate[], batchCollections: readonly CollectionSlot[]) => {
      const candidateKeys = batchCandidates.filter(c => c.SupportsGrouping)
        .map(c => decodeNativeTextBytes(c.Id).replaceAll('-', '').toLowerCase());
      const matchesByKey = new Map<string, CollectionSlot[]>();
      if (!candidateKeys.length || !batchCollections.length) return { matchesByKey, needsPerCandidate: false };
      let needsPerCandidate = false;
      for (const collection of batchCollections) {
        let hasNull = false;
        await activeCatalogue().withSlot(collection.__SlotKey, async item => {
          const owner = acquireNativeItemLinkOwner(item);
          let operation: ReturnType<typeof linkedChildren.admitHandleOperation> | undefined;
          try {
            if (!item.LinkedChildrenLoaded) publishNativeItemLinks(item, await linkedChildren.load(session, item.Id));
            operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
            const summary = (await queryLinks<LinkSummary>(operation.handle, (raw, offset) => ({
              text: `WITH links AS (${raw.text})
                SELECT EXISTS(SELECT 1 FROM links WHERE "ItemId" IS NULL) AS has_null,
                  ARRAY(SELECT DISTINCT ${sql.guidKey('"ItemId"')} FROM links
                    WHERE "ItemId" IS NOT NULL AND ${sql.guidKey('"ItemId"')}=ANY($${offset + 1}::text[])) AS matched`,
              values: [...raw.values, candidateKeys],
            }))).rows[0];
            hasNull = summary.has_null === true;
            if (!hasNull) {
              for (const key of summary.matched ?? []) {
                let list = matchesByKey.get(key);
                if (!list) matchesByKey.set(key, list = []);
                list.push(collection);
              }
            }
          } finally {
            try { await operation?.release(); }
            finally { owner.release(); await linkedChildren.flushReleases({ session }); }
          }
        });
        if (hasNull) { needsPerCandidate = true; break; }
      }
      return { matchesByKey, needsPerCandidate };
    };

    let cachedCollections: CollectionSlot[] | null = null;
    for (let after = 0n;;) {
      const candidates = (await session.client.query<GroupingCandidate>(`SELECT "Id","__SlotKey","__SourceOrdinal",
          "Type"=ANY($4::bytea[]) AS "SupportsGrouping","Type"=$5::bytea AS "Video"
        FROM ${input} WHERE "__SourceOrdinal">$1 AND ($2 OR "Type"=ANY($3::bytea[]))
        ORDER BY "__SourceOrdinal" LIMIT 128`, [after, allTypes, groupedTypes, [movie, series], movie])).rows;
      if (!candidates.length) break;
      let fastMatches: Map<string, CollectionSlot[]> | null = null;
      if (cataloguePlan && candidates.some(candidate => candidate.SupportsGrouping)) {
        if (cachedCollections === null) {
          cachedCollections = [];
          for (let collectionAfter = 0n;;) {
            const offset = cataloguePlan.values.length;
            const collections = (await session.client.query<CollectionSlot>({ text: `SELECT "Id","__SlotKey","__SourceOrdinal"
              FROM (${cataloguePlan.text}) item WHERE "Type"=$${offset + 1}::bytea
                AND "__SourceOrdinal">$${offset + 2} ORDER BY "__SourceOrdinal" LIMIT 128`,
            values: [...cataloguePlan.values, boxSet, collectionAfter] })).rows;
            if (!collections.length) break;
            cachedCollections.push(...collections);
            collectionAfter = BigInt(collections[collections.length - 1].__SourceOrdinal);
          }
        }
        const batched = await resolvedMatchesByCandidate(candidates, cachedCollections);
        if (!batched.needsPerCandidate) fastMatches = batched.matchesByKey;
      }
      for (const candidate of candidates) {
        await session.client.query(`TRUNCATE ${matches}`);
        if (candidate.SupportsGrouping && cataloguePlan) {
          if (fastMatches) {
            const key = decodeNativeTextBytes(candidate.Id).replaceAll('-', '').toLowerCase();
            const hits = fastMatches.get(key) ?? [];
            if (hits.length) {
              await session.client.query(
                `INSERT INTO ${matches}("Ordinal","SlotKey","Id")
                 SELECT * FROM unnest($1::bigint[], $2::uuid[], $3::bytea[])`,
                [hits.map(c => c.__SourceOrdinal), hits.map(c => c.__SlotKey), hits.map(c => c.Id)]
              );
            }
          } else {
            for (let collectionAfter = 0n;;) {
              const offset = cataloguePlan.values.length;
              const collections = (await session.client.query<CollectionSlot>({ text: `SELECT "Id","__SlotKey","__SourceOrdinal"
                FROM (${cataloguePlan.text}) item WHERE "Type"=$${offset + 1}::bytea
                  AND "__SourceOrdinal">$${offset + 2} ORDER BY "__SourceOrdinal" LIMIT 128`,
              values: [...cataloguePlan.values, boxSet, collectionAfter] })).rows;
              if (!collections.length) break;
              for (const collection of collections) await visitCollection(candidate, collection);
              collectionAfter = BigInt(collections[collections.length - 1].__SourceOrdinal);
            }
          }
        }
        await session.client.query(`INSERT INTO ${result}("Key","SlotKey","Collection")
          SELECT ${sql.guidKey('"Id"')},"SlotKey",TRUE FROM ${matches} ORDER BY "Ordinal"
          ON CONFLICT("Key") DO NOTHING`);
        await session.client.query(`INSERT INTO ${result}("Key","SlotKey","Collection")
          SELECT ${sql.guidKey('item."Id"')},item."__SlotKey",FALSE FROM ${input} item
          WHERE item."__SourceOrdinal"=$1 AND NOT EXISTS(SELECT 1 FROM ${matches})
            AND (NOT $2 OR NOT EXISTS(SELECT 1 FROM ${q(session.schemaName)}."LinkedChildren" alternate
              JOIN ${result} previous ON previous."Key"=${sql.guidKey('alternate."ChildId"')}
              WHERE alternate."ChildType"=2 AND ${sql.guidKey('alternate."ParentId"')}=${sql.guidKey('item."Id"')}))
          ON CONFLICT("Key") DO UPDATE SET "SlotKey"=EXCLUDED."SlotKey","Collection"=FALSE`,
        [candidate.__SourceOrdinal, candidate.Video]);
      }
      after = BigInt(candidates[candidates.length - 1].__SourceOrdinal);
    }
    const chosen = `SELECT item.*,chosen."Position" AS "Position",0 AS "Category"
      FROM ${input} item JOIN ${result} chosen ON chosen."SlotKey"=item."__SlotKey" AND NOT chosen."Collection"
      ${cataloguePlan ? `UNION ALL SELECT item.*,chosen."Position",0 FROM (${cataloguePlan.text}) item
        JOIN ${result} chosen ON chosen."SlotKey"=item."__SlotKey" AND chosen."Collection"` : ''}
      ${allTypes ? '' : `UNION ALL SELECT item.*,item."__SourceOrdinal",1 FROM ${input} item
        WHERE NOT (item."Type"=ANY($${(cataloguePlan?.values.length ?? 0) + 1}::bytea[]))`}`;
    const plan = Object.freeze({ text: `SELECT ${nativeItemQueryColumns('chosen')},
      row_number() OVER(ORDER BY chosen."Category",chosen."Position") AS "__SourceOrdinal"
      FROM (${chosen}) chosen`, values: Object.freeze([...(cataloguePlan?.values ?? []), ...(allTypes ? [] : [groupedTypes])]) });
    return Object.freeze<CollapsedFolderSource>({ plan, async withSlot(slot, callback) {
      const collection = (await session.client.query<{ present: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${result}
        WHERE "SlotKey"=$1 AND "Collection") AS present`, [slot])).rows[0].present;
      return (collection ? activeCatalogue() : source).withSlot(slot, callback);
    }, close });
  } catch (error) { await close(error, { failed: true }); throw error; }
}
