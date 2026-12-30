import path from 'node:path';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { sameId } from './records.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveTvConfigurationStore } from '../core/live-tv-configuration-store.js';
import type { DtoQuery } from './dto.js';
import type { StorageStat } from '../storage/contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { ChannelReadAccess } from './channel-service.js';
import type { NativeItemEntity } from './native-item-entity-contracts.js';
import type { LiveTvRecordingQuery } from './postgres-live-tv-recordings-query.js';

type Work<Result> = Result | PromiseLike<Result>;
type RecordingQuery = LiveTvRecordingQuery & Pick<DtoQuery, 'fields' | 'enableimages' | 'enableuserdata' | 'enableimagetypes' | 'imagetypelimit'>;
type RecordingList = { Items: readonly object[]; TotalRecordCount: number; StartIndex: number };
type RecordingUserOptions = { user?: UserSnapshot | null };
type RecordingReadOptions = RecordingUserOptions & { signal?: AbortSignal };
type RecordingChannelAdmission = ChannelReadAccess;
interface RecordingLibrary {
  resolveLiveTvRecordingFolders(paths: readonly string[], options: { user: UserSnapshot | null; includeDtos?: true; signal?: AbortSignal }):
    Work<{ folderIds: readonly string[]; Items: readonly object[] }>;
  queryLiveTvRecordings(input: RecordingQuery, options: { user: UserSnapshot; folderIds: readonly string[]; signal?: AbortSignal }): Work<RecordingList>;
  getItem(id: string, options: RecordingReadOptions): Work<object | null | undefined>;
  channels?: { admitOperation(): RecordingChannelAdmission };
  getDeletionItem(id: string, options: RecordingUserOptions & { channelAccess?: RecordingChannelAdmission; checkCanDelete: false }):
    Work<{ item: NativeItemEntity } | null | undefined>;
  deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: false }, user: undefined, notify: undefined, channelAccess?: RecordingChannelAdmission):
    Work<unknown>;
}
interface RecordingServiceOptions {
  liveTv: Pick<LiveTvConfigurationStore, 'admitRead'>;
  library: RecordingLibrary;
  mediaAssets: { stat(identity: string, options?: { signal?: AbortSignal }): Work<Pick<StorageStat, 'kind'>> };
  dataPath: string;
}

const absent = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'not-found', 'not-directory',
  'unmapped-path', 'invalid-path', 'permission-denied', 'authentication-required']);
const nonempty = (value: unknown): value is string => typeof value === 'string' && clrTrim(value) !== '';
const empty = (startIndex?: number): RecordingList => ({ Items: [], TotalRecordCount: 0, StartIndex: startIndex ?? 0 });
const structuralTypes = new Set(['UserRootFolder', 'AggregateFolder', 'CollectionFolder', 'UserView', 'BasePluginFolder', 'PlaylistsFolder']);
function pathWithinRecordingRoot(candidate: string | null | undefined, root: string) {
  if (!nonempty(candidate) || !nonempty(root)) return false;
  const candidateKey = ordinalIgnoreCaseKey(candidate).replaceAll('\\', '/');
  const rootKey = ordinalIgnoreCaseKey(root).replaceAll('\\', '/').replace(/\/+$/u, '');
  if (!rootKey) return candidateKey.startsWith('/');
  return candidateKey === rootKey || (candidateKey.startsWith(rootKey) && candidateKey[rootKey.length] === '/');
}

/** Read and remove existing media without admitting a recording executor. */
export class LiveTvRecordingsService {
  declare readonly liveTv: RecordingServiceOptions['liveTv'];
  declare readonly library: RecordingLibrary;
  declare readonly mediaAssets: RecordingServiceOptions['mediaAssets'];
  declare readonly dataPath: string;

  constructor({ liveTv, library, mediaAssets, dataPath }: Partial<RecordingServiceOptions> = {}) {
    if (typeof liveTv?.admitRead !== 'function' || !library || typeof mediaAssets?.stat !== 'function'
      || !path.isAbsolute(dataPath ?? '')) {
      throw new TypeError('Recording reads require live configuration, a library and mapped directory access.');
    }
    Object.assign(this, { liveTv, library, mediaAssets, dataPath });
  }

  async #exists(identity: string | null | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!nonempty(identity) || identity.includes('\0')) return false;
    try { return (await this.mediaAssets.stat(identity, { signal })).kind === 'directory'; }
    catch (error) { if (absent.has(failureProperty(error, 'code'))) return false; throw error; }
  }

  async #paths(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const read = this.liveTv.admitRead();
    try {
      const defaultPath = async () => {
        signal?.throwIfAborted();
        const configuration = (await read.getConfiguration())!;
        return nonempty(configuration.RecordingPath) ? configuration.RecordingPath : path.join(this.dataPath, 'livetv', 'recordings');
      };
      const result = [];
      if (await this.#exists(await defaultPath(), signal)) result.push(await defaultPath());
      for (const name of ['MovieRecordingPath', 'SeriesRecordingPath'] as const) {
        signal?.throwIfAborted();
        const candidate = (await read.getConfiguration())![name];
        if (nonempty(candidate) && !ordinalIgnoreCaseEquals(candidate, await defaultPath()) && await this.#exists(candidate, signal)) result.push(candidate);
      }
      signal?.throwIfAborted();
      return [...new Set(result)];
    } finally { read.release(); }
  }

  async getRecordings(input: RecordingQuery = {}, { user = null, signal }: RecordingReadOptions = {}) {
    if (!user) return empty(input.startindex);
    const { folderIds } = await this.library.resolveLiveTvRecordingFolders(await this.#paths(signal), { user, signal });
    if (!folderIds.length) return empty(input.startindex);
    return this.library.queryLiveTvRecordings(input, { user, signal, folderIds });
  }

  async getFolders({ user = null, signal }: RecordingReadOptions = {}) {
    const { Items } = await this.library.resolveLiveTvRecordingFolders(await this.#paths(signal), { user, signal, includeDtos: true });
    return { Items, TotalRecordCount: Items.length, StartIndex: 0 };
  }

  getRecording(id: string, { user = null, signal }: RecordingReadOptions = {}) { return this.library.getItem(id, { user, signal }); }

  async deleteRecording(id: string, { user = null }: RecordingUserOptions = {}) {
    const channelAccess = this.library.channels?.admitOperation();
    try {
      const target = await this.library.getDeletionItem(id, { user, channelAccess, checkCanDelete: false });
      if (!target) return false;
      const item = target.item;
      // SEC-2: never allow LiveTvManagement recording deletion to remove structural
      // library roots, folders, or arbitrary non-recording library items.
      if (item.IsFolder || structuralTypes.has(item.Type)) return false;
      const paths = await this.#paths();
      const { folderIds } = paths.length
        ? await this.library.resolveLiveTvRecordingFolders(paths, { user })
        : { folderIds: [] as readonly string[] };
      const inRecordingFolder = folderIds.some(folderId => sameId(item.TopParentId, folderId) || sameId(item.ParentId, folderId))
        || paths.some(root => pathWithinRecordingRoot(item.Path, root));
      if (!inRecordingFolder) return false;
      // LiveTvManagement authorizes this action. Its native controller does not
      // consult CanDelete and always retains the source media file.
      await this.library.deleteItem(item, { DeleteFileLocation: false }, undefined, undefined, channelAccess);
      return true;
    } finally { await channelAccess?.release(); }
  }
}
