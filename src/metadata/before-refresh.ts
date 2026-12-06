import { nativeContainingFolderPath, nativeFileName, nativeFileNameWithoutExtension } from '../library/native-path.js';
import { parseMetadataName } from './naming.js';
import { parseSeasonPath } from './season-path.js';
import { clearMetadataSortCache } from './sort-cache.js';
import { rebasedMetadataPath } from './by-name-path.js';
import { beforeInternalFolderMetadataRefresh, type InternalFolderItem } from './internal-folder-refresh.js';
import { clearFolderChildIds } from '../library/folder-cache.js';

const rootTypes: ReadonlySet<unknown> = new Set(['AggregateFolder', 'UserRootFolder']);
const yearTypes: ReadonlySet<unknown> = new Set(['Movie', 'MusicVideo', 'Trailer', 'Series']);
export interface BeforeRefreshItem extends InternalFolderItem {
  Path?: string | null;
  ProductionYear?: number | null;
  IndexNumber?: number | null;
  IsInMixedFolder?: boolean;
  IsAccessedByName?: boolean | null;
  ParentId?: string | null;
}
export interface BeforeRefreshContext { parent?: Parameters<typeof nativeContainingFolderPath>[0] | null; metadataPath?: string | null }

export function beforeMetadataRefresh(item: BeforeRefreshItem, loaded: BeforeRefreshContext = {}) {
  if (rootTypes.has(item.Type)) clearFolderChildIds(item);
  clearMetadataSortCache(item);
  let changed = false;
  if ((item.Name == null || item.Name === '') && item.Path != null && item.Path !== '') {
    item.Name = nativeFileNameWithoutExtension(item.Path);
    changed = true;
  }
  if (yearTypes.has(item.Type) && item.ProductionYear == null) {
    let year = parseMetadataName(item.Name).Year;
    if (year == null && item.Type !== 'Series' && !item.IsInMixedFolder) {
      year = parseMetadataName(nativeFileName(nativeContainingFolderPath(item))).Year;
    }
    if (year != null) { item.ProductionYear = year; changed = true; }
  }
  if (item.Type === 'Season' && item.IndexNumber == null && item.Path != null && item.Path !== '') {
    item.IndexNumber = parseSeasonPath(item.Path, loaded.parent ? nativeContainingFolderPath(loaded.parent) : null).SeasonNumber;
    if (item.IndexNumber != null) changed = true;
  }
  const rebased = rebasedMetadataPath(item, loaded);
  if (rebased != null && item.Path !== rebased) { item.Path = rebased; changed = true; }
  return beforeInternalFolderMetadataRefresh(item, changed);
}

export function afterMetadataRefresh(item: object) {
  clearMetadataSortCache(item);
}
