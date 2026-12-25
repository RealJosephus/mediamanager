import path from 'node:path';
import { md5Guid } from '@mediamanager/plugin-sdk/core/identity';
import { idKey, VIDEO_TYPES } from '@mediamanager/plugin-sdk/library/records';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';
import type { PluginFrameFormat, PluginFrameSource as MediaImageSource, PluginFrameStream as MediaImageStream,
  PluginMediaFramesCapability } from '@mediamanager/plugin-sdk/metadata/frames';

interface MediaImageItem {
  Id: string;
  Type?: string | null;
  Path?: string | null;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean | null;
  IsFileProtocol?: boolean | null;
  IsShortcut?: boolean;
  IsCompleteMedia?: boolean | null;
  AlbumArtists?: readonly (string | null)[] | null;
  Album?: string | null;
  DefaultVideoStreamIndex?: number | null;
  RunTimeTicks?: string | number | bigint | null;
}
interface MediaImageProvidersOptions {
  mediaFrames: PluginMediaFramesCapability;
  fileSystem: Pick<StorageFileSystem, 'readFile' | 'writeFile' | 'mkdir'>;
  getCachePath(): string;
}
const errorCode = (error: unknown) => error && typeof error === 'object' && 'code' in error ? error.code : undefined;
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
const imageFormat = (value: string | null | undefined): PluginFrameFormat =>
  value === 'png' || value === 'bmp' || value === 'gif' || value === 'webp' ? value : 'jpeg';
const matches = (names: readonly string[] | undefined, value: unknown) => {
  if (typeof value !== 'string') return false;
  if (!names) throw new TypeError("Cannot read properties of undefined (reading 'some')");
  return names.some(name => value.toLowerCase().includes(name));
};
const missing = (error: unknown) => {
  const code = errorCode(error);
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

export function createMediaImageProviders({ mediaFrames, fileSystem, getCachePath }: MediaImageProvidersOptions) {
  return { id: 'media-images', name: 'Media images', providers: [
    { id: 'audio-image-extractor', name: 'Image Extractor', kind: 'image', imageSource: 'dynamic', itemTypes: ['Audio', 'AudioBook'],
      defaultEnabledFor: () => true, imageTypes: primary, supports: (item: MediaImageItem) => item.Path && item.IsFileProtocol !== false && !item.IsShortcut,
      async getImage(item: MediaImageItem, { signal }: MediaImageContext) {
        const source = await mediaFrames.open(item.Id, signal);
        const images = source && mediaStreams(source, 'filter').filter(embeddedImage);
        if (!source || !images?.length) return null;
        const artist = item.AlbumArtists?.[0], shared = item.Type === 'Audio' && item.Album?.trim() && artist?.trim();
        const hash = shared ? md5Guid(item.Album + '-' + artist) : idKey(item.Id);
        const cachePath = getCachePath();
        const directory = path.join(cachePath, 'extracted-audio-images', hash[0]), filename = path.join(directory, hash + '.jpg');
        let corruptCache = false;
        try {
          const cached = await fileSystem.readFile(filename, { signal });
          if (isCompleteJpeg(cached)) return { bytes: cached, mimeType: 'image/jpeg' };
          corruptCache = true;
        }
        catch (error) { if (!missing(error)) throw error; }
        const image = images.find(value => matches(['front'], value.Comment)) ?? images.find(value => matches(['cover'], value.Comment)) ?? images[0];
        const result = await source.extract({ kind: 'image', ordinal: image.ordinal, audio: true }, signal);
        await fileSystem.mkdir(directory, { recursive: true, signal });
        const writeOptions = corruptCache ? { atomic: true, signal } : { flag: 'wx', atomic: true, signal };
        try { await fileSystem.writeFile(filename, result.bytes, writeOptions); }
        catch (error) {
          const code = errorCode(error);
          if (code === 'ENOTSUP') return result;
          if (code !== 'EEXIST' && code !== 'already-exists') throw error;
          try {
            const existing = await fileSystem.readFile(filename, { signal });
            if (!isCompleteJpeg(existing)) await fileSystem.writeFile(filename, result.bytes, { atomic: true, signal });
          } catch (repairError) {
            if (errorCode(repairError) !== 'ENOTSUP' && !missing(repairError)) throw repairError;
          }
          return result;
        }
        return result;
      },
    },
    { id: 'embedded-video-image-extractor', name: 'Embedded Image Extractor', kind: 'image', imageSource: 'dynamic', itemTypes: [...VIDEO_TYPES],
      defaultEnabledFor: () => false, order: 99, supports: fileVideo, imageTypesFor: (item: MediaImageItem) => item.Type === 'Episode' ? primary : Object.keys(names),
      async getImage(item: MediaImageItem, { type, signal }: MediaImageContext) {
        const source = await mediaFrames.open(item.Id, signal);
        if (!source) return null;
        const labels = type === undefined ? undefined : names[type];
        const attachment = source.MediaAttachments?.find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'FileName')`);
          return matches(labels, value.FileName);
        });
        if (attachment) {
          const kind = attachment.MimeType?.split('/').at(-1) || path.extname(attachment.FileName ?? '').slice(1).toLowerCase();
          return source.extract({ kind: 'attachment', ordinal: attachment.ordinal, format: imageFormat(kind) }, signal);
        }
        const images = mediaStreams(source, 'filter').filter(embeddedImage);
        const stream = images.find(value => matches(labels, value.Comment)) ?? (type === 'Primary' ? images[0] : null);
        return stream ? source.extract({ kind: 'image', ordinal: stream.ordinal, format: imageFormat(stream.Codec) }, signal) : null;
      },
    },
    { id: 'screen-grabber', name: 'Screen Grabber', kind: 'image', imageSource: 'dynamic', itemTypes: [...VIDEO_TYPES],
      defaultEnabledFor: () => true, order: 100, supports: fileVideo, imageTypes: primary,
      async getImage(item: MediaImageItem, { signal }: MediaImageContext) {
        if (item.DefaultVideoStreamIndex == null) return null;
        const source = await mediaFrames.open(item.Id, signal);
        const stream = (source && mediaStreams(source, 'find').find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'Index')`);
          return value.Type === 'Video' && value.Index === item.DefaultVideoStreamIndex;
        })) ?? (source && mediaStreams(source, 'find').find(value => {
          if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'Type')`);
          return value.Type === 'Video';
        }));
        if (!source || !stream) return null;
        const duration = BigInt(item.RunTimeTicks ?? 0), offset = duration > 0n ? duration / 10n : 100000000n;
        return source.extract({ kind: 'video', ordinal: stream.ordinal, offset }, signal);
      },
    },
  ] };
}
