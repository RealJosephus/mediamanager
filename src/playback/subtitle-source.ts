import path from 'node:path';
import { failureProperty } from '../core/operation-failure.js';
import { baseName, joinPath, parentPath } from '../storage/paths.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { SubtitleStream } from './subtitle-contracts.js';

const textCodecs = new Set(['srt', 'subrip', 'vtt', 'webvtt', 'ass', 'ssa', 'sami']);
const readerFormats = new Set(['srt', 'vtt', 'ass', 'ssa', 'smi']);
const copyMuxers = new Map([
  ['ass', 'ass'], ['ssa', 'ass'], ['srt', 'srt'], ['subrip', 'srt'], ['pgssub', 'sup'],
]);

export const isVobSubFormat = (format?: string | null) => /dvdsub|vobsub/i.test(format ?? '');
export const isPgsFormat = (format?: string | null) => /pgs|^sup$/i.test(format ?? '');

export function isVobSubIndex(stream: SubtitleStream) {
  return stream.IsExternal === true && isVobSubFormat(stream.Codec) && /\.idx$/iu.test(stream.Path ?? '')
    && !/^https?:\/\//iu.test(stream.Path ?? '');
}

export function matchesVobSubCompanion(candidate: string, requested: string): boolean {
  return candidate.slice(0, -3) === requested.slice(0, -3)
    && candidate.slice(-3).toLowerCase() === requested.slice(-3).toLowerCase();
}

export async function readVobSubCompanion<Result>(vfs: Partial<Pick<VirtualFileSystem, 'list'>>, file: string,
  signal: AbortSignal | undefined, read: (path: string) => Promise<Result>) {
  try { return await read(file); }
  catch (error) {
    if (failureProperty(error, 'code') !== 'not-found' || !vfs.list) throw error;
    const directory = parentPath(file), name = baseName(file);
    const listing = await vfs.list(directory, { signal, regularEntriesOnly: true }).catch(listError => {
      const code = failureProperty(listError, 'code');
      if (code === 'not-supported' || code === 'permission-denied' || code === 'authentication-required') throw error;
      throw listError;
    });
    const matches = listing.entries.filter(entry => entry.kind === 'file' && matchesVobSubCompanion(entry.name, name));
    if (matches.length !== 1 || matches[0].name === name) throw error;
    return read(joinPath(directory, matches[0].name));
  }
}

export function subtitleExtractionFormat(stream: SubtitleStream): [format: string, muxer: string, codec?: string] | undefined {
  const codec = stream.Codec?.toLowerCase();
  const muxer = codec === undefined ? undefined : copyMuxers.get(codec);
  if (muxer && stream.Codec != null) return [muxer === 'srt' ? 'srt' : stream.Codec, muxer];
  if (isVobSubFormat(codec)) return ['mks', 'matroska'];
  if (stream.IsTextSubtitleStream === true && (!stream.IsExternal || /\.mks$/iu.test(stream.Path ?? ''))) {
    return ['srt', 'srt', 'srt'];
  }
}

const codecAliases: Readonly<Record<string, string | undefined>> = { subrip: 'srt', webvtt: 'vtt', hdmv_pgs_subtitle: 'pgssub', sup: 'pgssub' };

export function subtitleInputFormat(stream: SubtitleStream) {
  const format = path.win32.extname(stream.Path ?? '').slice(1).toLowerCase() || stream.Codec?.toLowerCase();
  return codecAliases[format ?? ''] ?? format;
}

export function subtitleExtensionHint(stream: SubtitleStream) {
  let filename = stream.Path ?? '';
  if (/^https?:\/\//iu.test(filename)) filename = new URL(filename).pathname;
  const extension = path.win32.extname(filename).toLowerCase();
  return ['.smi', '.sami', '.srt', '.subrip', '.ass', '.ssa', '.vtt', '.webvtt'].includes(extension) ? extension : undefined;
}

// FFmpeg reports the SAMI codec for both extensions. The document reader
// uses "smi" and can preserve all the language classes in a single resource.
export function isSamiSidecar(stream: SubtitleStream) {
  if (!stream.IsExternal || !/^sa?mi$/iu.test(stream.Codec ?? '') || !stream.Path) return false;
  const extension = subtitleExtensionHint(stream);
  return extension === '.smi' || extension === '.sami';
}

export function isExternalSubtitleFallback(stream?: SubtitleStream | null) {
  const codec = stream?.Codec?.toLowerCase();
  if (stream?.Type !== 'Subtitle' || stream.IsExternal !== true || !codec || !textCodecs.has(codec)) return false;
  const filename = stream.Path ?? '';
  if (/^https?:\/\//iu.test(filename)) {
    // Native applies Path.GetExtension to the original identity string. A query
    // suffix can therefore make even an SRT require the text-to-SRT fallback.
    return !readerFormats.has(subtitleInputFormat(stream) ?? '');
  }
  return codec === 'sami' && /\.sami$/iu.test(filename)
    && (path.win32.isAbsolute(filename) || path.posix.isAbsolute(filename));
}
