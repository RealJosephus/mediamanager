import { booleanValue, commaStringValues, integerValue, queryValue } from './binding.js';
import { embyLibraryPage } from './emby-dto.js';
import { embyListOptions } from './emby-list.js';
import { itemFields, itemImageTypes } from '../library/dto.js';
import { idKey, libraryError } from '../library/records.js';
import { itemKinds } from '../sessions/binding.js';
import type { LibraryService } from '../library/library-service.js';
import type { LiveTvRecordingsService } from '../library/live-tv-recordings-service.js';
import type { HomeSection } from '../users/emby-home-sections.js';
import type { UserSnapshot } from '../users/user-contracts.js';

export interface SectionServices {
  library: Pick<LibraryService, 'getViews' | 'queryItems' | 'queryResumeItems' | 'queryLatestItems' | 'queryRecommendedPrograms'>;
  liveTvRecordings?: Pick<LiveTvRecordingsService, 'getRecordings'>;
}

const strings = (value: unknown) => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
const field = (value: unknown) => typeof value === 'string' && value.length ? value : undefined;
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;
const data = (value: unknown): value is HomeSection => value != null && typeof value === 'object' && !Array.isArray(value);
const noSection = () => libraryError(500, 'Object reference not set to an instance of an object.');

function projection(query: URLSearchParams) {
  const selected = (name: string, names: readonly string[]) => commaStringValues(query, name)
    .flatMap(value => names.filter(name => name.toLowerCase() === value.toLowerCase()));
  const images = selected('EnableImageTypes', itemImageTypes);
  const requested = commaStringValues(query, 'Fields').map(name => name.toLowerCase());
  const fallback = requested.includes('channelimageifnoimage') && !requested.includes('channelimage');
  const fields = selected('Fields', itemFields);
  if (fallback) fields.push('ChannelImage');
  return { fallback, dto: {
    fields, enableimagetypes: images.length ? images : undefined,
    enableimages: booleanValue(queryValue(query, 'EnableImages'), 'EnableImages'),
    enableuserdata: booleanValue(queryValue(query, 'EnableUserData'), 'EnableUserData'),
    imagetypelimit: integerValue(queryValue(query, 'ImageTypeLimit'), 'ImageTypeLimit'),
  } };
}

// Only projection and paging come from the request. An item's scope, sort,
// filters and parent are owned by the saved section of the resolved user.
export async function sectionItems({ library, liveTvRecordings }: SectionServices, user: UserSnapshot,
  section: HomeSection, query: URLSearchParams, signal: AbortSignal) {
  const { startIndex, limit } = embyListOptions(query);
  const count = booleanValue(queryValue(query, 'EnableTotalRecordCount'), 'EnableTotalRecordCount', true);
  const { dto, fallback } = projection(query);
  const type = field(section.SectionType)?.toLowerCase();
  const filters = data(section.Query) ? section.Query : {};
  const parentId = field(section.ParentId);
  const declared = strings(section.ItemTypes);
  const types = type === 'items' ? itemKinds.filter(kind => declared.some(value => value.toLowerCase() === kind.toLowerCase())) : declared;
  const collectionTypes = strings(filters.CollectionTypes);
  // The items section adds music to its library scope for audio, even in a
  // mixed selection. Explicit library types extend that scope.
  if (type === 'items') {
    if (types.some(kind => ['Audio', 'MusicArtist', 'MusicAlbum'].includes(kind))) collectionTypes.push('music');
    if (types.includes('AudioBook')) collectionTypes.push('audiobooks');
  }
  const linkedType = type === 'playlist' ? 'Playlist' as const : type === 'boxset' ? 'BoxSet' as const : undefined;
  const homeSection = {
    excludedFolders: strings(section.ExcludedFolders), collectionTypes,
    linkedType,
    randomSeed: integerValue(queryValue(query, 'RandomSeed'), 'RandomSeed'),
  };
  const page = ({ Items, TotalRecordCount }: { Items: readonly unknown[]; TotalRecordCount: number }) =>
    embyLibraryPage({ Items, TotalRecordCount: count && (Items.length > 0 || !startIndex) ? TotalRecordCount : 0 }, fallback);
  const empty = { Items: [], TotalRecordCount: 0 };
  signal.throwIfAborted();
  if (type === 'userviews') {
    const views = await library.getViews({}, { user, embyClient: true, projection: dto, signal });
    const hidden = new Set(homeSection.excludedFolders.map(idKey));
    const visible = views.Items.filter(item => !hidden.has(idKey(item.Id)));
    const Items = visible.slice(startIndex, limit == null ? undefined : startIndex + limit).map(item => {
      const { MediaType, ...view } = item;
      return { ...view, Guid: item.Id, ...(MediaType && MediaType !== 'Unknown' ? { MediaType } : {}) };
    });
    return page({ Items, TotalRecordCount: visible.length });
  }
  if (type === 'latestmedia') {
    if (!parentId) throw noSection();
    // A music section can contain loose tracks. The default Jellyfin
    // repository query for a music library only returns album entities.
    const Items = await library.queryLatestItems({ ...dto, parentId, startIndex, limit, groupItems: section.CollectionType !== 'music',
      includeItemTypes: types, isPlayed: flag(filters.IsPlayed) }, { user, signal });
    // Expanded latest sections report the size of the selected page, even
    // when total record counting is disabled.
    return embyLibraryPage({ Items, TotalRecordCount: Items.length }, fallback);
  }
  const input = { ...dto, startindex: startIndex, limit, enabletotalrecordcount: count };
  if (type === 'onnow' || type === 'activerecordings') {
    if (!user.Policy.EnableLiveTvAccess && !user.Policy.IsAdministrator) return empty;
    const live = { ...input, ismovie: flag(filters.IsMovie), isseries: flag(filters.IsSeries), issports: flag(filters.IsSports) };
    if (type === 'activerecordings') {
      if (!liveTvRecordings) return empty;
      return page(await liveTvRecordings.getRecordings({ ...live, isinprogress: true }, { user }));
    }
    return page(await library.queryRecommendedPrograms({ ...live, isairing: true, isnews: flag(filters.IsNews),
      genreids: strings(filters.GenreIds) }, { user }));
  }
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(input)) if (value != null) {
    if (Array.isArray(value) && !value.length) continue;
    params.set(name, String(value));
  }
  if (parentId && type !== 'items') params.set('ParentId', parentId);
  if (type === 'resume' || type === 'resumeaudio' || type === 'nextup') {
    const audio = type === 'resumeaudio';
    params.set('MediaTypes', audio ? 'Audio' : 'Video');
    if (type === 'nextup') params.set('IncludeItemTypes', 'Episode');
    else if (types.length) params.set('IncludeItemTypes', types.join(','));
    return page(await library.queryResumeItems(params, { user, activeItemIds: [], emby: { signal, homeSection,
      includeNextUp: type === 'nextup' || !audio && section.IncludeNextUpInResume !== false } }));
  }
  params.set('Recursive', 'true');
  params.set('CollapseBoxSetItems', 'false');
  if (types.length) params.set('IncludeItemTypes', types.join(','));
  if (field(section.SortBy)) params.set('SortBy', String(section.SortBy));
  if (field(section.SortOrder)) params.set('SortOrder', String(section.SortOrder));
  switch (type) {
    case 'items':
      // An empty selection means media only. Unrecognized type names are
      // discarded by the provider after it has made this distinction.
      if (!declared.length) params.set('IsFolder', 'false');
      else if (!types.length) params.set('ExcludeItemTypes', 'ManualPlaylistsFolder');
      break;
    case 'collections': params.set('IncludeItemTypes', 'BoxSet'); break;
    case 'playlists': params.set('IncludeItemTypes', 'Playlist'); break;
    case 'playlist':
    case 'boxset':
      if (!parentId) throw libraryError(500, 'Unrecognized Guid format.');
      params.set('Recursive', 'false');
      break;
    case 'latestmoviereleases':
    case 'latestepisodereleases':
      params.set('IncludeItemTypes', type === 'latestmoviereleases' ? 'Movie' : 'Episode');
      params.set('SortBy', 'PremiereDate,SortName');
      params.set('SortOrder', 'Descending,Ascending');
      break;
    default: throw noSection();
  }
  for (const name of ['StudioIds', 'GenreIds', 'TagIds']) {
    const ids = strings(filters[name]);
    if (ids.length) params.set(name, ids.join(','));
  }
  for (const name of ['IsPlayed', 'IsFavorite']) {
    if (typeof filters[name] === 'boolean') params.set(name, String(filters[name]));
  }
  if (filters.IsResumable === true) params.set('Filters', 'IsResumable');
  return page(await library.queryItems(params, { user, embyClient: true, homeSection, signal }));
}
