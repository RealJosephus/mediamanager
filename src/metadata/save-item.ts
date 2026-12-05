import { validateMetadataSaves } from './save-manager.js';
import type { MetadataSaveLoaded, MetadataSaveRegistry } from './save-manager.js';
import type { MetadataExistingImageRow } from './images.js';
import type { MetadataPerson } from './contracts.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
export type SavedPeople = readonly (MetadataPerson | null | undefined)[];
export interface MetadataSaveResult<Item extends MetadataSaveLoaded['item'] = MetadataSaveLoaded['item']> {
  Item: Item;
  Images?: MetadataExistingImageRow[] | null;
  People?: SavedPeople | null;
}
export interface MetadataSaveItemOptions {
  signal?: AbortSignal;
  reattachUserData?: boolean;
}
interface MetadataUpdatePort<Loaded extends MetadataSaveLoaded, Result extends MetadataSaveResult, Saved> {
  registry?: MetadataSaveRegistry;
  update(loaded: Loaded, result: Result, reason: number, options: MetadataSaveItemOptions): Awaitable<Saved>;
  updatePeople?(loaded: Loaded, people: SavedPeople, options: Pick<MetadataSaveItemOptions, 'signal'>): unknown;
}

export async function saveMetadataItem<Loaded extends MetadataSaveLoaded, Result extends MetadataSaveResult<Loaded['item']>, Saved>(
  updates: MetadataUpdatePort<NoInfer<Loaded>, NoInfer<Result>, Saved>,
  loaded: Loaded, result: Result, reason: number, options: MetadataSaveItemOptions = {}
) {
  const updated = { ...loaded, item: result.Item, context: { ...loaded.context,
    images: result.Images ?? loaded.context?.images ?? [] } };
  // Reject unsupported network writers before any independent save boundary.
  await validateMetadataSaves(updated, reason, updates.registry);
  const saves = await updates.update(loaded, result, reason, options);
  // Native SaveItemAsync saves and reattaches the parent before credits and
  // each person's metadata. Later failures retain already completed writes.
  if (result.People != null) {
    if (!updates.updatePeople) throw new TypeError('updates.updatePeople is not a function');
    await updates.updatePeople(loaded, result.People, { signal: options.signal });
  }
  return saves;
}
