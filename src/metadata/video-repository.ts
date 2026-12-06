import { idKey, VIDEO_TYPES } from '../library/records.js';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataExistingImageRow } from './images.js';

export const videoRepositoryFields = Object.freeze([
  'Overview', 'ProductionYear', 'PremiereDate', 'CommunityRating', 'OfficialRating', 'Genres', 'ProviderIds'
] as const);
type VideoMetadataFields = Partial<Record<typeof videoRepositoryFields[number], unknown>>;
type Awaitable<Value> = Value | PromiseLike<Value>;
export type LocalVersionIdentity = string | null;
export interface VideoRepositoryItem extends VideoMetadataFields {
  Id: string;
  Type?: string | null;
}
interface VideoRepositoryFrame<Item extends VideoRepositoryItem = VideoRepositoryItem> {
  item: Item;
  context: { images?: MetadataExistingImageRow[] | null };
}
const conflict = (message: string) => Object.assign(new Error(message), { code: 'metadata-conflict', status: 409 });

export function copyLocalAlternateMetadata<Item extends VideoRepositoryItem>(
  owner: VideoRepositoryFrame, child: VideoRepositoryFrame<Item>, images = owner.context.images
) {
  // Unlike RefreshMetadataForOwnedItem, the repository override clears nullable
  // dates and shares the owner's arrays, dictionary and image objects.
  const target: VideoMetadataFields = child.item;
  for (const field of videoRepositoryFields) target[field] = owner.item[field];
  child.context = { ...child.context, images };
  return { Item: child.item, Images: images };
}

export function assertVideoRepositoryPath(item: Pick<VideoRepositoryItem, 'Id'>, ancestors: readonly string[] = []) {
  const key = idKey(item.Id);
  if (ancestors.includes(key)) throw conflict('A local-version repository update cannot revisit an active ancestor.');
  return [...ancestors, key];
}

export async function localAlternateVersionIds<Item extends VideoRepositoryItem>(
  loaded: { item: Item; getLocalAlternateVersionIds?(prospective?: Item): Awaitable<readonly LocalVersionIdentity[]> },
  { preflight = false } = {}
) {
  if (!VIDEO_TYPES.has(loaded.item.Type ?? '')) return [];
  if (typeof loaded.getLocalAlternateVersionIds !== 'function') {
    throw Object.assign(new Error('Video repository updates require authoritative local-version identities.'), { status: 501 });
  }
  return loaded.getLocalAlternateVersionIds(preflight ? loaded.item : undefined);
}

export async function loadLocalAlternateContext<Loaded>(
  loaded: { reloadMetadataContext?(id: LocalVersionIdentity): Awaitable<Loaded | null | undefined> },
  reference: LocalVersionIdentity
) {
  if (typeof loaded.reloadMetadataContext !== 'function') {
    throw Object.assign(new Error('Local-version repository updates require an authoritative context loader.'), { status: 501 });
  }
  try { return await loaded.reloadMetadataContext(reference); }
  catch (error) {
    // Native Video filters missing GetItemById results, not lookup failures.
    if (failureProperty(error, 'status') === 404 || failureProperty(error, 'statusCode') === 404) return null;
    throw error;
  }
}
