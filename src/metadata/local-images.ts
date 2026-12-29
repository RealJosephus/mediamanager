import { imagePathApi } from './image-assets.js';
import { containingImageFolder, internalImagePath, singularArtwork } from './image-paths.js';
import { failureProperty } from '../core/operation-failure.js';
import { getMimeType } from '../http/mime-types.js';
import type { ImagePathItem } from './image-paths.js';
import type { MetadataImageAssets } from './image-assets.js';
import type { ExactInteger } from '../storage/range.js';

type ImageFile = Awaited<ReturnType<MetadataImageAssets['list']>>[number];
type LocalImageCandidate = ImageFile & { Type: string };
interface LocalImageItem extends ImagePathItem {
  Name?: string | null;
  IsFileProtocol?: boolean | null;
  SupportsLocalMetadata?: boolean | null;
  LocationType?: string | number | null;
}
interface LocalImageContext {
  item: LocalImageItem;
  imageAssets: Pick<MetadataImageAssets, 'list'>;
  metadataPath?: string | null;
  series?: { Path?: string | null } | null;
  saveLocalMetadataEnabled?: boolean;
}

export interface PluginLocalImageEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly stem: string;
  readonly extension: string;
  readonly size?: ExactInteger | null;
}
export interface PluginLocalImageSelection {
  /** The original file handle returned by list in this invocation. */
  readonly file: PluginLocalImageEntry;
  readonly type: string;
}
export interface PluginLocalImageContext {
  readonly item: Readonly<Pick<LocalImageItem, 'Type' | 'Name' | 'IndexNumber' | 'IsInMixedFolder' |
    'LocationType' | 'IsFileProtocol' | 'SupportsLocalMetadata'> & { stem: string }>;
  readonly hasSeriesFolder: boolean;
  readonly hasInternalFolder: boolean;
  readonly saveLocalMetadataEnabled: boolean;
  readonly signal: AbortSignal;
  /** A known root or an immediate directory observed under a root. */
  list(folder: 'media' | 'parent' | 'internal' | 'series' | PluginLocalImageEntry): Promise<readonly PluginLocalImageEntry[]>;
}
export interface PluginLocalImageProvider {
  readonly priority?: number;
  discover(context: PluginLocalImageContext): readonly PluginLocalImageSelection[] | PromiseLike<readonly PluginLocalImageSelection[]>;
}
export interface HostedLocalImageProvider {
  readonly priority: number;
  discover(loaded: LocalImageContext, signal?: AbortSignal): Promise<readonly LocalImageCandidate[]>;
}
type Track = <T>(work: Promise<T>) => Promise<T>;

export function hostedLocalImageProvider(extension: object, lifetime: AbortSignal, admitted: () => boolean,
  track: Track): HostedLocalImageProvider {
  const { discover, priority = 0 } = extension as Partial<PluginLocalImageProvider>;
  if (typeof discover !== 'function' || !Number.isSafeInteger(priority)) {
    throw new TypeError('A local image provider requires discover and an optional integer priority.');
  }
  const provider: HostedLocalImageProvider = {
    priority,
    discover(loaded, caller) {
      return track(Promise.resolve().then(async () => {
        const scope = new AbortController();
        const signal = AbortSignal.any(caller ? [caller, lifetime, scope.signal] : [lifetime, scope.signal]);
        const check = () => {
          signal.throwIfAborted();
          if (!admitted()) throw new Error('The local image provider is unavailable.');
        };
        check();
        const { item, series, metadataPath, imageAssets } = loaded;
        const { Type, Name, IndexNumber, IsInMixedFolder, LocationType, IsFileProtocol, SupportsLocalMetadata } = item;
        const api = imagePathApi(item.Path || metadataPath);
        const stem = item.Path ? api.basename(item.Path, api.extname(item.Path)) : '';
        const entries = new Map<PluginLocalImageEntry, ImageFile>();
        const children = new Set<PluginLocalImageEntry>();
        const root = (folder: Parameters<PluginLocalImageContext['list']>[0]) => {
          if (folder === 'series') return series?.Path;
          if (folder === 'internal') return metadataPath && internalImagePath(item, metadataPath);
          if (folder === 'media') return IsFileProtocol ? containingImageFolder(item) : null;
          if (folder === 'parent') {
            if (item.IsFolder || !SupportsLocalMetadata) return null;
            if (item.Path == null) throw Object.assign(new TypeError(`The "path" argument must be of type string. Received ${item.Path}`), { code: 'ERR_INVALID_ARG_TYPE' });
            return api.dirname(item.Path);
          }
          if (children.has(folder)) return entries.get(folder)!.Path;
          throw new TypeError('Expected a local image root or an observed child directory.');
        };
        const list: PluginLocalImageContext['list'] = folder => track(Promise.resolve().then(async () => {
          check();
          const directory = root(folder);
          if (!directory) return [];
          let files: ImageFile[];
          try { files = await imageAssets.list(directory, { signal }); }
          catch (error) {
            check();
            if (failureProperty(error, 'code') === 'not-found') return [];
            throw error;
          }
          check();
          const handles: PluginLocalImageEntry[] = [];
          const paths = imagePathApi(directory);
          for (const file of files) {
            const { name, kind, size } = file;
            if (!name || name === '.' || name === '..' || paths.basename(name) !== name || paths.join(directory, name) !== file.Path) {
              throw new TypeError('Expected a direct local image directory entry.');
            }
            if (kind !== 'directory' && !getMimeType(name).startsWith('image/')) continue;
            const extension = paths.extname(name);
            const handle = Object.freeze({ name, kind, size, extension, stem: paths.basename(name, extension) });
            entries.set(handle, file);
            if (kind === 'directory' && typeof folder === 'string') children.add(handle);
            handles.push(handle);
          }
          return Object.freeze(handles);
        }));
        try {
          const selected = await discover.call(extension, Object.freeze({
            item: Object.freeze({ Type, Name, IndexNumber, IsInMixedFolder, LocationType, IsFileProtocol, SupportsLocalMetadata, stem }),
            hasSeriesFolder: Boolean(series?.Path), hasInternalFolder: Boolean(metadataPath),
            saveLocalMetadataEnabled: Boolean(loaded.saveLocalMetadataEnabled), signal, list,
          }));
          check();
          if (!Array.isArray(selected)) throw new TypeError('Expected a local image selection array.');
          const candidates: LocalImageCandidate[] = [];
          for (const { file, type } of selected) {
            const entry = entries.get(file);
            if (entry?.kind !== 'file' || typeof type !== 'string' || type !== 'Backdrop' && !singularArtwork.includes(type)) {
              throw new TypeError('A local image selection requires an observed file and a valid image type.');
            }
            candidates.push({ ...entry, Type: type });
          }
          check();
          return candidates;
        } finally {
          scope.abort();
          entries.clear();
          children.clear();
        }
      }));
    },
  };
  return Object.freeze(provider);
}

export async function scanLocalImages(loaded: LocalImageContext, providers: readonly HostedLocalImageProvider[],
  signal?: AbortSignal) {
  const images: LocalImageCandidate[] = [];
  for (const provider of [...providers].sort((a, b) => a.priority - b.priority)) {
    for (const image of await provider.discover(loaded, signal)) images.push(image);
  }
  return images;
}
