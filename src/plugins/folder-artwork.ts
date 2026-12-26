import { randomUUID } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';
import { composeUserViewCollage } from '../images/user-view-collage.js';
import { withCollectionFolderImageCandidates, type CollectionFolderImageLibrary } from '../library/collection-folder-image-query.js';
import { withUserViewImageCandidates, type UserViewImageLibrary } from '../library/user-view-image-query.js';
import { nonemptyId } from '../library/records.js';
import { coverSaveScope, type ComposeCover, type CoverImageContext, type CoverImageSelection,
  type CoverItem, type CoverLibraryOptions } from '../metadata/cover-images.js';
import { imagePathApi, MetadataImageAssets } from '../metadata/image-assets.js';
import type { MetadataImages } from '../metadata/images.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { UserService } from '../users/user-service.js';

export interface ArtworkFolder extends CoverItem {
  CollectionType?: unknown;
  ViewType?: unknown;
}

export interface PluginFolderArtworkCapability {
  readonly metadataPath?: string | null;
  utcNow(): string;
  modified(path: string, context: CoverImageContext, root: string, signal?: AbortSignal): Promise<StorageTimestamp | null | undefined>;
  hasCandidates(item: ArtworkFolder, signal?: AbortSignal): Promise<boolean>;
  collage(item: ArtworkFolder, context: CoverImageContext, root: string | null | undefined, signal?: AbortSignal): Promise<Uint8Array | null | undefined>;
  save(item: ArtworkFolder, context: CoverImageContext, root: string, png: Uint8Array, signal?: AbortSignal): Promise<void>;
}

type ImageWriter = Pick<MetadataImages, 'saveImage'>;
export interface FolderArtworkOptions {
  library: UserViewImageLibrary & CollectionFolderImageLibrary & {
    options: CoverLibraryOptions;
    clock(): Date;
    onError(error: unknown): unknown;
    userViews?: { images: ImageWriter };
  };
  users?: Pick<UserService, 'getUser'>;
  viewShutdown?: AbortSignal;
  images?: ImageWriter;
  compose?: ComposeCover;
}

/** Keep query plans, temporary tables, private user data and storage mappings
 * inside the host. A package receives only the result of a bounded operation. */
export function folderArtwork({ library, users, viewShutdown, images, compose = composeUserViewCollage }: FolderArtworkOptions): PluginFolderArtworkCapability {
  const { fileSystem, programDataPath } = library.options;
  const tempPath = programDataPath && imagePathApi(programDataPath).join(programDataPath, 'cache', 'temp');
  const assets = (metadataPath: string) => new MetadataImageAssets({ fileSystem, vfs: fileSystem?.vfs, identityMap: fileSystem?.identityMap, metadataPath });
  const temporary = (metadataPath: string, path: string) => new MetadataImageAssets({ fileSystem, metadataPath, stateRoots: [path] });
  // Detached views stop before channel shutdown. An admitted library write
  // still owns its collection queries and image writes until it drains.
  const viewLifetime = (item: ArtworkFolder) => item.Type === 'UserView' ? viewShutdown : undefined;
  const active = (item: ArtworkFolder, signal?: AbortSignal) => { viewLifetime(item)?.throwIfAborted(); signal?.throwIfAborted(); };
  const requireTemp = (item: ArtworkFolder, root: string | null | undefined) => {
    if (!root || !tempPath) throw Object.assign(new Error((item.Type === 'UserView' ? 'UserView' : 'Collection') +
      ' image storage requires mapped metadata and temporary paths.'), { code: 'metadata-context-required', status: 503 });
    return { root, tempPath };
  };
  async function candidates<T>(item: ArtworkFolder, signal: AbortSignal | undefined,
    operation: (selection: CoverImageSelection) => T | PromiseLike<T>): Promise<T> {
    // The caller's refresh cancellation takes effect at the image save.
    // Shutdown and plugin revocation also bar new queries during selection.
    active(item, signal);
    if (item.Type === 'CollectionFolder') return withCollectionFolderImageCandidates(library, item, operation);
    if (item.Type !== 'UserView' || !users) throw new TypeError('Expected a collection or user view.');
    const user = nonemptyId(item.UserId) ? await users.getUser(item.UserId) : null;
    active(item, signal);
    return withUserViewImageCandidates(library, item, user, operation);
  }

  return Object.freeze<PluginFolderArtworkCapability>({
    get metadataPath() { return library.options.metadataPath ?? (programDataPath && imagePathApi(programDataPath).join(programDataPath, 'metadata')); },
    utcNow: () => library.clock().toISOString(),
    async modified(path, context, root, signal) {
      signal?.throwIfAborted();
      try { return (await (context.imageAssets ?? assets(root)).stat(path)).modified; }
      catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
    },
    hasCandidates: (item, signal) => candidates(item, signal, selected => selected.hasItems()),
    async collage(item, context, root, signal) {
      return candidates(item, signal, async selected => {
        active(item, signal);
        const current = requireTemp(item, root);
        await temporary(current.root, current.tempPath).createDirectory(current.tempPath);
        const paths = selected.paths(), first = await paths.next();
        if (first.done) return null;
        const path = first.value;
        async function* sources() { try { yield path; yield* paths; } finally { await paths.return(); } }
        const source = item.Type === 'UserView' ? assets(current.root) : context.imageAssets ?? assets(current.root);
        return compose(sources(), item.Name, { assets: source });
      });
    },
    async save(item, context, root, png, signal) {
      active(item, signal);
      const current = requireTemp(item, root), files = temporary(root, current.tempPath);
      const filename = imagePathApi(current.tempPath).join(current.tempPath, randomUUID().replaceAll('-', '') + '.png');
      await files.write(filename, png);
      try {
        const owner = images ?? library.userViews?.images;
        if (!owner) throw new TypeError('Artwork requires an image writer.');
        const imageAssets = context.imageAssets ?? assets(root);
        const capturePathScope = coverSaveScope(context, imageAssets, () => context.metadataPath ?? this.metadataPath);
        const signals = [signal, context.signal, viewLifetime(item)].filter((value): value is AbortSignal => !!value);
        await owner.saveImage({ item, metadataPath: root, imageAssets, capturePathScope,
          globalOptions: library.options.configuration, saveLocalMetadataEnabled: false }, context.images ?? [],
        { Type: 'Primary', bytes: await files.read(filename), mimeType: 'image/png' },
        { signal: signals.length ? AbortSignal.any(signals) : undefined, index: 0 });
      } finally {
        try { await files.delete(filename); }
        catch (error) { library.onError(error); }
      }
    },
  });
}
