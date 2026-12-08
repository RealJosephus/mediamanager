import path from 'node:path';
import { md5Guid } from '../core/identity.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { idKey, VIDEO_TYPES } from '../library/records.js';
import { mediaInputIndex } from '../media-execution/input.js';
import { extractStillImage } from '../media-execution/still-image.js';
import type { ProbeReadBridge } from '../storage/probe-bridge.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ImagePathItem } from './image-paths.js';

type StillImageOptions = NonNullable<Parameters<typeof extractStillImage>[2]>;
type MediaImageStream = NonNullable<StillImageOptions['stream']> & {
  Index?: number | null;
  Type?: string | number | null;
  Codec?: string | null;
  Comment?: string | null;
  IsExternal?: boolean | null;
  Path?: string | null;
};
interface MediaImageItem extends ImagePathItem {
  IsFileProtocol?: boolean | null;
  IsShortcut?: boolean;
  IsCompleteMedia?: boolean | null;
  AlbumArtists?: readonly (string | null)[] | null;
  Album?: string | null;
  DefaultVideoStreamIndex?: number | null;
  RunTimeTicks?: string | number | bigint | null;
}
interface MediaImageSource {
  Id?: string | null;
  Container?: string | null;
  VideoType?: string | number | null;
  Video3DFormat?: StillImageOptions['stereo'];
  MediaStreams?: readonly (MediaImageStream | null)[] | null;
  MediaAttachments?: readonly ({ Index?: number | null; FileName?: string | null; MimeType?: string | null } | null)[] | null;
}
interface MediaImageProvidersOptions {
  playback: { library: { getMediaSources(itemId: string): readonly MediaImageSource[] | PromiseLike<readonly MediaImageSource[]> };
    accessPath(item: MediaImageItem): string };
  probe: { bridge: Pick<ProbeReadBridge, 'lease'>; mediaEncoder: Parameters<typeof extractStillImage>[0] };
  fileSystem: Pick<StorageFileSystem, 'readFile' | 'writeFile' | 'mkdir'>;
  getConfiguration(): NonNullable<StillImageOptions['configuration']>;
  getCachePath(): string | undefined;
}
interface MediaImageContext { type?: string | number; signal?: AbortSignal }

function mediaStreams(source: MediaImageSource, method: 'find' | 'filter') {
  const { MediaStreams } = source;
  if (MediaStreams == null) throw new TypeError(`Cannot read properties of ${MediaStreams} (reading '${method}')`);
  return MediaStreams;
}

function embeddedImage(stream: MediaImageStream | null): stream is MediaImageStream {
  if (stream == null) throw new TypeError(`Cannot read properties of ${stream} (reading 'Type')`);
  return stream.Type === 'EmbeddedImage';
}

const fileVideo = (item: MediaImageItem) => item.Path && item.IsFileProtocol !== false && !item.IsShortcut && !item.IsPlaceHolder
  && item.VideoType !== 'Dvd' && item.IsCompleteMedia !== false;
const names: Readonly<Record<string, readonly string[] | undefined>> = { Primary: ['poster', 'folder', 'cover', 'default', 'movie', 'show'],
  Backdrop: ['backdrop', 'background', 'art'], Logo: ['logo'] };
const imageFormat = (value: string | null | undefined) => value != null && ['png', 'bmp', 'gif', 'webp'].includes(value) ? value : 'jpeg';
const matches = (names: readonly string[] | undefined, value: unknown) => {
  if (typeof value !== 'string') return false;
  if (!names) throw new TypeError("Cannot read properties of undefined (reading 'some')");
  return names.some(name => value.toLowerCase().includes(name));
};
const missing = (error: unknown) => {
  const code = failureProperty(error, 'code');
  return code === 'ENOENT' || code === 'not-found' || code === 'not-directory';
};
const primary = ['Primary'];
function isCompleteJpeg(bytes: unknown) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
  for (let i = bytes.length - 2; i >= Math.max(2, bytes.length - 64); i--) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return true;
  }
  return false;
}

export function createMediaImageProviders({ playback, probe, fileSystem, getConfiguration, getCachePath }: MediaImageProvidersOptions) {
  const { library } = playback;
  const getSource = async (item: MediaImageItem) => (await library.getMediaSources(item.Id)).find(value => idKey(value.Id) === idKey(item.Id));
  const extract = async (item: MediaImageItem, options: StillImageOptions, signal?: AbortSignal) => {
    const configuration = getConfiguration(), virtualPath = playback.accessPath(item);
    const lease = await probe.bridge.lease(virtualPath, { signal, expiresInMs: 60000 + 2 * Math.max(configuration.ImageExtractionTimeoutMs ?? 0, 20000) });
    const bytes = await withCleanup(() => extractStillImage(probe.mediaEncoder, lease.url, { ...options, configuration, signal }),
      [lease.release], 'Image extraction failed.');
    return { bytes, mimeType: 'image/' + (options.format ?? 'jpeg') };
  };
  return { id: 'builtin-media-images', name: 'Media images', providers: [
    { id: 'audio-image-extractor', name: 'Image Extractor', kind: 'image', imageSource: 'dynamic', itemTypes: ['Audio', 'AudioBook'],
      imageTypes: primary, supports: (item: MediaImageItem) => item.Path && item.IsFileProtocol !== false && !item.IsShortcut,
      async getImage(item: MediaImageItem, { signal }: MediaImageContext) {
        const source = await getSource(item);
        const images = source && mediaStreams(source, 'filter').filter(embeddedImage);
        if (!source || !images?.length) return null;
        const artist = item.AlbumArtists?.[0], shared = item.Type === 'Audio' && item.Album?.trim() && artist?.trim();
        const hash = shared ? md5Guid(item.Album + '-' + artist) : idKey(item.Id);
        const cachePath = getCachePath();
        if (cachePath === undefined) throw Object.assign(new TypeError('The "path" argument must be of type string. Received undefined'),
          { code: 'ERR_INVALID_ARG_TYPE' });
        const directory = path.join(cachePath, 'extracted-audio-images', hash[0]), filename = path.join(directory, hash + '.jpg');
        let corruptCache = false;
        try {
          const cached = await fileSystem.readFile(filename, { signal });
          if (isCompleteJpeg(cached)) return { bytes: cached, mimeType: 'image/jpeg' };
          corruptCache = true;
        }
        catch (error) { if (!missing(error)) throw error; }
        const image = images.find(value => matches(['front'], value.Comment)) ?? images.find(value => matches(['cover'], value.Comment)) ?? images[0];
        const result = await extract(item, { imageIndex: mediaInputIndex(source, image), audio: true }, signal);
        await fileSystem.mkdir(directory, { recursive: true, signal });
        const writeOptions = corruptCache ? { atomic: true, signal } : { flag: 'wx', atomic: true, signal };
        try { await fileSystem.writeFile(filename, result.bytes, writeOptions); }
        catch (error) {
          const code = failureProperty(error, 'code');
          if (code === 'ENOTSUP') return result;
          if (code !== 'EEXIST' && code !== 'already-exists') throw error;
          try {
            const existing = await fileSystem.readFile(filename, { signal });
            if (!isCompleteJpeg(existing)) await fileSystem.writeFile(filename, result.bytes, { atomic: true, signal });
          } catch (repairError) {
            if (failureProperty(repairError, 'code') !== 'ENOTSUP' && !missing(repairError)) throw repairError;
          }
          return result;
        }
        return result;
      },
    },
    { id: 'embedded-video-image-extractor', name: 'Embedded Image Extractor', kind: 'image', imageSource: 'dynamic', itemTypes: [...VIDEO_TYPES],
      order: 99, supports: fileVideo, imageTypesFor: (item: MediaImageItem) => item.Type === 'Episode' ? primary : Object.keys(names),
      async getImage(item: MediaImageItem, { type, signal }: MediaImageContext) {
        const source = await getSource(item);
        if (!source) return null;
        const labels = type === undefined ? undefined : names[type];
        const attachment = source.MediaAttachments?.find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'FileName')`);
          return matches(labels, value.FileName);
        });
        if (attachment) {
          const kind = attachment.MimeType?.split('/').at(-1) || path.extname(attachment.FileName ?? '').slice(1).toLowerCase();
          return extract(item, { imageIndex: attachment.Index, container: source.Container, format: imageFormat(kind) }, signal);
        }
        const images = mediaStreams(source, 'filter').filter(embeddedImage);
        const stream = images.find(value => matches(labels, value.Comment)) ?? (type === 'Primary' ? images[0] : null);
        return stream ? extract(item, { imageIndex: mediaInputIndex(source, stream), stream, container: source.Container, format: imageFormat(stream.Codec) }, signal) : null;
      },
    },
    { id: 'screen-grabber', name: 'Screen Grabber', kind: 'image', imageSource: 'dynamic', itemTypes: [...VIDEO_TYPES],
      order: 100, supports: fileVideo, imageTypes: primary,
      async getImage(item: MediaImageItem, { signal }: MediaImageContext) {
        if (item.DefaultVideoStreamIndex == null) return null;
        const source = await getSource(item);
        const stream = (source && mediaStreams(source, 'find').find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'Index')`);
          return value.Index === item.DefaultVideoStreamIndex;
        })) ?? (source && mediaStreams(source, 'find').find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'Type')`);
          return value.Type === 'Video';
        }));
        if (!source || !stream) return null;
        const duration = BigInt(item.RunTimeTicks ?? 0), offset = duration > 0n ? duration / 10n : 100000000n;
        return extract(item, { stream, offset, container: source.Container, stereo: source.Video3DFormat }, signal);
      },
    },
  ] };
}
