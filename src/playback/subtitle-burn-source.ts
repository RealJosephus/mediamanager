import { StorageError, checkAbort } from '../storage/errors.js';
import { identityPathStyle } from '../storage/uri.js';
import { normalizeSubtitleBytes } from './subtitle-charset.js';
import { isExternalSubtitleFallback, readVobSubCompanion, subtitleInputFormat } from './subtitle-source.js';
import { requireVirtualMediaPath } from '../media-execution/input.js';
import type { SubtitleStream } from './subtitle-contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

const textFormats = new Map([
  ['srt', 'srt'], ['subrip', 'srt'], ['ass', 'ass'], ['ssa', 'ssa'],
  ['vtt', 'vtt'], ['webvtt', 'vtt'], ['smi', 'smi'], ['sami', 'smi'],
]);
const embedded = (stream: SubtitleStream) => !stream.IsExternal || /\.mks$/iu.test(stream.Path ?? '');
const bitmapFormats = new Set(['pgssub', 'hdmv_pgs_subtitle', 'sup', 'dvdsub', 'dvd_subtitle', 'vobsub', 'dvbsub', 'dvb_subtitle', 'xsub']);
const bitmapInputs = new Map([['mks', 'matroska'], ['pgssub', 'sup'], ['idx', 'vobsub'], ['sub', 'vobsub']]);

interface MediaAttachment {
  FileName?: string | null;
  Index: number;
}

interface SubtitleMediaSource {
  MediaAttachments?: readonly (MediaAttachment | null)[] | null;
}

interface BurnExtraction<Source, Stream> {
  supportsSubtitle(source: Source, stream: Stream): unknown;
  subtitle(source: Source, stream: Stream, path: string, options: { signal?: AbortSignal }):
    PromiseLike<{ bytes: Uint8Array; format?: string }>;
  attachment(source: Source, attachment: MediaAttachment, path: string, options: { signal?: AbortSignal }):
    PromiseLike<{ bytes: Uint8Array }>;
}

export class SubtitleBurnSource<Source extends SubtitleMediaSource = SubtitleMediaSource, Stream extends SubtitleStream = SubtitleStream> {
  declare readonly vfs: Pick<VirtualFileSystem, 'openRead'> & Partial<Pick<VirtualFileSystem, 'list'>>;
  declare readonly identityMap: Pick<IdentityAccessMap, 'resolve'>;
  declare readonly extraction?: BurnExtraction<Source, Stream>;

  constructor({ vfs, identityMap, extraction }: {
    vfs: SubtitleBurnSource<Source, Stream>['vfs']; identityMap: SubtitleBurnSource<Source, Stream>['identityMap'];
    extraction?: BurnExtraction<Source, Stream>;
  }) {
    Object.assign(this, { vfs, identityMap, extraction });
  }

  supports(source: Source, stream: Stream) {
    if (!stream.IsTextSubtitleStream) {
      return bitmapFormats.has(stream.Codec?.toLowerCase() ?? '') && (stream.IsExternal
        ? Boolean(stream.Path && bitmapInputs.has(subtitleInputFormat(stream) ?? '')) : !stream.Path);
    }
    if (embedded(stream) || isExternalSubtitleFallback(stream)) return Boolean(this.extraction?.supportsSubtitle(source, stream));
    return Boolean(stream.Path && textFormats.has(subtitleInputFormat(stream) ?? ''));
  }

  bitmapInput(stream: Stream) {
    const extension = subtitleInputFormat(stream);
    const format = bitmapInputs.get(extension ?? ''), filename = stream.Path;
    if (!filename || !format) throw new StorageError('not-supported', 'This bitmap subtitle cannot be burned into the video.');
    const style = identityPathStyle(filename);
    const inputs = format === 'vobsub' ? ['idx', 'sub'].map(part => [part, part === extension ? filename : filename.replace(/\.[^.]+$/u, '.' + part)])
      : [[format === 'matroska' ? 'mks' : 'sup', filename]];
    return { format, files: inputs.map(([extension, identityPath]) => ({
      name: 'subtitle.' + extension,
      open: (signal?: AbortSignal) => {
        const path = this.identityMap.resolve({ identityPath, style });
        const read = (file: string) => this.vfs.openRead(file, { signal });
        return format === 'vobsub' && identityPath !== filename ? readVobSubCompanion(this.vfs, path, signal, read) : read(path);
      },
    })) };
  }

  async load(source: Source, stream: Stream, mediaPath: string | undefined, signal?: AbortSignal) {
    const path = stream.Path ? this.identityMap.resolve({ identityPath: stream.Path, style: identityPathStyle(stream.Path) }) : requireVirtualMediaPath(mediaPath);
    let bytes: Uint8Array, format: string | undefined;
    if (embedded(stream) || isExternalSubtitleFallback(stream)) {
      if (!this.extraction) throw new StorageError('not-supported', 'Subtitle extraction is unavailable.');
      ({ bytes, format } = await this.extraction.subtitle(source, stream, path, { signal }));
    } else {
      format = subtitleInputFormat(stream);
      const handle = await this.vfs.openRead(path, { signal });
      try {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of handle.stream) {
          checkAbort(signal);
          size += chunk.length;
          if (size > 32 * 1024 * 1024) throw new StorageError('invalid-response', 'Subtitle exceeds the supported in-memory size.');
          chunks.push(chunk);
        }
        bytes = Buffer.concat(chunks, size);
      } finally { await handle.close(); }
    }
    const extension = textFormats.get(format?.toLowerCase() ?? '');
    if (!extension) throw new StorageError('not-supported', 'This text subtitle cannot be burned into the video.');
    return { extension, bytes: normalizeSubtitleBytes(bytes) };
  }

  async *fonts(source: Source, mediaPath: string | undefined, signal?: AbortSignal) {
    if (!this.extraction) return;
    for (const attachment of source.MediaAttachments ?? []) {
      if (attachment == null) throw new TypeError(`Cannot read properties of ${attachment} (reading 'FileName')`);
      const extension = /\.(ttf|otf|ttc|otc)$/iu.exec(attachment.FileName ?? '')?.[1]?.toLowerCase();
      if (!extension) continue;
      const { bytes } = await this.extraction.attachment(source, attachment, requireVirtualMediaPath(mediaPath), { signal });
      yield { extension, bytes };
    }
  }
}
