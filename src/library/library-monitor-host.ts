import path from 'node:path';
import { identityPathStyle } from '../storage/uri.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { randomUUID } from 'node:crypto';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { nativeTextBytes, decodeNativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { buildPostgresItemPageQuery, queryPostgresItemPage } from '../database/postgres-item-query.js';
import { idKey, nonemptyId, mapRecord } from './records.js';
import { nativeDirectoryName, nativePathWithin } from './native-path.js';
import { nativeItemDescriptor } from './native-item-entity.js';
import { createNativeItemCohort } from './native-item-cohort.js';
import { metadataChildSequence } from './metadata-child-sequence.js';
import { resolvePostgresSearchCollation } from './postgres-search-provider.js';
import { defaultLibraryOptions } from './options.js';
import { failureProperty } from '../core/operation-failure.js';
import type { DomainStore } from '../database/domain-store.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresRow } from '../database/postgres-contracts.js';
import type { MetadataRefreshOptions } from '../metadata/refresh-contracts.js';
import type { StorageWatchOptions } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { CohortLinkStore } from './native-item-cohort.js';
import type { AffectedItem, DirectoryMonitorHost, MonitorEventItem } from './library-directory-monitor.js';
import type { LibraryOptionsMap } from './options.js';

interface MonitorEntity extends NativeItemEntity {
  PhysicalLocations?: readonly (string | null)[] | null;
  PhysicalFolderIds?: readonly string[] | null;
  AlbumArtists?: readonly (string | null)[] | null;
}

type MonitorStore = Pick<DomainStore<PostgresDatabase>, 'run' | 'runDetached'>;
type MonitorIdentityMap = Pick<IdentityAccessMap, 'resolve'> & Partial<Pick<IdentityAccessMap, 'identityFor'>>;
type MonitorFileSystem = Pick<StorageFileSystem<MonitorIdentityMap>, 'stat' | 'vfs' | 'identityMap'>;
type MonitorVfs = Pick<VirtualFileSystem, 'stat' | 'watch'>;
type RefreshOptions = MetadataRefreshOptions;
type ChildValidationOptions = RefreshOptions & {
  recursive: boolean; refreshChildMetadata: boolean; allowRemoveRoot: boolean; reportProgress(): void;
};
type MonitorLibrary = NonNullable<DirectoryMonitorHost<MonitorEntity>['events']> & {
  options: {
    fileSystem?: MonitorFileSystem;
    programDataPath?: string | null;
    dataPath?: string | null;
    metadataPath?: string | null;
    configuration?: { UICulture?: string | null };
    libraryOptions?: LibraryOptionsMap;
    reversePath?(value: string): string | null | undefined;
  };
  getCollectionFolders(item: MonitorEventItem): Promise<readonly MonitorEntity[]>;
  getArtist(name: string): MonitorEntity | null | PromiseLike<MonitorEntity | null>;
};
interface MonitorItemCreation {
  linkedChildren: CohortLinkStore & { flushReleases(): Promise<void> };
  getItemById(id: string): Promise<MonitorEntity | null>;
  retainItem(item: MonitorEntity): { release(): void };
  withItem<Result>(id: string, operation: (item: MonitorEntity | null) => Result | PromiseLike<Result>): Promise<Result>;
}
interface MonitorScanHost {
  getAggregateFolder(): Promise<MonitorEntity>;
  withChildSnapshot(item: MonitorEntity, operation: (source: { pages(): AsyncIterable<readonly MonitorEntity[]> }) => Promise<void>): Promise<void>;
  clearIgnoreRuleCache(): unknown;
  validateChildren(item: MonitorEntity, options: ChildValidationOptions): unknown;
}
interface LibraryMonitorHostOptions {
  store: MonitorStore;
  library: MonitorLibrary;
  itemCreation: MonitorItemCreation;
  scanHost: MonitorScanHost;
  metadata: { queue(id: string, options: RefreshOptions, priority: number): unknown };
  metadataScanner: { refreshLiveItem(item: MonitorEntity, options: RefreshOptions): unknown };
  fileSystem?: MonitorFileSystem;
  vfs?: MonitorVfs;
  identityMap?: MonitorIdentityMap;
  scheduler?: {
    enqueue(sequence: ReturnType<typeof metadataChildSequence>, validate: (item: MonitorEntity) => unknown,
      options: { onError(error: unknown): unknown }): unknown;
  };
  logger?: { error?(error: unknown, detail: string): unknown };
}
type WatchPathChunk = { error: unknown } | {
  values: (string | null)[];
  next: Promise<WatchPathChunk | null>;
  acknowledged: PromiseWithResolvers<void>;
};

const itemType = (item: MonitorEventItem | null | undefined) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1);
const folder = (item: MonitorEntity | null | undefined) => item?.NativeType ? nativeItemDescriptor(item.NativeType)?.family === 'folder' : item?.IsFolder === true;
function pluginFolder(item: MonitorEventItem) {
  const type = itemType(item);
  return type === 'BasePluginFolder' || type === 'PlaylistsFolder';
}
const optionsForChange = (): RefreshOptions => ({ MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true,
  ReplaceAllMetadata: false, ReplaceAllImages: false, ForceSave: false, RemoveOldMetadata: false, RefreshPaths: [] });
const missingCodes = new Set<unknown>(['ENOENT', 'ENOTDIR', 'not-found', 'not-directory']);
const missing = (error: unknown) => missingCodes.has(failureProperty(error, 'code'));
const unmappedCodes = new Set<unknown>(['not-found', 'unmapped-path']);
const uncPath = (identity: string, style = identityPathStyle(identity)) => style === 'windows' && (identity.startsWith('\\\\') || identity.startsWith('//'));
function watchFailure(errors: readonly unknown[]) {
  if (errors.length === 1) return errors[0];
  const cause = errors[0], message = failureProperty(cause, 'message') ?? 'Watch path enumeration and cleanup failed.';
  const diagnostics = ['code', 'status', 'statusCode'].map(key => [key, failureProperty(cause, key)] as const)
    .filter(([, value]) => value !== undefined);
  return Object.assign(new AggregateError(errors, String(message), { cause }), Object.fromEntries(diagnostics));
}

/** Connect native monitor policy to the authoritative query, storage and
 * shared provider queue. Each lookup remains bounded and retains its entity
 * until FileRefresher has admitted every selected item to the queue. */
export class LibraryMonitorHost implements DirectoryMonitorHost<MonitorEntity> {
  declare readonly store: MonitorStore;
  declare readonly library: MonitorLibrary;
  declare readonly itemCreation: MonitorItemCreation;
  declare readonly scanHost: MonitorScanHost;
  declare readonly metadata: LibraryMonitorHostOptions['metadata'];
  declare readonly metadataScanner: LibraryMonitorHostOptions['metadataScanner'];
  declare readonly fileSystem: MonitorFileSystem;
  declare readonly vfs: MonitorVfs;
  declare readonly identityMap: MonitorIdentityMap;
  declare readonly scheduler: LibraryMonitorHostOptions['scheduler'];
  declare readonly logger: NonNullable<LibraryMonitorHostOptions['logger']>;
  declare readonly events: MonitorLibrary;

  constructor({ store, library, itemCreation, scanHost, metadata, metadataScanner,
    fileSystem = library?.options?.fileSystem, vfs = fileSystem?.vfs, identityMap = fileSystem?.identityMap,
    scheduler, logger = {} }: Partial<LibraryMonitorHostOptions> = {}) {
    if (!store || !library || !itemCreation || !scanHost || !metadata || !metadataScanner
      || !fileSystem || !vfs || !identityMap) throw new TypeError('Library monitoring requires query, storage and metadata owners.');
    Object.assign(this, { store, library, itemCreation, scanHost, metadata, metadataScanner,
      fileSystem, vfs, identityMap, scheduler, logger, events: library });
  }

  async #enabled(item: MonitorEventItem) {
    if (pluginFolder(item)) return false;
    // Native GetLibraryOptions reads collection membership and options only.
    // Media access belongs to watch setup; an unavailable mount must not turn
    // this configuration lookup into a metadata load or prevent startup.
    const collection = itemType(item) === 'CollectionFolder' ? item
      : (await this.library.getCollectionFolders(item)).find(folder => itemType(folder) === 'CollectionFolder');
    const configured = this.library.options.libraryOptions;
    const options = collection && (configured instanceof Map ? configured.get(idKey(collection.Id))
      : configured?.[idKey(collection.Id)]) || defaultLibraryOptions();
    return options?.EnableRealtimeMonitor === true;
  }

  async getWatchPath(item: MonitorEventItem) { return await this.#enabled(item) ? item.Path : null; }

  async *getWatchPaths() {
    const first = Promise.withResolvers<WatchPathChunk | null>();
    const acknowledgments: { active: PromiseWithResolvers<void> | null } = { active: null };
    let workerFailure: unknown;
    let closed = false, cursor = first, workerFailed = false;
    const worker = this.store.run(async db => {
      const name = q('mm_monitor_paths_' + randomUUID().replaceAll('-', ''));
      let collation: Awaited<ReturnType<typeof resolvePostgresSearchCollation>> | undefined, failure: unknown, failed = false;
      try {
        await db.client.query(`CREATE TEMP TABLE ${name}(ordinal bigint GENERATED ALWAYS AS IDENTITY, path bytea UNIQUE)`);
        const root = await this.scanHost.getAggregateFolder();
        await this.scanHost.withChildSnapshot(root, async children => {
          for await (const page of children.pages()) for (const item of page) {
            if (closed) return;
            if (!await this.#enabled(item) || !folder(item)) continue;
            const locations = item.PhysicalLocations ?? (/^[a-z][a-z0-9+.-]*:\/\//iu.test(item.Path ?? '') ? [] : [item.Path]);
            for (const identity of locations) {
              if (typeof identity !== 'string' || !identity) continue;
              await db.client.query(`INSERT INTO ${name}(path) VALUES($1) ON CONFLICT(path) DO NOTHING`,
                [nativeTextBytes(identity)]);
            }
          }
        });
        if (!closed) {
          collation = await resolvePostgresSearchCollation(db, this.library.options.configuration?.UICulture || 'en-US');
          const sql = nativeTextSql(db.schemaName);
          for (let after = 0n; !closed;) {
            const page = (await db.client.query<{ path: Buffer | null; position: bigint }>(`/* monitor-watch-path-page */ SELECT * FROM (
              SELECT path,row_number() OVER(ORDER BY ${sql.projection('path')} COLLATE ${q(collation.schema)}.${q(collation.name)} NULLS FIRST,ordinal) AS position
              FROM ${name}) paths WHERE position>$1 ORDER BY position LIMIT 128`, [after])).rows;
            if (!page.length || closed) break;
            const next = Promise.withResolvers<WatchPathChunk | null>(), acknowledged = Promise.withResolvers<void>();
            acknowledgments.active = acknowledged;
            cursor.resolve({ values: page.map(row => row.path == null ? null : decodeNativeTextBytes(row.path)), next: next.promise, acknowledged });
            if (closed) acknowledged.resolve();
            await acknowledged.promise;
            if (acknowledgments.active === acknowledged) acknowledgments.active = null;
            cursor = next;
            after = BigInt(page[page.length - 1].position);
          }
        }
      } catch (error) { failed = true; failure = error; }
      finally {
        const cleanup = [];
        try { await collation?.release(failure); } catch (error) { cleanup.push(error); }
        if (!db.connectionReleaseError) {
          try { await db.client.query(`DROP TABLE IF EXISTS ${name}`); }
          catch (error) { cleanup.push(error); }
        }
        if (cleanup.length) {
          db.discardConnection?.(cleanup[0]);
          throw watchFailure(failed ? [failure, ...cleanup] : cleanup);
        }
      }
      if (failed) throw failure;
      // The terminal chunk belongs to the complete store operation, including
      // its physical connection release, rather than just the SQL callback.
    }).then(() => cursor.resolve(null), error => {
      workerFailed = true; workerFailure = error; cursor.resolve({ error });
    });
    let current = first.promise, chunk: WatchPathChunk | null | undefined, failed = false, failure: unknown, observedFailure = false;
    try {
      while ((chunk = await current)) {
        if ('error' in chunk) { observedFailure = true; throw chunk.error; }
        current = chunk.next;
        try { for (const identity of chunk.values) yield identity; }
        finally { chunk.acknowledged.resolve(); }
      }
    } catch (error) { failed = true; failure = error; throw error; }
    finally {
      // Returning from a yielded page or breaking before awaiting the next
      // chunk must unblock any pending page acknowledgment and drain the owner.
      closed = true;
      acknowledgments.active?.resolve();
      if (chunk && 'acknowledged' in chunk) chunk.acknowledged.resolve();
      await worker;
      if (workerFailed && !observedFailure) throw watchFailure(failed ? [failure, workerFailure] : [workerFailure]);
    }
  }

  async watchPath(identity: string, { signal, onChange, onError }: Partial<StorageWatchOptions> = {}) {
    const style = identityPathStyle(identity);
    const access = this.identityMap.resolve({ identityPath: identity, style });
    const api = style === 'windows' ? path.win32 : path.posix;
    return this.vfs.watch(access, { signal, onError, onChange: event => {
      const relative = path.posix.relative(access, event.path);
      if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
        onError?.(new Error('A storage watch event escaped its watched root.'), Object.freeze({ terminal: false })); return;
      }
      let changed = identity;
      if (relative) {
        if (uncPath(identity, style)) {
          const separator = identity.includes('\\') ? '\\' : '/';
          changed = identity.replace(/[\\/]+$/u, '') + separator + relative.replaceAll('/', separator);
        } else changed = api.join(identity, relative);
      }
      onChange?.({ ...event, path: changed });
    } });
  }

  async getFileInfo(identity: string) {
    try {
      if (typeof this.identityMap.resolve === 'function') {
        let access;
        try { access = this.identityMap.resolve({ identityPath: identity }); }
        catch (error) {
          const stateFields = ['programDataPath', 'dataPath', 'metadataPath'] as const;
          const stateRoots = stateFields.map(name => this.library.options[name]).filter(Boolean);
          if (!unmappedCodes.has(failureProperty(error, 'code'))
            || !stateRoots.some(root => nativePathWithin(identity, root))) throw error;
        }
        if (access !== undefined) {
          const entry = await this.vfs.stat(access);
          return { isDirectory: entry.kind === 'directory', exists: entry.kind === 'directory' || entry.kind === 'file' };
        }
      }
      const entry = await this.fileSystem.stat(identity);
      return { isDirectory: entry.isDirectory(), exists: entry.isDirectory() || entry.isFile() };
    } catch (error) { if (missing(error)) return { isDirectory: false, exists: false }; throw error; }
  }

  // DirectoryService instances belong to individual refresh operations. There
  // is no shared directory-result cache to invalidate in this host.
  invalidate() {}

  async #findByPath(identity: string) {
    const storedPath = (value: string) => this.library.options.reversePath?.(value) ?? value;
    const stored = storedPath(identity);
    const id = await this.store.run(async db => {
      const byPath = async (predicate: string, values: readonly unknown[]) => {
        const result = await queryPostgresItemPage(db, { sortby: ['DateCreated'], sortorder: ['Descending'], limit: 1,
          enabletotalrecordcount: false }, { groupByPresentationKey: false,
          itemIdsPlan: { text: `SELECT "Id" FROM ${q(db.schemaName)}."BaseItems" WHERE "Path" ${predicate}`, values } });
        return result.rows[0]?.Id;
      };
      const exact = await byPath('= $1', [nativeTextBytes(stored)]);
      if (exact) return exact;
      if (uncPath(identity)) {
        // Imports can retain either spelling. A mapped scan also retains the
        // original prefix verbatim, even when dirname normalized a watch event.
        const aliases = new Set([storedPath(identity.replaceAll('\\', '/')), storedPath(identity.replaceAll('/', '\\'))]);
        if (this.identityMap.identityFor) {
          try {
            const access = this.identityMap.resolve({ identityPath: identity, style: 'windows' });
            aliases.add(storedPath(this.identityMap.identityFor(access).identityPath));
          } catch (error) { if (!missing(error)) throw error; }
        }
        aliases.delete(stored);
        if (aliases.size) {
          const uncMatch = await byPath('= ANY($1::bytea[])', [[...aliases].map(nativeTextBytes)]);
          if (uncMatch) return uncMatch;
        }
      }
      return undefined;
    }, { readOnly: true });
    return id ? this.itemCreation.getItemById(id) : null;
  }

  async resolveAffectedItem(identity: string): Promise<AffectedItem<MonitorEntity> | null> {
    let item: MonitorEntity | null = null, owner: ReturnType<MonitorItemCreation['retainItem']> | undefined;
    const release = async () => { owner?.release(); owner = undefined; await this.itemCreation.linkedChildren.flushReleases(); };
    try {
      for (let current: string | null = identity; !item && current; current = nativeDirectoryName(current)) item = await this.#findByPath(current);
      const visited = new Set<string>();
      while (item) {
        if (visited.has(idKey(item.Id))) throw new Error('The affected item owner chain contains a cycle.');
        visited.add(idKey(item.Id)); owner = this.itemCreation.retainItem(item);
        if (item.Path && (await this.getFileInfo(item.Path)).exists) {
          let disposed = false;
          return { item, dispose: async () => { if (disposed) return; disposed = true; await release(); } };
        }
        let parent = nonemptyId(item.OwnerId) ? await this.itemCreation.getItemById(item.OwnerId) : null;
        parent ??= nonemptyId(item.ParentId) ? await this.itemCreation.getItemById(item.ParentId) : null;
        await release(); item = parent;
      }
      return null;
    } catch (error) { await release(); throw error; }
  }

  changedExternally(item: MonitorEntity) {
    this.#queueRefresh(item.Id, optionsForChange());
  }

  async recordingStarted(filename: string, ready?: () => void) {
    const directory = nativeDirectoryName(filename);
    if (!directory) return;
    const affected = await this.resolveAffectedItem(directory);
    if (!affected) return;
    try {
      const parentPath = nativeDirectoryName(directory);
      const item = affected.item;
      let id = item.Id;
      // RecordingsManager refreshes one level higher for a newly created
      // subdirectory under a plain folder, stopping at the aggregate root.
      if (parentPath && itemType(item) === 'Folder' && ordinalIgnoreCaseEquals(item.Path, parentPath) && nonemptyId(item.ParentId)) {
        await this.itemCreation.withItem(item.ParentId, parent => {
          if (parent && itemType(parent) !== 'AggregateFolder') id = parent.Id;
        });
      }
      this.#queueRefresh(id, { ...optionsForChange(), IsAutomated: false,
        RefreshPaths: parentPath ? [filename, directory, parentPath] : [filename, directory] }, ready);
    } finally { await affected.dispose(); }
  }

  #queueRefresh(id: string, options: RefreshOptions, ready?: () => void) {
    // Queue admission is synchronous; FileRefresher must not wait for the work.
    const task = this.metadata.queue(id, options, 0);
    void Promise.resolve(task).then(() => ready?.()).catch(error => {
      try { void Promise.resolve(this.logger.error?.(error, 'Error refreshing item')).catch(() => {}); } catch { /* Logging is an observer. */ }
    });
  }

  async runQueuedBatch<Result>(operation: () => Result, { signal }: { signal?: AbortSignal } = {}) {
    signal?.throwIfAborted();
    // ProviderManager owns this cache boundary for the entire shared queue,
    // including work admitted while an earlier entry is still refreshing.
    await this.scanHost.clearIgnoreRuleCache();
    try { return await operation(); }
    finally { if (!signal?.aborted) await this.scanHost.clearIgnoreRuleCache(); }
  }

  async refreshQueuedItem(reference: string | Pick<MonitorEntity, 'Id'>, options: RefreshOptions = {}) {
    const id = typeof reference === 'string' ? reference : reference.Id;
    return this.itemCreation.withItem(id, async item => {
      if (!item) return;
      if (itemType(item) === 'MusicArtist') return this.#refreshArtist(item, options);
      await this.metadataScanner.refreshLiveItem(item, options);
      if (itemType(item) === 'CollectionFolder') {
        if (!item.PhysicalFolderIds) throw new TypeError('item.PhysicalFolderIds is not iterable');
        for (const physicalId of item.PhysicalFolderIds) await this.itemCreation.withItem(physicalId, async child => {
          if (!child || !folder(child)) return;
          await this.metadataScanner.refreshLiveItem(child, options);
          await this.scanHost.validateChildren(child, { ...options, recursive: true, refreshChildMetadata: true,
            allowRemoveRoot: false, reportProgress() {} });
        });
      } else if (folder(item)) await this.scanHost.validateChildren(item, { ...options, recursive: true,
        refreshChildMetadata: true, allowRemoveRoot: false, reportProgress() {} });
    });
  }

  async #albumArtist(album: MonitorEntity) {
    let parentId = album.ParentId;
    const seen = new Set([idKey(album.Id)]);
    while (nonemptyId(parentId)) {
      if (seen.has(idKey(parentId))) throw new Error('The album parent chain contains a cycle.');
      seen.add(idKey(parentId));
      const parent = await this.itemCreation.getItemById(parentId);
      if (!parent) break;
      if (itemType(parent) === 'MusicArtist') return parent;
      parentId = parent.ParentId;
    }
    const name = album.AlbumArtists?.[0];
    return name ? this.library.getArtist(name) : null;
  }

  async #refreshArtist(item: MonitorEntity, options: RefreshOptions) {
    const linkedChildren = this.itemCreation.linkedChildren;
    const albums = await createNativeItemCohort({ linkedChildren });
    let artists: Awaited<ReturnType<typeof createNativeItemCohort>> | undefined;
    try {
      const artistCohort = artists = await createNativeItemCohort({ linkedChildren });
      await this.store.run(async db => {
        const prefix = 'mm_monitor_artist_' + randomUUID().replaceAll('-', '');
        const selected = q(prefix + '_albums'), seen = q(prefix + '_seen');
        const plan = buildPostgresItemPageQuery(db, { includeitemtypes: ['MusicAlbum'], artistids: [item.Id] },
          { includeOrdinal: true, groupByPresentationKey: false });
        let failed = false;
        try {
          await db.client.query({ text: `CREATE TEMP TABLE ${selected} AS WITH selected AS MATERIALIZED (${plan.text})
            SELECT item.*,selected."__ordinal" FROM selected JOIN ${q(db.schemaName)}."BaseItems" item ON item."Id"=selected."Id"`, values: [...plan.values] });
          await db.client.query(`CREATE TEMP TABLE ${seen}(id text PRIMARY KEY)`);
          for (let after = 0n;;) {
            const page = (await db.client.query<PostgresRow & { __ordinal: bigint }>(`/* monitor-artist-album-page */ SELECT * FROM ${selected}
              WHERE "__ordinal">$1 ORDER BY "__ordinal" LIMIT 128`, [after])).rows;
            if (!page.length) break;
            for (const row of page) {
              const album = mapRecord(Object.fromEntries(tableDefinition('BaseItems').columns.map(column =>
                [column.name, decodeValue(column, row[column.name], 'postgres')])));
              if (album) await albums.capture(album, { ordinal: BigInt(row.__ordinal) });
            }
            after = BigInt(page[page.length - 1].__ordinal);
          }
          let ordinal = 0n;
          for (let after = 0n;;) {
            const page = await albums.page({ after, limit: 128 });
            try {
              if (!page.entries.length) break;
              for (const entry of page.entries) {
                const artist = await this.#albumArtist(entry.item);
                if (artist?.IsFolder === true && (await db.client.query(`INSERT INTO ${seen} VALUES($1) ON CONFLICT DO NOTHING`, [idKey(artist.Id)])).rowCount) {
                  await artistCohort.capture(artist, { ordinal: ++ordinal });
                }
              }
              after = page.entries[page.entries.length - 1].Ordinal;
            } finally { await page.release(); }
          }
        } catch (error) { failed = true; throw error; }
        finally {
          if (!db.connectionReleaseError) {
            try { await db.client.query(`DROP TABLE IF EXISTS ${seen},${selected}`); }
            catch (cleanupError) {
              db.discardConnection?.(cleanupError);
              if (!failed) throw cleanupError;
            }
          }
        }
      });
      const sequence = metadataChildSequence(artistCohort.retain(), linkedChildren, this.store);
      const failures: unknown[] = [];
      try {
        if (!this.scheduler) throw new TypeError('Artist refresh requires the shared library scheduler.');
        // ProviderManager awaits every physical artist's ValidateChildren task.
        // Let that operation observe cancellation after its accessibility guard;
        // scheduler cancellation would silently skip it and lose this boundary.
        await this.scheduler.enqueue(sequence, artist => this.scanHost.validateChildren(artist, { ...options,
          recursive: true, refreshChildMetadata: true, allowRemoveRoot: false, reportProgress() {} }),
        { onError: error => failures.push(error) });
        if (failures.length) throw failures[0];
      } finally { await sequence.close(); }
      try { await this.metadataScanner.refreshLiveItem(item, options); }
      catch (error) { this.logger.error?.(error, 'Error refreshing library'); }
    } finally { try { await albums.release(); } finally { await artists?.release(); } }
  }
}
