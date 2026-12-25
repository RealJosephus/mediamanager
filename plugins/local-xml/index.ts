import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';
import type { ManagedFileContext, ManagedFileSink } from '@mediamanager/plugin-sdk/metadata/contract';
import type { PluginMemberLinksCapability } from '@mediamanager/plugin-sdk/metadata/member-links';
import type { NativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import path from 'node:path';
import { StorageError, requireCapability } from '@mediamanager/plugin-sdk/storage/errors';
import { ItemUpdateType } from '@mediamanager/plugin-sdk/metadata/save-manager';
import { nativePlaylistIsFile } from '@mediamanager/plugin-sdk/library/native-path';
import { createLocalXmlProviders } from './local-xml-provider.js';
import { directFileXmlSink, networkXmlSpool, validateXmlSpoolRoot } from '@mediamanager/plugin-sdk/metadata/local-xml-sinks';
import { MetadataImageAssets } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { failureProperty, operationFailure } from '@mediamanager/plugin-sdk/core/operation-failure';
import { localXmlType, streamLocalXml } from './local-xml-writer.js';
import type { ImageAssetFileSystem } from '@mediamanager/plugin-sdk/metadata/image-assets';
import type { LocalXmlType } from './local-xml-parser.js';
import type { LocalXmlExternalIds, LocalXmlPathContext, LocalXmlPathItem, LocalXmlPathOptions } from './local-xml-provider.js';
import type { LocalXmlSpoolFileSystem } from '@mediamanager/plugin-sdk/metadata/local-xml-sinks';
import type { LocalXmlStreamContext, LocalXmlWriteItem } from './local-xml-writer.js';
import type { StorageCapabilities, StorageTimestamp, StorageWriteOptions } from '@mediamanager/plugin-sdk/storage/contracts';
import type { VirtualFileSystem } from '@mediamanager/plugin-sdk/storage/vfs';

export { streamLocalXml } from './local-xml-writer.js';

interface LocalXmlPluginItem extends LocalXmlWriteItem, LocalXmlPathItem {
  Id?: string;
  LinkedChildren?: unknown;
  SupportsLocalMetadata?: unknown;
}
type LocalXmlFileSystem = LocalXmlSpoolFileSystem & ImageAssetFileSystem;
type LocalXmlVfs = Pick<VirtualFileSystem, 'stat' | 'openRead' | 'write'> & {
  capabilities(path: string): Partial<Pick<StorageCapabilities, 'create' | 'replace' | 'conditionalWrite' | 'atomicReplace'>>;
};
interface LocalXmlPluginOptions {
  vfs?: LocalXmlVfs;
  fileSystem?: LocalXmlFileSystem;
  externalIdInfos?: LocalXmlExternalIds;
  spoolRoot?: string | null;
  linkedChildren?: PluginMemberLinksCapability;
}
interface LocalXmlSaveContext<Item extends LocalXmlPluginItem> extends LocalXmlPathContext, LocalXmlStreamContext<Item> {
  signal?: AbortSignal;
  spoolRoot?: string | null;
  vfsWriteOptions?: StorageWriteOptions;
  saveMetadataHidden?: boolean;
  expandPath?(value: string): unknown;
}
type LocalXmlDestination = { kind: 'local'; path: string }
  | { kind: 'vfs'; path: string; spoolRoot: string; options: StorageWriteOptions };
interface LocalXmlSerializationContext<Item extends LocalXmlPluginItem> extends LocalXmlStreamContext<Item> {
  spoolRoot?: string | null;
  fileSystem?: LocalXmlSpoolFileSystem;
}

const providerName = 'Emby Xml';


const apiFor = (value: string | null | undefined) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value ?? '') ? path.win32 : path.posix;

function isPlaylistFile(item: LocalXmlPathItem, value: string | null | undefined, override: boolean | null | undefined) {
  if (override != null) return override === true;
  if (localXmlType(item) !== 'Playlist') return false;
  if (typeof value !== 'string') throw new TypeError('Local XML metadata requires a playlist path.');
  const api = apiFor(value);
  return api.extname(value) !== ''
    && nativePlaylistIsFile(item.Type === 'Playlist' ? item : { ...item, Type: 'Playlist' });
}

/** Native BoxSetXmlSaver/PlaylistXmlSaver destination using an identity,
 * state-local or VFS access base path supplied by the owning context. */
export function localXmlSavePath(item: LocalXmlPathItem, { basePath = item?.Path, playlistFile }: LocalXmlPathOptions = {}) {
  if (typeof basePath !== 'string' || !basePath) throw new TypeError('Local XML metadata requires an item path.');
  const type = localXmlType(item), api = apiFor(basePath);
  if (type === 'BoxSet') return api.join(basePath, 'collection.xml');
  if (type !== 'Playlist') throw new TypeError(`Unsupported local XML saver type: ${type}`);
  if (!isPlaylistFile(item, basePath, playlistFile)) return api.join(basePath, 'playlist.xml');
  const extension = api.extname(basePath);
  return basePath.slice(0, basePath.length - extension.length) + '.xml';
}

function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const unsafe = (message: string) => new StorageError('permission-denied', message);

async function localDestination(item: LocalXmlPathItem, context: LocalXmlPathContext, localPath: string,
  fileSystem: LocalXmlFileSystem): Promise<LocalXmlDestination> {
  if (typeof context.localRoot !== 'string' || !path.isAbsolute(context.localRoot)) {
    throw unsafe('State-local XML metadata requires an absolute authorized root.');
  }
  const root = path.resolve(context.localRoot), base = path.resolve(localPath);
  const target = path.resolve(localXmlSavePath(item, { basePath: base, playlistFile: context.playlistFile }));
  if (!within(root, base) || !within(root, target)) throw unsafe('Local XML metadata escapes its authorized state root.');
  const playlistFile = isPlaylistFile(item, base, context.playlistFile);
  const container = playlistFile ? path.dirname(base) : base;
  const baseInfo = await fileSystem.lstat(base);
  if (baseInfo.isSymbolicLink() || (playlistFile ? !baseInfo.isFile() : !baseInfo.isDirectory())) {
    throw unsafe('Local XML metadata requires a non-symbolic item path of the expected kind.');
  }
  if (playlistFile) {
    const containerInfo = await fileSystem.lstat(container);
    if (!containerInfo.isDirectory() || containerInfo.isSymbolicLink()) {
      throw unsafe('Local XML metadata requires a non-symbolic containing directory.');
    }
  }
  const [actualRoot, actualContainer] = await Promise.all([fileSystem.realpath(root), fileSystem.realpath(container)]);
  if (!within(actualRoot, actualContainer)) throw unsafe('Local XML metadata resolves outside its authorized state root.');
  try {
    const info = await fileSystem.lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw unsafe('Local XML metadata destination must be a regular non-symbolic file.');
    if (!within(actualRoot, await fileSystem.realpath(target))) throw unsafe('Local XML metadata destination resolves outside its authorized state root.');
  } catch (error) {
    const code = failureProperty(error, 'code');
    if (code !== 'ENOENT' && code !== 'not-found') throw error;
  }
  return { kind: 'local', path: target };
}

function destinationPath(item: LocalXmlPathItem, context: LocalXmlPathContext) {
  if (context.localPath != null) return localXmlSavePath(item, {
    basePath: context.localPath, playlistFile: context.playlistFile
  });
  if (typeof context.accessPath !== 'string' || !context.accessPath.startsWith('/')) {
    throw new TypeError('Local XML metadata requires an absolute VFS access path or a state-local path.');
  }
  return localXmlSavePath(item, { basePath: context.accessPath, playlistFile: context.playlistFile });
}


export function createLocalXmlPlugin({
  vfs, fileSystem, externalIdInfos, spoolRoot, linkedChildren
}: LocalXmlPluginOptions = {}) {
  if (!fileSystem || typeof fileSystem.lstat !== 'function' || typeof fileSystem.realpath !== 'function'
    || typeof fileSystem.open !== 'function' || typeof fileSystem.stat !== 'function') {
    throw new TypeError('Local XML metadata requires a filesystem with direct file handles.');
  }
  const requireVfs = () => {
    if (!vfs || typeof vfs.capabilities !== 'function' || typeof vfs.write !== 'function') {
      throw new TypeError('Network local XML metadata requires a VFS implementation.');
    }
    return vfs;
  };
  const validateDestination = async <Item extends LocalXmlPluginItem>(item: Item, context: LocalXmlSaveContext<Item> = {}): Promise<LocalXmlDestination> => {
    if (context.localPath != null) return localDestination(item, context, context.localPath, fileSystem).catch((error: unknown) => {
      const details = failureProperty(failureProperty(error, 'cause'), 'details');
      if (failureProperty(details, 'reason') === 'link') throw unsafe(String(failureProperty(error, 'message')));
      throw error;
    });
    const storage = requireVfs();
    const target = destinationPath(item, context), capabilities = storage.capabilities(target);
    requireCapability({ capabilities }, 'create');
    requireCapability({ capabilities }, 'replace');
    const options = context.vfsWriteOptions ?? {};
    if (options.ifMatch !== undefined) requireCapability({ capabilities }, 'conditionalWrite');
    if (options.atomic === true) requireCapability({ capabilities }, 'atomicReplace');
    return { kind: 'vfs', path: target,
      spoolRoot: await validateXmlSpoolRoot(context.spoolRoot ?? spoolRoot, fileSystem), options };
  };
  const save = async <Item extends LocalXmlPluginItem>(item: Item, context: LocalXmlSaveContext<Item> = {}) => {
    const destination = await validateDestination(item, context);
    const output = destination.kind === 'local'
      ? { kind: 'local' as const, file: await directFileXmlSink(destination.path, fileSystem, context.saveMetadataHidden === true) }
      : { kind: 'vfs' as const, file: await networkXmlSpool(destination.spoolRoot, fileSystem) };
    const errors: unknown[] = [];
    let uploadFailed = false, uploadError: unknown;
    try { await streamLocalXml(item, output.file.sink, {
        ...context, playlistFile: isPlaylistFile(item, item.Path, context.playlistFile),
        prepareLinkedXmlItems: context.prepareLinkedXmlItems ?? (linkedChildren && ((value: Item) =>
          linkedChildren.snapshot(value.LinkedChildren, { parentId: value.Id, expandPath: context.expandPath })))
    }); } catch (error) { errors.push(error); }
    if (destination.kind === 'vfs' && output.kind === 'vfs' && vfs) {
      // Native preparation failures still commit their bounded partial frame.
      try { await output.file.upload(vfs, destination.path, { overwrite: true, ...destination.options, metadataHidden: context.saveMetadataHidden === true }); }
      catch (error) { errors.push(error); uploadFailed = true; uploadError = error; }
    }
    try { if (output.kind === 'vfs') await output.file.dispose(); else await output.file.close(); }
    catch (error) { errors.push(error); }
    if (errors.length) {
      const failure = operationFailure(errors, 'The local XML save could not be completed.');
      if (uploadFailed && errors.length > 1 && failure instanceof AggregateError) Object.assign(failure, { frameCommitError: uploadError });
      throw failure;
    }
    const result: { path: string; changed: boolean; dateLastSavedFloor?: StorageTimestamp | null } = { path: destination.path, changed: true };
    // DateLastSaved must cover the actual closed file, not a wall-clock sample
    // that can precede the filesystem's final modification timestamp.
    if (destination.kind === 'local') {
      if (typeof context.localRoot !== 'string') throw unsafe('State-local XML metadata requires an absolute authorized root.');
      const saved = await new MetadataImageAssets({ fileSystem, stateRoots: [context.localRoot] }).stat(destination.path);
      result.dateLastSavedFloor = saved.modified;
    }
    return result;
  };
  const provider = (id: string, itemType: LocalXmlType) => ({
    id, name: providerName, kind: 'saver' as const, itemTypes: [itemType], save,
    validateSave: validateDestination,
    getSavePath: (item: LocalXmlPluginItem, context: LocalXmlPathContext = {}) => destinationPath(item, context),
    getMonitorPath: (item: LocalXmlPluginItem, context: LocalXmlPathContext = {}) => localXmlSavePath(item, { playlistFile: context.playlistFile }),
    isEnabledFor: (item: LocalXmlPluginItem, _updateType?: number) => item.SupportsLocalMetadata === true && localXmlType(item) === itemType
  });
  const boxSet = provider('BoxSetXmlSaver', 'BoxSet');
  boxSet.isEnabledFor = (item, updateType) => item.SupportsLocalMetadata === true && localXmlType(item) === 'BoxSet'
    && Number(updateType) >= ItemUpdateType.MetadataDownload;
  const playlist = {
    ...provider('PlaylistXmlSaver', 'Playlist'),
    managedFileName: 'playlist.xml',
    async writeManagedFile(item: NativeItemEntity, sink: ManagedFileSink, context: ManagedFileContext) {
      if (!linkedChildren) throw new TypeError('Managed XML files require the member snapshot service.');
      const { signal, expandPath } = context;
      const write = (bytes: Uint8Array) => { signal?.throwIfAborted(); return sink.write(bytes); };
      await streamLocalXml(item, { write }, {
        playlistFile: false, getPeople: () => context.getPeople(),
        prepareLinkedXmlItems: () => linkedChildren.snapshot(item.LinkedChildren, { parentId: item.Id, expandPath }),
      });
      signal?.throwIfAborted();
    },
  };
  playlist.isEnabledFor = (item, updateType) => item.SupportsLocalMetadata === true && localXmlType(item) === 'Playlist'
    && Number(updateType) >= ItemUpdateType.MetadataImport;
  return { id: 'local-xml', name: providerName, providers: [boxSet, playlist,
    ...createLocalXmlProviders({ fileSystem, vfs, linkedChildren, savePath: localXmlSavePath, externalIdInfos })] };
}

/** Prepare one bounded state-owned stream. The caller must close it in finally. */
export async function serializeLocalXml<Item extends LocalXmlPluginItem>(item: Item, context: LocalXmlSerializationContext<Item> = {}) {
  const root = await validateXmlSpoolRoot(context.spoolRoot, context.fileSystem);
  if (!context.fileSystem) throw new TypeError('Network XML saves require a filesystem for their state spool.');
  const output = await networkXmlSpool(root, context.fileSystem);
  try {
    await streamLocalXml(item, output.sink, { ...context,
      playlistFile: isPlaylistFile(item, item.Path, context.playlistFile) });
    return await output.prepare();
  } catch (error) {
    const errors = [error];
    try { await output.dispose(); } catch (error) { errors.push(error); }
    throw operationFailure(errors, 'The local XML frame could not be prepared.');
  }
}

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ metadataEnabled, metadata, metadataFiles, fileSystem, memberLinks }) => {
    if (!metadataEnabled || !fileSystem || !memberLinks) return;
    await context.register('metadata', createLocalXmlPlugin({
      fileSystem, vfs: metadataFiles?.vfs, spoolRoot: metadataFiles?.spoolRoot,
      linkedChildren: memberLinks, externalIdInfos: metadata?.externalIdInfos,
    }));
  });
}
