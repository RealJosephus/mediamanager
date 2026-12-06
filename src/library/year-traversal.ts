import { randomUUID } from 'node:crypto';
import { nativeItemDescriptor } from './native-item-entity.js';
import { libraryError } from './records.js';
import { createPostgresYearsSource, yearsFailure } from './postgres-years-source.js';
import { createYearFolderSource } from './year-folder-source.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { FolderWork } from './postgres-folder-contracts.js';
import type { PostgresYearsSource } from './postgres-years-source.js';
import type { AppendYearItems, YearFolderLibrary, YearFolderState } from './year-folder-source.js';

export type YearTraversalInput = { includeItemTypes?: readonly string[]; excludeItemTypes?: readonly string[]; mediaTypes?: readonly string[] };
export type YearFramePage = Awaited<ReturnType<PostgresYearsSource['framePage']>>;
export type YearVisibility = (source: PostgresYearsSource, entries: YearFramePage) => FolderWork<readonly boolean[]>;
export type YearSpecialChildren = (parent: NativeItemEntity, options: { recursive: boolean; input?: YearTraversalInput },
  append: AppendYearItems) => FolderWork<unknown>;
export type YearTraversalOptions<State extends YearFolderState, User> = {
  library: YearFolderLibrary<State, User>;
  database: PostgresDatabase;
  parent: NativeItemEntity;
  state: State;
  user: User;
  hasUser: boolean;
  recursive: boolean;
  input: YearTraversalInput;
  virtualChildren(state: State): readonly NativeItemEntity[];
  specialChildren: YearSpecialChildren;
  visiblePage: YearVisibility;
  signal?: AbortSignal;
};

/** Traverse YearsController's actual Folder sources. SQL owns the DFS queue,
 * Guid visited set, occurrence count and final Guid winners. Source callbacks
 * are the native UserView branch and per-item IsVisible, not public Items. */
export async function withYearTraversal<State extends YearFolderState, User, Result>(
  { library, database, parent, user, hasUser, recursive, input, state, virtualChildren, specialChildren, visiblePage, signal }: YearTraversalOptions<State, User>,
  consume: (source: PostgresYearsSource) => FolderWork<Result>) {
  const isFolder = parent.IsFolder && nativeItemDescriptor(parent.NativeType).family === 'folder';
  const rootView = isFolder && hasUser && parent.Type === 'UserView';
  const directSpecial = isFolder && hasUser && !recursive && ['Series', 'Season'].includes(parent.Type);
  const rootPlaylist = isFolder && hasUser && parent.Type === 'Playlist';
  const mode = !isFolder ? 'leaf' : rootView ? recursive ? 'user-view' : 'userless-direct'
    : directSpecial ? 'userless-direct' : rootPlaylist ? recursive ? 'user-playlist' : 'user-playlist-direct'
    : hasUser ? recursive ? 'user-recursive' : 'user-direct' : recursive ? 'userless-recursive' : 'userless-direct';
  let source: PostgresYearsSource | undefined, rootSlot: string | undefined;
  let failed = false, primary: unknown;
  try {
    const linkedChildren = library.options.linkedChildren;
    if (!linkedChildren) throw new TypeError('Year traversal requires the shared relation repository.');
    const admitted = source = await createPostgresYearsSource(database, { linkedChildren, mode,
      includeItemTypes: input.includeItemTypes, excludeItemTypes: input.excludeItemTypes, mediaTypes: input.mediaTypes, signal,
      // queryYears already owns this manager/root entity through the complete
      // traversal. Borrow its actual Children/VirtualChildren graph rather than
      // restoring a scalar snapshot and losing the root's warm relationships.
      resolveSourceSlot: parent.Type === 'AggregateFolder' ? slot => slot === rootSlot ? operation => operation(parent) : undefined : undefined });
    if (!isFolder) {
      await admitted.append([parent], [[0n]], { visible: true });
      return await consume(admitted);
    }
    if (hasUser && !user && !directSpecial && (!rootView || recursive)) {
      throw libraryError(rootView ? 500 : 400, "Value cannot be null. (Parameter 'user')");
    }
    if (rootView || directSpecial) {
      let ordinal = 0n;
      await specialChildren(parent, { recursive, input: rootView && recursive ? input : {} }, async items => {
        await admitted.append(items, items.map(() => [++ordinal]), { visible: true });
      });
      return await consume(admitted);
    }
    const reader = createYearFolderSource({ library, database, state, user, virtualChildren, signal });
    rootSlot = await admitted.capture(parent);
    await admitted.enqueue({ path: [0n], slot: rootSlot, id: parent.Id });
    // Userless recursive links are read only after the entire initial physical
    // DFS. They contribute their own values, but are not recursively expanded.
    if (!hasUser && recursive) await admitted.enqueue({ path: [1n], slot: rootSlot, id: parent.Id, kind: 'root-links' });
    for (;;) {
      signal?.throwIfAborted();
      const work = await admitted.next();
      if (!work) break;
      await admitted.withSlot(work.slot, async item => {
        const frame = randomUUID();
        let local = 0n;
        const append: AppendYearItems = (items, sourceOptions = {}) => admitted.append(items, items.map(() => [...work.path, ++local]),
          { frame, visible: !hasUser, ...sourceOptions });
        if (work.kind === 'root-links') { await reader.linked(item, append); return; }
        if (hasUser) {
          if (item.Type === 'UserView') await specialChildren(item, { recursive: false, input: {} }, append);
          else await reader.eligible(item, append);
          await reader.linked(item, append);
          // AddChildren materializes complete Children+links, then all visible
          // occurrences, then applies type/media filters, before descending.
          for (let after = 0n;;) {
            const page = await admitted.framePage(frame, after);
            if (!page.length) break;
            await admitted.setVisible(page, await visiblePage(admitted, page));
            after = page[page.length - 1].ordinal;
          }
        } else await reader.physical(item, append);
        if (recursive && !rootPlaylist) for (let after = 0n;;) {
          const page = await admitted.folders(frame, after);
          if (!page.length) break;
          for (const entry of page) await admitted.enqueue({ path: entry.path, slot: entry.slot, id: entry.id });
          after = page[page.length - 1].ordinal;
        }
      });
    }
    return await consume(admitted);
  } catch (reason) { failed = true; primary = reason; throw reason; }
  finally {
    try { await source?.close({ failed }); }
    catch (cleanup) { throw yearsFailure(failed ? [primary, cleanup] : [cleanup]); }
  }
}
