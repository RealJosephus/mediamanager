import { getRatingScore } from '../core/localization-data.js';
import { idKey, nonemptyId } from './records.js';
import { collectionFoldersForItem } from './collection-membership.js';
import type { RatingScore } from '../core/localization-data.js';
import type { ItemQuerySql, ItemRatingContext } from '../database/postgres-item-query-contracts.js';
import type { LibraryOptionsMap } from './options.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { CollectionMembershipItem } from './collection-membership.js';

type RatingField = 'CustomRating' | 'OfficialRating';
export type RatingItem = CollectionMembershipItem & { Type?: string | null; SeriesId?: string | null; SeasonId?: string | null }
  & Partial<Record<RatingField | 'PreferredMetadataCountryCode', string | null>>;
type RatingState = Omit<Parameters<typeof collectionFoldersForItem>[1], 'byId' | 'items'> & {
  byId: ReadonlyMap<string, NativeItemEntity & RatingItem>;
  items: readonly (NativeItemEntity & RatingItem)[];
};
type RatingOptions = { libraryOptions?: LibraryOptionsMap | null; configuration?: { MetadataCountryCode?: string | null } };
const nonempty = (value: string | null | undefined): value is string => value !== null && value !== undefined && value !== '';

function displayParentId(item: RatingItem) {
  if (item.Type === 'Episode') return item.SeasonId;
  if (item.Type === 'Season') return item.SeriesId;
  return item.ParentId;
}

function comparisonRating(item: RatingItem, state: RatingState, field: RatingField) {
  const visited = new Set<string>();
  let current: RatingItem | null | undefined = item;
  while (current) {
    const key = idKey(current.Id);
    if (visited.has(key)) return null;
    visited.add(key);
    if (nonempty(current[field])) return current[field];
    const parentId = displayParentId(current);
    current = nonemptyId(parentId) ? state.byId.get(idKey(parentId)) : null;
  }
  return null;
}

function* parentChain(item: RatingItem, state: RatingState) {
  const visited = new Set([idKey(item.Id)]);
  let parentId = item.ParentId;
  while (nonemptyId(parentId) && !visited.has(idKey(parentId))) {
    visited.add(idKey(parentId));
    const parent = state.byId.get(idKey(parentId));
    if (!parent) break;
    yield parent;
    parentId = parent.ParentId;
  }
}

function libraryOption(libraryOptions: LibraryOptionsMap | null | undefined, id: string) {
  return libraryOptions instanceof Map ? libraryOptions.get(idKey(id)) ?? libraryOptions.get(id)
    : libraryOptions?.[id] ?? libraryOptions?.[idKey(id)];
}

/**
 * Bind the admitted root catalogue and explicit configuration needed to
 * reproduce preferredMetadataCountry inside a PostgreSQL item query.
 */
export function postgresParentalRatingContext(options: RatingOptions = {}, foldersPlan: ItemQuerySql): ItemRatingContext {
  if (typeof foldersPlan?.text !== 'string' || !foldersPlan.text.trim() || !Array.isArray(foldersPlan.values)) {
    throw new TypeError('Parental-rating context requires an admitted root-folder query plan.');
  }
  const configured = options.configuration?.MetadataCountryCode;
  const configuredIds = new Map<string, string>();
  const keys = options.libraryOptions instanceof Map ? options.libraryOptions.keys() : Object.keys(options.libraryOptions ?? {});
  for (const id of keys) if (!configuredIds.has(idKey(id))) configuredIds.set(idKey(id), id);
  const collectionOptions = Array.from(configuredIds.values(), id => Object.freeze({
    id,
    country: libraryOption(options.libraryOptions, id)?.MetadataCountryCode,
  }));
  return Object.freeze({
    // Passing undefined to getRatingScore selects its public US default; null
    // and empty are observable configuration values and must remain distinct.
    defaultCountry: configured === undefined ? 'US' : configured,
    collectionOptions: Object.freeze(collectionOptions),
    foldersPlan,
  });
}

export function comparisonItemRating(item: RatingItem, state: RatingState) {
  return comparisonRating(item, state, 'CustomRating') ?? comparisonRating(item, state, 'OfficialRating');
}

export function preferredMetadataCountryBeforeFolders(item: RatingItem, state: RatingState) {
  if (nonempty(item.PreferredMetadataCountryCode)) return { found: true, country: item.PreferredMetadataCountryCode };
  for (const parent of parentChain(item, state)) {
    if (nonempty(parent.PreferredMetadataCountryCode)) return { found: true, country: parent.PreferredMetadataCountryCode };
  }
  return { found: false, country: null };
}

export function preferredMetadataCountry(item: RatingItem, state: RatingState, options: RatingOptions = {}, matchedFolders?: readonly RatingItem[]) {
  const earlier = preferredMetadataCountryBeforeFolders(item, state);
  if (earlier.found) return earlier.country;
  const folders: readonly RatingItem[] = matchedFolders === undefined ? collectionFoldersForItem(item, state) : matchedFolders;
  for (const folder of folders) {
    if (nonempty(folder.PreferredMetadataCountryCode)) return folder.PreferredMetadataCountryCode;
  }
  // LibraryManager.GetLibraryOptions handles a CollectionFolder itself first;
  // otherwise only the first actual matching CollectionFolder supplies options.
  const collection = item.Type === 'CollectionFolder' ? item : folders.find(folder => folder.Type === 'CollectionFolder');
  const country = collection && libraryOption(options.libraryOptions, collection.Id)?.MetadataCountryCode;
  if (nonempty(country)) return country;
  // The global configuration is the final assignment, even when explicitly
  // null or empty. Its default belongs to the application configuration.
  return options.configuration?.MetadataCountryCode;
}

export function itemParentalRating(item: RatingItem, state: RatingState, options: RatingOptions = {}, matchedFolders?: readonly RatingItem[]) {
  const rating = comparisonItemRating(item, state);
  if (!nonempty(rating)) return null;
  return getRatingScore(rating, preferredMetadataCountry(item, state, options, matchedFolders), options.configuration?.MetadataCountryCode);
}

export function ratingWithinLimit(rating: RatingScore | null | undefined, maximum?: number | null, maximumSubScore?: number | null) {
  if (rating == null || maximum == null) return true;
  return rating.score < maximum || rating.score === maximum
    && (maximumSubScore == null || (rating.subScore ?? 0) <= maximumSubScore);
}
