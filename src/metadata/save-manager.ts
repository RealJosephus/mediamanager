import { setTimeout as delay } from 'node:timers/promises';
import { assertVideoRepositoryPath, copyLocalAlternateMetadata, localAlternateVersionIds, loadLocalAlternateContext } from './video-repository.js';
import { cloneNativeItemEntity, releaseNativeItemLinks } from '../library/native-item-entity.js';
import { dateTicks } from '../library/records.js';
import type { MetadataExistingImageRow } from './images.js';
import type { MetadataLogger } from './contracts.js';
import type { MetadataDiscoveryItem, MetadataProvider, MetadataRegistry } from './registry.js';
import type { LocalVersionIdentity, VideoRepositoryItem } from './video-repository.js';
import type { StorageTimestamp } from '../storage/contracts.js';

export const ItemUpdateType = Object.freeze({ None: 1, MetadataImport: 2, ImageUpdate: 4, MetadataDownload: 8, MetadataEdit: 16 });
type Awaitable<Value> = Value | PromiseLike<Value>;
type DiscoveryOptions = NonNullable<Parameters<MetadataRegistry['discover']>[0]>;
export interface MetadataSaverItem extends MetadataDiscoveryItem {
  DateLastSaved?: StorageTimestamp | null;
  SaveLocalMetadata?: boolean | null;
  IsFileProtocol?: boolean | null;
}
export interface MetadataSaverContext {
  signal?: AbortSignal;
  localPath?: string | null;
  localRoot?: string | null;
  accessPath?: string | null;
  images?: MetadataExistingImageRow[] | null;
}
export interface MetadataFileSaveResult {
  path?: string;
  changed?: boolean;
  dateLastSavedFloor?: StorageTimestamp | null;
}
export interface MetadataSaveOutcome {
  saver: string;
  result?: MetadataFileSaveResult | null | void;
  error?: unknown;
}
export interface MetadataSaver extends MetadataProvider {
  isEnabledFor?(item: MetadataSaverItem, updateType: number, context: MetadataSaverContext): Awaitable<unknown>;
  getSavePath?(item: MetadataSaverItem, context: MetadataSaverContext): string | null | undefined;
  getMonitorPath?(item: MetadataSaverItem, context: MetadataSaverContext): string | null | undefined;
  validateSave?(item: MetadataSaverItem, context: MetadataSaverContext): unknown;
  save?(item: MetadataSaverItem, context: MetadataSaverContext): Awaitable<MetadataFileSaveResult | null | void>;
}
export type MetadataSaveRegistry = Pick<MetadataRegistry<MetadataSaver>, 'discover'>;
type SaverNames = readonly (string | null)[] | null;
interface MetadataSaverSelection {
  libraryOptions?: DiscoveryOptions['libraryOptions'] & { MetadataSavers?: SaverNames };
  globalOptions?: DiscoveryOptions['globalOptions'] & { DisabledMetadataSavers?: SaverNames };
  includeDisabled?: boolean;
  exists?(path: string | null | undefined): Awaitable<unknown>;
  saveLocalMetadataEnabled?: boolean;
  context?: MetadataSaverContext;
  logger?: MetadataLogger;
}
export interface MetadataSaveLoaded extends MetadataSaverSelection {
  item: MetadataSaverItem & VideoRepositoryItem;
  context: MetadataSaverContext;
  getLocalAlternateVersionIds?(prospective?: MetadataSaveLoaded['item']): Awaitable<readonly LocalVersionIdentity[]>;
  reloadMetadataContext?(id: LocalVersionIdentity): Awaitable<MetadataSaveLoaded | null | undefined>;
  previewLocalAlternateContexts?(prospective: MetadataSaveLoaded['item']): Awaitable<readonly MetadataSaveLoaded[]>;
  dispose?(): unknown;
}
export interface MetadataSaveMonitor {
  reportFileSystemChangeBeginning?(path: string): void;
  reportFileSystemChangeComplete?(path: string, refresh: boolean): void;
}
export interface MetadataSaveOptions extends MetadataSaverSelection {
  now?(): StorageTimestamp;
  monitor?: MetadataSaveMonitor;
}

export function latestDateLastSaved<Value>(...values: readonly (Value | null | undefined)[]): Value | undefined {
  let latest: Value | undefined;
  for (const value of values) if (value != null && (latest == null || dateTicks(value) > dateTicks(latest))) latest = value;
  return latest;
}

function saverNameMatches(name: string | null, saver: MetadataSaver) {
  if (name === null) throw new TypeError("Cannot read properties of null (reading 'toLowerCase')");
  return name.toLowerCase() === saver.name.toLowerCase();
}

export async function isSaverEnabled(saver: MetadataSaver, item: MetadataSaverItem, updateType: number, {
  libraryOptions = {}, globalOptions = {}, includeDisabled = false, exists, saveLocalMetadataEnabled = item.SaveLocalMetadata === true,
  context = {}, logger = { error() {} }
}: MetadataSaverSelection = {}) {
  try {
    if (!saver.isEnabledFor) throw new TypeError('saver.isEnabledFor is not a function');
    if (!await saver.isEnabledFor(item, updateType, context)) return false;
    if (includeDisabled) return true;
    if (libraryOptions.MetadataSavers == null) {
      if ((globalOptions.DisabledMetadataSavers ?? []).some(name => saverNameMatches(name, saver))) return false;
      if (!saveLocalMetadataEnabled) {
        if (updateType < ItemUpdateType.MetadataEdit || !saver.getSavePath) return false;
        const path = saver.getSavePath(item, context);
        if (!exists) throw new TypeError('exists is not a function');
        if (!await exists(path)) return false;
      }
    } else if (!libraryOptions.MetadataSavers.some(name => saverNameMatches(name, saver))) return false;
    return true;
  } catch (error) { logger.error(error, 'Error determining metadata saver availability'); return false; }
}

export async function validateMetadataSaves(loaded: MetadataSaveLoaded, updateType: number,
  registry?: MetadataSaveRegistry, ancestors: readonly string[] = []) {
  const path = assertVideoRepositoryPath(loaded.item, ancestors);
  for (const saver of loaded.item.IsFileProtocol ? registry?.discover({ ...loaded, kind: 'saver' }) ?? [] : []) {
    if (!await isSaverEnabled(saver, loaded.item, updateType, loaded)) continue;
    if (typeof saver.validateSave !== 'function') throw Object.assign(new Error(`Metadata saver '${saver.name}' cannot validate its network destination.`), { status: 501 });
    await saver.validateSave(loaded.item, loaded.context);
  }
  // D3 applies to the entire recursive repository family before parent files,
  // images, probe, credits or its first independent DB commit can change state.
  for (const reference of await localAlternateVersionIds(loaded, { preflight: true })) {
    const child = await loadLocalAlternateContext(loaded, reference);
    if (!child) continue;
    let draft: MetadataSaveLoaded | undefined;
    try {
      draft = { ...child, item: cloneNativeItemEntity(child.item), context: { ...child.context } };
      copyLocalAlternateMetadata(loaded, draft);
      await validateMetadataSaves(draft, ItemUpdateType.MetadataDownload, registry, path);
    } finally {
      if (draft) releaseNativeItemLinks(draft.item);
      await child.dispose?.();
    }
  }
  const previews = await loaded.previewLocalAlternateContexts?.(loaded.item) ?? [];
  try {
    for (const child of previews) {
      let draft: MetadataSaveLoaded | undefined;
      try {
        draft = { ...child, item: cloneNativeItemEntity(child.item), context: { ...child.context } };
        copyLocalAlternateMetadata(loaded, draft);
        await validateMetadataSaves(draft, ItemUpdateType.MetadataDownload, registry, path);
      } finally {
        if (draft) releaseNativeItemLinks(draft.item);
      }
    }
  } finally { await Promise.all(previews.map(child => child.dispose?.())); }
}

export async function saveMetadata(item: MetadataSaverItem, updateType: number, savers: readonly MetadataSaver[], {
  now = () => new Date().toISOString(), monitor = {}, logger = { error() {} }, context = {}, ...selection
}: MetadataSaveOptions = {}) {
  const applicable: MetadataSaver[] = [];
  for (const saver of savers) if (await isSaverEnabled(saver, item, updateType, { ...selection, logger, context })) applicable.push(saver);
  const outcomes: MetadataSaveOutcome[] = []; let dateLastSavedFloor: StorageTimestamp | undefined;
  for (const saver of applicable) {
    let path: string | null | undefined;
    try { path = saver.getMonitorPath ? saver.getMonitorPath(item, context) : saver.getSavePath?.(item, context); }
    catch (error) { logger.error(error, 'Error resolving metadata save path'); outcomes.push({ saver: saver.id, error }); continue; }
    try {
      if (path != null) monitor.reportFileSystemChangeBeginning?.(path);
      // The baseline intentionally uses CancellationToken.None in this manager entry point.
      if (!saver.save) throw new TypeError('saver.save is not a function');
      const result = await saver.save(item, { ...context, signal: undefined });
      // File timestamps retain submillisecond precision. Reading a truncated
      // wall clock in the write's own tick would mark this very save changed.
      // Wait for a real clock transition; preserve file times and comparisons.
      const completedTick = Date.now();
      do { await delay(1); } while (Date.now() === completedTick);
      if (result?.dateLastSavedFloor != null) {
        dateLastSavedFloor = latestDateLastSaved(dateLastSavedFloor, result.dateLastSavedFloor);
      }
      item.DateLastSaved = latestDateLastSaved(now(), dateLastSavedFloor);
      outcomes.push({ saver: saver.id, result });
    } catch (error) { logger.error(error, 'Error in metadata saver'); outcomes.push({ saver: saver.id, error }); }
    finally { if (path != null) monitor.reportFileSystemChangeComplete?.(path, false); }
  }
  return outcomes;
}
