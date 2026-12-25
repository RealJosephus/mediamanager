import type { PluginMemberLinksCapability } from '@mediamanager/plugin-sdk/metadata/member-links';
import { decodeNativeTextStream } from '@mediamanager/plugin-sdk/metadata/native-text-stream';
import { dateTicks } from '@mediamanager/plugin-sdk/library/records';
import { nativePlaylistIsFile } from '@mediamanager/plugin-sdk/library/native-path';
import { newNativeItemEntity, releaseNativeItemLinks } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { MetadataImageAssets } from '@mediamanager/plugin-sdk/metadata/image-assets';
import { fetchLocalXml, localXmlNativeTypes, localXmlTypes } from './local-xml-parser.js';
import { failureProperty, operationFailure } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { NativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import type { StorageStat } from '@mediamanager/plugin-sdk/storage/contracts';
import type { VirtualFileSystem } from '@mediamanager/plugin-sdk/storage/vfs';
import type { ImageAssetFileSystem } from '@mediamanager/plugin-sdk/metadata/image-assets';
import type { LocalXmlExternalId, LocalXmlMetadataResult } from './local-xml-parser.js';

export interface LocalXmlPathItem {
  Type?: string | null;
  NativeType?: string | null;
  Path?: string | null;
  DateLastSaved?: unknown;
}
export interface LocalXmlPathOptions { basePath?: string | null; playlistFile?: boolean | null }
export interface LocalXmlPathContext {
  localPath?: string | null;
  localRoot?: string | null;
  accessPath?: string | null;
  playlistFile?: boolean | null;
}
export interface LocalXmlProviderContext extends LocalXmlPathContext {
  signal?: AbortSignal;
  externalIdInfos?: readonly LocalXmlExternalId[] | null;
}
type Awaitable<Value> = Value | PromiseLike<Value>;
export type LocalXmlExternalIds = (item: NativeItemEntity) => Awaitable<readonly LocalXmlExternalId[] | undefined>;
type LocalXmlReadVfs = Pick<VirtualFileSystem, 'stat' | 'openRead'>;
interface LocalXmlProviderOptions {
  fileSystem?: ImageAssetFileSystem;
  vfs?: LocalXmlReadVfs;
  savePath?(item: LocalXmlPathItem, options: LocalXmlPathOptions): string;
  linkedChildren?: PluginMemberLinksCapability;
  externalIdInfos?: LocalXmlExternalIds;
}
interface LocalXmlFile extends StorageStat { filename: string; local: boolean }

const classified = (error: unknown, codes: readonly string[]) => {
  try {
    if (Array.isArray(failureProperty(error, 'errors'))) return false;
    const code = failureProperty(error, 'code');
    return typeof code === 'string' && codes.includes(code);
  }
  catch { return false; }
};
const missing = (error: unknown) => classified(error, ['not-found', 'ENOENT', 'ENOTDIR']);
const ioError = (error: unknown) => classified(error, ['not-found', 'ENOENT', 'ENOTDIR', 'io', 'unavailable', 'EIO']);

/** Native GetXmlFile performs uncancelled lookup; only parser outer iterations
 * observe cancellation. Network paths never fall back to host media files. */
export function createLocalXmlProviders({
  fileSystem, vfs, savePath, linkedChildren, externalIdInfos = () => []
}: LocalXmlProviderOptions = {}) {
  const requireVfs = () => {
    if (!vfs) throw new TypeError('Network XML reading requires a VFS implementation.');
    return vfs;
  };
  const locate = async (item: LocalXmlPathItem, context: LocalXmlProviderContext): Promise<LocalXmlFile | null> => {
    let playlistFile = context.playlistFile;
    if (item.Type === 'Playlist' && playlistFile == null && nativePlaylistIsFile(item)) {
      try {
        const info = context.localPath
          ? await assets(context).stat(context.localPath)
          : await requireVfs().stat(context.accessPath ?? '');
        playlistFile = info.kind !== 'directory';
      } catch (error) { if (!missing(error)) throw error; }
    }
    if (!savePath) throw new TypeError('The local XML provider requires a save path resolver.');
    const filename = savePath(item, { basePath: context.localPath ?? context.accessPath, playlistFile });
    try {
      const info = context.localPath ? await assets(context).stat(filename) : await requireVfs().stat(filename);
      return info.kind === 'file' ? { ...info, filename, local: context.localPath != null } : null;
    } catch (error) { if (missing(error)) return null; throw error; }
  };
  const assets = (context: LocalXmlProviderContext) => {
    if (!context.localRoot) throw new TypeError('State-local XML reading requires an authorized state root.');
    return new MetadataImageAssets({ fileSystem, stateRoots: [context.localRoot] });
  };
  const read = async function* (file: LocalXmlFile, context: LocalXmlProviderContext) {
    const handle = await (file.local ? assets(context).openRead(file.filename) : requireVfs().openRead(file.filename));
    const errors = [];
    try { yield* decodeNativeTextStream(handle.stream); }
    catch (error) { errors.push(error); }
    finally {
      try { await handle.close(); } catch (error) { errors.push(error); }
      if (errors.length) throw operationFailure(errors, 'The local XML input failed to close.');
    }
  };
  return localXmlTypes.map(type => ({
    id: `${type}XmlProvider`, name: 'Emby Xml', kind: 'local', order: 1, itemTypes: [type],
    async getMetadata(item: LocalXmlPathItem, context: LocalXmlProviderContext = {}) {
      const file = await locate(item, context);
      if (!file) return { HasMetadata: false, Item: null, People: null };
      const result: LocalXmlMetadataResult = { HasMetadata: false, Item: newNativeItemEntity(localXmlNativeTypes[type]), People: [] };
      try {
        const ids = context.externalIdInfos ?? await externalIdInfos(result.Item);
        if (!linkedChildren) throw new TypeError('Native XML members require their runtime SQL importer.');
        return await linkedChildren.withSession(session => fetchLocalXml(async () => read(file, context), { type, result,
          signal: context.signal, externalIdInfos: ids, session }));
      } catch (error) {
        if (ioError(error)) return result;
        const errors = [error];
        try { releaseNativeItemLinks(result.Item); } catch (error) { errors.push(error); }
        try { await linkedChildren?.flushReleases(); } catch (error) { errors.push(error); }
        throw operationFailure(errors, 'The local XML metadata operation failed.');
      }
    },
    async hasChanged(item: LocalXmlPathItem, context: LocalXmlProviderContext = {}) {
      const file = await locate(item, context);
      return file != null && dateTicks(file.modified) > dateTicks(item.DateLastSaved);
    }
  }));
}
