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

const extraTypes = ['Unknown', 'Clip', 'Trailer', 'BehindTheScenes', 'DeletedScene', 'Interview', 'Scene', 'Sample',
  'ThemeSong', 'ThemeVideo', 'Featurette', 'Short'];
const apiFor = value => /^[A-Za-z]:[\\/]|^\\\\/u.test(value) ? path.win32 : path.posix;
const conflict = message => Object.assign(new Error(message), { code: 'metadata-conflict', status: 409 });

export function resolveOwnedExtraFile(candidate, { nativeType, draft }) {
  const item = newNativeItemEntity(nativeType);
  return applyNativeItemValues(item, { Path: candidate.identityPath, Name: draft.Name },
    draft.columns, draft.initialColumns, draft.data);
}

/** FindExtras resolves live entities; its first provider save creates new rows. */
export class OwnedExtraDiscovery {
  constructor({ vfs, identityMap, files, ignoreRule = new DotIgnoreRule({ vfs, identityMap }), resolveFile = resolveOwnedExtraFile,
    classifyIso = vfs && ((candidate, { signal }) => detectUdfDiscType(vfs, candidate.accessPath, { signal, version: candidate.entry.version })), logger = {} }) {
    Object.assign(this, { ignoreRule, resolveFile, classifyIso, logger });
    this.files = files ?? {
      async list(identityPath) {
        const api = apiFor(identityPath);
        const accessPath = identityMap.resolve({ identityPath, style: api === path.win32 ? 'windows' : 'posix' });
        return { ...await vfs.list(accessPath), accessPath };
      },
      stat: candidate => vfs.stat(candidate.accessPath),
    };
  }

  async find(loaded, state, { preview = false, signal } = {}) {
    const owner = loaded.item, folder = nativeContainingFolderPath(owner), api = apiFor(folder);
    const ignoreRule = preview ? this.ignoreRule.clone() : this.ignoreRule;
    if (!['VideoFile', 'Iso', 'Dvd', 'BluRay'].includes(owner.VideoType ?? 'VideoFile')) {
      throw Object.assign(new Error('Owned extra discovery requires an ordinary file or folder owner.'), { status: 501 });
    }
    const candidateFor = (identityPath, entry, accessPath) => ({ identityPath, entry, accessPath });
    const snapshots = [];
    const list = async identityPath => {
      const snapshot = await this.files.list(identityPath), accessPath = snapshot.accessPath;
      snapshots.push(snapshot);
      return { ...snapshot, candidates: snapshot.entries.map(entry => candidateFor(api.join(identityPath, entry.name), entry,
        accessPath ? path.posix.join(accessPath, entry.name) : undefined)) };
    };
    const children = await list(folder), candidates = [];
    for (const candidate of children.candidates) if (!await ignoreRule.shouldIgnore(candidate.identityPath, {
      isDirectory: candidate.entry.kind === 'directory'
    })) candidates.push(candidate);
    const ownerCandidate = { ...candidateFor(owner.Path, { name: api.basename(owner.Path), kind: owner.IsFolder ? 'directory' : 'file' }), itemId: owner.Id };
    const versions = [ownerCandidate, ...state.links.filter(link => VIDEO_TYPES.has(owner.Type) && sameId(link.ParentId, owner.Id) && Number(link.ChildType) === 2)
      .map(link => state.byId.get(idKey(link.ChildId))).filter(Boolean).map(item =>
        ({ ...candidateFor(item.Path, { name: api.basename(item.Path), kind: 'file' }), itemId: item.Id }))];
    const resolvedFiles = new Map();
    const { extras: claims } = await collectOwnedExtras(ownerCandidate, versions, candidates,
      candidate => list(candidate.identityPath), loaded.libraryRuntimeOptions?.localization, {
        ownerIsDirectory: owner.IsFolder || ['Dvd', 'BluRay'].includes(owner.VideoType),
        resolveExtra: async ({ candidate, classification, isInMixedFolder }) => {
          if (shouldIgnoreResolutionCandidate(candidate, { extraRule: classification, applicationRootPath: loaded.libraryRuntimeOptions?.programDataPath
            && apiFor(loaded.libraryRuntimeOptions.programDataPath).join(loaded.libraryRuntimeOptions.programDataPath, 'root') })
            || await ignoreRule.shouldIgnore(candidate.identityPath)) return false;
          const draft = { Name: classification.resolvedName, columns: { IsInMixedFolder: isInMixedFolder },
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
    const generatedMatchers = new Map();
    const isGeneratedExtraName = (currentName, claim, resolved) => {
      if (currentName === resolved.Name) return true;
      let matcher = generatedMatchers.get(claim.extraType);
      if (!matcher) {
        const baseName = numberedExtraName(claim.extraType, 0, localization);
        const culture = localization?.serverCulture;
        const placeholder = '\u0000';
        const template = localization?.format?.('NameExtraNumbered', [baseName, placeholder], { culture }) ?? `${baseName} ${placeholder}`;
        const escaped = template.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(placeholder, '[1-9]\\d*');
        const numbered = new RegExp(`^${escaped}$`, 'u');
        matcher = value => value === baseName || numbered.test(value);
        generatedMatchers.set(claim.extraType, matcher);
      }
      return matcher(currentName);
    };
    const extras = [], contexts = [];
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
          if (loaded.metadataConfiguration.UseFileCreationTimeForDateAdded) {
            const created = entry.created ? normalizeProbeFileDate(entry.created) : MIN_DATE;
            item.DateCreated = created === MIN_DATE ? dateText(new Date().toISOString()) : created;
          }
          item.IsLocked = /\[dontfetchmeta\]/iu.test(item.Path);
        }
        // Hydrate locks and nullable storage dates before correcting a cached
        // entity. The database snapshot remains the persisted, uncorrected row.
        const context = await loaded.loadDraftContext(item);
        contexts.push(context);
        if (claim.draft.Name && !item.LockedFields.includes('Name')
          && (!cached || isGeneratedExtraName(item.Name, claim, resolved))) {
          item.Name = claim.draft.Name;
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
        throw new AggregateError([error, ...disposeErrors], error.message, { cause: error });
      }
      throw error;
    }
  }
}
