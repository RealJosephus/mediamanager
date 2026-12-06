import { dateTicks } from '../library/records.js';
import type { MetadataRefreshOptions } from './refresh-contracts.js';

export const ownedTitleFields = Object.freeze([
  'Genres', 'Studios', 'ProductionLocations', 'CommunityRating', 'CriticRating',
  'Overview', 'OfficialRating', 'CustomRating', 'ProductionYear', 'PremiereDate'
]);

interface OwnedDates { ProductionYear?: number | null; PremiereDate?: string | null }
interface OwnedTitle extends OwnedDates {
  Genres?: readonly (string | null)[] | null;
  Studios?: readonly (string | null)[] | null;
  ProductionLocations?: readonly (string | null)[] | null;
  CommunityRating?: unknown;
  CriticRating?: unknown;
  Overview?: unknown;
  OfficialRating?: unknown;
  CustomRating?: unknown;
}
const sameSequence = (left: readonly (string | null)[] | null | undefined, right: readonly (string | null)[] | null | undefined) => {
  left ??= [];
  right ??= [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
};

/** Native BaseItem.InheritDatesFromOwner never clears a child's dates. */
export function inheritOwnedItemDates(owner: OwnedDates, ownedItem: OwnedDates) {
  let changed = false;
  if (owner.ProductionYear != null && ownedItem.ProductionYear !== owner.ProductionYear) {
    ownedItem.ProductionYear = owner.ProductionYear;
    changed = true;
  }
  if (owner.PremiereDate != null && (ownedItem.PremiereDate == null
    || dateTicks(owner.PremiereDate) !== dateTicks(ownedItem.PremiereDate))) {
    ownedItem.PremiereDate = owner.PremiereDate;
    changed = true;
  }
  return changed;
}

/** Mutates the child before its independent native metadata refresh. */
export function prepareOwnedItemRefresh(owner: OwnedTitle, ownedItem: OwnedTitle, options: MetadataRefreshOptions = {}, { copyTitleMetadata = true } = {}) {
  const childOptions = { ...options, SearchResult: null, ForceSave: options.ForceSave === true,
    RefreshPaths: options.RefreshPaths?.length ? [...options.RefreshPaths] : null };
  if (!copyTitleMetadata) return childOptions;
  for (const field of ['Genres', 'Studios', 'ProductionLocations'] as const) {
    if (!sameSequence(owner[field], ownedItem[field])) {
      ownedItem[field] = owner[field];
      childOptions.ForceSave = true;
    }
  }
  for (const field of ['CommunityRating', 'CriticRating', 'Overview', 'OfficialRating', 'CustomRating'] as const) {
    if ((owner[field] ?? null) !== (ownedItem[field] ?? null)) {
      ownedItem[field] = owner[field] ?? null;
      childOptions.ForceSave = true;
    }
  }
  if (inheritOwnedItemDates(owner, ownedItem)) childOptions.ForceSave = true;
  return childOptions;
}
