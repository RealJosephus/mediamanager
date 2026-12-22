import { cleanValue, parentalTagKeys, idKey, sameId, nonemptyId, libraryError, repositoryTopParentId, repositoryValue, NAME_TYPES, unsupported } from './records.js';
import { itemParentalRating, ratingWithinLimit } from './parental-rating.js';
import { boxSetLibraryFolderIds, collectionFoldersForItem, parentChainForItem, userRootFolders } from './collection-membership.js';
import { isLegacyBoxSet } from './boxset-state.js';
import path from 'node:path';
import { nativeContainsSubPath } from './native-path.js';
import { failureProperty } from '../core/operation-failure.js';
import type { NativeItemEntity } from './native-item-entity.js';
import type { UserPolicy } from '../users/native.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { LibraryState } from './records.js';
import type { LibraryOptionsMap } from './options.js';
import type { RatingItem } from './parental-rating.js';

type AccessPolicy = Partial<UserPolicy> & {
  MaxParentalRatingScore?: number | null;
  MaxParentalRatingSubScore?: number | null;
};
export interface LibraryAccessUser {
  Id: string;
  Policy?: AccessPolicy | null;
  MaxParentalRatingScore?: number | null;
  MaxParentalRatingSubScore?: number | null;
}
interface PlaylistSharingItem { OpenAccess?: unknown; OwnerUserId?: unknown; Shares?: unknown }
export interface RatedItem extends RatingItem, PlaylistSharingItem {
  IsFolder?: boolean;
  SourceType?: unknown;
  ChannelId?: string | null;
  Tags?: readonly (string | null)[] | null;
  LibraryFolderIds?: readonly string[] | null;
  UnratedType?: unknown;
  InheritedParentalRatingValue?: number | null;
  InheritedParentalRatingSubValue?: number | null;
}
type AccessState = Pick<LibraryState, 'parents' | 'links' | 'userRootId'> & {
  items: readonly (NativeItemEntity & RatedItem)[];
  byId: ReadonlyMap<string, NativeItemEntity & RatedItem>;
  liveUserRoot?: NativeItemEntity | null;
  ancestors(item: RatedItem): readonly (NativeItemEntity & RatedItem)[];
  valuesFor?(item: RatedItem, type: number): readonly (string | null | undefined)[];
  relatedItems?(item: RatedItem): readonly RatedItem[];
};
export interface LibraryVisibilityOptions {
  libraryOptions?: LibraryOptionsMap;
  configuration?: ServerConfigurationValues;
  programDataPath?: string | null;
  dataPath?: string | null;
  skipAllowedTags?: boolean;
  query?: boolean;
  checkStandaloneParents?: boolean;
  scopeLibraryFolders?: boolean;
  playlistVisibilityChecked?: boolean;
  skipRelatedNameCheck?: boolean;
}
const hasId = (values: readonly unknown[] | null | undefined, id: unknown) => (values ?? []).some(value => sameId(value, id));
type EnabledLibrary = { Enabled?: boolean };
type LibraryAccessOptions = ReadonlyMap<string, EnabledLibrary> | Readonly<Record<string, EnabledLibrary | undefined>>;

export function visibleLibrary(item: { Id: string }, user: LibraryAccessUser | null | undefined, libraryOptions?: LibraryAccessOptions | null) {
  const options: unknown = libraryOptions instanceof Map ? libraryOptions.get(idKey(item.Id)) ?? libraryOptions.get(item.Id)
    : failureProperty(libraryOptions, item.Id) ?? failureProperty(libraryOptions, idKey(item.Id));
  if (failureProperty(options, 'Enabled') === false) return false;
  if (!user) return true;
  const policy = user.Policy;
  if (!policy) throw new TypeError('Library access requires an authoritative user policy.');
  if (policy.BlockedMediaFolders?.length) return !hasId(policy.BlockedMediaFolders, item.Id);
  return policy.EnableAllFolders === true || hasId(policy.EnabledFolders, item.Id);
}

export function visiblePerson(item: RatedItem, user: LibraryAccessUser | null | undefined, state: AccessState, options: LibraryVisibilityOptions = {}) {
  if (!user) return true;
  const policy = user.Policy;
  if (!policy) throw new TypeError('Person access requires an authoritative user policy.');
  // Person.IsVisible uses parental checks with allowed tags skipped. It does not
  // require a visible related movie, folder access, or an unrated-item allowance.
  const tags = new Set([item, ...parentChainForItem(item, state), ...collectionFoldersForItem(item, state)]
    .flatMap(parent => (parent.Tags ?? []).map(cleanValue)));
  if (parentalTagKeys(policy.BlockedTags).some(tag => tags.has(tag))) return false;
  const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
  const sub = user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore ?? policy.MaxParentalSubRating;
  return ratingWithinLimit(itemParentalRating(item, state, options), max, sub);
}

export function parentalAllowed(item: RatedItem, user: LibraryAccessUser | null | undefined, state: AccessState, options: LibraryVisibilityOptions = {}) {
  if (!user) return true;
  const policy = user.Policy;
  if (!policy) throw new TypeError('Parental access requires an authoritative user policy.');
  const inherited = [item, ...parentChainForItem(item, state), ...collectionFoldersForItem(item, state)];
  const tags = new Set(inherited.flatMap(parent => (parent.Tags ?? []).map(cleanValue)));
  if (parentalTagKeys(policy.BlockedTags).some(tag => tags.has(tag))) return false;
  const parent = state.byId.get(idKey(item.ParentId)) ?? item;
  if (!options.skipAllowedTags && !['UserRootFolder', 'AggregateFolder', 'UserView'].includes(parent.Type ?? '')
    && policy.AllowedTags?.length
    && !parentalTagKeys(policy.AllowedTags).some(tag => tags.has(tag))) return false;
  const rating = itemParentalRating(item, state, options);
  const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
  const sub = user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore ?? policy.MaxParentalSubRating;
  if (!ratingWithinLimit(rating, max, sub)) return false;
  const blocksUnrated = !item.IsFolder && !NAME_TYPES.has(item.Type ?? '')
    || ['BoxSet', 'Series', 'MusicAlbum'].includes(item.Type ?? '');
  const category = item.Type === 'BoxSet' ? 'Movie' : item.UnratedType;
  const unrated: readonly unknown[] = policy.BlockUnratedItems ?? [];
  return rating != null || !blocksUnrated || !unrated.includes(category);
}

function visibleBoxSet(item: RatedItem, user: LibraryAccessUser, policy: AccessPolicy, state: AccessState, options: LibraryVisibilityOptions): boolean {
  if (!parentalAllowed(item, user, state, options)) return false;
  const links = state.links.filter(link => sameId(link.ParentId, item.Id));
  if (!links.length) return true;
  const ids = boxSetLibraryFolderIds(item, state);
  if (!ids.length) return true;
  const visibleFolders = userRootFolders(state).filter(folder => visibleItem(folder, user, state, {
    ...options, query: false, checkStandaloneParents: false,
  }));
  if (!ids.some(id => visibleFolders.some(folder => sameId(folder.Id, id)))) return false;
  const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
  if (max != null) {
    const children = links.map(link => state.byId.get(idKey(link.ChildId))).filter(child => child !== undefined);
    if (children.length && children.every(child => !parentalAllowed(child, user, state, { ...options, skipAllowedTags: true }))) return false;
  }
  return true;
}

export function canEditPlaylist(item: PlaylistSharingItem | Readonly<Record<PropertyKey, unknown>>,
  user?: { Id: string } | null) {
  if (!user || !nonemptyId(user.Id)) return false;
  if (sameId(user.Id, item.OwnerUserId)) return true;
  if (!Array.isArray(item.Shares)) return false;
  return item.Shares.some((share: unknown) => {
    if (share == null) throw new TypeError(`Cannot read properties of ${share} (reading 'CanEdit')`);
    return failureProperty(share, 'CanEdit') === true && sameId(failureProperty(share, 'UserId'), user.Id);
  });
}

export function hasManagedPlaylistAccess(item: PlaylistSharingItem | Readonly<Record<PropertyKey, unknown>>, user: { Id: string }) {
  if (item.OpenAccess) return true;
  if (!nonemptyId(user.Id)) return false;
  if (sameId(user.Id, item.OwnerUserId)) return true;
  const shares = item.Shares ?? [];
  if (!Array.isArray(shares)) throw new TypeError('Invalid Playlist.Shares.');
  return shares.some((share: unknown) => sameId(failureProperty(share, 'UserId'), user.Id));
}

function visiblePlaylist(item: RatedItem, user: LibraryAccessUser, policy: AccessPolicy, state: AccessState, options: LibraryVisibilityOptions): boolean {
  const allowedChild = () => {
    const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
    if (max == null) return true;
    const children = state.links.filter(link => sameId(link.ParentId, item.Id))
      .map(link => state.byId.get(idKey(link.ChildId))).filter(child => child !== undefined);
    return !children.length || children.some(child => parentalAllowed(child, user, state, { ...options, skipAllowedTags: true }));
  };
  const dataPath = options.dataPath ?? (options.programDataPath && path.join(options.programDataPath, 'data'));
  const shared = item.Path && dataPath && nativeContainsSubPath(item.Path, dataPath);
  if (!shared) return visibleItem(item, user, state, { ...options, playlistVisibilityChecked: true }) && allowedChild();
  return hasManagedPlaylistAccess(item, user) && allowedChild();
}

export function visibleItem(item: RatedItem, user: LibraryAccessUser | null | undefined, state: AccessState,
  { libraryOptions, configuration, programDataPath, dataPath, skipAllowedTags = false, query = true, checkStandaloneParents = true,
    scopeLibraryFolders = true, playlistVisibilityChecked = false, skipRelatedNameCheck = false }: LibraryVisibilityOptions = {},
  matchedFolders?: readonly RatedItem[]): boolean {
  if (!user) return true;
  const policy = user.Policy;
  if (!policy) throw new TypeError('Library access requires an authoritative user policy.');
  if (!query && item.Type === 'Playlist' && !playlistVisibilityChecked) return visiblePlaylist(item, user, policy, state,
    { libraryOptions, configuration, programDataPath, dataPath, skipAllowedTags, query, checkStandaloneParents, scopeLibraryFolders });
  if (!query && item.Type === 'BoxSet'
    && !isLegacyBoxSet(item, state.links.some(link => sameId(link.ParentId, item.Id)), programDataPath)) {
    return visibleBoxSet(item, user, policy, state, { libraryOptions, configuration, programDataPath, skipAllowedTags });
  }
  // Only Channel overrides IsVisible. Live TV entities inherit BaseItem's
  // parental checks, and the repository does not invoke this virtual method.
  if (!query && item.Type === 'Channel') {
    const blocked = policy.BlockedChannels ?? [];
    if (blocked.length ? hasId(blocked, item.Id)
      : policy.EnableAllChannels !== true && !hasId(policy.EnabledChannels, item.Id)) return false;
  }
  const ancestors = query ? state.ancestors(item) : parentChainForItem(item, state);
  const libraries = [item, ...ancestors].filter(parent => parent.Type === 'CollectionFolder');
  const playlistsDomain = [item, ...ancestors].some(parent => parent.Type === 'PlaylistsFolder');
  // IsVisible checks a CollectionFolder itself, not a media item's library
  // membership. Standalone access checks that membership separately. Items
  // repository dispatch establishes its own TopParentIds/ParentId/Ids scope.
  const checkLibraries = item.Type === 'CollectionFolder' || query && scopeLibraryFolders;
  if (checkLibraries && !(query && item.Type === 'BoxSet') && libraries.length && !libraries.some(parent => visibleLibrary(parent, user, libraryOptions))) return false;
  if (checkLibraries && !(query && item.Type === 'BoxSet') && !libraries.length && repositoryTopParentId(item) && state.items.some(parent => parent.Type === 'CollectionFolder')
    && !NAME_TYPES.has(item.Type ?? '') && !playlistsDomain) return false;

  // Repository tag inheritance is an EF relation over persisted AncestorIds,
  // plus explicit SeriesId and TopParentId. It does not derive collection
  // memberships or traverse an unsaved ParentId chain as IsVisible does.
  const inherited = (query ? [item,
    ...state.parents.filter(row => sameId(row.ItemId, item.Id)).map(row => state.byId.get(idKey(row.ParentItemId))),
    state.byId.get(idKey(repositoryTopParentId(item))), state.byId.get(idKey(item.SeriesId))]
    : [item, ...ancestors, ...(matchedFolders === undefined ? collectionFoldersForItem(item, state) : matchedFolders)]).filter(parent => parent !== undefined);
  const tags = new Set(inherited.flatMap(parent => query && state.valuesFor ? state.valuesFor(parent, 4) : (parent.Tags ?? []).map(cleanValue)));
  const policyKeys = (tags?: readonly string[] | null) => query ? (tags ?? []).map(cleanValue) : parentalTagKeys(tags);
  if (policyKeys(policy.BlockedTags).some(tag => tags.has(tag))) return false;
  const exemptAllowed = item.Type === 'Person' || (!query && ['UserRootFolder', 'AggregateFolder', 'UserView'].includes(state.byId.get(idKey(item.ParentId))?.Type ?? item.Type ?? ''));
  if (!skipAllowedTags && !exemptAllowed && policy.AllowedTags?.length && !policyKeys(policy.AllowedTags).some(tag => tags.has(tag))) return false;
  const max = user.MaxParentalRatingScore ?? policy.MaxParentalRatingScore ?? policy.MaxParentalRating;
  const sub = user.MaxParentalRatingSubScore ?? policy.MaxParentalRatingSubScore ?? policy.MaxParentalSubRating;
  const withinStoredRating = (entry: RatedItem) => entry.InheritedParentalRatingValue == null || max == null || entry.InheritedParentalRatingValue < max
    || (entry.InheritedParentalRatingValue === max && (entry.InheritedParentalRatingSubValue ?? 0) <= (sub ?? 0));
  const ratingOptions = { libraryOptions, configuration };
  const directRating = query ? undefined : itemParentalRating(item, state, ratingOptions, matchedFolders);
  const withinRating = query ? withinStoredRating : (entry: RatedItem) => ratingWithinLimit(
    sameId(entry.Id, item.Id) ? directRating : itemParentalRating(entry, state, ratingOptions), max, sub);
  if (!withinRating(item)) return false;
  if (query && max != null) {
    const members = state.links.filter(link => sameId(link.ParentId, item.Id) && Number(link.ChildType) === 0);
    if (members.length && !members.some(link => { const child = state.byId.get(idKey(link.ChildId)); return child && withinRating(child); })) return false;
  }
  const unrated: readonly unknown[] = policy.BlockUnratedItems ?? [];
  if (query) {
    if (item.InheritedParentalRatingValue == null && unrated.includes(repositoryValue(item, 'UnratedType'))) return false;
  } else if (directRating == null) {
    // BaseItem exempts ordinary folders and by-name entities. These folder
    // subclasses explicitly opt back into their persisted unrated category.
    const blocksUnrated = !item.IsFolder && !NAME_TYPES.has(item.Type ?? '') || ['BoxSet', 'Series', 'MusicAlbum'].includes(item.Type ?? '');
    if (blocksUnrated && unrated.includes(item.Type === 'BoxSet' ? 'Movie' : item.UnratedType)) return false;
  }
  // BaseItem.IsVisibleStandalone first checks the item, then every parent with
  // allowed-tag matching skipped. A child's lower CustomRating cannot grant
  // direct access through a parent whose own rating exceeds the user's limit.
  if (!query && checkStandaloneParents && ancestors.some(parent => !visibleItem(parent, user, state, {
    libraryOptions, configuration, programDataPath, dataPath, skipAllowedTags: true, query: false, checkStandaloneParents: false,
  }))) return false;
  if (!query && checkStandaloneParents && item.SourceType === 'Channel') {
    // BaseItem checks a channel source's own parents but bypasses library
    // membership. ChannelManager then resolves exactly one ChannelId and calls
    // IsVisible, not IsVisibleStandalone, on that root.
    if (!nonemptyId(item.ChannelId)) throw libraryError(400, 'Guid cannot be empty.');
    const channel = state.byId.get(idKey(item.ChannelId));
    if (channel?.Type !== 'Channel') throw libraryError(500, 'The source channel is unavailable.');
    if (channel !== item && !visibleItem(channel, user, state, {
      libraryOptions, configuration, programDataPath, dataPath, query: false, checkStandaloneParents: false,
    })) return false;
  }
  if (!query && checkStandaloneParents && item.SourceType !== 'Channel') {
    const topParent = ancestors.at(-1) ?? item;
    if (topParent.Path != null && topParent.Path !== '') {
      const collectionFolders = collectionFoldersForItem(item, state);
      if (collectionFolders.length) {
        const blocked = policy.BlockedMediaFolders ?? [];
        const allowedIds = blocked.length
          ? userRootFolders(state).filter(folder => !hasId(blocked, folder.Id)).map(folder => folder.Id)
          : policy.EnableAllFolders === true ? collectionFolders.map(folder => folder.Id) : policy.EnabledFolders ?? [];
        if (!collectionFolders.some(folder => hasId(allowedIds, folder.Id))) return false;
      }
    }
  }
  if (!skipRelatedNameCheck && NAME_TYPES.has(item.Type ?? '') && (policy.EnableAllFolders !== true || max != null || unrated.length || policy.BlockedTags?.length || policy.AllowedTags?.length)) {
    if (!state.relatedItems) unsupported('Restricted by-name item visibility requires related item records.');
    return state.relatedItems(item).some(related => !NAME_TYPES.has(related.Type ?? '') && visibleItem(related, user, state, {
      libraryOptions, configuration, programDataPath, dataPath, query, checkStandaloneParents, scopeLibraryFolders,
    }));
  }
  return true;
}
