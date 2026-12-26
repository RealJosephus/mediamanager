import { EOL } from 'node:os';
import { escapeXml } from '@mediamanager/plugin-sdk/core/xml';
import { formatInvariantDate } from '@mediamanager/plugin-sdk/core/invariant-date-format';
import { ordinalIgnoreCaseEquals } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import type { PluginRecordingMetadata, PluginRecordingNfoProvider } from '@mediamanager/plugin-sdk/plugin-context';
import { nfoReleaseDateFormat, type ReadNfoConfiguration } from './configuration.js';

type XmlField = readonly [name: string, value: unknown];
type TextArray = PluginRecordingMetadata['program']['Genres'];
type ProviderIds = PluginRecordingMetadata['program']['ProviderIds'];
type RecordingTimer = PluginRecordingMetadata['timer'];
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const providerId = (program: ProviderIds, name: string) => {
  const entries = Object.entries(program ?? {});
  return entries.find(([key]) => ordinalIgnoreCaseEquals(key, name))?.[1];
};
const hasTag = (timer: RecordingTimer, name: string) => timer.Tags?.some(tag => ordinalIgnoreCaseEquals(tag, name));
const fields = (name: string, values: TextArray) => (values ?? []).map((value): XmlField => [name, value]);

function nfoDocument(element: string, values: readonly XmlField[]) {
  const declaration = '\ufeff<?xml version="1.0" encoding="utf-8" standalone="yes"?>';
  const body = values.filter(([, value]) => value != null).map(([name, value]) => value === '' ? `  <${name} />`
    : `  <${name}>${escapeXml(value).replaceAll(/\r\n|\r|\n/gu, EOL)}</${name}>`);
  return [declaration, `<${element}>`, ...body, `</${element}>`].join(EOL);
}

export function recordingNfoProvider(getConfiguration: ReadNfoConfiguration): PluginRecordingNfoProvider {
  return {
    priority: 100,
    render({ series, timer, program, createdAt }, { signal }) {
      signal.throwIfAborted();
      const format = getConfiguration().ReleaseDateFormat;
      const releaseDateFormat = format == null ? 'yyyy-MM-dd' : nfoReleaseDateFormat(format);
      const sports = hasTag(timer, 'Sports'), kids = hasTag(timer, 'Kids'), news = hasTag(timer, 'News');
      const genres = [...(program.Genres ?? [])];
      for (const genre of [sports && 'Sports', kids && 'Kids', kids && 'Children', news && 'News'].filter(value => typeof value === 'string')) {
        if (!genres.some(value => ordinalIgnoreCaseEquals(value, genre))) genres.push(genre);
      }
      const show = series ? nfoDocument('tvshow', [
        ['id', providerId(timer.SeriesProviderIds, 'Tvdb')], ['imdb_id', providerId(timer.SeriesProviderIds, 'Imdb')],
        ['tmdbid', providerId(timer.SeriesProviderIds, 'Tmdb')], ['zap2itid', providerId(timer.SeriesProviderIds, 'Zap2It')],
        ['title', text(timer.Name)], ['mpaa', text(timer.OfficialRating)], ...fields('genre', timer.Genres),
      ]) : undefined;
      const now = new Date(createdAt);
      const premiereDate = program.PremiereDate ?? (series && !timer.IsRepeat ? now : undefined);
      const airDate = premiereDate && formatInvariantDate(premiereDate, releaseDateFormat, { localTime: true });
      const overview = (program.Overview ?? '').replace(/<[^>]*>/gu, '').replaceAll('&quot;', "'");
      const imdb = providerId(program.ProviderIds, 'Imdb'), tvdb = providerId(program.ProviderIds, 'Tvdb'), tmdb = providerId(program.ProviderIds, 'Tmdb');
      const lock = !series && (!timer.IsMovie || sports || news) && !imdb && !tvdb && !tmdb;
      const content: XmlField[] = series ? [
        ['title', text(timer.EpisodeTitle)], ['aired', airDate], ['episode', program.IndexNumber], ['season', program.ParentIndexNumber],
      ] : [['title', text(program.Name)], ['originaltitle', text(program.OriginalTitle)], ['premiered', airDate], ['releasedate', airDate]];
      const recording = nfoDocument(series ? 'episodedetails' : 'movie', [
        ...content, ['dateadded', now.toISOString().slice(0, 19).replace('T', ' ')], ['year', program.ProductionYear],
        ['mpaa', text(program.OfficialRating)], ['plot', overview], ['rating', program.CommunityRating], ...fields('genre', genres),
        ['collectionnumber', providerId(program.ProviderIds, 'TmdbCollection')], ['id', series ? undefined : imdb], ['imdbid', imdb],
        ['tvdbid', tvdb], ['tmdbid', tmdb], ['lockdata', lock ? 'true' : undefined], ['criticrating', program.CriticRating],
        ['tagline', text(program.Tagline)], ...fields('studio', program.Studios),
      ]);
      return { recording, ...show && { series: show } };
    },
  };
}
