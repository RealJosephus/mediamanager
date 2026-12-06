import { internalImagePath } from '../metadata/image-paths.js';
import { MetadataImageAssets, imagePathApi } from '../metadata/image-assets.js';
import { md5Guid } from '../core/identity.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { readNativeMediaSourceInfoList } from '../playback/live-stream-info.js';
import type { NativeSavedMediaSource } from '../playback/live-stream-info.js';
import type { ImagePathItem } from '../metadata/image-paths.js';
import type { ImageAssetFileSystem } from '../metadata/image-assets.js';
import type { ExactInteger } from '../storage/range.js';
import { dtoId } from './records.js';

type ChannelSourceItem = ImagePathItem & { RunTimeTicks?: ExactInteger | null };
export type ChannelCachedSource = NativeSavedMediaSource & { Id: string };
interface ChannelCacheOptions {
  metadataPath?: string | null;
  programDataPath?: string | null;
  fileSystem?: ImageAssetFileSystem;
  mediaAssets?: Pick<MetadataImageAssets, 'read'>;
}
export function channelMediaSourceCachePath(item: ImagePathItem, metadataPath: string | null | undefined) {
  const api = imagePathApi(metadataPath);
  const directory = internalImagePath(item, metadataPath);
  return api.join(directory, 'channelmediasourceinfos.json');
}

/** Actual ChannelManager.NormalizeMediaSources, after the read/parse catch. */
function requiredSource<Source>(source: Source | null): Source {
  if (source == null) throw new TypeError('Object reference not set to an instance of an object.');
  return source;
}
function hasSourceIdentity<Source extends NativeSavedMediaSource>(source: Source | null): source is Source & { Id: string } {
  return typeof source?.Id === 'string';
}
export function normalizeChannelMediaSources<Source extends NativeSavedMediaSource>(item: ChannelSourceItem,
  sources: (Source | null)[]): (Source & { Id: string })[] {
  const itemId = dtoId(item.Id);
  let hasDefault = sources.some(source => ordinalIgnoreCaseEquals(requiredSource(source).Id ?? '', itemId));
  for (const [index, member] of sources.entries()) {
    const source = requiredSource(member);
    source.RunTimeTicks ??= item.RunTimeTicks;
    if (source.Id != null && source.Id !== '') continue;
    if (!hasDefault) { source.Id = itemId; hasDefault = true; continue; }
    const key = source.Path == null || source.Path === '' ? String(index) : source.Path;
    source.Id = md5Guid(itemId + key);
  }
  if (!sources.every(hasSourceIdentity)) throw new TypeError('Expected identified channel media sources.');
  return sources;
}

/** Saved channel metadata uses existing mapped/state-owned asset access. The
 * native synchronous reader ignores cancellation and swallows file/JSON errors;
 * normalization runs outside that catch and may still fail on a null member. */
export async function readChannelStaticMediaSources(item: ChannelSourceItem,
  { metadataPath, programDataPath, fileSystem, mediaAssets }: ChannelCacheOptions = {}): Promise<ChannelCachedSource[]> {
  metadataPath ??= programDataPath && imagePathApi(programDataPath).join(programDataPath, 'metadata');
  if (!metadataPath || !mediaAssets && !fileSystem) throw new TypeError('Channel saved media sources require instance metadata asset access.');
  const filename = channelMediaSourceCachePath(item, metadataPath);
  const assets = mediaAssets ?? new MetadataImageAssets({ fileSystem, metadataPath });
  let sources: (NativeSavedMediaSource | null)[];
  try { sources = readNativeMediaSourceInfoList(await assets.read(filename)) ?? []; }
  catch { sources = []; }
  return normalizeChannelMediaSources(item, sources);
}
