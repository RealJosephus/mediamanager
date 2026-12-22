import { collectionType } from '../library/user-view-query.js';
import { randomUUID } from 'node:crypto';
import { nonemptyId, dateTicks, MIN_DATE } from '../library/records.js';
import { nativeContainsSubPath } from '../library/native-path.js';
import { withUserViewImageCandidates } from '../library/user-view-image-query.js';
import type { UserViewImageLibrary } from '../library/user-view-image-query.js';
import { internalImagePath } from './image-paths.js';
import { MetadataImageAssets, imagePathApi } from './image-assets.js';
import { ItemUpdateType } from './save-manager.js';
import { composeUserViewCollage } from '../images/user-view-collage.js';
import { failureProperty } from '../core/operation-failure.js';
import { coverSaveScope, primaryCoverImage, type ComposeCover, type CoverImage, type CoverImageContext, type CoverImageSelection,
  type CoverItem, type CoverLibraryOptions } from './cover-images.js';
import type { StorageTimestamp } from '../storage/contracts.js';
import type { UserService } from '../users/user-service.js';
import type { MetadataImages } from './images.js';

type UserViewCoverItem = CoverItem & NonNullable<Parameters<typeof collectionType>[0]>;

const remote = (image: CoverImage) => /^http/iu.test(image.Path);
interface UserViewImageOptions {
  library: UserViewImageLibrary & { options: CoverLibraryOptions; onError(error: unknown): unknown; userViews?: { images: Pick<MetadataImages, 'saveImage'> } };
  users: Pick<UserService, 'getUser'>;
  shutdown?: AbortSignal;
  images?: Pick<MetadataImages, 'saveImage'>;
  compose?: ComposeCover;
}

/** The provider runs the actual view query, including its native null-user failure. */
export function createUserViewDynamicImagePlugin({ library, users, shutdown, images: metadataImages, compose = composeUserViewCollage }: UserViewImageOptions) {
  if (!library || !users) throw new TypeError('Dynamic UserView images require the library and users.');
  const activeMetadataPath = (context: CoverImageContext) => context.metadataPath || library.options.metadataPath
    || (library.options.programDataPath && imagePathApi(library.options.programDataPath).join(library.options.programDataPath, 'metadata'));
  const fileSystem = library.options.fileSystem;
  const assets = (metadataPath: string) => new MetadataImageAssets({ fileSystem, vfs: fileSystem?.vfs, identityMap: fileSystem?.identityMap, metadataPath });
  const tempPath = library.options.programDataPath && imagePathApi(library.options.programDataPath).join(library.options.programDataPath, 'cache', 'temp');
  const supports = (item: UserViewCoverItem) => item.Type === 'UserView' && ['movies', 'tvshows', 'playlists'].includes(collectionType(item));
  const protectedImage = (item: UserViewCoverItem, image: CoverImage | undefined, metadataPath: string) => image && (remote(image) || !nativeContainsSubPath(image.Path, internalImagePath(item, metadataPath)));
  const candidates = async <Result>(view: UserViewCoverItem, operation: (selected: CoverImageSelection) => Result | PromiseLike<Result>): Promise<Result> => {
    // Native GetItemsWithImages has no cancellation token. Its synchronous
    // query result/error precedes the cancellation-aware SaveImage stage.
    // Runtime shutdown closes admission to the dependencies of both reads.
    // Check lifetime separately from the caller's refresh token.
    shutdown?.throwIfAborted();
    const user = nonemptyId(view.UserId) ? await users.getUser(view.UserId) : null;
    shutdown?.throwIfAborted();
    return withUserViewImageCandidates(library, view, user, operation);
  };
  const provider = { id: 'user-view-dynamic-images', name: 'Dynamic Image Provider', kind: 'custom', itemTypes: ['UserView'],
    forced: true, order: 0, supports,
    async hasChanged(item: UserViewCoverItem, context: CoverImageContext = {}) {
      if (!supports(item)) return false;
      const metadataPath = activeMetadataPath(context);
      if (!metadataPath) return false;
      const { images = [], imageAssets = assets(metadataPath) } = context;
      const image = primaryCoverImage(images);
      if (!image) return candidates(item, selected => selected.hasItems());
      if (protectedImage(item, image, metadataPath)) return false;
      let modified: StorageTimestamp | null | undefined = MIN_DATE;
      try { modified = (await imageAssets.stat(image.Path)).modified; }
      catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
      // ManagedFileSystem returns default(DateTime) for an absent file.
      return dateTicks(image.DateModified) !== dateTicks(modified);
    },
    async fetch(item: UserViewCoverItem, context: CoverImageContext = {}) {
      if (!supports(item)) return ItemUpdateType.None;
      const metadataPath = activeMetadataPath(context);
      if (!metadataPath) return ItemUpdateType.None;
      const sourceAssets = assets(metadataPath);
      const { images = [], imageAssets = sourceAssets, signal } = context;
      if (protectedImage(item, primaryCoverImage(images), metadataPath)) return ItemUpdateType.None;
      const temporaryAssets = new MetadataImageAssets({ fileSystem: library.options.fileSystem, metadataPath, stateRoots: tempPath ? [tempPath] : [] });
      const output = await candidates(item, async selected => {
        if (!tempPath) throw Object.assign(new Error('UserView image storage requires mapped metadata and temporary paths.'),
          { code: 'metadata-context-required', status: 503 });
        await temporaryAssets.createDirectory(tempPath);
        const paths = selected.paths(), first = await paths.next();
        if (first.done) return null;
        const firstPath = first.value;
        async function* sources() { try { yield firstPath; yield* paths; } finally { await paths.return(); } }
        return compose(sources(), item.Name, { assets: sourceAssets });
      });
      if (!output) return ItemUpdateType.None;
      if (!tempPath) throw Object.assign(new Error('UserView image storage requires mapped metadata and temporary paths.'),
        { code: 'metadata-context-required', status: 503 });
      const temporary = imagePathApi(tempPath).join(tempPath, randomUUID().replaceAll('-', '') + '.png');
      await temporaryAssets.write(temporary, output);
      const capturePathScope = coverSaveScope(context, imageAssets, () => activeMetadataPath(context));
      try {
        const owner = metadataImages ?? library.userViews?.images;
        if (!owner) throw new TypeError(`Cannot read properties of undefined (reading '${library.userViews ? 'saveImage' : 'images'}')`);
        await owner.saveImage({ item, metadataPath, imageAssets, capturePathScope,
          globalOptions: library.options.configuration, saveLocalMetadataEnabled: false }, images,
        { Type: 'Primary', bytes: await temporaryAssets.read(temporary), mimeType: 'image/png' }, { signal, index: 0 });
      } finally {
        try { await temporaryAssets.delete(temporary); }
        catch (error) { library.onError(error); }
      }
      return ItemUpdateType.ImageUpdate;
    }
  };
  return { id: 'builtin-user-view-dynamic-images', name: 'UserView Dynamic Images', providers: [provider] };
}
