import { randomUUID } from 'node:crypto';
import { withCleanup } from '../core/operation-failure.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { visitPostgresRowPlanPages } from '../database/postgres-item-query.js';
import { withPostgresCachedFolderChildren } from './postgres-cached-folder-children.js';
import { resolvePostgresSearchCollation } from './postgres-search-provider.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { LibraryOptionsStore } from './library-options-store.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { CachedFolderLibrary, CachedFolderView } from './postgres-cached-folder-children.js';
import type { FolderPage, FolderWork } from './postgres-folder-contracts.js';
import type { SearchCollationScope } from './postgres-search-provider.js';

type PhysicalRootHost = { getAggregateFolder(): FolderWork<NativeItemEntity> };
type MediaFolderHost = PhysicalRootHost & { getUserRootFolder(): FolderWork<NativeItemEntity> };
type Culture = Parameters<typeof resolvePostgresSearchCollation>[1];
type MediaFolderLibrary<Item> = CachedFolderLibrary & {
  options: { localization?: { context?: { culture?: Culture } } };
  getCollectionFolders(folder: NativeItemEntity): FolderWork<readonly NativeItemEntity[]>;
  projectMediaFolderPage(session: PostgresDatabase, folders: readonly NativeItemEntity[]): FolderWork<readonly Item[]>;
};
type CandidateFolder = { item: NativeItemEntity; slot?: string; virtualIndex?: number };
type GalleryFolderRow = { slot: string; virtual_index: null; TotalRecordCount: bigint }
  | { slot: null; virtual_index: number; TotalRecordCount: bigint };

async function visitChildren(children: CachedFolderView, visit: (entries: FolderPage['entries']) => FolderWork<unknown>, signal?: AbortSignal) {
  for (let after = 0n;;) {
    signal?.throwIfAborted();
    const next = await children.withPage({ after }, async page => {
      if (page.entries.length) await visit(page.entries);
      return page.after;
    });
    if (next === after) return;
    after = next;
  }
}

export async function libraryPhysicalPaths(library: CachedFolderLibrary | undefined, host: PhysicalRootHost, signal?: AbortSignal) {
  const rows = await libraryPhysicalLocations(library, host, signal);
  return rows.map(row => row.path);
}

export async function libraryPhysicalLocations(library: CachedFolderLibrary | undefined, host: PhysicalRootHost, signal?: AbortSignal) {
  const item = await host.getAggregateFolder();
  if (!library) throw new TypeError('Physical paths require the library service.');
  return library.store.run(session => withPostgresCachedFolderChildren({ session, library, item }, async children => {
    const paths: { id: string; path: string | null }[] = [];
    await visitChildren(children, entries => {
      for (const { item: child } of entries) {
        if (!child.PhysicalLocations) throw new TypeError('child.PhysicalLocations is not iterable');
        for (const location of child.PhysicalLocations) paths.push({ id: child.Id, path: location });
      }
    }, signal);
    return paths;
  }), { signal });
}

export async function libraryMediaFolders<Item>(library: MediaFolderLibrary<Item> | undefined, host: MediaFolderHost,
  optionsStore: Pick<LibraryOptionsStore, 'bind'> | undefined, isHidden?: boolean | null, signal?: AbortSignal) {
  const item = await host.getUserRootFolder();
  const aggregate = await host.getAggregateFolder();
  if (!aggregate.VirtualChildren) throw new TypeError('aggregate.VirtualChildren is not iterable');
  const virtualChildren = [...aggregate.VirtualChildren];
  if (!library) throw new TypeError('Media folders require the library service.');
  const enabled = async (folder: NativeItemEntity) => {
    const collection = folder.Type === 'CollectionFolder' ? folder
      : (await library.getCollectionFolders(folder)).find(entry => entry.Type === 'CollectionFolder');
    if (collection == null) return true;
    if (!optionsStore) throw new TypeError('Collection folders require the library options store.');
    return (await optionsStore.bind(collection.Id, collection.Path)).Enabled;
  };

  return library.store.run(session => withPostgresCachedFolderChildren({ session, library, item }, async children => {
    const name = q('mm_media_folders_' + randomUUID().replaceAll('-', ''));
    const selected = `${q('pg_temp')}.${name}`;
    let collation: SearchCollationScope | undefined, creationAttempted = false, position = 0n;
    const append = async (entries: readonly CandidateFolder[]) => {
      const positions: bigint[] = [], slots: (string | null)[] = [], virtualIndexes: (number | null)[] = [];
      const sortNames: (Buffer | null)[] = [], visible: (boolean | null | undefined)[] = [], hidden: (boolean | undefined)[] = [];
      for (const entry of entries) {
        const folder = entry.item;
        positions.push(++position);
        slots.push(entry.slot ?? null);
        virtualIndexes.push(entry.virtualIndex ?? null);
        const isEnabled = await enabled(folder);
        visible.push(isEnabled);
        hidden.push(folder.IsHidden);
        sortNames.push(isEnabled && folder.SortName != null ? nativeTextBytes(folder.SortName) : null);
      }
      await session.client.query({ text: `INSERT INTO ${selected} SELECT * FROM
        unnest($1::bigint[], $2::uuid[], $3::integer[], $4::bytea[], $5::boolean[], $6::boolean[])`,
      values: [positions, slots, virtualIndexes, sortNames, visible, hidden], signal });
    };

    return withCleanup(async () => {
      collation = await resolvePostgresSearchCollation(session, library.options.localization?.context?.culture ?? 'en-US', { signal });
      creationAttempted = true;
      await session.client.query({ text: `CREATE TEMP TABLE ${name} (position bigint PRIMARY KEY,
        slot uuid, virtual_index integer, sort_name bytea, enabled boolean, hidden boolean)`, signal });
      // Preserve live SortName values and the Children.Concat(VirtualChildren) order.
      // SQL retains the complete candidate set while DTO projection borrows one page.
      await visitChildren(children, append, signal);
      for (let offset = 0; offset < virtualChildren.length; offset += 128) {
        await append(virtualChildren.slice(offset, offset + 128).map((child, index) => ({ item: child, virtualIndex: offset + index })));
      }
      const sql = nativeTextSql(session.schemaName);
      const key = `replace(replace(${sql.projection('sort_name')}, chr(1) || '0', ''), chr(1) || '1', '')`;
      const plan = { text: `SELECT slot, virtual_index, count(*) OVER () AS "TotalRecordCount" FROM ${selected}
        WHERE enabled AND ($1::boolean IS NULL OR hidden = $1)
        ORDER BY ${key} COLLATE ${q(collation.schema)}.${q(collation.name)} ASC NULLS FIRST, position`,
      values: [isHidden ?? null], startIndex: 0 };
      const items: Item[] = [];
      const { total, startIndex } = await visitPostgresRowPlanPages<GalleryFolderRow>(session, plan, { signal }, rows =>
        children.withSlots(rows.flatMap(row => row.slot == null ? [] : [row.slot]), async physical => {
          let index = 0;
          const page = rows.map(row => row.slot == null ? virtualChildren[row.virtual_index] : physical[index++]);
          items.push(...await library.projectMediaFolderPage(session, page));
        }));
      return { Items: items, TotalRecordCount: total, StartIndex: startIndex };
    }, [async () => {
      if (!creationAttempted || session.connectionReleaseError) return;
      try { await session.client.query(`DROP TABLE IF EXISTS ${selected}`); }
      catch (error) { session.discardConnection(error); throw error; }
    }, () => collation?.release()], 'Media folder selection cleanup failed.');
  }), { signal });
}
