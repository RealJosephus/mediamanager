import { clearFolderChildIds, setFolderChildren } from './folder-cache.js';
import { updateInheritedValues } from './item-persistence.js';
import { ItemDeletionScope } from './item-deletion-scope.js';
import { createMetadataChildren } from './metadata-children.js';
import { idKey, nonemptyId, libraryError, sameId } from './records.js';
import { sameNativePath } from './native-path.js';
import path from 'node:path';
import { getNewItemId } from '../core/identity.js';
import { nativeGuid } from '../users/native.js';
import { queryPostgresItemPage } from '../database/postgres-item-query.js';
import { quoteIdentifier as q } from '../database/model.js';
import { nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { randomUUID } from 'node:crypto';
import { copyNativeItemRepositoryFrame, nativeItemTypes, nativeItemDescriptor, newNativeItemEntity } from './native-item-entity.js';
import { loadPostgresPageGraph, loadPostgresRowsByIds } from './postgres-library-query.js';
import { withPostgresCachedFolderChildren } from './postgres-cached-folder-children.js';
import { setResolverInitialValues } from './resolver-initial-values.js';

const itemType = item => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1);
const folderTypes = nativeItemTypes.filter(type => nativeItemDescriptor(type).family === 'folder').map(nativeTextBytes);

async function releaseResources(primary, operations, failed) {
  const errors = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { errors.push(error); }
  }
  if (!errors.length) return;
  if (!failed && errors.length === 1) throw errors[0];
  const reasons = failed ? [primary, ...errors] : errors, cause = reasons[0];
  throw Object.assign(new AggregateError(reasons, cause?.message ?? 'Library child cleanup failed.', { cause }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => cause?.[key] !== undefined).map(key => [key, cause[key]])));
}

/** Concrete host for the native library-scan lifecycle. */
export class LibraryScanHost {
  #roots = new Map();
  #pendingRoots = new Map();
  #initializedRootItems = new Map();
  #closing = false;
  #closePromise;
  constructor({ store, library, itemCreation, metadataScanner, topLevelValidation, ignoreRule,
    rootInitialization, now = () => new Date().toISOString() } = {}) {
    if (!store || !library || !itemCreation || !metadataScanner || !topLevelValidation) {
      throw new TypeError('Library scan hosting requires persistence, library, metadata and top-level validation services.');
    }
    Object.assign(this, { store, library, itemCreation, metadataScanner, topLevelValidation, ignoreRule, now });
    this.adoptRootInitialization(rootInitialization);
    this.capabilities = Object.freeze({
      ...library.folderValidation?.capabilities,
      resolvesProductionMediaFiles: library.folderValidation?.resolverPipeline?.capabilities.resolvesProductionMediaFiles === true,
      productionMediaScopes: library.folderValidation?.resolverPipeline?.capabilities.productionMediaScopes ?? Object.freeze([]),
      runsMetadataProbeRefresh: typeof metadataScanner.refreshAccessibleChildren === 'function',
      reconcilesTopLevelConfiguration: topLevelValidation.capabilities?.reconcilesTopLevelConfiguration === true
    });
  }

  adoptRootInitialization(rootInitialization) {
    for (const [type, item, fresh] of [['AggregateFolder', rootInitialization?.aggregateFolder,
      rootInitialization?.freshAggregateFolder === true], ['PlaylistsFolder', rootInitialization?.playlistsFolder,
      rootInitialization?.freshPlaylistsFolder === true]]) {
      if (!item) continue;
      if (itemType(item) !== type) throw new TypeError(`Root initialization supplied an invalid ${type}.`);
      // A read may have raced either independent repository commit. Preserve
      // its published identity while applying the committed root frame; fresh
      // constructor seeds also carry their pre-mapper empty Studios value.
      const rooted = type === 'PlaylistsFolder'
        ? this.#roots.get('AggregateFolder')?.item.VirtualChildren
          ?.find(candidate => sameId(candidate.Id, item.Id) && itemType(candidate) === type)
        : this.#roots.get(type)?.item;
      const cached = this.itemCreation.getCachedItemById(item.Id);
      const adopted = rooted && sameId(rooted.Id, item.Id) && itemType(rooted) === type ? rooted
        : cached && itemType(cached) === type ? cached : item;
      if (adopted !== item) {
        adopted.ParentId = item.ParentId;
        adopted.DateLastSaved = item.DateLastSaved;
        adopted.Path = item.Path;
        if (fresh) adopted.Studios = [...item.Studios];
        copyNativeItemRepositoryFrame(adopted, item);
      }
      this.itemCreation.recordRepositorySnapshot(adopted, item.NativeRepositoryColumns);
      this.itemCreation.registerItem(adopted);
      this.#initializedRootItems.set(type, adopted);
    }
  }

  async #root(type) {
    if (this.#closing) throw new Error('The library root host has been closed.');
    if (this.#roots.has(type)) return this.#roots.get(type).item;
    if (!this.#pendingRoots.has(type)) {
      const pending = this.#initializeRoot(type).finally(() => this.#pendingRoots.delete(type));
      this.#pendingRoots.set(type, pending);
    }
    return this.#pendingRoots.get(type);
  }

  async #initializeUserRoot() {
    const { programDataPath, userRoot, userRootPath, fileSystem, configuration } = this.library.options;
    const canonicalPath = userRootPath ?? (programDataPath ? path.join(path.resolve(programDataPath), 'root', 'default') : userRoot?.Path);
    const canonicalId = userRoot?.Id ?? (canonicalPath && nativeGuid(getNewItemId(canonicalPath,
      'MediaBrowser.Controller.Entities.UserRootFolder', {
        programDataPath: programDataPath ? path.resolve(programDataPath) : undefined,
        enableCaseSensitiveItemIds: configuration?.EnableCaseSensitiveItemIds,
      })));
    if (!canonicalPath || !canonicalId) throw Object.assign(new Error('UserRootFolder is not initialized.'), { status: 500 });
    // GetUserRootFolder creates its real directory before the repository read.
    // A service without ApplicationPaths may supply an existing root identity,
    // but does not own a filesystem directory to initialize.
    if (programDataPath) await fileSystem.mkdir(canonicalPath, { recursive: true });
    let item;
    try { item = await this.itemCreation.getItemById(canonicalId); }
    catch (error) {
      // The native root constructor logs a failed initial item lookup, then
      // resolves a fresh root. Directory and subsequent save errors still fail.
      try { this.library.options.logger.error?.(error, 'Error creating UserRootFolder'); } catch {}
    }
    const fresh = itemType(item) !== 'UserRootFolder';
    if (fresh) {
      item = newNativeItemEntity('MediaBrowser.Controller.Entities.UserRootFolder');
      item.Id = canonicalId;
      setResolverInitialValues(item, { identityPath: canonicalPath,
        entry: { kind: 'directory', name: path.basename(canonicalPath) }, clock: this.library.clock });
    }
    // The singleton is separate from the bounded ID registry. A fresh root is
    // neither registered nor saved here; metadata refresh owns that boundary.
    item.Path = canonicalPath;
    const resolved = { item, owner: this.itemCreation.retainItem(item) };
    try {
      if (fresh) {
        // DeepCopy<Folder,UserRootFolder> reads Children on the freshly
        // resolved source. Keep that complete snapshot in the existing SQL
        // cohort; the copied destination has no copied private child-ID cache.
        await this.store.run(session => withPostgresCachedFolderChildren({ session, library: this.library, item }, () => {}));
        clearFolderChildIds(item);
      }
      this.#roots.set('UserRootFolder', resolved);
      return item;
    } catch (error) {
      await releaseResources(error, [() => resolved.owner.release(),
        () => this.itemCreation.linkedChildren.flushOwnedReleases(),
        () => this.itemCreation.linkedChildren.flushReleases()], true);
      throw error;
    }
  }

  async #initializeRoot(type) {
    if (type === 'UserRootFolder') return this.#initializeUserRoot();
    const resolved = await this.store.run(async db => {
      const programDataPath = this.library.options.programDataPath;
      const canonicalPath = programDataPath ? path.join(path.resolve(programDataPath), 'root') : null;
      const canonicalId = canonicalPath && nativeGuid(getNewItemId(canonicalPath, 'MediaBrowser.Controller.Entities.AggregateFolder', {
          programDataPath: path.resolve(this.library.options.programDataPath),
          enableCaseSensitiveItemIds: this.library.options.configuration?.EnableCaseSensitiveItemIds,
        }));
      const baseRows = canonicalId ? await loadPostgresRowsByIds(db, [canonicalId])
        : (await queryPostgresItemPage(db, { includeitemtypes: [type], limit: 1 }, { groupByPresentationKey: false })).rows;
      const state = await this.library.load(db, null, { includeUserData: false, baseRows });
      try {
      const stored = canonicalId ? state.byId.get(idKey(canonicalId))
        : state.items.find(value => itemType(value) === type
          && (canonicalPath == null || sameNativePath(value.Path, canonicalPath)));
      const initialized = this.#initializedRootItems.get(type);
      const item = stored && initialized && sameId(initialized.Id, stored.Id)
        ? initialized : stored && await this.itemCreation.getItemById(stored.Id);
      if (!item) throw Object.assign(new Error(`${type} is not initialized.`), { status: 500 });
      // LibraryManager.CreateRootFolder resets the registered root Path after
      // moving program data. Reusing an existing row or an
      // already parented playlists child does not suppress that live reset.
      if (canonicalPath && itemType(item) === type) item.Path = canonicalPath;
      const owner = this.itemCreation.retainItem(item);
      return { item, owner };
      } finally { await state.dispose({ session: db }); }
    }, { readOnly: true, lockTimeoutMs: 250 });
    try {
      if (type === 'AggregateFolder') {
        const dataPath = this.library.options.dataPath ?? path.join(this.library.options.programDataPath, 'data');
        const playlistPath = path.join(dataPath, 'playlists');
        const playlistId = nativeGuid(getNewItemId(playlistPath, 'Emby.Server.Implementations.Playlists.PlaylistsFolder', {
          programDataPath: path.resolve(this.library.options.programDataPath),
          enableCaseSensitiveItemIds: this.library.options.configuration?.EnableCaseSensitiveItemIds
        }));
        const initialized = this.#initializedRootItems.get('PlaylistsFolder');
        const playlist = initialized && sameId(initialized.Id, playlistId)
          ? initialized : await this.itemCreation.getItemById(playlistId);
        if (!playlist || itemType(playlist) !== 'PlaylistsFolder' || !sameNativePath(playlist.Path, playlistPath)
          || !sameId(playlist.ParentId, resolved.item.Id)) {
          throw new Error('The registered playlists folder is not initialized.');
        }
        const playlistOwner = this.itemCreation.retainItem(playlist);
        resolved.virtualOwners = [playlistOwner];
        resolved.item.VirtualChildren.splice(0, resolved.item.VirtualChildren.length, playlist);
      }
      if (this.#roots.has(type)) {
        for (const owner of resolved.virtualOwners ?? []) owner.release();
        resolved.owner.release(); return this.#roots.get(type).item;
      }
      this.#roots.set(type, resolved);
      return resolved.item;
    } catch (error) {
      for (const owner of resolved.virtualOwners ?? []) owner.release();
      resolved.owner.release(); await this.itemCreation.linkedChildren.flushReleases(); throw error;
    }
  }

  getAggregateFolder() { return this.#root('AggregateFolder'); }

  getUserRootFolder() { return this.#root('UserRootFolder'); }

  get userRootFolder() { return this.#roots.get('UserRootFolder')?.item ?? null; }

  withCollectionFolder(id, operation) {
    if (!nonemptyId(id)) throw libraryError(400, 'A nonempty library ID is required.');
    return this.itemCreation.withItem(id, item => operation(itemType(item) === 'CollectionFolder' ? item : null));
  }

  async refreshPhysicalFolders(collection) {
    // GetPhysicalFolders uses the stored ID cache and preserves duplicates.
    // Resolve one captured ID at a time without expanding the whole library.
    for (const id of collection.PhysicalFolderIds) {
      if (!nonemptyId(id)) throw libraryError(400, 'A physical folder ID cannot be empty.');
      await this.itemCreation.withItem(id, async child => {
        if (!child?.IsFolder) return;
        const options = { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true,
          ReplaceAllMetadata: false, ReplaceAllImages: false, ForceSave: false, RemoveOldMetadata: false, RefreshPaths: [] };
        await this.refreshMetadata(child, options);
        await this.validateChildren(child, { ...options, recursive: true, refreshChildMetadata: true,
          allowRemoveRoot: false, reportProgress() {} });
      });
    }
  }

  clearIgnoreRuleCache() {
    this.ignoreRule?.clearDirectoryCache();
  }

  invalidateChildren(item) { setFolderChildren(item, null); }

  refreshMetadata(item, options) { return this.metadataScanner.refreshLiveItem(item, options); }

  validateChildren(item, options) {
    return this.topLevelValidation.supports(item)
      ? this.topLevelValidation.validateChildren(item, options)
      : this.library.validateChildren(item, options);
  }

  async withChildSnapshot(parent, operation, { includeItemTypes } = {}) {
    // Capture every typed child before refreshing any of them. The cohort
    // keeps membership and mutable entity state in SQL, with owned pages.
    const children = await createMetadataChildren({ store: this.store, library: this.library,
      linkedChildren: this.itemCreation.linkedChildren,
      configuration: this.library.options.configuration }).physical(parent, { preserveDuplicates: true, includeItemTypes });
    let failure, failed = false;
    try {
      return await operation(children);
    } catch (error) { failed = true; failure = error; throw error; }
    finally { await releaseResources(failure, [() => children.close()], failed); }
  }

  async withChildren(parent, operation) {
    return this.withChildSnapshot(parent, children => this.store.run(async db => {
      const pending = q('mm_scan_missing_' + randomUUID().replaceAll('-', ''));
      const deletion = new ItemDeletionScope({ store: this.store, database: db });
      let active = true, deleted = false, callbackFailure, callbackFailed = false;
      const assertActive = () => { if (!active) throw new Error('The library child scope has been released.'); };
      try {
        await db.client.query(`CREATE TEMP TABLE ${pending}("Key" text PRIMARY KEY)`);
        return await operation(Object.freeze({
          pages: children.pages,
          markForDeletion: async id => {
            assertActive();
            if (deleted) throw new Error('Library child deletions have already completed.');
            if (!nonemptyId(id)) throw new TypeError('A nonempty library child ID is required.');
            await db.client.query(`INSERT INTO ${pending}("Key") VALUES($1) ON CONFLICT DO NOTHING`, [idKey(id)]);
          },
          deleteMarked: async () => {
            assertActive();
            if (deleted) throw new Error('Library child deletions have already completed.');
            deleted = true;
            if (!(await db.client.query(`SELECT EXISTS(SELECT 1 FROM ${pending}) AS present`)).rows[0].present) return;
            const plan = { text: `SELECT "Key" FROM ${pending}`, values: [] };
            await this.store.ensureSerializedWrites(async () => {
              await deletion.capturePlan(plan);
              await deletion.persistPlan(plan, { now: this.now, publishDeletedPage: page => {
                for (const row of page) this.itemCreation.unregisterItem(row.Key);
              } });
            });
          }
        }));
      } catch (error) { callbackFailed = true; callbackFailure = error; throw error; }
      finally {
        active = false;
        const cleanupSql = async operation => {
          if (db.connectionReleaseError) return;
          try { await operation(); }
          catch (error) { db.discardConnection(error); throw error; }
        };
        await releaseResources(callbackFailure, [() => cleanupSql(() => deletion.close()),
          () => cleanupSql(() => db.client.query(`DROP TABLE IF EXISTS ${pending}`))], callbackFailed);
      }
    }));
  }

  /** Configuration reads the native initial child cohort before inspecting
   * directory files. Keep that snapshot in SQL and project just its first
   * matching child; an unrelated late hydration error must precede file work. */
  withCachedChildren(parent, operation) {
    return this.store.run(db => withPostgresCachedFolderChildren({ session: db, library: this.library, item: parent }, async source => {
      const sql = nativeTextSql(db.schemaName);
      const first = async (directory, containing, nativeType) => {
        await source.flush();
        const plan = source.pathPlan(), offset = plan.values.length;
        const target = `$${offset + 1}::bytea`;
        const predicate = containing ? `source."NativeType"=ANY($${offset + 2}::bytea[]) AND
          ${sql.pathWithin(target, 'source."Path"')}`
          : `${sql.ordinalIgnoreCaseKey('source."Path"')}=${sql.ordinalIgnoreCaseKey(target)}`;
        const row = (await db.client.query({ text: `SELECT source."SlotKey" FROM (${plan.text}) source
          WHERE ${predicate} ${nativeType ? `AND source."NativeType"=$${offset + 2}::bytea` : ''} ORDER BY source."Ordinal" LIMIT 1`,
        values: [...plan.values, nativeTextBytes(directory), ...(containing ? [folderTypes] : nativeType ? [nativeTextBytes(nativeType)] : [])] })).rows[0];
        return row ? source.withRetainedSlot(row.SlotKey, child => child) : null;
      };
      return operation(Object.freeze({ firstByPath: (directory, nativeType) => first(directory, false, nativeType),
        firstContainingPath: directory => first(directory, true) }));
    }));
  }

  async collectionDirectoryExists(item) {
    try {
      return await this.topLevelValidation.loadContext.withContext(item.Id, {}, async loaded => {
        const metadata = await loaded.fileSystemMetadata();
        return metadata?.exists === true && metadata.kind === 'directory';
      });
    } catch (error) {
      if (['not-found', 'unmapped-path', 'permission-denied', 'authentication-required'].includes(error?.code)
        || error?.status === 404) return false;
      throw error;
    }
  }

  updateInheritedValues() { return updateInheritedValues(this.store); }
  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    return this.#closePromise = (async () => {
      await Promise.allSettled([...this.#pendingRoots.values()]);
      const operations = [];
      for (const root of this.#roots.values()) {
        for (const owner of root.virtualOwners ?? []) operations.push(() => owner.release());
        operations.push(() => root.owner.release());
      }
      this.#roots.clear(); this.#initializedRootItems.clear();
      operations.push(() => this.itemCreation.linkedChildren.flushOwnedReleases(),
        () => this.itemCreation.linkedChildren.flushReleases());
      await releaseResources(undefined, operations, false);
    })();
  }
}
