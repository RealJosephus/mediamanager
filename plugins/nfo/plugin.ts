import { decodeNativeText } from '@mediamanager/plugin-sdk/core/native-text';
import { configuredNfoUserId, defaultNfoConfiguration } from './configuration.js';
import type { ReadNfoConfiguration } from './configuration.js';
import { nfoPaths, nfoMonitorPath, nfoHasChanged } from './paths.js';
import type { NfoPathContext, NfoPathItem } from './paths.js';
import { parseNfoAsync } from './parser.js';
import type { NfoParseOptions } from './parser.js';
import { serializeNfo } from './saver.js';
import type { NfoSaveItem, NfoSaveOptions } from './saver.js';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { readNfoSaveXml } from './partial-xml.js';
import { applyNfoUserData, applyNfoUserDataEntry } from './user-data-import.js';
import type { NfoUserDataServices } from './user-data-import.js';
import type { NfoItem, NfoParseResult, NfoUserDataImport } from './types.js';
import { StorageError, requireCapability } from '@mediamanager/plugin-sdk/storage/errors';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import type { StorageCapabilities, StorageRequest } from '@mediamanager/plugin-sdk/storage/contracts';
import type { VirtualFileSystem } from '@mediamanager/plugin-sdk/storage/vfs';

type NfoStorage = Pick<VirtualFileSystem, 'stat' | 'openRead' | 'write' | 'capabilities'>;
type NfoFileLookup = NfoPathContext & StorageRequest;
type NfoSaveContext = NfoSaveOptions & NfoFileLookup & { saveMetadataHidden?: boolean };

interface NfoReadContext extends NfoFileLookup, Omit<NfoParseOptions, 'images'> {
  images?: readonly unknown[];
  imageAssets?: { stat(value: string, options: { literalIdentity: boolean }): unknown };
}

interface NfoSnapshot {
  bytes: Buffer;
  version?: string | null;
}

export interface NfoPluginOptions extends Pick<NfoUserDataServices, 'users' | 'userData'>, Pick<NfoSaveOptions, 'spoolRoot' | 'fileSystem'> {
  vfs: NfoStorage;
  getConfiguration?: ReadNfoConfiguration;
  logger?: {
    error(error: unknown, message: string, fields?: { Path?: string | null }): unknown;
    warn?(message: string): unknown;
  };
}

const types = { Movie: 'Movie', Video: 'Video', MusicVideo: 'MusicVideo', Series: 'Series', Season: 'Season', Episode: 'Episode', MusicAlbum: 'Album', MusicArtist: 'Artist' };
const saverTypes: readonly (readonly [string, string[]])[] = [
  ['Movie', ['Movie', 'Video', 'MusicVideo']], ['Series', ['Series']], ['Season', ['Season']],
  ['Episode', ['Episode']], ['Album', ['MusicAlbum']], ['Artist', ['MusicArtist']],
];
const maxNfoBytes = 64 * 1024 * 1024;
const nfoTooLarge = () => new StorageError('invalid-response', 'The NFO file exceeds the supported size.');

function errorCode(error: unknown, requireValue = false): unknown {
  if (requireValue && error == null) throw new TypeError(`Cannot read properties of ${error} (reading 'code')`);
  const failure: Readonly<Record<string, unknown>> = Object(error);
  return failure.code;
}

function cleanupFailure(primary: unknown, cleanup: unknown, message: string): AggregateError {
  const diagnostic: Readonly<Record<string, unknown>> = Object(primary);
  return Object.assign(new AggregateError([primary, cleanup], message, { cause: primary }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => diagnostic[key] !== undefined).map(key => [key, diagnostic[key]])));
}

async function readSnapshot(vfs: NfoStorage, path: string, signal?: AbortSignal): Promise<NfoSnapshot> {
  const handle = await vfs.openRead(path, { signal });
  let failure: { error: unknown } | undefined;
  try {
    if (handle.totalSize != null && Number(handle.totalSize) > maxNfoBytes) throw nfoTooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of handle.stream) {
      signal?.throwIfAborted();
      size += chunk.byteLength;
      if (size > maxNfoBytes) throw nfoTooLarge();
      chunks.push(Buffer.from(chunk));
    }
    signal?.throwIfAborted();
    return { bytes: Buffer.concat(chunks, size), version: handle.version };
  }
  catch (error) { failure = { error }; throw error; }
  finally {
    try { await handle.close(); }
    catch (cleanup) { throw failure ? cleanupFailure(failure.error, cleanup, 'NFO read and resource cleanup failed.') : cleanup; }
  }
}
const read = async (vfs: NfoStorage, path: string, signal?: AbortSignal) => (await readSnapshot(vfs, path, signal)).bytes;

function requireNfoWrite(capabilities: StorageCapabilities, previous?: { version?: string | null } | null): void {
  if (!previous || !previous.version || !capabilities.conditionalWrite) requireCapability({ capabilities }, 'create');
  if (previous) requireCapability({ capabilities }, 'replace');
}

export function createNfoPlugin({ vfs, getConfiguration = defaultNfoConfiguration, users, userData, spoolRoot, fileSystem, logger = { error() {} } }: NfoPluginOptions) {
  const locate = async (item: NfoPathItem, context?: NfoFileLookup) => {
    for (const path of nfoPaths(item, context)) {
      try { const entry = await vfs.stat(path, { signal: context?.signal }); if (entry.kind === 'file') return { path, ...entry }; }
      catch (error) { if (errorCode(error, true) !== 'not-found') throw error; }
    }
    return null;
  };
  const getMetadata = async <Item extends NfoPathItem & Pick<NfoItem, 'IndexNumber'>>(item: Item, context: NfoReadContext = {}): Promise<NfoParseResult | { HasMetadata: false }> => {
    const file = await locate(item, context);
    if (!file) return { HasMetadata: false };
    try {
      const xml = decodeNativeText(await read(vfs, file.path, context.signal));
      let applied = 0;
      const onUserDataImport = userData && (users?.exists || userData.userExists)
        ? async (entry: NfoUserDataImport) => { if (await applyNfoUserDataEntry(entry, { getConfiguration, users, userData })) applied++; }
        : undefined;
      // Native DirectoryService receives the literal NFO value. On Windows a
      // file URI therefore does not alias its decoded filesystem path.
      const imageAssets = context.imageAssets;
      const localImageStat = imageAssets
        ? async (value: string) => {
          const literalIdentity = /^file:/iu.test(value);
          try { return await imageAssets.stat(value, { literalIdentity }); }
          catch (error) {
            const code = errorCode(error, true);
            if (code === 'not-found' || code === 'ENOENT' || code === 'ENOTDIR') return null;
            if (code === 'unmapped-path' || code === 'invalid-path') {
              if (!literalIdentity) logger.warn?.(`Skipping unmapped or invalid local NFO image path: ${value}`);
              return null;
            }
            throw error;
          }
        }
        : undefined;
      // BaseNfoProvider and BaseVideoNfoProvider parse into newly-created
      // MetadataResult collections. Existing library images are considered
      // later by the refresh host and must not suppress NFO image discovery.
      const result = await parseNfoAsync(xml, { type: item.Type, indexNumber: item.IndexNumber, getConfiguration, ...context,
        images: [], remoteImages: [], localImageCandidates: [], onUserDataImport, localImageStat });
      if (onUserDataImport) result.UserDataImportsAppliedCount = applied;
      return result;
    }
    catch (error) {
      if (!(error instanceof AggregateError)) {
        const code = errorCode(error);
        if (code === 'io' || code === 'not-found' || code === 'unavailable' || code === 'ENOENT' || code === 'EIO') return { HasMetadata: false };
      }
      throw error;
    }
  };
  const prepareSave = async (item: NfoSaveItem, context: NfoSaveContext = {}) => {
    const path = nfoPaths(item, context)[0];
    const snapshot = async () => {
      try { return await readSnapshot(vfs, path, context.signal); }
      catch (error) { if (error instanceof AggregateError || errorCode(error) !== 'not-found') throw error; return null; }
    };
    const before = await snapshot();
    const original = before?.bytes;
    const document = original ? readNfoSaveXml(decodeNativeText(original)) : null;
    if (document) {
      // Independent callers must supply the same authoritative collections as the runtime host.
      const root = document.root;
      const missing: string[] = [];
      if (root) {
        if (root.children.some((node) => ['actor', 'director', 'writer', 'credits'].includes(node.name)) && !Object.hasOwn(context, 'people') && typeof context.getPeople !== 'function') missing.push('people');
        if (getConfiguration().SaveImagePathsInNfo && root.children.find(node => node.name === 'art')?.children.length && !Object.hasOwn(context, 'images')) missing.push('images');
        if (root.children.find(node => node.name === 'fileinfo')?.children.find(node => node.name === 'streamdetails')?.children.length && !Object.hasOwn(context, 'mediaStreams')) missing.push('mediaStreams');
        if (item.Type === 'MusicAlbum' && root.children.some(node => node.name === 'track') && !Object.hasOwn(context, 'tracks')) missing.push('tracks');
        if (item.Type === 'MusicArtist' && root.children.some(node => node.name === 'album') && !Object.hasOwn(context, 'albums')) missing.push('albums');
        if (clrTrim(configuredNfoUserId(getConfiguration().UserId)) && root.children.some((node) => ['watched', 'playcount', 'lastplayed', 'resume', 'isuserfavorite', 'userrating'].includes(node.name)) && !Object.hasOwn(context, 'userData') && typeof context.getUserData !== 'function') missing.push('userData');
      }
      if (missing.length) {
        throw Object.assign(new Error(`NFO save requires authoritative metadata context: ${missing.join(', ')}.`), { code: 'metadata-context-required' });
      }
    }
    const prepared = await serializeNfo(item, { getConfiguration, spoolRoot, fileSystem, ...context, existingDocument: document, existingPath: path, logger });
    try {
    context.signal?.throwIfAborted();
    let same=original!=null&&BigInt(original.length)===prepared.size;
    if (same && original) {
      let offset = 0;
      for await (const bytes of prepared.stream()) {
        if (!bytes.equals(original.subarray(offset, offset + bytes.length))) { same = false; break; }
        offset += bytes.length;
      }
    }
    const changed = !same;
    const capabilities = changed ? vfs.capabilities(path) : null;
    if (capabilities) requireNfoWrite(capabilities, before);
    if(!changed)await prepared.close();
    return { path, changed, close:()=>prepared.close(),
      async apply() {
       let failure: { error: unknown } | undefined;
       try {
        if (!capabilities) return { path, changed: false };
        const current = await snapshot();
        if (Boolean(current) !== Boolean(before) || current && (!original || !current.bytes.equals(original))) {
          throw new StorageError('version-changed', 'The NFO file changed before saving.');
        }
        await vfs.write(path, prepared.stream(), { signal: context.signal, overwrite: Boolean(before), size: prepared.size,
          ...(capabilities.atomicReplace && { atomic: true }),
          metadataHidden: context.saveMetadataHidden === true,
          ...(before?.version && capabilities.conditionalWrite ? { ifMatch: before.version } : {}) });
        return { path, changed: true };
       } catch (error) { failure = { error }; throw error; }
       finally {
         try { await prepared.close(); }
         catch (cleanup) { throw failure ? cleanupFailure(failure.error, cleanup, 'NFO save and resource cleanup failed.') : cleanup; }
       }
      }
    };
    } catch(error) {
      try { await prepared.close(); }
      catch (cleanup) { throw cleanupFailure(error, cleanup, 'NFO preparation and resource cleanup failed.'); }
      throw error;
    }
  };
  const save = async (item: NfoSaveItem, context: NfoSaveContext = {}) => (await prepareSave(item, context)).apply();
  const validateSave = async (item: NfoSaveItem, context: NfoSaveContext = {}) => {
    const path = nfoPaths(item, context)[0], capabilities = vfs.capabilities(path);
    if (capabilities.create && capabilities.replace) return;
    let previous: Awaited<ReturnType<NfoStorage['stat']>> | undefined;
    try { previous = await vfs.stat(path, { signal: context.signal }); }
    catch (error) { if (errorCode(error, true) !== 'not-found') throw error; }
    requireNfoWrite(capabilities, previous);
  };
  const hasChanged = async (item: NfoPathItem & Pick<NfoItem, 'DateLastSaved'>, context: NfoFileLookup = {}) => {
    const file = await locate(item, context);
    return file ? nfoHasChanged(file.modified, item.DateLastSaved) : false;
  };
  type Provider = { id: string; name: 'Nfo'; itemTypes: string[] } & (
    | { kind: 'local'; getMetadata: typeof getMetadata; hasChanged?: typeof hasChanged;
      applySideEffects?(result: NfoParseResult, context?: Omit<NfoUserDataServices, 'getConfiguration'>):
        { applied: number; ignored: number } | Promise<{ applied: number; ignored: number }> }
    | { kind: 'saver'; save: typeof save; prepareSave: typeof prepareSave; validateSave: typeof validateSave;
      getSavePath(item: NfoSaveItem, context?: NfoFileLookup): string; getMonitorPath: typeof nfoMonitorPath;
      isEnabledFor(item: NfoSaveItem, updateType: number, context?: NfoFileLookup): Promise<boolean> }
  );
  type UserDataSaved = { SaveReason: string; Item: NfoSaveItem };
  type SaveMetadata = (item: NfoSaveItem, updateType: 'MetadataDownload', savers: string[]) => unknown;
  const providers: Provider[] = [];
  const plugin = {
    id: 'nfo', name: 'Nfo', configurationKey: 'xbmcmetadata', get configuration() { return getConfiguration(); }, locate, getMetadata, save, providers,
    hasChanged, userDataSaveReasons: ['PlaybackFinished', 'TogglePlayed', 'UpdateUserRating'],
    shouldHandleUserDataSaved(event: UserDataSaved): boolean {
      return plugin.userDataSaveReasons.includes(event.SaveReason) && Boolean(clrTrim(configuredNfoUserId(getConfiguration().UserId)));
    },
    async onUserDataSaved(event: UserDataSaved, saveMetadata: SaveMetadata): Promise<boolean> {
      if (!plugin.shouldHandleUserDataSaved(event) || !event.Item.IsFileProtocol || !event.Item.SupportsLocalMetadata) return false;
      try { await saveMetadata(event.Item, 'MetadataDownload', ['Nfo']); return true; }
      catch (error) { logger.error(error, 'Error saving metadata', { Path: event.Item.Path ?? event.Item.Name }); return false; }
    },
  };
  for (const [type, name] of Object.entries(types)) plugin.providers.push({ id: `${name}NfoProvider`, name: 'Nfo', kind: 'local', itemTypes: [type], getMetadata });
  plugin.providers.push({ id: 'SeriesNfoSeasonProvider', name: 'Nfo', kind: 'local', itemTypes: ['Season'], getMetadata: (item, context) => getMetadata(item, { ...context, seriesSeason: true }) });
  for (const [name, configuredTypes] of saverTypes) {
    const itemTypes = [...configuredTypes];
    plugin.providers.push({
      id: `${name}NfoSaver`, name: 'Nfo', kind: 'saver', itemTypes, save, prepareSave, validateSave,
      getSavePath: (item, context) => nfoPaths(item, context)[0],
      getMonitorPath: nfoMonitorPath,
      isEnabledFor: async (item, updateType, context) => {
        if (!item.SupportsLocalMetadata || !itemTypes.includes(item.Type)) return false;
        if (name === 'Movie' && item.ExtraType != null) return false;
        if (updateType >= (getConfiguration().SaveImagePathsInNfo ? ItemUpdateType.ImageUpdate : ItemUpdateType.MetadataDownload)) return true;
        if (name !== 'Season' || updateType < ItemUpdateType.MetadataImport) return false;
        try { return (await vfs.stat(nfoPaths(item, context)[0])).kind === 'file'; }
        catch (error) { if (errorCode(error, true) === 'not-found') return false; throw error; }
      },
    });
  }
  for (const provider of plugin.providers.filter(provider => provider.kind === 'local')) {
    provider.hasChanged = (item, context) => plugin.hasChanged(item, provider.id === 'SeriesNfoSeasonProvider' ? { ...context, seriesSeason: true } : context);
    provider.applySideEffects = (result, context) => result.UserDataImportsApplied
      ? { applied: result.UserDataImportsAppliedCount ?? 0, ignored: (result.UserDataImports?.length ?? 0) - (result.UserDataImportsAppliedCount ?? 0) }
      : applyNfoUserData(result, { ...context, getConfiguration });
  }
  return plugin;
}
