import { ItemUpdateType } from '../metadata/save-manager.js';
import { VIDEO_TYPES } from './records.js';

type PathSequence = readonly (string | null)[];
export interface ResolvedUpdateItem {
  NativeType?: string | null;
  Type?: string | null;
  IsInMixedFolder?: boolean | null;
  AdditionalParts?: PathSequence | null;
  LocalAlternateVersions?: PathSequence | null;
  VideoType?: string | number | null;
}
const typeName = (item: ResolvedUpdateItem) => String(item?.NativeType ?? item?.Type ?? '').split('.').at(-1) ?? '';
const videoTypes = ['VideoFile', 'Iso', 'Dvd', 'BluRay'];
const videoTypeValue = (value: ResolvedUpdateItem['VideoType']) => value == null ? 0
  : typeof value === 'string' && videoTypes.includes(value) ? videoTypes.indexOf(value) : Number(value);
const emptyStrings: PathSequence = Object.freeze([]);
const videoPathFields = ['AdditionalParts', 'LocalAlternateVersions'] as const;
const strings = (item: ResolvedUpdateItem, field: typeof videoPathFields[number]) => item[field] === undefined ? emptyStrings : item[field];
const sameSequence = (left: PathSequence | null, right: PathSequence | null) => {
  // The native array overload compares spans: a null array is an empty span.
  left ??= emptyStrings;
  right ??= emptyStrings;
  return left.length === right.length && left.every((value, index) => value === right[index]);
};

/** Applies BaseItem/Video.UpdateFromResolvedItem without importing metadata. */
export function updateFromResolvedItem(current: ResolvedUpdateItem, resolved: ResolvedUpdateItem) {
  let updateType = ItemUpdateType.None;
  if ((current.IsInMixedFolder ?? false) !== (resolved.IsInMixedFolder ?? false)) {
    current.IsInMixedFolder = resolved.IsInMixedFolder ?? false;
    updateType |= ItemUpdateType.MetadataImport;
  }
  if (VIDEO_TYPES.has(typeName(current)) && VIDEO_TYPES.has(typeName(resolved))) {
    for (const field of videoPathFields) {
      const value = strings(resolved, field);
      if (!sameSequence(strings(current, field), value)) {
        current[field] = value;
        updateType |= ItemUpdateType.MetadataImport;
      }
    }
    if (videoTypeValue(current.VideoType) !== videoTypeValue(resolved.VideoType)) {
      current.VideoType = resolved.VideoType ?? 'VideoFile';
      updateType |= ItemUpdateType.MetadataImport;
    }
  }
  return updateType;
}
