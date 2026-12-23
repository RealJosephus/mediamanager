import { dateTicks } from '@mediamanager/plugin-sdk/library/records';
import { fields, optionalResponseText, requiredFields, responseArray, responseIterable, responseText } from './response.js';
import type { ResponseFields } from './response.js';
import type { ListingsDate } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';
import { removeSchedulesDirectArtworkToken } from './countries.js';
import type { SchedulesDirectImagePolicy } from './provider.js';

interface ScheduleProgramClient {
  post(route: string, body: unknown): Promise<unknown>;
  cacheName(kind: string, id: string, key: string): string;
  readCache(filename: string): Promise<unknown>;
  writeCache(filename: string, value: unknown): Promise<void>;
  pruneScheduleCache(station: string, dates: readonly string[]): Promise<void>;
  applyCode(code: unknown): Promise<void>;
  now(): number;
  retryTimes: Map<string, number>;
  api: string;
  signal?: AbortSignal;
  listingId?: string | null;
  imagePolicy?: SchedulesDirectImagePolicy;
}

type ProgramArtwork = { ImageUrl?: string | null; ThumbImageUrl?: string | null };

// SchedulesDirect.GetScheduleRequestDates covers both local and UTC calendar dates.
const day = 86400000;
const unavailableDateCodes: ReadonlySet<unknown> = new Set([7020, 7030, 2200, 2201]);

function datesFor(start: ListingsDate, end: ListingsDate): string[] {
  function bounds(input: ListingsDate) {
    const date = new Date(input);
    return [date.toISOString().slice(0, 10), new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)].sort();
  }
  const dates = [], first = Date.parse(bounds(start)[0]), last = Date.parse(bounds(end)[1]);
  for (let date = first; date <= last; date += day) dates.push(new Date(date).toISOString().slice(0, 10));
  return dates;
}
function program(station: string, airing: ResponseFields, detail: ResponseFields, images: ProgramArtwork) {
  const start = airing.airDateTime, id = airing.programID;
  const entityType = optionalResponseText(detail.entityType)?.toLowerCase();
  const series = entityType === 'episode' || /^SH.{12}/iu.test(String(id));
  const Id = String(id) + 'T' + dateTicks(start == null ? start : String(start)) + 'C' + station;
  const audio = responseArray(airing.audioProperties ?? []).map(value => responseText(value).toLowerCase());
  const video = responseArray(airing.videoProperties ?? []).map(value => responseText(value).toLowerCase());
  const genres = responseArray(detail.genres ?? []).map(responseText).filter(value => value.trim());
  const rating = optionalResponseText(fields(fields(detail.contentRating)[0]).code)?.replaceAll('TV', 'TV-').replaceAll('--', '-');
  const meta = detail.metadata == null ? undefined : responseArray(detail.metadata).find(value => {
    const entry = requiredFields(value, 'Gracenote');
    return entry.Gracenote || entry.gracenote;
  });
  const metadata = fields(meta);
  const episode = fields(metadata.Gracenote ?? metadata.gracenote);
  const seriesId = series ? responseText(id).slice(0, 10) : null;
  const year = Number(fields(detail.movie).year) || Number(optionalResponseText(detail.originalAirDate)?.slice(0, 4)) || null;
  const descriptions = fields(detail.descriptions);
  return {
    Id, ChannelId: station, ShowId: /^SH.*0000$/iu.test(String(id)) ? Id : id, Name: fields(fields(detail.titles)[0]).title120 ?? 'Unknown',
    StartDate: start, EndDate: new Date(Date.parse(String(start)) + Number(airing.duration) * 1000).toISOString(),
    EpisodeTitle: detail.episodeTitle150, SeriesId: seriesId, ProviderIds: {}, SeriesProviderIds: series ? { Zap2It: seriesId } : {},
    OriginalAirDate: detail.originalAirDate, ProductionYear: year, SeasonNumber: series ? episode.season : null,
    EpisodeNumber: series && Number(episode.episode) > 0 ? episode.episode : null,
    Overview: fields(fields(descriptions.description1000)[0]).description ?? fields(fields(descriptions.description100)[0]).description,
    Genres: genres, OfficialRating: /^(?:N\/A|Approved|Not Rated|Passed)$/iu.test(rating ?? '') ? null : rating,
    IsRepeat: airing.new == null, IsSeries: series, IsMovie: entityType === 'movie',
    IsSports: entityType === 'sports', IsLive: optionalResponseText(airing.liveTapeDelay)?.toLowerCase() === 'live',
    IsKids: optionalResponseText(detail.audience)?.toLowerCase() === 'children' || genres.some(value => value.toLowerCase() === 'children'),
    IsNews: genres.some(value => value.toLowerCase() === 'news'), IsHD: video.includes('hdtv'), Is3D: video.includes('3d'),
    Audio: audio.includes('atmos') ? 'Atmos' : audio.some(value => value === 'dd' || value === 'dd 5.1') ? 'DolbyDigital'
      : !audio.length || audio.includes('stereo') ? 'Stereo' : 'Mono',
    IsPremiere: Boolean(airing.premiere || /premiere/iu.test(String(airing.isPremiereOrFinale))), Etag: airing.md5, ...images,
  };
}
async function artwork(entries: unknown, { api, imagePolicy, listingId }: ScheduleProgramClient): Promise<ProgramArtwork> {
  type Image = ResponseFields & { uri: string; url: string };
  const images: Image[] = [];
  const list: readonly unknown[] = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const image = fields(entry);
    const uri = image.uri;
    if (typeof uri !== 'string' || !uri.trim()) continue;
    const absolute = /^https?:\/\//iu.test(uri);
    let url = removeSchedulesDirectArtworkToken(absolute ? uri : api + '/image/' + uri);
    if (url.startsWith(api + '/image/') && /^[a-f0-9]{32}$/iu.test(listingId ?? '')) {
      const location = new URL(url);
      location.hash = 'listing=' + listingId;
      url = location.href;
    }
    if (!imagePolicy?.canDownloadImage || await imagePolicy.canDownloadImage(url)) images.push({ ...image, uri, url });
  }
  const withText = images.filter(value => optionalResponseText(value.text)?.toLowerCase() === 'yes');
  function best(list: readonly Image[], aspect: number) {
    const distance = (value: Image) => Math.abs(aspect - (Number(value.width) / Number(value.height) || 0));
    const match = list.filter(value => value.uri?.trim()).sort((a, b) => distance(a) - distance(b) || Number(b.height) - Number(a.height))[0];
    return match?.url ?? null;
  }
  const ImageUrl = best(withText, 2 / 3) ?? best(images, 2 / 3), thumb = best(withText, 16 / 9);
  return { ImageUrl, ThumbImageUrl: thumb === ImageUrl ? null : thumb };
}

export async function getSchedulePrograms(station: string, start: ListingsDate, end: ListingsDate, client: ScheduleProgramClient) {
  const { post, cacheName, readCache, writeCache, signal, applyCode, now, retryTimes } = client;
  const dates = datesFor(start, end);
  const request = (date: string[]) => [{ stationID: station, date }];
  let hashes: ResponseFields = {};
  try { hashes = fields(fields(await post('/schedules/md5', request(dates)))[station]); }
  catch { signal?.throwIfAborted(); }
  const cachedDays = new Map<string, ResponseFields>(), freshDays = new Map<string, ResponseFields>(), previous = new Map<string, ResponseFields>();
  const missing: string[] = [];
  const filename = (date: string) => cacheName('schedules', station, date);
  for (const [key, until] of retryTimes) if (!Number.isFinite(until) || until <= now()) retryTimes.delete(key);
  for (const date of dates) {
    const hash = fields(hashes[date]);
    if (unavailableDateCodes.has(hash.code)) continue;
    if (hash.code) await applyCode(hash.code);
    const cached = fields(await readCache(filename(date)));
    if (cached.Schedule) previous.set(date, cached);
    if (hash.md5 && hash.md5 === cached.Md5) cachedDays.set(date, cached);
    else if (!retryTimes.has(station + '|' + date)) missing.push(date);
  }
  if (missing.length) {
    const payload = await post('/schedules', request(missing));
    const entries: readonly unknown[] = Array.isArray(payload) ? payload : [payload];
    const rows = entries.map(fields);
    for (const row of rows) if (row.code) {
      await applyCode(row.code);
      if (row.code === 7100 && row.retryTime) {
        const until = Date.parse(String(row.retryTime));
        if (Number.isFinite(until)) for (const date of missing) retryTimes.set(station + '|' + date, until);
      }
    }
    const fresh = rows.flatMap(row => {
      const metadata = fields(row.metadata);
      const date = metadata.startDate;
      return row.code == null && typeof date === 'string' && missing.includes(date) ? [{ row, date, md5: metadata.md5 }] : [];
    });
    const programIds = (row: ResponseFields) => responseArray(row.programs).map(value => requiredFields(value, 'programID').programID);
    const ids = [...new Set(fresh.flatMap(({ row }) => programIds(row)).filter(Boolean))];
    const details = new Map<unknown, ResponseFields>();
    for (let index = 0; index < ids.length; index += 5000) {
      const response = await post('/programs', ids.slice(index, index + 5000));
      for (const value of responseIterable(response ?? [])) {
        const detail = requiredFields(value, 'code');
        if (detail.code) await applyCode(detail.code);
        else if (detail.programID && !details.has(detail.programID)) details.set(detail.programID, detail);
      }
    }
    for (const { row, date, md5 } of fresh) {
      const dayIds = [...new Set(programIds(row).filter(Boolean))];
      const programs = dayIds.map(id => {
        const detail = details.get(id);
        if (detail) return detail;
        const fallback = previous.get(date)?.Programs;
        return fallback == null ? undefined : responseArray(fallback).find(value => requiredFields(value, 'programID').programID === id);
      });
      if (!programs.every(Boolean)) continue;
      const result = { Md5: md5, Schedule: row, Programs: programs };
      if (result.Md5 && dayIds.every(id => details.has(id))) await writeCache(filename(date), result);
      freshDays.set(date, result);
    }
  }
  for (const date of dates) {
    if (cachedDays.has(date) || freshDays.has(date) || unavailableDateCodes.has(fields(hashes[date]).code)) continue;
    const fallback = previous.get(date);
    if (!fallback) throw new Error('Could not get the schedule for station ' + station + ' on ' + date);
    cachedDays.set(date, fallback);
  }
  signal?.throwIfAborted();
  await client.pruneScheduleCache(station, dates);
  const days = [...cachedDays.values(), ...freshDays.values()];
  const details = new Map<unknown, ResponseFields>();
  for (const day of days) {
    for (const value of responseIterable(day.Programs)) {
      const detail = requiredFields(value, 'programID');
      if (detail.programID && !details.has(detail.programID)) details.set(detail.programID, detail);
    }
  }
  const airings = days.flatMap(row => {
    const programs = requiredFields(row.Schedule, 'programs').programs;
    const entries: readonly unknown[] = Array.isArray(programs) ? programs : [programs];
    return entries;
  }).flatMap(value => {
    const airing = requiredFields(value, 'airDateTime');
    const detail = airing.airDateTime ? details.get(airing.programID) : undefined;
    return detail ? [{ airing, detail }] : [];
  });
  const near = (row: ResponseFields) => Date.parse(String(row.airDateTime)) + Number(row.duration) * 1000 < now() + 2 * day;
  const ids = [...new Set(airings.filter(({ airing, detail }) => near(airing) && detail.hasImageArtwork).map(({ airing }) => airing.programID))];
  const images: ResponseFields[] = [];
  for (let index = 0; index < ids.length; index += 500) {
    if (await client.imagePolicy?.isImageDailyLimitActive()) break;
    try {
      const response = await post('/metadata/programs/', ids.slice(index, index + 500));
      for (const value of responseIterable(response ?? [])) {
        if (!value || typeof value !== 'object') continue;
        const entry = fields(value);
        if (entry.code) await applyCode(entry.code);
        else if (entry.programID) images.push(entry);
      }
    } catch { signal?.throwIfAborted(); }
  }
  const byProgram = new Map<unknown, ProgramArtwork>();
  for (const entry of images) {
    try { byProgram.set(entry.programID, await artwork(entry.data, client)); }
    catch { signal?.throwIfAborted(); }
  }
  return airings.map(({ airing, detail }) => program(station, airing, detail,
    near(airing) ? byProgram.get(images.find(entry => responseText(airing.programID).startsWith(String(entry.programID)))?.programID) ?? {} : {}));
}
