import { randomUUID } from 'node:crypto';
import { idKey, libraryError } from '../library/records.js';
import { loadLocalizationData } from '../core/localization-data.js';
import { applyItemMetadataUpdate, metadataEditFlags, peopleItemTypes } from './item-update.js';
import { ItemUpdateType, validateMetadataSaves } from './save-manager.js';
import { saveMetadataItem } from './save-item.js';
import { assertKnownItem } from './editor-service.js';
import { clrTrim } from './whitespace.js';
import { onMetadataChanged } from './metadata-changed.js';
import { cloneNativeItemEntity, acquireNativeItemLinkOwner } from '../library/native-item-entity.js';
import { loadPostgresNavigationRows, loadPostgresRowsByIds, loadPostgresPageGraph } from '../library/postgres-library-query.js';
import { createNativeItemCohort } from '../library/native-item-cohort.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { captureMetadataEditSelection } from './edit-selection.js';
import { assertMetadataBaseline } from './metadata-baseline.js';
import { dropPostgresTemporaryTables } from '../database/postgres-temporary-tables.js';
import { withCleanup } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemEntity, NativeItemLease } from '../library/native-item-entity-contracts.js';
import type { LibraryState } from '../library/records.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { MetadataEditSelectionLibrary } from './edit-selection.js';
import type { ItemMetadataEditRequest } from './item-update.js';
import type { MetadataContextLoader, MetadataLoaded } from './loaded-context.js';
import type { MetadataUpdateHost } from './update-host.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
interface EditLibrary extends MetadataEditSelectionLibrary {
  load(db: PostgresDatabase, user: UserSnapshot | null,
    options: { includeUserData: false; includeLinkGraph: false; baseRows: readonly object[] }): Awaitable<LibraryState<PostgresDatabase>>;
  isItemVisible(item: NativeItemEntity, user: UserSnapshot, state: LibraryState<PostgresDatabase>): Awaitable<boolean>;
}
interface MetadataEditServiceOptions {
  library: EditLibrary;
  loadContext?: MetadataContextLoader;
  updates?: MetadataUpdateHost;
  refreshes?: { queue(id: string, options: { MetadataRefreshMode: 'FullRefresh'; ImageRefreshMode: 'FullRefresh'; ReplaceAllMetadata: boolean }, priority: number): Promise<unknown> };
  localizationData?: ReturnType<typeof loadLocalizationData>;
}

export class MetadataEditService {
  #closed = false;
  #pending = new Set<Promise<unknown>>();
  declare readonly library: EditLibrary;
  declare readonly loadContext: MetadataEditServiceOptions['loadContext'];
  declare readonly updates: MetadataEditServiceOptions['updates'];
  declare readonly refreshes: MetadataEditServiceOptions['refreshes'];
  declare readonly localizationData: NonNullable<MetadataEditServiceOptions['localizationData']>;
  constructor({ library, loadContext, updates, refreshes, localizationData = loadLocalizationData() }: MetadataEditServiceOptions) {
    Object.assign(this, { library, loadContext, updates, refreshes, localizationData });
  }

  update(itemId: string | undefined, request: ItemMetadataEditRequest,
    { user = null, check }: { user?: UserSnapshot | null; check?: () => Promise<void> } = {}) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Metadata editing is closing.'));
    let prepared: MetadataLoaded | undefined;
    const operation = withCleanup(async () => {
      // Credits keep their early write in the same writer boundary. Other
      // edits release the lookup connection before waiting on saver validation.
      if (request.People == null) {
        await check?.();
        const target = await this.library.store.run(database => this.#target(database, itemId, user));
        prepared = await target.loadContext.call(this, target.Id, { includeChildren: false });
        await validateMetadataSaves(prepared, ItemUpdateType.MetadataEdit, target.updates.registry);
      }
      return this.#saveEdit(itemId, request, user, prepared, check);
    }, [() => prepared?.dispose()], 'Metadata edit preparation cleanup failed.');
    this.#pending.add(operation);
    void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
    return operation;
  }

  async #target(database: PostgresDatabase, itemId: string | undefined, user: UserSnapshot | null) {
    const state = await this.library.load(database, user, { includeUserData: false, includeLinkGraph: false,
      baseRows: await loadPostgresPageGraph(database, await loadPostgresRowsByIds(database, [itemId]),
        await loadPostgresNavigationRows(database, itemId), { includeManualLinks: false }) });
    return withCleanup(async () => {
      const target = state.byId.get(idKey(itemId));
      if (!target || user && !await this.library.isItemVisible(target, user, state)) throw libraryError(404, 'Item not found.');
      assertKnownItem(target);
      const { loadContext, updates } = this;
      if (!loadContext || !updates || target.NativeType.startsWith('Plugin.')) {
        throw libraryError(501, `Metadata editing is not implemented for '${target.NativeType}'.`);
      }
      return { Id: target.Id, Type: target.Type, IsLocked: target.IsLocked, DisplayOrder: target.DisplayOrder, loadContext, updates };
    }, [() => state.dispose({ session: database })], 'Metadata edit target cleanup failed.');
  }

  #saveEdit(itemId: string | undefined, request: ItemMetadataEditRequest, user: UserSnapshot | null,
    prepared?: MetadataLoaded, check?: () => Promise<void>) {
    return this.library.store.serializeWrites(async database => {
      // Re-enter the same writer after any saver preflight. The native
      // credit update below can commit separately from the main item.
      await check?.();
      const linkedChildren = this.library.options.linkedChildren;
      if (!linkedChildren) throw new TypeError('Metadata edits require linked children storage.');
      const cohort = await createNativeItemCohort({ linkedChildren });
      const relation = q('mm_edit_' + randomUUID().replaceAll('-', ''));
      let ownedContext: MetadataLoaded | undefined, rootOwner: NativeItemLease | undefined;
      return withCleanup(async () => {
        const target = await this.#target(database, itemId, user);
        const { loadContext, updates } = target;
        const flags = metadataEditFlags(target, request), sql = nativeTextSql(database.schemaName);
        const rootContext = prepared ?? (ownedContext = await loadContext.call(this, target.Id, { includeChildren: false }));
        if (prepared) await assertMetadataBaseline(database, prepared);
        else await validateMetadataSaves(rootContext, ItemUpdateType.MetadataEdit, updates.registry);
        const item = cloneNativeItemEntity(rootContext.item);
        rootOwner = acquireNativeItemLinkOwner(item);
        await captureMetadataEditSelection({ database, library: this.library, loadContext,
          updates, root: item, lockChanged: flags.lockChanged, cohort, relation });

        const ancestors = new Map<string, NativeItemEntity>([[idKey(item.Id), item]]);
        const children = async function* (parent: NativeItemEntity) {
          await cohort.flush();
          const view = await cohort.view({ session: database, plan: {
            text: `SELECT "Ordinal","SlotKey" FROM ${relation} WHERE "Physical" AND ${sql.guidKey('"ParentId"')}=$1 ORDER BY "Ordinal"`,
            values: [idKey(parent.Id)] } });
          try {
            for (let after = 0n; ;) {
              const page = await view.page({ after, limit: 128 });
              try {
                if (!page.entries.length) break;
                for (const entry of page.entries) {
                  ancestors.set(idKey(parent.Id), parent);
                  try { yield entry.item; }
                  finally { if (parent !== item) ancestors.delete(idKey(parent.Id)); }
                }
                after = page.entries[page.entries.length - 1].Ordinal;
              } finally { await page.release(); }
            }
          } finally { await view.release(); }
        };
        const people = request.People != null && peopleItemTypes.has(item.Type)
          ? request.People.map(person => {
            if (person === null) throw new TypeError("Cannot read properties of null (reading 'Name')");
            if (person.Name == null) throw new TypeError(`Cannot read properties of ${person.Name} (reading 'replace')`);
            return { Name: clrTrim(person.Name), Role: person.Role == null ? '' : clrTrim(person.Role), Type: person.Type };
          }) : null;
        if (people != null) {
          await updates.updatePeople(rootContext, people);
          await loadContext.withContext(target.Id, { includeChildren: false }, context => { rootContext.context.people = context.context.people; });
        }
        const save = async (updatedItem: NativeItemEntity, { recalculateRating = true } = {}) => loadContext.withContext(updatedItem.Id,
          { draft: updatedItem, includeChildren: false }, async context => {
            // Descendant saves consume this edit's live ancestors, including
            // the CollectionFolder reached through a cached physical root.
            // Its newly committed tags must feed the child's inherited rows.
            const currentSource = (source: NativeItemEntity) => ancestors.get(idKey(source.Id)) ?? source;
            context.parents = (context.parents ?? []).map(currentSource);
            context.parent = context.parents[0];
            context.collectionFolders = (context.collectionFolders ?? []).map(currentSource);
            if (recalculateRating) onMetadataChanged(updatedItem, await context.parentalRating(updatedItem, ancestors));
            const result = { Item: cloneNativeItemEntity(updatedItem) }, owner = acquireNativeItemLinkOwner(result.Item);
            try { await saveMetadataItem(updates, context, result, ItemUpdateType.MetadataEdit); }
            finally { owner.release(); }
          });
        await applyItemMetadataUpdate(item, request, { children, save,
          findLanguage: value => this.localizationData.findLanguage(value)?.TwoLetterISOLanguageName ?? value });
        await save(item);
        if (flags.lockChanged && item.IsFolder) {
          for (let after = 0n; ;) {
            const page = await cohort.page({ after, limit: 128 });
            try {
              if (!page.entries.length) break;
              for (const entry of page.entries) {
                entry.item.IsLocked = item.IsLocked;
                await save(entry.item, { recalculateRating: false });
              }
              after = page.entries[page.entries.length - 1].Ordinal;
            } finally { await page.release(); }
          }
        }
        if (flags.displayOrderChanged) void this.refreshes?.queue(item.Id, {
          MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllMetadata: true
        }, 0).catch(error => updates.logger.error(error, 'Error refreshing edited series display order'));
      }, [() => rootOwner?.release(), () => ownedContext?.dispose({ session: database }),
        () => cohort.release(), () => dropPostgresTemporaryTables(database, [relation]),
        () => linkedChildren.flushReleases()], 'Metadata edit ownership cleanup failed.');
    });
  }

  async close() { this.#closed = true; await Promise.allSettled([...this.#pending]); }
}
