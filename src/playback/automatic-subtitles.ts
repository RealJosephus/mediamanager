import { isTextSubtitleStream, normalizeLanguage } from '../library/media-streams.js';
import { StorageError } from '../storage/errors.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { probeCompleteMedia } from '../storage/probe-lifecycle.js';
import { searchRemoteSubtitles, type SubtitleExtension } from './remote-subtitles.js';
import { downloadSubtitle, subtitleDestinations, type SubtitleDestinationOptions } from './subtitle-storage.js';

export type AutomaticSubtitleOptions = Parameters<typeof searchRemoteSubtitles>[3] & {
  SubtitleDownloadLanguages?: readonly (string | null)[] | null;
  SkipSubtitlesIfAudioTrackMatches?: boolean;
  SkipSubtitlesIfEmbeddedSubtitlesPresent?: boolean;
  RequirePerfectSubtitleMatch?: boolean | null;
};
export interface AutomaticSubtitleStream {
  Type?: string | number | null;
  Language?: string | null;
  Codec?: string | null;
  IsDefault?: boolean | null;
  IsExternal?: boolean | null;
  IsTextSubtitleStream?: boolean;
}
type Video = Parameters<typeof downloadSubtitle>[2] & Parameters<typeof probeCompleteMedia>[0];
type Streams = readonly (AutomaticSubtitleStream | null)[];
export type ProbeSubtitleDownload = (item: Video, options: AutomaticSubtitleOptions, streams: Streams,
  signal: AbortSignal | undefined, checkVersion: () => Promise<void>) => Promise<boolean>;

function readStream(stream: AutomaticSubtitleStream | null, property: 'Language' | 'Type') {
  if (stream == null) throw new TypeError(`Cannot read properties of ${stream} (reading '${property}')`);
  return stream;
}
const matches = (codes: readonly string[], stream: AutomaticSubtitleStream | null) =>
  codes.some(code => ordinalIgnoreCaseEquals(code, readStream(stream, 'Language').Language ?? ''));

// Only the scheduled task queries repository eligibility across all editions.
// The probe and the downloader work on the streams of one specific edition.
export function hasMissingSubtitles(options: AutomaticSubtitleOptions, all: Streams) {
  return options.SubtitleDownloadLanguages?.some(language => {
    const codes = normalizeLanguage(language);
    return !all.some(value => {
      const hasLanguage = matches(codes, value) || codes.includes('und') && !readStream(value, 'Language').Language;
      if (!hasLanguage) return false;
      const stream = readStream(value, 'Type');
      return stream.Type === 'Audio' && options.SkipSubtitlesIfAudioTrackMatches
        || stream.Type === 'Subtitle' && (stream.IsExternal || options.SkipSubtitlesIfEmbeddedSubtitlesPresent);
    });
  }) ?? false;
}

export async function downloadMissingSubtitles(services: SubtitleDestinationOptions, providers: readonly SubtitleExtension[],
  item: Video, options: AutomaticSubtitleOptions, streams: Streams, signal: AbortSignal | undefined, onError: (error: unknown) => unknown,
  checkVersion?: () => Promise<void>) {
  const languages = options.SubtitleDownloadLanguages;
  if (!providers.length || !languages?.length || item.Type !== 'Movie' && item.Type !== 'Episode'
    || item.VideoType && item.VideoType !== 'VideoFile' || !probeCompleteMedia(item)) return false;
  const audio = streams.filter((stream): stream is AutomaticSubtitleStream => readStream(stream, 'Type').Type === 'Audio');
  const defaults = audio.some(stream => stream.IsDefault) ? audio.filter(stream => stream.IsDefault) : audio.slice(0, 1);
  let downloaded = false;
  for (const language of languages) {
    signal?.throwIfAborted();
    const codes = normalizeLanguage(language);
    if (streams.some(value => {
      const stream = readStream(value, 'Type');
      return stream.Type === 'Subtitle' && matches(codes, stream)
        && ((stream.IsTextSubtitleStream ?? isTextSubtitleStream(stream))
          || options.SkipSubtitlesIfEmbeddedSubtitlesPresent && !stream.IsExternal);
    })) continue;
    if (options.SkipSubtitlesIfAudioTrackMatches && defaults.some(stream => matches(codes, stream))) continue;
    try {
      const [result] = await searchRemoteSubtitles(providers, item, {
        language, isAutomated: true, isPerfectMatch: options.RequirePerfectSubtitleMatch ?? undefined,
      }, options, { signal, onError });
      if (result) {
        await downloadSubtitle(subtitleDestinations(services), providers, item, result.Id, signal, async save => {
          await checkVersion?.();
          await save();
        });
        downloaded = true;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof StorageError && error.code === 'version-changed') throw error;
      onError(error);
    }
  }
  return downloaded;
}
