import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { idKey, nonemptyId, cleanValue, libraryError } from './records.js';
import { nativeItemTypes, nativeItemDescriptor, acquireNativeItemLinkOwner } from './native-item-entity.js';
import { cachedFolderChildrenSnapshot } from './folder-cache.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { metadataChildSequence } from './metadata-child-sequence.js';
import { createPostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';
import { resolvePostgresLinkedChildren, findPostgresLinkedChildByPath } from './postgres-linked-child-resolution.js';
import { buildPostgresSeriesEpisodePageQuery } from './postgres-series-episodes-query.js';
import { createPresentationUniqueKey } from './presentation-key.js';
import { resolveSeriesAsync } from './series-reference.js';
import { physicalPlan } from './postgres-folder-physical-plan.js';
import { withPostgresCachedFolderChildren } from './postgres-cached-folder-children.js';
import { hasPostgresFolderChildIds } from './postgres-folder-child-ids.js';
import { EMPTY_NATIVE_LINKS } from './postgres-linked-children.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { ItemQuerySql } from '../database/postgres-item-query-contracts.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { MetadataChildSequence } from './metadata-child-sequence.js';
import type { MetadataLibraryLoadOptions } from './metadata-context.js';
import type { CohortLinkStore, NativeItemCohort } from './native-item-cohort.js';
import type { NativeItemEntity, NativeItemLease, NativeLinkSession } from './native-item-entity-contracts.js';
import type { PostgresLinkedChildrenStore } from './postgres-linked-children.js';
import type { PostgresLinkedResolutionWorkspace } from './postgres-linked-resolution-workspace.js';

type Work<Result> = Result | PromiseLike<Result>;
type CachedFolderLibrary = Parameters<typeof withPostgresCachedFolderChildren>[0]['library'];
type LinkedChildHost = Parameters<typeof findPostgresLinkedChildByPath>[0];
type ChildBorrower = Parameters<typeof resolvePostgresLinkedChildren>[0]['itemCreation'] & LinkedChildHost['itemCreation'];
export interface MetadataChildrenLibrary {
  options: CachedFolderLibrary['options'] & NonNullable<LinkedChildHost['library']['options']>;
  store: CachedFolderLibrary['store'];
  itemCreation?: ChildBorrower;
  load(db: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions): Work<{
    byId: ReadonlyMap<string, NativeItemEntity>;
    dispose(options?: { session: PostgresDatabase }): Work<void>;
  }>;
  getCollectionFolders(item: NativeItemEntity): Work<readonly NativeItemEntity[]>;
}
export type MetadataChildrenLinks = CohortLinkStore & Pick<PostgresLinkedChildrenStore,
  'admitHandleOperation' | 'plan' | 'count' | 'recordResolution'>;
export interface MetadataChildrenOptions {
  store: Pick<MetadataStore, 'run'>;
  library: MetadataChildrenLibrary;
  linkedChildren?: MetadataChildrenLinks;
  configuration?: { DisplaySpecialsWithinSeasons?: boolean | null };
  libraryOptions?: NonNullable<Parameters<typeof createPresentationUniqueKey>[1]>['libraryOptions'];
}
interface ChildSelectionOptions {
  series?: NativeItemEntity | null;
  physicalSeriesId?: string | null;
  includeLinkedChildren?: boolean;
  preserveDuplicates?: boolean;
  includeItemTypes?: readonly string[];
}
interface MetadataChildren {
  children(item: NativeItemEntity): Promise<MetadataChildSequence>;
  physical(item: NativeItemEntity, options?: ChildSelectionOptions): Promise<MetadataChildSequence>;
  recursive(item: NativeItemEntity, options?: ChildSelectionOptions): Promise<MetadataChildSequence>;
  linked(item: NativeItemEntity): Promise<MetadataChildSequence>;
  seasonEpisodes(item: NativeItemEntity, options?: ChildSelectionOptions): Promise<MetadataChildSequence>;
  seriesEpisodes(item: NativeItemEntity): Promise<MetadataChildSequence>;
  tracks(item: NativeItemEntity): Promise<MetadataChildSequence>;
  albums(item: NativeItemEntity): Promise<MetadataChildSequence>;
  libraryFolderIds(item: NativeItemEntity): Promise<string[]>;
}
type SelectionMode = 'linked' | 'series' | 'season' | 'artist-by-name' | 'children' | 'albums' | 'tracks' | 'physical' | 'recursive';
type ChildPredicate = (item: NativeItemEntity) => boolean;
type Ordinal = string | bigint | number;
type ChildRow = Record<string, unknown> & { Id: Uint8Array; Ordinal: Ordinal };
type CaptureEntry = { item: NativeItemEntity; ordinal: bigint; id?: Uint8Array | null };
type BorrowedEntry = { item: NativeItemEntity; owner: NativeItemLease; retained: boolean };
type BorrowedSources = Map<string, { reference: WeakRef<NativeItemEntity>; owner: NativeItemLease }>;

const plan = (text: string, values: readonly unknown[] = []): ItemQuerySql => Object.freeze({ text, values: Object.freeze(values) });
const encoded = (value: unknown) => value == null ? null : nativeTextBytes(value);
const type = (sql: ReturnType<typeof nativeTextSql>, alias: string) => `substring(${sql.projection(`${alias}."Type"`)} from '[^.]+$')`;

async function cleanupResources(primary: unknown, operations: readonly (() => unknown)[], message: string) {
  const failures: unknown[] = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { failures.push(error); }
  }
  if (failures.length) {
    const detail = failureProperty(primary, 'message');
    throw new AggregateError(primary ? [primary, ...failures] : failures,
      detail == null ? message : `${detail}`, primary ? { cause: primary } : undefined);
  }
}


/** SQL owns each complete membership and its order. All repository rows are
 * mapped into an owned typed cohort before metadata mutations can begin. */
export function createMetadataChildren(options: MetadataChildrenOptions): Readonly<MetadataChildren> {
  const { store, library, linkedChildren: links, configuration = {}, libraryOptions = {} } = options;
  if (!store || !library || !links) throw new TypeError('Metadata children require the native store, library and shared relation repository.');
  const linkedChildren = links;
  const itemCreation = () => {
    if (!library.itemCreation) throw new TypeError('Metadata children require the authoritative item creation cache.');
    return library.itemCreation;
  };
  const keyFor = (item: NativeItemEntity) => item.PresentationUniqueKey ?? createPresentationUniqueKey(item, { libraryOptions });
  const findByPath = (identity: string) => findPostgresLinkedChildByPath({ library, store, itemCreation: itemCreation() }, identity);

  async function capturePage(session: PostgresDatabase, cohort: NativeItemCohort, target: string, page: readonly CaptureEntry[]) {
    if (!page.length) return [];
    const slots = await cohort.captureSlots(page.map(entry => entry.item));
    // Publish the bounded capture in source order. The final view joins
    // this selection directly to the captured slots.
    await session.client.query(`INSERT INTO ${target}("Ordinal","Id","SlotKey","Type")
      SELECT ordinal,id,slot,type FROM
        unnest($1::bigint[],$2::bytea[],$3::uuid[],$4::bytea[]) WITH ORDINALITY
          AS captured(ordinal,id,slot,type,position) ORDER BY position`,
    [page.map(entry => entry.ordinal), page.map(entry => entry.id ?? encoded(entry.item.Id)), slots,
      page.map(entry => encoded(entry.item.NativeType))]);
    return slots;
  }

  async function capturePlan(session: PostgresDatabase, source: ItemQuerySql, cohort: NativeItemCohort, target: string,
    { offset = 0n, predicate = () => true }: { offset?: bigint; predicate?: ChildPredicate } = {}) {
    const selected = q('mm_metadata_children_' + randomUUID().replaceAll('-', ''));
    const sql = nativeTextSql(session.schemaName);
    await session.client.query({ text: `CREATE TEMP TABLE ${selected} AS SELECT source."Ordinal",item.*,
      COALESCE(to_jsonb(source)->>'cycle','false')::boolean AS cycle FROM (${source.text}) source
      JOIN ${q(session.schemaName)}."BaseItems" item ON ${sql.guidKey('item."Id"')}=${sql.guidKey('source."Id"')}`, values: [...source.values] });
    let failure: unknown;
    try {
      if ((await session.client.query<{ cycle: boolean }>(`SELECT EXISTS(SELECT 1 FROM ${selected} WHERE cycle) AS cycle`)).rows[0].cycle) throw libraryError(409, 'The metadata folder hierarchy contains a cycle.');
      const columns = tableDefinition('BaseItems').columns;
      for (let after = 0n; ;) {
        const rows = (await session.client.query<ChildRow>(`SELECT * FROM ${selected} WHERE "Ordinal">$1 ORDER BY "Ordinal" LIMIT 128`, [after])).rows;
        if (!rows.length) return;
        const baseRows = rows.map(row => Object.fromEntries(columns.map(column => [column.name, decodeValue(column, row[column.name], 'postgres')])));
        // These repository instances can be refreshed and published into the
        // live item cache. Preserve each Folder's actual member relation so
        // publication cannot replace it with the constructor's empty value.
        const state = await library.load(session, null, { baseRows, includeFolderLinks: true, includeLinkGraph: false });
        let rowFailure: unknown;
        try {
          const page: CaptureEntry[] = [];
          for (const row of rows) {
            const item = state.byId.get(idKey(decodeNativeTextBytes(row.Id)));
            if (!item || !predicate(item)) continue;
            page.push({ item, ordinal: offset + BigInt(row.Ordinal), id: row.Id });
          }
          await capturePage(session, cohort, target, page);
        } catch (error) { rowFailure = error; throw error; }
        finally { await cleanupResources(rowFailure, [() => state.dispose({ session }), () => linkedChildren.flushReleases({ session })],
          'Metadata child page cleanup failed.'); }
        after = BigInt(rows[rows.length - 1].Ordinal);
      }
    } catch (error) { failure = error; throw error; }
    finally { await cleanupResources(failure, [() => session.client.query(`DROP TABLE ${selected}`)],
      'Metadata child capture table cleanup failed.'); }
  }

  async function capturePhysicalChildren(session: PostgresDatabase, parent: NativeItemEntity, recursive: boolean, cohort: NativeItemCohort,
    target: string, predicate: ChildPredicate, liveSources: BorrowedSources) {
    const usesCapturedChildren = (current: NativeItemEntity) => hasPostgresFolderChildIds(current)
      || cachedFolderChildrenSnapshot(current) !== undefined;
    if (!usesCapturedChildren(parent)) {
      return capturePlan(session, await physicalPlan(session, parent, recursive, { linkedChildren, library }), cohort, target, { predicate });
    }
    const ancestry = q('mm_metadata_cached_path_' + randomUUID().replaceAll('-', ''));
    await session.client.query(`CREATE TEMP TABLE ${ancestry}(key text PRIMARY KEY)`);
    const cursor = { value: 0n };
    async function captureChildren(current: NativeItemEntity) {
      if (!usesCapturedChildren(current)) {
        await capturePlan(session, await physicalPlan(session, current, recursive, { linkedChildren, library }), cohort, target,
          { predicate, offset: cursor.value });
        cursor.value = BigInt((await session.client.query<{ value: Ordinal }>(`SELECT COALESCE(max("Ordinal"),0) AS value FROM ${target}`)).rows[0].value);
        return;
      }
      const key = idKey(current.Id);
      const entered = await session.client.query(`INSERT INTO ${ancestry}(key) VALUES($1) ON CONFLICT DO NOTHING`, [key]);
      if (!entered.rowCount) throw libraryError(409, 'The metadata folder hierarchy contains a cycle.');
      let failure: unknown;
      try {
        // Root ID replay and explicit warm Children share the same admitted
        // source as navigation. SQL retains the complete sequence; each page
        // borrows its exact entities until capture and recursive reads finish.
        await withPostgresCachedFolderChildren({ session, library, item: current }, async source => {
          for await (const page of source.pages()) {
            const pending: (BorrowedEntry & CaptureEntry)[] = [], borrowed: BorrowedEntry[] = [];
            let pageFailure: unknown;
            const flush = async () => {
              const slots = await capturePage(session, cohort, target, pending);
              for (const [index, entry] of pending.entries()) if (!liveSources.has(slots[index])) {
                liveSources.set(slots[index], { reference: new WeakRef(entry.item), owner: entry.owner });
                entry.retained = true;
              }
              pending.length = 0;
            };
            try {
              for (const child of page) {
                const entry = { item: child, owner: acquireNativeItemLinkOwner(child), retained: false };
                borrowed.push(entry);
                if (predicate(child)) pending.push(Object.assign(entry, { ordinal: ++cursor.value }));
                if (recursive && child.IsFolder) {
                  // Observe this prefix before descending into a live subtree.
                  await flush();
                  await captureChildren(child);
                }
              }
              await flush();
            } catch (error) { pageFailure = error; throw error; }
            finally { await cleanupResources(pageFailure,
              [...borrowed.filter(entry => !entry.retained).map(entry => () => entry.owner.release()),
                () => linkedChildren.flushReleases({ session })], 'Cached metadata page ownership cleanup failed.'); }
          }
        });
      } catch (error) { failure = error; throw error; }
      finally { await cleanupResources(failure, [() => session.client.query(`DELETE FROM ${ancestry} WHERE key=$1`, [key])],
        'Cached metadata child ancestry cleanup failed.'); }
    }
    let failure: unknown;
    try { await captureChildren(parent); }
    catch (error) { failure = error; throw error; }
    finally { await cleanupResources(failure, [() => session.client.query(`DROP TABLE ${ancestry}`)],
      'Cached metadata child path table cleanup failed.'); }
  }

  async function captureLinks(session: PostgresDatabase, item: NativeItemEntity, cohort: NativeItemCohort, target: string,
    offset = 0n, predicate: ChildPredicate = () => true) {
    if (nativeItemDescriptor(item.NativeType).family !== 'folder') return;
    const operation = linkedChildren.admitHandleOperation(item.LinkedChildren);
    const links = operation.handle;
    let resolution: PostgresLinkedResolutionWorkspace | undefined;
    let captured: NativeItemCohort | undefined;
    let failure: unknown;
    try {
      if (links === EMPTY_NATIVE_LINKS) return;
      resolution = await createPostgresLinkedResolutionWorkspace(session, { linksPlan: linkedChildren.plan(links) });
      captured = await createNativeItemCohort({ linkedChildren });
      await resolvePostgresLinkedChildren({ session, item, library, links, linkedChildren,
        itemCreation: itemCreation(), findByPath, resolution, cohort: captured });
      for (let after = 0n; ;) {
        const page = await captured.page({ after });
        let pageFailure: unknown;
        try {
          if (!page.entries.length) break;
          const selected = page.entries.filter(entry => predicate(entry.item))
            .map(entry => ({ item: entry.item, ordinal: offset + entry.Ordinal }));
          await capturePage(session, cohort, target, selected);
          after = page.entries[page.entries.length - 1].Ordinal;
        } catch (error) { pageFailure = error; throw error; }
        finally { await cleanupResources(pageFailure, [() => page.release()], 'Metadata linked child page cleanup failed.'); }
      }
    } catch (error) { failure = error; throw error; }
    finally {
      const errors: unknown[] = [];
      for (const cleanup of [() => captured?.release(), () => resolution?.dispose(failure),
        () => operation.release(), () => linkedChildren.flushReleases({ session })]) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
      if (errors.length) {
        const detail = failureProperty(failure, 'message');
        throw new AggregateError(failure ? [failure, ...errors] : errors,
          detail == null ? 'Metadata linked child cleanup failed.' : `${detail}`, failure ? { cause: failure } : undefined);
      }
    }
  }

  async function selected(item: NativeItemEntity, mode: SelectionMode, { series, physicalSeriesId, includeLinkedChildren = true,
    preserveDuplicates = false, includeItemTypes }: ChildSelectionOptions = {}): Promise<MetadataChildSequence> {
    if (includeItemTypes !== undefined && (!Array.isArray(includeItemTypes)
      || includeItemTypes.some(type => !nativeItemTypes.includes(type)))) {
      throw new TypeError('Metadata child filters require exact native item types.');
    }
    const liveSources: BorrowedSources = new Map();
    const releaseSources = async ({ session }: { session?: NativeLinkSession } = {}) => {
      for (const source of liveSources.values()) source.owner.release();
      liveSources.clear(); await linkedChildren.flushReleases({ session });
    };
    const capturing = await createNativeItemCohort({ linkedChildren,
      resolveLiveItem: (_id, slot) => liveSources.get(slot)?.reference.deref(), onRelease: releaseSources });
    let cohort: NativeItemCohort | null = capturing, view: NativeItemCohort | undefined;
    try {
      view = await store.run(async session => {
        const target = q('mm_metadata_selection_' + randomUUID().replaceAll('-', ''));
        await session.client.query(`CREATE TEMP TABLE ${target}("Ordinal" bigint,"Id" bytea,"SlotKey" uuid,"Type" bytea NOT NULL)`);
        let failure: unknown;
        try {
          if (mode === 'linked') await captureLinks(session, item, capturing, target);
          else if (mode === 'season' || mode === 'series') {
            if (mode === 'season' && !series) {
              series = await resolveSeriesAsync(item, id => itemCreation().getItemById(id));
            }
            const receiver = mode === 'series' ? item : series;
            if (receiver && (mode === 'series' || receiver.SourceType !== 'Channel' && receiver.SourceType !== 1)) {
              const { configuration: currentConfiguration = configuration } = options;
              const query = buildPostgresSeriesEpisodePageQuery(session, { mode: mode === 'series' ? 'series' : 'season',
                seasonId: mode === 'season' ? item.Id : undefined, seriesKey: keyFor(receiver),
                includeMissing: true, includeSpecials: currentConfiguration.DisplaySpecialsWithinSeasons ?? true, groupByPresentationKey: false });
              let relation = query.relation;
              if (nonemptyId(physicalSeriesId)) {
                const sql = nativeTextSql(session.schemaName), index = relation.values.length + 1;
                relation = plan(`WITH RECURSIVE candidates AS (${relation.text}), ancestry AS (
                  SELECT "Id" AS item_id,"Id",ARRAY[${sql.guidKey('"Id"')}] AS seen FROM candidates
                  UNION ALL SELECT ancestry.item_id,parent."Id",ancestry.seen||${sql.guidKey('parent."Id"')}
                  FROM ancestry JOIN ${q(session.schemaName)}."BaseItems" current ON ${sql.guidKey('current."Id"')}=${sql.guidKey('ancestry."Id"')}
                  JOIN ${q(session.schemaName)}."BaseItems" parent ON ${sql.guidKey('parent."Id"')}=${sql.guidKey('current."ParentId"')}
                  WHERE NOT ${sql.guidKey('parent."Id"')}=ANY(ancestry.seen)
                ) SELECT * FROM candidates WHERE EXISTS(SELECT 1 FROM ancestry WHERE
                  ${sql.guidKey('ancestry.item_id')}=${sql.guidKey('candidates."Id"')} AND ${sql.guidKey('ancestry."Id"')}=$${index})
                  ORDER BY "Ordinal"`, [...relation.values, idKey(physicalSeriesId)]);
              }
              await capturePlan(session, relation, capturing, target);
            }
          } else if (mode === 'artist-by-name') {
            const sql = nativeTextSql(session.schemaName), items = `${q(session.schemaName)}."BaseItems"`;
            const source = plan(`SELECT item."Id",row_number() OVER(ORDER BY item."SortName" ASC NULLS FIRST,item."Id") AS "Ordinal"
              FROM ${items} item WHERE ${type(sql, 'item')} IN ('Audio','MusicVideo','MusicAlbum') AND item."IsFolder" IS NOT TRUE
              AND EXISTS(SELECT 1 FROM ${q(session.schemaName)}."ItemValuesMap" map JOIN ${q(session.schemaName)}."ItemValues" value
                ON ${sql.guidKey('value."ItemValueId"')}=${sql.guidKey('map."ItemValueId"')}
                WHERE ${sql.guidKey('map."ItemId"')}=${sql.guidKey('item."Id"')}
                  AND value."Type" IN(0,1) AND value."CleanValue"=$1)`, [encoded(cleanValue(item.Name))]);
            await capturePlan(session, source, capturing, target);
          } else {
            const predicate: ChildPredicate = mode === 'albums' ? value => value.Type==='MusicAlbum' : mode === 'tracks' ? value => ['Audio', 'AudioBook'].includes(value.Type)
              : item.Type === 'MusicArtist' && mode === 'children' ? value => ['Audio', 'AudioBook', 'MusicAlbum', 'MusicVideo'].includes(value.Type) && !value.IsFolder : () => true;
            await capturePhysicalChildren(session, item, mode !== 'physical', capturing, target, predicate, liveSources);
            if (mode !== 'physical' && includeLinkedChildren) {
              const offset = BigInt((await session.client.query<{ value: Ordinal }>(`SELECT COALESCE(max("Ordinal"),0) AS value FROM ${target}`)).rows[0].value);
              await captureLinks(session, item, capturing, target, offset, predicate);
            }
          }
          const sql = nativeTextSql(session.schemaName);
          // Hydrate the complete captured Children collection before filtering:
          // a malformed late sibling must still fail before the first callback.
          const source = includeItemTypes === undefined ? target : `(SELECT * FROM ${target} WHERE "Type"=ANY($1::bytea[])) filtered`;
          const selection = mode === 'linked' || preserveDuplicates ? `SELECT row_number() OVER(ORDER BY "Ordinal") AS "Ordinal","SlotKey" FROM ${source} ORDER BY "Ordinal"`
            : `WITH ranked AS (SELECT *,row_number() OVER(PARTITION BY ${sql.guidKey('"Id"')} ORDER BY "Ordinal") AS first,
              first_value("SlotKey") OVER(PARTITION BY ${sql.guidKey('"Id"')} ORDER BY "Ordinal" DESC) AS last_slot FROM ${source})
              SELECT row_number() OVER(ORDER BY "Ordinal") AS "Ordinal",last_slot AS "SlotKey" FROM ranked WHERE first=1 ORDER BY "Ordinal"`;
          view = await capturing.view({ session, plan: plan(selection, includeItemTypes === undefined ? [] : [includeItemTypes.map(encoded)]) });
          return view;
        } catch (error) { failure = error; throw error; }
        finally { await cleanupResources(failure, [() => session.client.query(`DROP TABLE ${target}`)],
          'Metadata child selection table cleanup failed.'); }
      });
      await cohort.release(); cohort = null;
      return metadataChildSequence(view, linkedChildren, store);
    } catch (error) {
      await cleanupResources(error, [() => view?.release(), () => cohort?.release(), releaseSources], 'Metadata child selection ownership cleanup failed.');
      throw error;
    }
  }

  async function libraryFolderIds(item: NativeItemEntity) {
    const queue = q('mm_boxset_queue_' + randomUUID().replaceAll('-', '')), visited = q('mm_boxset_seen_' + randomUUID().replaceAll('-', '')),
      output = q('mm_boxset_folders_' + randomUUID().replaceAll('-', ''));
    return store.run(async session => {
      await session.client.query(`CREATE TEMP TABLE ${queue}(path bigint[] PRIMARY KEY,id bytea,done boolean DEFAULT FALSE);
        CREATE TEMP TABLE ${visited}(id text PRIMARY KEY); CREATE TEMP TABLE ${output}(id bytea,key text PRIMARY KEY,path bigint[])`);
      let failure: unknown;
      try {
        await session.client.query(`INSERT INTO ${queue}(path,id) VALUES (ARRAY[0::bigint],$1)`, [encoded(item.Id)]);
        for (;;) {
          const row = (await session.client.query<{ path: readonly string[]; id: Uint8Array }>(`SELECT * FROM ${queue} WHERE NOT done ORDER BY path LIMIT 1`)).rows[0];
          if (!row) break;
          await session.client.query(`UPDATE ${queue} SET done=TRUE WHERE path=$1`, [row.path]);
          const id = decodeNativeTextBytes(row.id), value = idKey(id) === idKey(item.Id) ? item : await itemCreation().getItemById(id);
          if (!value) continue;
          const owner = acquireNativeItemLinkOwner(value);
          let itemFailure: unknown;
          try {
          if (value.Type === 'BoxSet') {
            if (!(await session.client.query(`INSERT INTO ${visited}(id) VALUES($1) ON CONFLICT DO NOTHING`, [idKey(value.Id)])).rowCount) continue;
            const children = await selected(value, 'linked');
            let childFailure: unknown;
            try { let ordinal = 0n; for await (const page of children.pages()) for (const child of page) {
              await session.client.query(`INSERT INTO ${queue}(path,id) VALUES($1,$2)`, [[...row.path, String(++ordinal)], encoded(child.Id)]);
            } } catch (error) { childFailure = error; throw error; }
            finally { await cleanupResources(childFailure, [() => children.close()], 'BoxSet affiliation child sequence cleanup failed.'); }
          } else {
            let ordinal = 0n;
            for (const folder of await library.getCollectionFolders(value)) await session.client.query(`INSERT INTO ${output}(id,key,path) VALUES($1,$2,$3)
              ON CONFLICT(key) DO NOTHING`, [encoded(folder.Id), idKey(folder.Id), [...row.path, String(++ordinal)]]);
          }
          } catch (error) { itemFailure = error; throw error; }
          finally { await cleanupResources(itemFailure, [() => owner.release(), () => linkedChildren.flushReleases({ session })],
            'BoxSet affiliation entity ownership cleanup failed.'); }
        }
        const result: string[] = [];
        for (let after = 0n; ;) {
          const page = (await session.client.query<{ id: Uint8Array; ordinal: Ordinal }>(`SELECT * FROM (SELECT id,row_number() OVER(ORDER BY path) AS ordinal FROM ${output}) value
            WHERE ordinal>$1 ORDER BY ordinal LIMIT 128`, [after])).rows;
          if (!page.length) return result;
          for (const row of page) result.push(decodeNativeTextBytes(row.id));
          after = BigInt(page[page.length - 1].ordinal);
        }
      } catch (error) { failure = error; throw error; }
      finally { await cleanupResources(failure, [() => session.client.query(`DROP TABLE ${queue},${visited},${output}`)],
        'BoxSet affiliation selection cleanup failed.'); }
    });
  }
  const children: MetadataChildren = {
    children: item => selected(item, item.Type === 'BoxSet' ? 'linked' : item.Type === 'Season' ? 'season'
      : item.Type === 'MusicArtist' && !nonemptyId(item.ParentId) ? 'artist-by-name' : item.Type === 'MusicAlbum' ? 'tracks' : 'children'),
    physical: (item, options) => selected(item, 'physical', options), recursive: (item,options) => selected(item, 'recursive',options),
    linked: item => selected(item, 'linked'),
    seasonEpisodes: (item, options) => selected(item, 'season', options), seriesEpisodes: item => selected(item, 'series'),
    tracks: item => selected(item, 'tracks'), albums: item => selected(item, 'albums'), libraryFolderIds
  };
  return Object.freeze(children);
}
