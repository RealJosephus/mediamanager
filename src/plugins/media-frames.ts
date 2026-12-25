import { withCleanup } from '../core/operation-failure.js';
import { idKey } from '../library/records.js';
import { mediaInputIndex } from '../media-execution/input.js';
import { extractStillImage } from '../media-execution/still-image.js';
import type { ProbeReadBridge } from '../storage/probe-bridge.js';

export type PluginFrameFormat = 'jpeg' | 'png' | 'bmp' | 'gif' | 'webp';
export type PluginFrameRequest =
  | { kind: 'video'; ordinal: number; offset: bigint; format?: PluginFrameFormat }
  | { kind: 'image'; ordinal: number; audio?: boolean; format?: PluginFrameFormat }
  | { kind: 'attachment'; ordinal: number; format?: PluginFrameFormat };

export interface PluginFrameStream {
  readonly ordinal: number;
  readonly Index?: number | null;
  readonly Type?: string | number | null;
  readonly Codec?: string | null;
  readonly Comment?: string | null;
}
export interface PluginFrameAttachment {
  readonly ordinal: number;
  readonly FileName?: string | null;
  readonly MimeType?: string | null;
}
export interface PluginFrameSource {
  readonly MediaStreams?: readonly (PluginFrameStream | null)[] | null;
  readonly MediaAttachments?: readonly (PluginFrameAttachment | null)[] | null;
  extract(request: PluginFrameRequest, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: string }>;
}
export interface PluginMediaFramesCapability {
  open(itemId: string, signal?: AbortSignal): Promise<PluginFrameSource | undefined>;
}

type StillImageOptions = NonNullable<Parameters<typeof extractStillImage>[2]>;
type MediaImageStream = NonNullable<StillImageOptions['stream']> & {
  Index?: number | null;
  Type?: string | number | null;
  Codec?: string | null;
  Comment?: string | null;
  IsExternal?: boolean | null;
  Path?: string | null;
};
interface MediaImageSource {
  Id?: string | null;
  Protocol?: string | number | null;
  Path?: string | null;
  Container?: string | null;
  VideoType?: string | number | null;
  Video3DFormat?: StillImageOptions['stereo'];
  MediaStreams?: readonly (MediaImageStream | null)[] | null;
  MediaAttachments?: readonly ({ Index?: number | null; FileName?: string | null; MimeType?: string | null } | null)[] | null;
}
interface FrameServices {
  playback: { library: { getMediaSources(itemId: string): readonly MediaImageSource[] | PromiseLike<readonly MediaImageSource[]> };
    accessPath(item: { Id: string; Path: string }): string };
  probe: { bridge: Pick<ProbeReadBridge, 'lease'>; mediaEncoder: Parameters<typeof extractStillImage>[0] };
  getConfiguration(): NonNullable<StillImageOptions['configuration']>;
}

const formats = new Set(['jpeg', 'png', 'bmp', 'gif', 'webp']);

function selection(source: MediaImageSource, request: PluginFrameRequest): StillImageOptions {
  const { kind, ordinal, format = 'jpeg' } = request;
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || !formats.has(format)) throw new TypeError('Invalid frame selection.');
  const container = source.Container;
  if (kind === 'attachment') {
    const index = source.MediaAttachments?.[ordinal]?.Index;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new RangeError('Unknown media attachment.');
    return { imageIndex: index, container, format };
  }
  const stream = source.MediaStreams?.[ordinal];
  if (!stream || stream.IsExternal || stream.Path != null) throw new RangeError('Unknown embedded stream.');
  if (kind === 'image' && stream.Type === 'EmbeddedImage') {
    const imageIndex = mediaInputIndex(source, stream);
    if (!Number.isSafeInteger(imageIndex) || imageIndex < 0) throw new RangeError('Invalid image index.');
    return request.audio === true ? { imageIndex, audio: true, format } : { imageIndex, stream, container, format };
  }
  if (kind === 'video' && stream.Type === 'Video' && typeof request.offset === 'bigint' && request.offset >= 0n && request.offset <= 9223372036854775807n) {
    const imageIndex = mediaInputIndex(source, stream);
    if (!Number.isSafeInteger(imageIndex) || imageIndex < 0) throw new RangeError('Invalid video index.');
    return { imageIndex, stream, offset: request.offset, container, stereo: source.Video3DFormat, format };
  }
  throw new TypeError('Invalid media frame request.');
}

// Resolve only the requested library item's own version. Neither the physical
// path nor the short-lived loopback URL is part of the provider contract.
export function mediaFrames({ playback, probe, getConfiguration }: FrameServices): PluginMediaFramesCapability {
  const capability: PluginMediaFramesCapability = {
    async open(itemId, signal) {
      signal?.throwIfAborted();
      const source = (await playback.library.getMediaSources(itemId)).find(value => idKey(value.Id) === idKey(itemId));
      signal?.throwIfAborted();
      if (!source?.Path || source.Protocol !== 'File') return;
      const item = { Id: itemId, Path: source.Path };
      const input: PluginFrameSource = {
        MediaStreams: Object.freeze(source.MediaStreams?.map((row, ordinal) => row && Object.freeze({
          ordinal, Index: row.Index, Type: row.Type, Codec: row.Codec, Comment: row.Comment,
        }))),
        MediaAttachments: Object.freeze(source.MediaAttachments?.map((row, ordinal) => row && Object.freeze({
          ordinal, FileName: row.FileName, MimeType: row.MimeType,
        }))),
        async extract(request, cancel) {
          const lifetime = signal && cancel ? AbortSignal.any([signal, cancel]) : signal ?? cancel;
          lifetime?.throwIfAborted();
          const options = selection(source, request);
          const configuration = getConfiguration(), virtualPath = playback.accessPath(item);
          const lease = await probe.bridge.lease(virtualPath, { signal: lifetime,
            expiresInMs: 60000 + 2 * Math.max(configuration.ImageExtractionTimeoutMs ?? 0, 20000) });
          const bytes = await withCleanup(() => {
            lifetime?.throwIfAborted();
            return extractStillImage(probe.mediaEncoder, lease.url, { ...options, configuration, signal: lifetime });
          }, [lease.release], 'Image extraction failed.');
          lifetime?.throwIfAborted();
          return { bytes, mimeType: 'image/' + options.format };
        },
      };
      return Object.freeze(input);
    },
  };
  return Object.freeze(capability);
}
