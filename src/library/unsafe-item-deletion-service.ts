import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { quoteIdentifier as q, tableDefinition } from '../database/model.js';
import { decodeValue } from '../database/values.js';
import { buildPostgresItemPageQuery } from '../database/postgres-item-query.js';
import { MetadataImageAssets, imagePathApi } from '../metadata/image-assets.js';
import {createNativeItemCohort} from './native-item-cohort.js';
import {nativeTextSql} from '../database/native-text-sql.js';
import { nativeContainingFolderPath, nativeFileName, nativeFileNameWithoutExtension } from './native-path.js';
import { dropDeletionTables, ItemDeletionScope } from './item-deletion-scope.js';
import { idKey, mapRecord, nonemptyId, VIDEO_TYPES } from './records.js';
import { requireCapability, StorageError } from '../storage/errors.js';
import { hasFileProtocol } from './delete-permission.js';
import { isSharedVideoContainingDirectory, nonVideoSidecarMatcher, siblingMediaParts, sourceFileErrorCode,
  videoSidecarMatcher } from './item-source-deletion.js';
import { byNameMetadataCategory, isOwnedByNameMetadataPath } from './identity.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ItemQueryOptions, PostgresItemQuery } from '../database/postgres-item-query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { ImageAssetFileSystem, MetadataImageAssetOptions } from '../metadata/image-assets.js';
import type { MetadataStore } from '../metadata/persistence.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { ResolvedStorageMount } from '../storage/vfs.js';
import type { ExternalDataManager } from './external-data.js';
import type { ItemCreationService } from './item-creation-service.js';
import type { ItemDeletionGenerationScope } from './item-deletion-service.js';
import type { SidecarScope } from './item-source-deletion.js';
import type { MetadataLibraryLoadOptions } from './metadata-context.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { MetadataChildrenLibrary } from './metadata-children.js';

type Work<Result> = Result | PromiseLike<Result>;
type AssetStorage = 'media' | 'metadata';
type SourceListing = NonNullable<SidecarScope['listing']>;
type SourceLocation = { localPath?: string; accessPath?: string };
type ScopedAssets = MetadataImageAssets & { identityMap?: IdentityAccessMap };
type SourceTarget = { storage: AssetStorage; directory?: boolean } &
  ({ path: string; accessPath?: undefined } | { path?: undefined; accessPath: string });
type AssetStat = Awaited<ReturnType<MetadataImageAssets['stat']>>;
type SourceAssets = Pick<MetadataImageAssets, 'vfs'> & {
  resolve(path: string, options?: { literalIdentity?: boolean }): Work<SourceLocation>;
  stat(path: string): Work<Pick<AssetStat, 'kind'>>;
  directorySnapshot(path: string): Work<SourceListing>;
};
interface SourceScope extends SidecarScope {
  storage: AssetStorage;
  assets: SourceAssets;
  location: SourceLocation;
  resolvedSource?: ResolvedStorageMount | '';
  directory: boolean;
  parts: { name: string; target: SourceTarget }[];
}
interface UnsafeDeletionLibrary {
  options: { fileSystem?: ImageAssetFileSystem };
  load(db: PostgresDatabase, user: null, options: MetadataLibraryLoadOptions): ReturnType<MetadataChildrenLibrary['load']>;
  reportItemRemoved(item: NativeItemEntity, parent: NativeItemEntity | null): unknown;
  getLiveMediaSources(item: NativeItemEntity): Work<readonly { Id?: unknown }[]>;
}
interface UnsafeDeletionServices {
  store: MetadataStore;
  library: UnsafeDeletionLibrary;
  itemCreation: Pick<ItemCreationService, 'linkedChildren' | 'unregisterItem' | 'withItem'>;
  externalData: Pick<ExternalDataManager, 'internalPaths' | 'deleteItemFiles' | 'dataPath' | 'metadataPath' | 'trickplayPath'>;
  vfs?: MetadataImageAssetOptions['vfs'];
  identityMap?: IdentityAccessMap;
  metadataIdentityMap?: Pick<IdentityAccessMap, 'resolve'>;
  withStorageGeneration?: ItemDeletionGenerationScope;
  logger?: Partial<MetadataLogger>;
  now?(): string;
}
interface UnsafeDeletionOptions {
  deleteSourceFiles?: boolean;
  itemIdsPlan?: ItemQueryOptions['itemIdsPlan'];
  onSelectedItem?(item: NativeItemEntity | null): unknown;
}
type OrdinalRow = { __ordinal: bigint | number | string };
type SourceRow = OrdinalRow & { InternalPaths: string; SourcePaths: string };
type RootRow = OrdinalRow & Record<string, unknown>;

const optionalFileErrorCodes: readonly unknown[] = ['io', 'not-found', 'permission-denied', 'unavailable', 'timeout', 'ENOENT', 'ENOTDIR', 'EIO', 'EACCES', 'EPERM'];
const optionalFileError = (error: unknown) => optionalFileErrorCodes.includes(sourceFileErrorCode(error));
const serialize = (value: readonly unknown[]) =>
  JSON.stringify(value, (_, entry: unknown) => typeof entry === 'bigint' ? JSON.rawJSON(String(entry)) : entry);

function readPathList(value: string): readonly unknown[] {
  const paths: unknown = JSON.parse(value);
  if (!Array.isArray(paths)) throw new TypeError('An unsafe deletion plan requires a path list.');
  return paths;
}

function isSourceTarget(target: unknown): target is SourceTarget {
  const storage = failureProperty(target, 'storage'), directory = failureProperty(target, 'directory');
  if (storage !== 'media' && storage !== 'metadata' || directory !== undefined && typeof directory !== 'boolean') return false;
  const accessPath = failureProperty(target, 'accessPath'), path = failureProperty(target, 'path');
  return typeof accessPath === 'string' && path === undefined || accessPath === undefined && typeof path === 'string';
}

function requireSourceDelete(resolved: ResolvedStorageMount) {
  requireCapability(resolved, 'delete');
  if (resolved.path === resolved.mount.root) {
    throw new StorageError('permission-denied', 'A media mount root cannot be deleted as an item source.');
  }
}

// Verify the physical sibling as well as its native identity. A more-specific
// prefix mapping or nested mount may point the same logical name elsewhere.
function matchesSiblingLocation(scope: Pick<SourceScope, 'assets' | 'location' | 'resolvedSource'>, location: SourceLocation, name: string) {
  if (!scope.resolvedSource) return Boolean(location.localPath
    && location.localPath === path.join(path.dirname(scope.location.localPath!), name));
  if (!location.accessPath) return false;
  const resolved = scope.assets.vfs!.resolve(location.accessPath);
  return resolved.mount === scope.resolvedSource.mount && resolved.adapter === scope.resolvedSource.adapter
    && resolved.path === path.posix.join(path.posix.dirname(scope.resolvedSource.path), name);
}

// Item-ID bindings already name a media VFS path. Project that path through
// its own reversible identity for metadata, just like ordinary source deletion.
function boundVideoAssets(media: ScopedAssets, metadata?: MetadataImageAssets) {
  const project = (accessPath: string) => metadata ? media.identityMap!.projectAccessPath(accessPath, metadata.identityMap!) : accessPath;
  return { vfs: media.vfs, resolve: (path: string) => ({ accessPath: project(path) }),
    stat: (path: string) => media.vfs!.stat(project(path)), directorySnapshot: (path: string) => media.vfs!.list(project(path)) };
}

/** UnsafeFast deliberately keeps whole-batch file work ahead of one SQL
 * persistence boundary. SQL snapshots carry its root entities and paths. */
export class UnsafeItemDeletionService {
  declare readonly store: UnsafeDeletionServices['store'];
  declare readonly library: UnsafeDeletionLibrary;
  declare readonly itemCreation: UnsafeDeletionServices['itemCreation'];
  declare readonly externalData: UnsafeDeletionServices['externalData'];
  declare readonly withStorageGeneration: ItemDeletionGenerationScope;
  declare readonly logger: NonNullable<UnsafeDeletionServices['logger']>;
  declare readonly now: NonNullable<UnsafeDeletionServices['now']>;
  declare readonly assets: ScopedAssets;
  declare readonly metadataAssets: MetadataImageAssets;
  constructor(options: UnsafeDeletionServices) {
    const { store, library, itemCreation, externalData, vfs, identityMap, metadataIdentityMap = identityMap,
      withStorageGeneration = operation => operation(), logger = {}, now = () => new Date().toISOString() } = options;
    if (!store || !library || !itemCreation || !externalData) throw new TypeError('Unsafe item deletion requires native lifecycle services.');
    Object.assign(this, { store, library, itemCreation, externalData, withStorageGeneration, logger, now });
    const assets = <Map extends Pick<IdentityAccessMap, 'resolve'>>(map?: Map) => Object.assign(new MetadataImageAssets({
      fileSystem: library.options.fileSystem, vfs, identityMap: map,
      get metadataPath() { return options.externalData.metadataPath; },
      get stateRoots() {
        return [options.externalData.dataPath, options.externalData.trickplayPath].filter((value): value is string => Boolean(value));
      },
    }), { identityMap: map });
    this.assets = assets(identityMap);
    this.metadataAssets = assets(metadataIdentityMap);
  }

  async #videoSourcePaths(item: NativeItemEntity, identityPath: string, boundPath?: string) {
    const sourcePath = boundPath ?? identityPath;
    const api = boundPath ? path.posix : imagePathApi(sourcePath), folder = api.dirname(sourcePath);
    const ownedOrExtra = nonemptyId(item.OwnerId) || item.ExtraType != null;
    const inferred = item.Type !== 'Episode' && !item.IsInMixedFolder && !ownedOrExtra;
    const identityContainer = inferred && nativeContainingFolderPath(item);
    const hasVersions = nonemptyId(item.PrimaryVersionId) || item.LocalAlternateVersions?.length || item.LinkedAlternateVersions?.length;
    const discDirectory = identityContainer === item.Path && !hasVersions;
    const discPart = !item.IsPlaceHolder && (item.VideoType === 'Dvd' || item.VideoType === 'BluRay');
    const visitSiblings = !discDirectory && (identityContainer || item.IsInMixedFolder || ownedOrExtra);
    const parts: string[] = [];
    if (visitSiblings) for (const part of siblingMediaParts(item)) {
      if (part === item.Path) continue;
      if (!boundPath) { parts.push(part); continue; }
      try {
        const { accessPath } = await this.assets.resolve(part);
        if (accessPath) parts.push(accessPath);
      } catch (error) {
        const code = sourceFileErrorCode(error);
        if (code !== 'not-found' && code !== 'unmapped-path') throw error;
      }
    }
    const target = (storage: AssetStorage, path: string, location: SourceLocation, directory: boolean): SourceTarget => boundPath
      ? { storage, accessPath: location.accessPath!, directory } : { storage, path, directory };
    const scopes: SourceScope[] = [];
    const sources = boundPath ? [
      { assets: boundVideoAssets(this.assets), storage: 'media', bound: true },
      { assets: boundVideoAssets(this.assets, this.metadataAssets), storage: 'metadata', bound: true },
    ] as const : [
      { assets: this.assets, storage: 'media', bound: false },
      { assets: this.metadataAssets, storage: 'metadata', bound: false },
    ] as const;
    for (const source of sources) {
      const { storage } = source;
      const assets: SourceAssets = source.assets;
      const location = await assets.resolve(sourcePath, { literalIdentity: /^file:/iu.test(sourcePath) });
      if (storage === 'metadata' && location.accessPath === scopes[0].location.accessPath) {
        if (!source.bound || !visitSiblings || [folder, ...parts].every(path => source.assets.resolve(path).accessPath === path)) break;
      }
      const resolvedSource = location.accessPath && assets.vfs!.resolve(location.accessPath);
      if (resolvedSource) requireSourceDelete(resolvedSource);
      let directory = inferred ? discPart : item.Type === 'Episode' ? item.IsFolder : undefined;
      if (directory === undefined) {
        try { directory = (await assets.stat(sourcePath)).kind === 'directory'; }
        catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; directory = false; }
      }
      const scope: SourceScope = { storage, assets, location, resolvedSource, directory,
        sourceName: nativeFileName((resolvedSource || undefined)?.path ?? sourcePath), listing: null, parts: [] };
      scopes.push(scope);
      if (visitSiblings) {
        try {
          const parent = await assets.resolve(folder);
          if (matchesSiblingLocation(scope, parent, '.')) scope.listing = await assets.directorySnapshot(folder);
        } catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; }
        for (const part of parts) {
          const partLocation = await assets.resolve(part);
          const backendPath = partLocation.accessPath ? assets.vfs!.resolve(partLocation.accessPath).path : partLocation.localPath;
          const name = nativeFileName(backendPath);
          if (name && name !== scope.sourceName && matchesSiblingLocation(scope, partLocation, name)) {
            scope.parts.push({ name, target: target(storage, part, partLocation, discPart) });
          }
        }
      }
      if (!location.accessPath) break;
    }

    const nativeDirectory = !boundPath && scopes.length === 1 && scopes[0].listing?.deletionSafe === true;
    const deleteDirectory = discDirectory || identityContainer && !hasVersions && (nativeDirectory || scopes.every(scope =>
      !isSharedVideoContainingDirectory(scope.listing, scope.sourceName, scope.parts.map(part => part.name), scope.directory ? 'directory' : 'file')));
    const paths: SourceTarget[] = [];
    if (deleteDirectory) {
      // The directory decision is supplied by the disc or the native containing path.
      const container = boundPath ? discDirectory ? sourcePath : folder : identityContainer || sourcePath;
      for (const { storage, assets } of scopes) {
        const location = await assets.resolve(container);
        if (location.accessPath) requireSourceDelete(assets.vfs!.resolve(location.accessPath));
        paths.push(target(storage, container, location, true));
      }
      return paths;
    }

    const matches = videoSidecarMatcher(scopes, { mixed: Boolean(item.IsInMixedFolder) || ownedOrExtra });
    for (const scope of scopes) {
      const { storage, assets, listing, directory, sourceName } = scope;
      paths.push(target(storage, sourcePath, scope.location, directory), ...scope.parts.map(part => part.target));
      for (const entry of listing?.entries ?? []) {
        if (entry.kind !== 'file' || !matches(entry.name, sourceName)) continue;
        const identity = api.join(folder, entry.name);
        const location = await assets.resolve(identity);
        if (matchesSiblingLocation(scope, location, entry.name)) paths.push(target(storage, identity, location, false));
      }
    }
    return paths;
  }

  async #sourcePaths(item: NativeItemEntity, storage: AssetStorage = 'media', { peerScopes = [], preloadedListing }: {
    peerScopes?: readonly SidecarScope[];
    preloadedListing?: SourceListing | null;
  } = {}): Promise<SourceTarget[]> {
    if (item.SourceType === 'Channel' || nonemptyId(item.ChannelId)) return [];
    if (typeof item.Path !== 'string') throw new TypeError('A source deletion path is required.');
    if (!hasFileProtocol(item)) return [];
    const byName = byNameMetadataCategory(item.Type) && (item.Type !== 'MusicArtist' || !nonemptyId(item.ParentId));
    if (byName) {
      if (!isOwnedByNameMetadataPath(item.Type, this.externalData.metadataPath, item.Path)) return [];
      storage = 'metadata';
    }
    const assets = storage === 'metadata' ? this.metadataAssets : this.assets;
    const api = imagePathApi(item.Path), path = item.Path, mixed = !item.IsFolder && Boolean(item.IsInMixedFolder);
    if (VIDEO_TYPES.has(item.Type)) {
      const boundPath = this.assets.identityMap?.boundPath?.(item.Id);
      if (boundPath || mixed || !item.IsInMixedFolder && item.Type !== 'Episode') return this.#videoSourcePaths(item, item.Path, boundPath);
    }
    let directory = item.Type === 'Episode' ? item.IsFolder : undefined;
    const location = await assets.resolve(path, { literalIdentity: /^file:/iu.test(path) });
    if (byName && !location.localPath) return [];
    if (location.accessPath) {
      requireSourceDelete(assets.vfs!.resolve(location.accessPath));
    }
    if (directory === undefined) {
      try { directory = (await assets.stat(path)).kind === 'directory'; }
      catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; directory = false; }
    }
    if (directory && (item.Type === 'BoxSet' || item.Type === 'Playlist')) {
      const dataRoot = this.externalData.dataPath;
      if (dataRoot && location.localPath) {
        const managedRoot = api.resolve(dataRoot, item.Type === 'Playlist' ? 'playlists' : 'collections');
        const targetDir = api.resolve(location.localPath);
        const rel = api.relative(managedRoot, targetDir);
        if (!rel || rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) return [];
      }
    }
    const parentDirectory = api.dirname(item.Path);
    let listing = preloadedListing !== undefined ? preloadedListing : null;
    if (mixed && preloadedListing === undefined) {
      try { listing = await assets.directorySnapshot(parentDirectory); }
      catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; }
    }
    const paths: SourceTarget[] = [{ path, directory, storage }];
    const sourceName = nativeFileName(item.Path);
    const extraScopes = [...peerScopes];
    if (storage === 'media' && location.accessPath) {
      const metadataLocation = await this.metadataAssets.resolve(path, { literalIdentity: /^file:/iu.test(path) });
      if (metadataLocation.accessPath !== location.accessPath) {
        let metaListing: SourceListing | null = null;
        if (mixed) {
          try { metaListing = await this.metadataAssets.directorySnapshot(parentDirectory); }
          catch (error) { if (sourceFileErrorCode(error) !== 'not-found') throw error; }
          extraScopes.push({ listing: metaListing, sourceName });
        }
        paths.push(...await this.#sourcePaths(item, 'metadata', {
          peerScopes: [{ listing, sourceName }],
          preloadedListing: metaListing,
        }));
      }
    }
    if (mixed && listing) {
      const scopes = [{ listing, sourceName }, ...extraScopes];
      const matches = nonVideoSidecarMatcher(scopes, {
        itemType: item.Type,
        identityFilename: nativeFileNameWithoutExtension(item.Path),
      });
      const resolvedSource = location.accessPath && assets.vfs!.resolve(location.accessPath);
      for (const entry of listing.entries ?? []) if (entry.kind === 'file' && matches(entry.name, sourceName)) {
        const identity = api.join(parentDirectory, entry.name);
        const sidecar = await assets.resolve(identity);
        if (matchesSiblingLocation({ assets, location, resolvedSource }, sidecar, entry.name)) {
          paths.push({ path: identity, directory: false, storage });
        }
      }
    }
    return paths;
  }

  async #deletePath(target: SourceTarget) {
    if (target.accessPath !== undefined) {
      const { vfs } = this.assets;
      try {
        requireSourceDelete(vfs!.resolve(target.accessPath));
        const info = await vfs!.stat(target.accessPath);
        if (info.kind === (target.directory ? 'directory' : 'file')) await vfs!.delete(target.accessPath, { recursive: target.directory });
      } catch (error) { if (!optionalFileError(error)) throw error; }
      return;
    }
    const assets = target.storage === 'metadata' ? this.metadataAssets : this.assets;
    try { await assets.stat(target.path); } catch (error) { if (!optionalFileError(error)) throw error; return; }
    try {
      if (target.directory) await assets.deleteDirectory(target.path);
      else await assets.delete(target.path);
    } catch (error) { if (!optionalFileError(error)) throw error; }
  }

  deleteQueryItems(query: PostgresItemQuery, { deleteSourceFiles = false, itemIdsPlan, onSelectedItem }: UnsafeDeletionOptions = {}) {
    return this.withStorageGeneration(() => this.store.serializeWrites(async db => {
      const prefix = 'mm_unsafe_' + randomUUID().replaceAll('-', '');
      const roots = q(prefix + '_roots'), work = q(prefix + '_work');
      const table = `${q(db.schemaName)}.${q('BaseItems')}`;
      const deletionScope = new ItemDeletionScope({ store: this.store, database: db });
      const selected = buildPostgresItemPageQuery(db, query, { groupByPresentationKey: false, includeOrdinal: true, itemIdsPlan });
      const columns = tableDefinition('BaseItems').columns;
      const readRows = (rows: readonly RootRow[]) =>
        rows.map(row => Object.fromEntries(columns.map(column => [column.name, decodeValue(column, row[column.name], 'postgres')])));
      const pages = async function* <Row extends OrdinalRow>(relation: string, fields: string) {
        let ordinal = 0n;
        while (true) {
          const page = (await db.client.query<Row>({ text: `SELECT ${fields} FROM ${relation}
            WHERE "__ordinal" > $1 ORDER BY "__ordinal" LIMIT 128`, values: [ordinal] })).rows;
          if (!page.length) return;
          yield page; ordinal = BigInt(page[page.length - 1].__ordinal);
          if (page.length < 128) return;
        }
      };
      const cohort=await createNativeItemCohort({linkedChildren:this.itemCreation.linkedChildren});
      const consume = async (operation: (item: NativeItemEntity) => unknown) => {
        for (let after = 0n; ;) {
          const page = await cohort.page({ after, limit: 128 });
          try {
            if (!page.entries.length) break;
            for (const entry of page.entries) await operation(entry.item);
            after = page.entries[page.entries.length - 1].Ordinal;
          } finally { await page.release(); }
        }
      };
      let failure: unknown;
      try {
        await db.client.query({ text: `CREATE TEMP TABLE ${roots} AS WITH selected AS MATERIALIZED (${selected.text})
          SELECT item.*, selected."__ordinal", ${nativeTextSql(db.schemaName).guidKey('item."Id"')} AS "Key"
          FROM selected JOIN ${table} item ON item."Id" = selected."Id"
          WHERE selected."Id" IS NOT NULL`, values: [...selected.values] });
        await db.client.query(`CREATE INDEX ON ${roots} ("__ordinal")`);
        if (onSelectedItem) for await (const page of pages<RootRow>(roots, '*')) {
          for (const row of readRows(page)) await onSelectedItem(mapRecord(row));
        }
        await db.client.query(`CREATE TEMP TABLE ${work} ("__ordinal" bigint PRIMARY KEY, "SlotKey" uuid NOT NULL,
          "InternalPaths" text NOT NULL, "SourcePaths" text NOT NULL)`);
        for await (const page of pages<RootRow>(roots, '*')) {
          const state = await this.library.load(db, null, { includeUserData: false, includeFolderLinks: true,
            includeLinkGraph: deleteSourceFiles, baseRows: readRows(page) });
          try { for (let index=0;index<page.length;index++) {
            const item = state.byId.get(idKey(readRows([page[index]])[0].Id));
            if (!item) throw new TypeError('Unsafe deletion could not hydrate its selected root.');
            const slot=await cohort.capture(item,{ordinal:BigInt(page[index].__ordinal)});
            const internalPaths = await this.externalData.internalPaths(item, {
              getMediaSources: () => this.library.getLiveMediaSources(item)
            });
            const sourcePaths = deleteSourceFiles ? await this.#sourcePaths(item) : [];
            await db.client.query({ text: `INSERT INTO ${work} VALUES ($1, $2, $3, $4)`,
              values: [page[index].__ordinal, slot, serialize(internalPaths), serialize(sourcePaths)] });
          } } finally {await state.dispose();}
        }
        for await (const page of pages<SourceRow>(work, '*')) for (const row of page) {
          for (const path of readPathList(row.InternalPaths)) {
            if (typeof path !== 'string') throw new TypeError('An internal deletion path must be a string.');
            let info; try { info = await this.assets.stat(path); } catch (error) { if (!optionalFileError(error)) throw error; continue; }
            if (info.kind !== 'directory') continue;
            try { await this.assets.deleteDirectory(path); } catch (error) { this.logger.error?.(error, `Error deleting ${path}`); }
          }
          for (const target of readPathList(row.SourcePaths)) {
            if (!isSourceTarget(target)) throw new TypeError('A source deletion target must carry a media path.');
            await this.#deletePath(target);
          }
        }
        await consume(item=>this.externalData.deleteItemFiles(item));
        const count = Number((await db.client.query<{ Count: bigint | number | string }>(
          `SELECT count(*) AS "Count" FROM ${work}`)).rows[0].Count);
        if (!Number.isSafeInteger(count)) throw new Error('Unsafe deletion returned an invalid root count.');
        if (!count) return;
        await db.client.query(`CREATE INDEX ON ${roots} ("Key")`);
        await deletionScope.persistPlan({ text: `SELECT "Key" FROM ${roots}`, values: [] }, {
          now: () => this.now(),
          publishDeletedPage: async page => {
            // Selected roots are removed in event order below. Evict the rest
            // of the committed deletion closure before sending those events.
            const ids = page.map(row => row.Key);
            const { rows } = await db.client.query<{ Key: string }>(`SELECT "Key" FROM ${roots} WHERE "Key"=ANY($1::text[])`, [ids]);
            const rootKeys = new Set(rows.map(row => row.Key));
            for (const id of ids) if (!rootKeys.has(id)) this.itemCreation.unregisterItem(id);
          },
        });
        await consume(async item=>{
          this.itemCreation.unregisterItem(item.Id);
          const report = (parent: NativeItemEntity | null) => this.library.reportItemRemoved(item, parent || null);
          if(nonemptyId(item.OwnerId))await this.itemCreation.withItem(item.OwnerId,async owner=>{
            if(owner)report(owner);else if(nonemptyId(item.ParentId))await this.itemCreation.withItem(item.ParentId,report);else report(null);
          });else if(nonemptyId(item.ParentId))await this.itemCreation.withItem(item.ParentId,report);else report(null);
        });
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        const errors: unknown[] = [];
        try { await cohort.release(); } catch (error) { errors.push(error); }
        try { await deletionScope.close(); }
        catch (error) { errors.push(error); }
        try { await dropDeletionTables(db, work, roots); }
        catch (error) { errors.push(error); }
        if (errors.length) {
          const message = failureProperty(failure, 'message');
          throw new AggregateError(failure ? [failure, ...errors] : errors,
            message == null ? 'Unsafe deletion cleanup failed.' : `${message}`, failure ? { cause: failure } : undefined);
        }
      }
    }));
  }
}
