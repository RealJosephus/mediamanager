import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { dateTicks, idKey, libraryError, sameId } from '@mediamanager/plugin-sdk/library/records';
import { createPresentationUniqueKey } from '@mediamanager/plugin-sdk/library/presentation-key';
import { fillMissingEpisodeNumbersFromPath } from '@mediamanager/plugin-sdk/metadata/episode-naming';
import { ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { imageLanguages, PROVIDER_NAME } from './utils.js';
import { calendarDateToUtc } from '@mediamanager/plugin-sdk/metadata/calendar-date';
import { createNativeItemCohort } from '@mediamanager/plugin-sdk/library/native-item-cohort';
import { requiredTmdbFields, tmdbFields, tmdbIterable } from './remote.js';
import { enabledMissingEpisodeLibraryKeys } from './configuration.js';
import type { TmdbFields } from './remote.js';
import type { TmdbClient } from './client.js';
import type { TmdbConfiguration } from './configuration.js';
import type { TmdbActiveLifecycle, TmdbMissingLifecycle, TmdbNativeItem, TmdbPruningLifecycle, TmdbSeriesState, TmdbTime } from './missing-item-types.js';

type MissingEpisodeConfiguration = Partial<TmdbConfiguration> | null | undefined;
type MissingEpisodeClient = Pick<TmdbClient, 'series' | 'season' | 'imageUrl'> & { configuration?: MissingEpisodeConfiguration };
type StillSaver = (lifecycle: TmdbActiveLifecycle, episode: TmdbNativeItem, remote: TmdbFields,
  signal?: AbortSignal) => Promise<boolean>;

export interface EpisodeFetchOptions {
  collectionFolderIds?: readonly unknown[] | null;
  signal?: AbortSignal;
  lifecycle?: TmdbMissingLifecycle | null;
}

interface EpisodeReconciliation {
  state: TmdbSeriesState;
  lifecycle: TmdbActiveLifecycle;
  item: TmdbNativeItem;
  seriesId: number;
  remoteSeasons: unknown;
  client: MissingEpisodeClient;
  configuration: MissingEpisodeConfiguration;
  language: TmdbNativeItem['MetadataLanguage'];
  imageLanguage: string | null | undefined;
  country: TmdbNativeItem['MetadataCountryCode'];
  signal?: AbortSignal;
  importUnaired(): boolean;
  importMissing(): boolean;
  ensureStill: StillSaver;
}

interface SeasonSelection {
  ordinal: bigint;
  indexNumber: number;
  forcedSortName: string | null;
  isVirtualItem: boolean;
  createdOrdinal: bigint | null;
}

const tmdbKey = ordinalIgnoreCaseKey('Tmdb');
const int32Maximum = 2147483647n;
const int64Minimum = -9223372036854775808n;
const int64Maximum = 9223372036854775807n;
const integerText = /^[\u0009-\u000d\u0020]*[+-]?\d+[\u0009-\u000d\u0020]*$/u;
const trimIntegerWhitespace = (value: string) => value.replace(/^[\u0009-\u000d\u0020]+|[\u0009-\u000d\u0020]+$/gu, '');
const decimalDigit = /^\p{Nd}$/u;

const episodeType = (value: TmdbNativeItem | null | undefined) => String(value?.Type ?? '').split('.').at(-1) === 'Episode';
const tmdbId = (item: TmdbNativeItem | null | undefined) => Object.entries(item?.ProviderIds ?? {})
  .find(([key, value]) => ordinalIgnoreCaseKey(key) === tmdbKey && value != null && String(value).length > 0)?.[1];
const ownsVirtualEpisode = (item: TmdbNativeItem): boolean => episodeType(item) && item.IsVirtualItem === true && tmdbId(item) != null;

/** NumberStyles.Integer + Int32.TryParse for persisted provider-id strings. */
export function parseTmdbSeriesId(value: unknown) {
  if (value == null) return null;
  const text = String(value);
  if (!integerText.test(text)) return null;
  let parsed;
  try { parsed = BigInt(trimIntegerWhitespace(text)); } catch { return null; }
  return parsed >= 1n && parsed <= int32Maximum ? Number(parsed) : null;
}

function remoteDateParts(value: unknown) {
  const text = value instanceof Date
    ? `${value.getFullYear().toString().padStart(4, '0')}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
    : String(value ?? '');
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1) return null;
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(0, 0, 0, 0);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  return { year, premiereDate: calendarDateToUtc(year, month, day) };
}

/** TMDb's date-only value is first made Local, then converted to UTC. */
export function tmdbEpisodePremiereDate(value: unknown) {
  return remoteDateParts(value)?.premiereDate ?? null;
}

const utcDate = (value: TmdbTime | null | undefined) => {
  if (value == null) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
};

export function shouldImportTmdbEpisode(premiereDate: TmdbTime | null, today: TmdbTime, {
  importUnaired = false, importMissing = false, isSpecial = false, importSpecials = false
} = {}) {
  const premiere = utcDate(premiereDate), current = utcDate(today);
  if (premiere == null || current == null || isSpecial && !importSpecials) return false;
  return premiere >= current ? importUnaired : importMissing;
}

export function shouldPruneTmdbEpisode(episode: TmdbNativeItem, today: TmdbTime, {
  pruneAgedOut = false, gracePeriodDays = 0, importSpecials = false
} = {}) {
  if (!ownsVirtualEpisode(episode)) return false;
  if (episode.ParentIndexNumber === 0 && !importSpecials) return true;
  const premiere = utcDate(episode.PremiereDate), current = utcDate(today);
  if (!pruneAgedOut || premiere == null || current == null) return false;
  return premiere < current - Math.max(0, Number(gracePeriodDays) || 0) * 86400000;
}

export function buildTmdbSeasonSortNameTemplate(seasons: readonly Pick<TmdbNativeItem, 'IsVirtualItem' | 'IndexNumber' | 'ForcedSortName'>[]) {
  const reference = seasons.find(season => !season.IsVirtualItem && season.IndexNumber != null
    && season.ForcedSortName != null && season.ForcedSortName !== '');
  if (!reference) return null;
  const forced = reference.ForcedSortName;
  if (forced == null) return null;
  let start = -1, end = -1;
  // C# walks UTF-16 chars with char.IsDigit. Testing one code unit at a time
  // retains that behavior (including not combining supplementary pairs).
  for (let index = forced.length - 1; index >= 0; index--) {
    if (decimalDigit.test(forced[index])) {
      if (end < 0) end = index;
      start = index;
    } else if (end >= 0) break;
  }
  if (end < 0) return null;
  const prefix = forced.slice(0, start), suffix = forced.slice(end + 1), width = end - start + 1;
  return (number: number | null | undefined) => prefix + String(number).padStart(width, '0') + suffix;
}

function updateVirtualEpisode(episode: TmdbNativeItem, remote: TmdbFields, premiere: string | null) {
  let changed = false;
  if (remote.name != null && remote.name !== '' && episode.Name !== remote.name) {
    episode.Name = remote.name; changed = true;
  }
  if (remote.overview != null && remote.overview !== '' && episode.Overview !== remote.overview) {
    episode.Overview = remote.overview; changed = true;
  }
  if (premiere != null && (episode.PremiereDate == null || dateTicks(episode.PremiereDate) !== dateTicks(premiere))) {
    episode.PremiereDate = premiere;
    episode.ProductionYear = remoteDateParts(remote.air_date)?.year ?? null;
    changed = true;
  }
  return changed;
}

function providerEnabled(configuration: MissingEpisodeConfiguration, collectionFolderIds: EpisodeFetchOptions['collectionFolderIds']) {
  const enabled = new Set(enabledMissingEpisodeLibraryKeys(configuration?.EnabledMissingEpisodeLibraries));
  return (collectionFolderIds ?? []).some(value => enabled.has(idKey(value)));
}

function requireLifecycle(value: TmdbMissingLifecycle | null | undefined): TmdbMissingLifecycle {
  if (!value || typeof value.load !== 'function' || typeof value.remove !== 'function') {
    throw libraryError(501, 'Active TMDB missing-episode lifecycle is not wired.');
  }
  return value;
}

function requireActiveLifecycle(value: TmdbMissingLifecycle): asserts value is TmdbActiveLifecycle {
  for (const method of ['utcToday', 'update', 'createSeason', 'createEpisode', 'saveStill', 'withItem'] as const) {
    if (typeof value[method] !== 'function') {
      throw libraryError(501, `Active TMDB missing-episode lifecycle is missing ${method}.`);
    }
  }
}

function int32(value: unknown, label: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw new RangeError(`TMDB ${label} is outside Int32.`);
  }
  return value;
}

function uncheckedEpisodeNumber(value: unknown) {
  let integer;
  if (typeof value === 'bigint') integer = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) integer = BigInt(value);
  else throw new RangeError('TMDB episode number is outside Int64.');
  if (integer < int64Minimum || integer > int64Maximum) throw new RangeError('TMDB episode number is outside Int64.');
  return Number(BigInt.asIntN(32, integer));
}

/**
 * The provider owns remote ordering and reconciliation policy. Persistence is
 * injected by MetadataRefreshHost so every child crosses the ordinary item
 * creation/update/deletion lifecycle rather than a provider-specific SQL path.
 */
export function createTmdbMissingEpisodeProvider(client: MissingEpisodeClient, lifecycleHost?: TmdbMissingLifecycle | null) {
  if (!client) throw new TypeError('TMDB missing episodes require a client.');
  const configuration = client.configuration;
  const importUnaired = () => Boolean(configuration?.ImportUnairedEpisodes);
  const importMissing = () => Boolean(configuration?.ImportMissingEpisodes);
  const ensureStill: StillSaver = async (lifecycle, episode, remote, signal) => {
    if ((episode.ImageInfos ?? []).some(image => image.Type === 'Primary') || remote.still_path == null || remote.still_path === '') return false;
    try {
      const url = client.imageUrl(remote.still_path, configuration?.StillSize);
      return url ? await lifecycle.saveStill(episode, url, signal) : false;
    } catch (error) {
      lifecycle.logger?.error?.(error,
        `Error downloading still for virtual episode S${episode.ParentIndexNumber}E${episode.IndexNumber} of ${episode.SeriesName}`);
      return false;
    }
  };
  return {
    id: 'TmdbMissingEpisodeProvider' as const,
    name: PROVIDER_NAME,
    kind: 'custom' as const,
    itemTypes: ['Series'],
    order: 100,
    hasChanged: (item: TmdbNativeItem | null | undefined) => configuration != null && item?.Type === 'Series' && tmdbId(item) != null,
    async fetch(item: TmdbNativeItem, { collectionFolderIds, signal, lifecycle = lifecycleHost }: EpisodeFetchOptions = {}) {
      const enabled = (importUnaired() || importMissing()) && providerEnabled(configuration, collectionFolderIds);
      if (!enabled) {
        const owner = requireLifecycle(lifecycle);
        const state = await owner.load(item);
        const removed: string[] = [];
        try { const children = await state.recursive();
          for await (const page of children.pages()) for (const episode of page) if (ownsVirtualEpisode(episode)) {
            await owner.remove(episode); removed.push(episode.Id);
          }
        } finally { await state.close(); }
        if (removed.length) item.Children = null;
        return { UpdateType: removed.length ? ItemUpdateType.MetadataImport : ItemUpdateType.None, RemovedItemIds: removed };
      }

      const seriesId = parseTmdbSeriesId(tmdbId(item));
      if (seriesId == null) return { UpdateType: ItemUpdateType.None };
      const language = item.MetadataLanguage;
      const country = item.MetadataCountryCode;
      const imageLanguage = imageLanguages(language, country);
      const remoteSeries = tmdbFields(await client.series(seriesId, language, imageLanguage, country, { signal }));
      if (remoteSeries.seasons == null) return { UpdateType: ItemUpdateType.None };

      const owner = requireLifecycle(lifecycle);
      requireActiveLifecycle(owner);
      const state = await owner.load(item);
      try {
        return await reconcileEpisodes({ state, lifecycle: owner, item, seriesId, remoteSeasons: remoteSeries.seasons, client, configuration,
          language, imageLanguage, country, signal, importUnaired, importMissing, ensureStill });
      } finally { await state.close(); }
    },
  };
}

async function reconcileEpisodes({ state, lifecycle, item, seriesId, remoteSeasons, client, configuration,
  language, imageLanguage, country, signal, importUnaired, importMissing, ensureStill }: EpisodeReconciliation) {
  const children = await state.recursive();
  const created = await createNativeItemCohort({ linkedChildren: state.linkedChildren,
    resolveLiveItem: undefined, resolveSourceSlot: undefined, onRelease: undefined, onMaterialize: undefined });
  const slotKey = (season: number, episode: number) => `${season}:${episode}`;
  const normalizeTmdb = (value: unknown) => value == null ? null : ordinalIgnoreCaseKey(String(value));
  let createdOrdinal = 0n;
  try {
    const today = lifecycle.utcToday();
    const gracePeriodDays = Math.max(0, Number(configuration?.UpcomingEpisodeGracePeriodDays) || 0);
    const importSpecials = Boolean(configuration?.ImportSpecials);
    const seasonsByNumber = new Map<number, SeasonSelection>();
    const seasonOrder: SeasonSelection[] = [];
    const physicalSlots = new Set<string>();
    const physicalTmdbIds = new Set<string>();
    const allSlots = new Set<string>();
    const allTmdbIds = new Set<string>();
    const ownedRecords: { ordinal: bigint; key: string; tmdb: string | null }[] = [];
    let pruned = false;
    let ordinal = 0n;
    for await (const page of children.pages()) {
      for (const child of page) {
        ordinal++;
        if (String(child?.Type ?? '').split('.').at(-1) === 'Season' && child.IndexNumber != null) {
          if (!seasonsByNumber.has(child.IndexNumber)) {
            const entry: SeasonSelection = {
              ordinal,
              indexNumber: child.IndexNumber,
              forcedSortName: child.ForcedSortName ?? null,
              isVirtualItem: Boolean(child.IsVirtualItem),
              createdOrdinal: null,
            };
            seasonsByNumber.set(child.IndexNumber, entry);
            seasonOrder.push(entry);
          }
          continue;
        }
        if (!episodeType(child)) continue;
        const context = await state.contextFor(child);
        if (child.IsFileProtocol && (child.ParentIndexNumber == null || child.IndexNumber == null)) {
          try { fillMissingEpisodeNumbersFromPath(child, context, false); }
          catch (error) { lifecycle.logger?.error?.(error, `Error resolving episode number from path for ${child.Path}`); }
        }
        const ours = ownsVirtualEpisode(child);
        if (shouldPruneTmdbEpisode(child, today, { pruneAgedOut: !importMissing(), gracePeriodDays, importSpecials })) {
          await lifecycle.remove(child); pruned = true; continue;
        }
        const episodeTmdb = normalizeTmdb(tmdbId(child));
        const seasonNumber = child.ParentIndexNumber, episodeNumber = child.IndexNumber;
        const hasSlot = seasonNumber != null && episodeNumber != null;
        const physical = !ours && !child.IsVirtualItem;
        if (physical) {
          if (hasSlot) {
            const endNumber = typeof child.IndexNumberEnd === 'number' && Number.isInteger(child.IndexNumberEnd) && child.IndexNumberEnd > episodeNumber
              ? Math.min(child.IndexNumberEnd, episodeNumber + 500) : episodeNumber;
            for (let ep = episodeNumber; ep <= endNumber; ep++) {
              const key = slotKey(seasonNumber, ep);
              physicalSlots.add(key);
              allSlots.add(key);
            }
          }
          if (episodeTmdb != null) {
            physicalTmdbIds.add(episodeTmdb);
            allTmdbIds.add(episodeTmdb);
          }
          continue;
        }
        if (!hasSlot) continue;
        const key = slotKey(seasonNumber, episodeNumber);
        allSlots.add(key);
        if (episodeTmdb != null) allTmdbIds.add(episodeTmdb);
        if (ours) ownedRecords.push({ ordinal, key, tmdb: episodeTmdb });
      }
    }

    const updatableBySlot = new Map<string, bigint>();
    const updatableByTmdb = new Map<string, bigint>();
    for (const record of ownedRecords) {
      const matchedPhysical = physicalSlots.has(record.key) || (record.tmdb != null && physicalTmdbIds.has(record.tmdb));
      if (matchedPhysical) {
        await children.withItemAtOrdinal(record.ordinal, async episode => {
          await lifecycle.remove(episode); pruned = true;
        });
      } else {
        updatableBySlot.set(record.key, record.ordinal);
        if (record.tmdb != null) updatableByTmdb.set(record.tmdb, record.ordinal);
      }
    }

    const withSeason = async <T>(number: number, name: unknown, operation: (season: TmdbNativeItem) => T | PromiseLike<T>) => {
      let row = seasonsByNumber.get(number);
      if (!row) {
        const season = await lifecycle.createSeason(item, number, name, state, signal);
        await lifecycle.withItem(season, async () => {
          await created.capture(season, { ordinal: ++createdOrdinal });
          const entry: SeasonSelection = {
            ordinal: BigInt(seasonOrder.length + 1),
            indexNumber: number,
            forcedSortName: season.ForcedSortName ?? null,
            isVirtualItem: Boolean(season.IsVirtualItem),
            createdOrdinal,
          };
          seasonsByNumber.set(number, entry);
          seasonOrder.push(entry);
        });
        row = seasonsByNumber.get(number);
      }
      if (row === undefined) throw new TypeError("Cannot read properties of undefined (reading 'createdOrdinal')");
      if (row.createdOrdinal == null) return children.withItemAtOrdinal(row.ordinal, operation);
      const page = await created.page({ after: row.createdOrdinal - 1n, limit: 1 });
      try { return await operation(page.entries[0].item); } finally { await page.release(); }
    };

    let added = false, updated = false;
    for (const seasonInfo of tmdbIterable(remoteSeasons)) {
      signal?.throwIfAborted();
      const seasonNumber = int32(requiredTmdbFields(seasonInfo, 'season_number').season_number, 'season number');
      const remoteSeason = tmdbFields(await client.season(seriesId, seasonNumber, language, imageLanguage, country, { signal }));
      if (remoteSeason.episodes == null) continue;
      for (const episodeInfo of tmdbIterable(remoteSeason.episodes)) {
        const remoteEpisode = requiredTmdbFields(episodeInfo, 'episode_number');
        const episodeNumber = uncheckedEpisodeNumber(remoteEpisode.episode_number);
        const premiere = tmdbEpisodePremiereDate(remoteEpisode.air_date);
        if (!shouldImportTmdbEpisode(premiere, today, {
          importUnaired: importUnaired(), importMissing: importMissing(), isSpecial: seasonNumber === 0, importSpecials
        })) continue;
        const key = slotKey(seasonNumber, episodeNumber);
        const remoteTmdb = remoteEpisode.id != null && Number(remoteEpisode.id) > 0 ? normalizeTmdb(remoteEpisode.id) : null;
        const matchedOrdinal = updatableBySlot.get(key) ?? (remoteTmdb != null ? updatableByTmdb.get(remoteTmdb) : undefined);
        if (matchedOrdinal !== undefined) {
          await children.withItemAtOrdinal(matchedOrdinal, async current => withSeason(seasonNumber, remoteSeason.name, async season => {
            let changed = updateVirtualEpisode(current, remoteEpisode, premiere);
            const renumbered = current.ParentIndexNumber !== seasonNumber || current.IndexNumber !== episodeNumber;
            if (renumbered) {
              current.ParentIndexNumber = seasonNumber;
              current.IndexNumber = episodeNumber;
              changed = true;
            }
            if (!sameId(current.ParentId, season.Id)) {
              current.ParentId = season.Id; current.SeasonId = season.Id; current.SeasonName = season.Name; changed = true;
            }
            if (renumbered || current.PresentationUniqueKey == null || current.PresentationUniqueKey === '') {
              const keyContext = { series: item, libraryOptions: undefined };
              current.PresentationUniqueKey = createPresentationUniqueKey(current, keyContext); changed = true;
            }
            if (changed) { await lifecycle.update(current, ItemUpdateType.MetadataImport, signal, state); updated = true; }
            if (await ensureStill(lifecycle, current, remoteEpisode, signal)) updated = true;
          }));
          continue;
        }
        if (allSlots.has(key) || (remoteTmdb != null && allTmdbIds.has(remoteTmdb))) continue;
        allSlots.add(key);
        if (remoteTmdb != null) allTmdbIds.add(remoteTmdb);
        await withSeason(seasonNumber, remoteSeason.name, async season => {
          const episode = await lifecycle.createEpisode(item, season, remoteEpisode, episodeNumber, premiere, state);
          await lifecycle.withItem(episode, () => ensureStill(lifecycle, episode, remoteEpisode, signal));
        });
        added = true;
      }
    }

    const reference = seasonOrder.find(row => !row.isVirtualItem && row.forcedSortName != null && row.forcedSortName !== '');
    const template = reference ? buildTmdbSeasonSortNameTemplate([{
      IsVirtualItem: false, IndexNumber: 0, ForcedSortName: reference.forcedSortName,
    }]) : null;
    let aligned = false;
    if (template) {
      for (const row of seasonOrder) {
        await withSeason(row.indexNumber, null, async season => {
          if (!season.IsVirtualItem) return;
          const desired = template(season.IndexNumber);
          if (season.ForcedSortName === desired) return;
          season.ForcedSortName = desired;
          await lifecycle.update(season, ItemUpdateType.MetadataEdit, signal, state);
          aligned = true;
        });
      }
    }

    if (added || pruned || updated || aligned) item.Children = null;
    return { UpdateType: added || pruned || updated || aligned ? ItemUpdateType.MetadataImport : ItemUpdateType.None };
  } finally {
    await created.release();
  }
}

// Direct maintenance callers use the same full lifecycle as provider Fetch.
export async function pruneDisabledTmdbVirtualEpisodes(lifecycle: TmdbPruningLifecycle, series: TmdbNativeItem) {
  lifecycle = requireLifecycle(lifecycle);
  const state = await lifecycle.load(series), removed: string[] = [];
  try { const children=await state.recursive();
    for await (const page of children.pages()) for (const episode of page) if(ownsVirtualEpisode(episode)) {
      await lifecycle.remove(episode);removed.push(episode.Id);
    }
  } finally { await state.close(); }
  return removed;
}
