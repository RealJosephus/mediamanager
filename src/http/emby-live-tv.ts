import { booleanValue, commaStringValues, guidValue, queryValue } from './binding.js';
import type { QueryValues } from './binding.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { embyLibraryItem } from './emby-dto.js';

// Emby Web uses the same sorting menu on the channel list and the EPG.
// The repository's stored channel SortName includes its numeric channel prefix.
export function embyChannelFilters(query: QueryValues) {
  const sortby: string[] = [];
  let enablefavoritesorting = false;
  for (const field of commaStringValues(query, 'SortBy')) {
    switch (field.toLowerCase()) {
      case 'isfavorite': case 'isfavoriteorliked': enablefavoritesorting = true; break;
      case 'defaultchannelorder': sortby.push('DefaultChannelOrder'); break;
      case 'channelnumber': sortby.push('SortName'); break;
      case 'name': case 'sortname': sortby.push('Name'); break;
      case 'dateplayed': sortby.push('DatePlayed'); break;
    }
  }
  const guidecategories = ['Movie', 'Series', 'Sports', 'News', 'Kids'].filter(category => {
    const key = 'Is' + category;
    return booleanValue(queryValue(query, key), key) === true;
  });
  const tagids = commaStringValues(query, 'TagIds').map(id => guidValue(id, 'TagIds')).filter(id => id !== undefined);
  return { sortby: sortby.length ? sortby : ['DefaultChannelOrder'], enablefavoritesorting, guidecategories, tagids };
}

export function embyGuideWindow(query: QueryValues) {
  const bounds: Record<string, string> = {};
  for (const key of ['MinStartDate', 'MaxStartDate', 'MinEndDate', 'MaxEndDate']) {
    const value = queryValue(query, key);
    const date = value && parseInvariantDate(value, {});
    if (date) bounds[key.toLowerCase()] = date;
  }
  return bounds;
}

export function embyTvPage(value: unknown) {
  if (!value || typeof value !== 'object' || !('Items' in value) || !Array.isArray(value.Items) || !('TotalRecordCount' in value)) {
    throw new TypeError('Expected a Live TV page.');
  }
  const Items = value.Items.map(item => item && Array.isArray(item.Programs) && item.Channel
    ? { Channel: embyLibraryItem(item.Channel), Programs: item.Programs.map(embyLibraryItem) }
    : embyLibraryItem(item));
  return { Items, TotalRecordCount: value.TotalRecordCount };
}
