import path from 'node:path';
import { MIN_DATE, VIDEO_TYPES, dateText, idKey, sameId } from './records.js';
import { nativeGuid } from '../users/native.js';
import { nativeContainingFolderPath, sameNativePath } from './native-path.js';
import { collectOwnedExtras, numberedExtraName, resolveVideoSourceFields } from './video-file-resolver.js';
import { detectUdfDiscType } from '../storage/udf-disc-type.js';
import { audioNativeType } from './audio-item-resolver.js';
import { applyNativeItemValues, cloneNativeItemEntity, newNativeItemEntity } from './native-item-entity.js';
import { DotIgnoreRule } from './dot-ignore-rule.js';
import { shouldIgnoreResolutionCandidate } from './resolution-ignore.js';
import { normalizeProbeFileDate } from '../storage/probe-lifecycle.js';
import { failureProperty } from '../core/operation-failure.js';
import type { MetadataLoaded, MetadataPathScope } from '../metadata/loaded-context.js';
import type { OwnedMetadataContext } from '../metadata/owned-item-lifecycle.js';
import type { MetadataRefreshLoaded } from '../metadata/refresh-host.js';
import type { MetadataLogger } from '../metadata/contracts.js';
import type { StorageDirectoryEntry, StorageRequest, StorageStat } from '../storage/contracts.js';
import type { VirtualFileSystem } from '../storage/vfs.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';

type Awaitable<Result> = Result | PromiseLike<Result>;
type CandidateEntry = Pick<StorageDirectoryEntry, 'name' | 'kind' | 'version'>;
interface ExtraCandidate { identityPath: string; entry: CandidateEntry; accessPath?: string; itemId?: string }
interface ExtraSnapshot { entries: readonly CandidateEntry[]; accessPath?: string; deletionSafe: boolean }
interface ExtraFileAccess {
  list(identityPath: string): Awaitable<ExtraSnapshot>;
  stat(candidate: ExtraCandidate): Awaitable<Pick<StorageStat, 'kind' | 'size' | 'modified' | 'created'>>;
}
interface ExtraDraft {
  Name: string;
  columns: { IsInMixedFolder: boolean };
  initialColumns?: { ProductionYear: number };
  data?: Record<string, unknown>;
}
interface ExtraClaim { primary: ExtraCandidate; owner: ExtraCandidate; nativeType: string; extraType: number; draft: ExtraDraft }
export interface ExtraClassifierInput {
  candidate: ExtraCandidate;
  classification: { nativeType: string; resolvedName: string; resolvedYear?: number | null; ruleType?: string; ruleToken?: string };
  isInMixedFolder: boolean;
}
type DiscoveryContext = Pick<OwnedMetadataContext, 'item' | 'getNewItemId' | 'versionItemCache' | 'loadDraftContext'> &
  Pick<MetadataRefreshLoaded, 'metadataConfiguration'> & { libraryRuntimeOptions?: MetadataPathScope['libraryRuntimeOptions'] };
type DiscoveryState = Awaited<ReturnType<OwnedMetadataContext['loadLibraryState']>>;
interface ExtraResolveOptions { nativeType: string; draft: ExtraDraft; preview?: boolean; loaded?: DiscoveryContext }
type ExtraFileResolver = (candidate: ExtraCandidate, options: ExtraResolveOptions) => Awaitable<NativeItemEntity | null | undefined>;
type IsoClassifier = (candidate: ExtraCandidate, options: StorageRequest) => ReturnType<typeof detectUdfDiscType>;
interface DiscoveryOptions {
  vfs?: VirtualFileSystem;
  identityMap?: IdentityAccessMap;
  files?: ExtraFileAccess;
  ignoreRule?: DotIgnoreRule;
  resolveFile?: ExtraFileResolver;
  classifyIso?: IsoClassifier;
  logger?: Partial<MetadataLogger>;
}

const extraTypes = ['Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample',
  'ThemeSong', 'ThemeVideo', 'Featurette', 'Short'];
const apiFor = (value: string) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value) ? path.win32 : path.posix;
const conflict = (message: string) => Object.assign(new Error(message), { code: 'metadata-conflict', status: 409 });
const itemPath = (value: string | null | undefined) => {
  if (value == null) throw new TypeError('An owned extra requires a native file path.');
  return value;
};
const candidateAccessPath = (candidate: ExtraCandidate) => {
  if (candidate.accessPath === undefined) throw new TypeError('An owned extra requires a mapped storage path.');
  return candidate.accessPath;
};

export function resolveOwnedExtraFile(candidate: Pick<ExtraCandidate, 'identityPath'>, { nativeType, draft }: ExtraResolveOptions) {
  const item = newNativeItemEntity(nativeType);
  return applyNativeItemValues(item, { Path: candidate.identityPath, Name: draft.Name },
    draft.columns, draft.initialColumns, draft.data);
}

/** FindExtras resolves live entities; its first provider save creates new rows. */
export class OwnedExtraDiscovery {
  declare readonly ignoreRule: DotIgnoreRule;
  declare readonly resolveFile: ExtraFileResolver;
  declare readonly classifyIso: IsoClassifier | undefined;
  declare readonly logger: Partial<MetadataLogger>;
  readonly files: ExtraFileAccess;
  constructor({ vfs, identityMap, files, ignoreRule = new DotIgnoreRule({ vfs, identityMap }), resolveFile = resolveOwnedExtraFile,
    classifyIso = vfs && ((candidate, { signal }) => detectUdfDiscType(vfs, candidateAccessPath(candidate), { signal, version: candidate.entry.version })), logger = {} }: DiscoveryOptions) {
    Object.assign(this, { ignoreRule, resolveFile, classifyIso, logger });
    this.files = files ?? {
      async list(identityPath) {
        const api = apiFor(identityPath);
        if (!identityMap) throw new TypeError("Cannot read properties of undefined (reading 'resolve')");
        const accessPath = identityMap.resolve({ identityPath, style: api === path.win32 ? 'windows' : 'posix' });
        if (!vfs) throw new TypeError("Cannot read properties of undefined (reading 'list')");
        return { ...await vfs.list(accessPath), accessPath };
      },
      stat: candidate => {
        if (!vfs) throw new TypeError("Cannot read properties of undefined (reading 'stat')");
        return vfs.stat(candidateAccessPath(candidate));
      },
    };
  }

  async find(loaded: DiscoveryContext, state: DiscoveryState, { preview = false, signal }: StorageRequest & { preview?: boolean } = {}) {
    const owner = loaded.item, folder = nativeContainingFolderPath(owner), api = apiFor(String(folder));
    const ignoreRule = preview ? this.ignoreRule.clone() : this.ignoreRule;
    if (!['VideoFile', 'Iso', 'Dvd', 'BluRay'].some(type => type === (owner.VideoType ?? 'VideoFile'))) {
      throw Object.assign(new Error('Owned extra discovery requires an ordinary file or folder owner.'), { status: 501 });
    }
    const candidateFor = (identityPath: string, entry: CandidateEntry, accessPath?: string): ExtraCandidate => ({ identityPath, entry, accessPath });
    const snapshots: ExtraSnapshot[] = [];
    const list = async (identityPath: string) => {
      const snapshot = await this.files.list(identityPath), accessPath = snapshot.accessPath;
      snapshots.push(snapshot);
      return { ...snapshot, candidates: snapshot.entries.map(entry => candidateFor(api.join(identityPath, entry.name), entry,
        accessPath ? path.posix.join(accessPath, entry.name) : undefined)) };
    };
    const children = await list(itemPath(folder)), candidates: ExtraCandidate[] = [];
    for (const candidate of children.candidates) if (!await ignoreRule.shouldIgnore(candidate.identityPath, {
      isDirectory: candidate.entry.kind === 'directory'
    })) candidates.push(candidate);
    const ownerPath = itemPath(owner.Path);
    const ownerCandidate = { ...candidateFor(ownerPath, { name: api.basename(ownerPath), kind: owner.IsFolder ? 'directory' : 'file' }), itemId: owner.Id };
    const versions = [ownerCandidate, ...state.links.filter(link => VIDEO_TYPES.has(owner.Type) && sameId(link.ParentId, owner.Id) && Number(link.ChildType) === 2)
      .map(link => state.byId.get(idKey(link.ChildId))).filter(item => item != null).map(item => {
        const currentPath = itemPath(item.Path);
        return { ...candidateFor(currentPath, { name: api.basename(currentPath), kind: 'file' }), itemId: item.Id };
      })];
    const resolvedFiles = new Map<string, NativeItemEntity>();
    const { extras: claims }: { extras: ExtraClaim[] } = await collectOwnedExtras(ownerCandidate, versions, candidates,
      (candidate: ExtraCandidate) => list(candidate.identityPath), loaded.libraryRuntimeOptions?.localization, {
        ownerIsDirectory: owner.IsFolder || owner.VideoType === 'Dvd' || owner.VideoType === 'BluRay',
        resolveExtra: async ({ candidate, classification, isInMixedFolder }: ExtraClassifierInput) => {
          if (shouldIgnoreResolutionCandidate(candidate, { extraRule: classification, applicationRootPath: loaded.libraryRuntimeOptions?.programDataPath
            && apiFor(loaded.libraryRuntimeOptions.programDataPath).join(loaded.libraryRuntimeOptions.programDataPath, 'root') })
            || await ignoreRule.shouldIgnore(candidate.identityPath)) return false;
          const draft: ExtraDraft = { Name: classification.resolvedName, columns: { IsInMixedFolder: isInMixedFolder },
            ...(classification.resolvedYear == null ? {} : { initialColumns: { ProductionYear: classification.resolvedYear } }),
            ...(classification.nativeType === audioNativeType ? {} : { data: {
              ...await resolveVideoSourceFields(candidate, { classifyIso: this.classifyIso, logger: this.logger, signal }),
              LocalAlternateVersions: []
            } }) };
          if (api.extname(candidate.identityPath).toLowerCase() === '.strm') {
            draft.data = { ...draft.data, IsShortcut: true };
          }
          const item = await this.resolveFile(candidate, { nativeType: classification.nativeType, draft, preview, loaded });
          if (item) resolvedFiles.set(candidate.identityPath, item);
          return Boolean(item);
        }
      });
    const localization = loaded.libraryRuntimeOptions?.localization;
    const generatedMatchers = new Map<number, (value: NativeItemEntity['Name']) => boolean>();
    const isGeneratedExtraName = (currentName: NativeItemEntity['Name'], claim: ExtraClaim, resolved: NativeItemEntity) => {
      if (currentName === resolved.Name) return true;
      let matcher = generatedMatchers.get(claim.extraType);
      if (!matcher) {
        const baseName = numberedExtraName(claim.extraType, 0, localization);
        const formatOptions: { culture?: string; namespace?: string } = { culture: localization?.serverCulture };
        const placeholder = '\u0000';
        const template = localization?.format?.('NameExtraNumbered', [baseName, placeholder], formatOptions) ?? `${baseName} ${placeholder}`;
        const escaped = template.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(placeholder, '[1-9]\\d*');
        const numbered = new RegExp(`^${escaped}$`, 'u');
        matcher = value => value === baseName || numbered.test(String(value));
        generatedMatchers.set(claim.extraType, matcher);
      }
      return matcher(currentName);
    };
    const extras: { item: NativeItemEntity; context: MetadataLoaded; ownerId: string; created: boolean }[] = [];
    const contexts: MetadataLoaded[] = [];
    try {
      for (const claim of claims) {
        const resolved = resolvedFiles.get(claim.primary.identityPath);
        if (!resolved) continue;
        const id = nativeGuid(loaded.getNewItemId(claim.primary.identityPath, claim.nativeType));
        if (sameId(id, owner.Id)) throw conflict('An extra cannot resolve to its owner identity.');
        const cached = loaded.versionItemCache.get(idKey(id)) ?? state.byId.get(idKey(id));
        const item = cached ? preview ? cloneNativeItemEntity(cached) : cached : resolved;
        if (cached && (item.NativeType !== claim.nativeType || !sameNativePath(item.Path, claim.primary.identityPath))) {
          throw conflict('The resolved extra identity belongs to a different media item.');
        }
        if (!cached) {
          const entry = await this.files.stat(claim.primary);
          if (entry.kind !== 'file') throw conflict('The resolved extra is no longer a file.');
          // Transport timestamps use the same 100 ns/offset boundary as probing.
          item.Id = id; item.Size = entry.size ?? null; item.DateModified = normalizeProbeFileDate(entry.modified ?? MIN_DATE);
          if (loaded.metadataConfiguration == null) {
            throw new TypeError(`Cannot read properties of ${loaded.metadataConfiguration} (reading 'UseFileCreationTimeForDateAdded')`);
          }
          if (loaded.metadataConfiguration.UseFileCreationTimeForDateAdded) {
            const created = entry.created ? normalizeProbeFileDate(entry.created) : MIN_DATE;
            item.DateCreated = created === MIN_DATE ? dateText(new Date().toISOString()) : created;
          }
          item.IsLocked = /\[dontfetchmeta\]/iu.test(String(item.Path));
        }
        // Hydrate locks and nullable storage dates before correcting a cached
        // entity. The database snapshot remains the persisted, uncorrected row.
        const context = await loaded.loadDraftContext(item);
        contexts.push(context);
        if (claim.draft.Name) {
          const fields = item.LockedFields;
          if (!Array.isArray(fields) && typeof fields !== 'string') {
            throw new TypeError('An owned extra requires its hydrated metadata locks.');
          }
          if (!fields.includes('Name') && (!cached || isGeneratedExtraName(item.Name, claim, resolved))) item.Name = claim.draft.Name;
        }
        const type = extraTypes[claim.extraType];
        if (item.ExtraType == null || item.ExtraType === 'Unknown' || type !== 'Unknown') item.ExtraType = type;
        item.IsInMixedFolder = claim.draft.columns.IsInMixedFolder;
        const ownerId = claim.owner.itemId;
        if (!ownerId) throw conflict('The resolved extra owner version disappeared.');
        extras.push({ item, context, ownerId, created: !cached });
        // FindExtras does not register a newly resolved entity. A cancelled or
        // failed first save must still make GetItemById report it as absent.
        if (!preview && cached) loaded.versionItemCache.set(idKey(item.Id), item);
      }
      return { extras, deletionSafe: snapshots.every(snapshot => snapshot.deletionSafe) };
    } catch (error) {
      const disposeErrors = [];
      for (const context of contexts) {
        try { await context.dispose(); }
        catch (disposeError) { disposeErrors.push(disposeError); }
      }
      if (disposeErrors.length) {
        const message = failureProperty(error, 'message');
        throw new AggregateError([error, ...disposeErrors], message === undefined ? undefined : `${message}`, { cause: error });
      }
      throw error;
    }
  }
}
