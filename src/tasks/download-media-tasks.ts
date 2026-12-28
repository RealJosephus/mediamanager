import { md5Guid } from '../core/identity.js';
import { quoteIdentifier as q } from '../database/model.js';
import { decodeNativeTextBytes, nativeTextBytes } from '../database/native-text.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { itemLibraryOptions } from '../library/options.js';
import { downloadMissingSubtitles, hasMissingSubtitles, type AutomaticSubtitleOptions, type AutomaticSubtitleStream } from '../playback/automatic-subtitles.js';
import { idKey, sameId } from '../library/records.js';
import { movieNativeType } from '../library/video-file-resolver.js';
import type { downloadSubtitle } from '../playback/subtitle-storage.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { probeCompleteMedia, probeFileProtocol } from '../storage/probe-lifecycle.js';
import { identityPathStyle } from '../storage/uri.js';
import { StorageError } from '../storage/errors.js';
import { nativeGuid } from '../users/native.js';
import { LyricAlreadyPresent, lyricRefreshOptions, type LyricDownloadOptions } from '../lyrics/mutations.js';
import { ScheduledTaskWorker } from './refresh-library-task.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
import type { SubtitleExtension } from '../playback/remote-subtitles.js';
import type { SubtitleDestinationOptions } from '../playback/subtitle-storage.js';
import type { ScheduledTaskOperation, ScheduledTaskWorkerOptions } from './refresh-library-task.js';

const tasks = {
  DownloadLyrics: { type: 'MediaBrowser.Providers.Lyric.LyricScheduledTask', resource: 'TaskDownloadMissingLyrics',
    name: 'Download missing lyrics', description: 'Downloads lyrics for songs', provider: 'lyric', mediaType: 'Audio',
    itemTypes: ['MediaBrowser.Controller.Entities.Audio.Audio'] },
  DownloadSubtitles: { type: 'MediaBrowser.Providers.MediaInfo.SubtitleScheduledTask', resource: 'TaskDownloadMissingSubtitles',
    name: 'Download missing subtitles', description: 'Searches the internet for missing subtitles based on metadata configuration.',
    provider: 'subtitle', mediaType: 'Video', itemTypes: [movieNativeType, 'MediaBrowser.Controller.Entities.TV.Episode'] },
} as const;

type DownloadTaskKey = keyof typeof tasks;
type DownloadTaskDefinition = typeof tasks[DownloadTaskKey];
type DownloadTaskItem = NativeItemEntity & Parameters<typeof downloadSubtitle>[2] & Parameters<typeof probeCompleteMedia>[0];
type DownloadTaskDatabase = Pick<PostgresDatabase, 'client' | 'rows' | 'schemaName'>;
type ReportError = NonNullable<ScheduledTaskWorkerOptions['onError']>;
type DownloadRefreshOptions = Partial<ReturnType<typeof lyricRefreshOptions>> & { signal: AbortSignal };
type DownloadLibraryOptions = AutomaticSubtitleOptions & { DisabledLyricFetchers?: readonly (string | null)[] | null };
interface DownloadMediaSource { Id?: string | null; MediaStreams?: readonly (AutomaticSubtitleStream | null)[] | null }
type DownloadMediaLibrary = SubtitleDestinationOptions['library'] & {
  getPhysicalScanRoots(options: { signal: AbortSignal }): readonly DownloadTaskItem[] | PromiseLike<readonly DownloadTaskItem[]>;
  getMediaSources(itemId: string, options: { signal: AbortSignal }): readonly DownloadMediaSource[] | PromiseLike<readonly DownloadMediaSource[]>;
  withItemRecord<Result>(itemId: string, options: { signal: AbortSignal }, visit: (item: DownloadTaskItem) => Result): Result | PromiseLike<Result>;
};
interface DownloadMediaServices extends SubtitleDestinationOptions {
  store: Pick<PostgresStore<DownloadTaskDatabase>, 'run'>;
  library: DownloadMediaLibrary;
  lyrics: {
    search(item: DownloadTaskItem, input: { signal: AbortSignal; isAutomated: true; libraryOptions: DownloadLibraryOptions }):
      readonly { Id: string }[] | PromiseLike<readonly { Id: string }[]>;
    download(item: DownloadTaskItem, id: string, input: LyricDownloadOptions & { signal: AbortSignal }): unknown;
  };
  metadata?: { refreshLiveItem(item: DownloadTaskItem, options: DownloadRefreshOptions): unknown };
  plugins: { entries(kind: 'lyric'): readonly { name: string }[]; entries(kind: 'subtitle'): readonly SubtitleExtension[] };
  runBackground<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>>;
}

function refreshDownloadedMedia(services: DownloadMediaServices, item: DownloadTaskItem, options: DownloadRefreshOptions) {
  const metadata = services.metadata;
  if (metadata == null) throw new TypeError(`Cannot read properties of ${metadata} (reading 'refreshLiveItem')`);
  return metadata.refreshLiveItem(item, options);
}

// A provider can take much longer than a local scan. Do not retain a
// database connection during that interval or save on a replaced edition.
async function guardDownload(services: DownloadMediaServices, item: DownloadTaskItem, signal: AbortSignal) {
  const read = async () => (await services.store.run(db => db.rows('BaseItems', {
    columns: ['Path', 'Data', 'DateModified'], where: { Id: item.Id }, limit: 1,
  }), { signal }))[0];
  const original = await read();
  if (!original) throw new StorageError('not-found', 'Media item removed before download.');
  const vfs = services.playback?.vfs ?? services.storage?.vfs;
  const identity = services.playback?.identityMap ?? services.storage?.identityMap;
  const path = item.Path;
  const resolve = () => path && probeFileProtocol(item)
    ? identity?.resolve({ itemId: item.Id, identityPath: path, style: identityPathStyle(path) }) : undefined;
  const access = resolve();
  const version = access && vfs?.capabilities(access).reliableVersion === true
    ? (await vfs.stat(access, { signal })).version : undefined;
  return async () => {
    signal.throwIfAborted();
    const current = await read();
    if (!current || current.Path !== original.Path || current.Data !== original.Data || current.DateModified !== original.DateModified
      || resolve() !== access || version != null && access && (await vfs!.stat(access, { signal })).version !== version) {
      throw new StorageError('version-changed', 'Media changed during sidecar download.');
    }
  };
}

async function downloadLyrics(services: DownloadMediaServices, item: DownloadTaskItem, options: DownloadLibraryOptions, signal: AbortSignal) {
  const existing = () => services.store.run(db => db.rows('MediaStreamInfos', {
    columns: ['StreamIndex'], where: { ItemId: item.Id, StreamType: 5 }, limit: 1,
  }), { signal });
  if ((await existing()).length) return;
  const checkVersion = await guardDownload(services, item, signal);
  const [result] = await services.lyrics.search(item, { signal, isAutomated: true, libraryOptions: options });
  signal.throwIfAborted();
  if (!result) return;
  try {
    const downloaded = await services.lyrics.download(item, result.Id, {
      signal, onlyIfMissing: true, async commit(write) {
        await checkVersion();
        if ((await existing()).length) throw new LyricAlreadyPresent('Lyrics were indexed during download.');
        await write();
      },
    });
    if (!downloaded) return;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof LyricAlreadyPresent)) throw error;
  }
  await refreshDownloadedMedia(services, item, { ...lyricRefreshOptions(), signal });
}

async function downloadSubtitles(services: DownloadMediaServices, item: DownloadTaskItem, options: DownloadLibraryOptions,
  providers: readonly SubtitleExtension[], signal: AbortSignal, onError: ReportError) {
  const languages = options.SubtitleDownloadLanguages;
  if (!languages?.length || item.VideoType && item.VideoType !== 'VideoFile' || !probeCompleteMedia(item)) return;
  const sources = await services.library.getMediaSources(item.Id, { signal });
  signal.throwIfAborted();
  const streams = sources.find(source => sameId(source.Id, item.Id))?.MediaStreams ?? [];
  const all = sources.flatMap(source => source.MediaStreams ?? []);
  if (!hasMissingSubtitles(options, all)) return;
  const checkVersion = await guardDownload(services, item, signal);
  const downloaded = await downloadMissingSubtitles(services, providers, item, options, streams, signal, onError, checkVersion);
  if (downloaded) await refreshDownloadedMedia(services, item, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true, signal });
}

async function downloadCandidateIds(database: DownloadTaskDatabase, definition: DownloadTaskDefinition, rootId: string, after?: string) {
  const sql = nativeTextSql(database.schemaName);
  const { rows } = await database.client.query<{ Id: Buffer }>({
    text: `SELECT "Id" FROM ${q(database.schemaName)}."BaseItems"
      WHERE "MediaType" = $1 AND "IsVirtualItem" IS FALSE
        AND ${sql.guidKey('"TopParentId"')} = $2 AND "PrimaryVersionId" IS NULL
        AND "Type" = ANY($3::bytea[])
        AND ("ChannelId" IS NULL OR ${sql.guidKey('"ChannelId"')} = '00000000000000000000000000000000')
        ${definition.provider === 'lyric' ? 'AND "OwnerId" IS NULL' : ''}
        AND ($4::bytea IS NULL OR "Id" > $4)
      ORDER BY "Id" LIMIT 100`,
    values: [nativeTextBytes(definition.mediaType), rootId, definition.itemTypes.map(type => nativeTextBytes(type)),
      after === undefined ? null : nativeTextBytes(after)],
  });
  return rows.map(({ Id }) => decodeNativeTextBytes(Id, 'runtime'));
}

async function downloadMissing(services: DownloadMediaServices, definition: DownloadTaskDefinition,
  { signal, reportProgress }: ScheduledTaskOperation, onError: ReportError) {
  const selection = definition.provider === 'lyric'
    ? { kind: 'lyric' as const, providers: services.plugins.entries('lyric') }
    : { kind: 'subtitle' as const, providers: services.plugins.entries('subtitle') };
  const { kind, providers } = selection;
  if (!providers.length) { reportProgress(100); return; }
  const roots = await services.library.getPhysicalScanRoots({ signal });
  for (const [index, root] of roots.entries()) {
    signal.throwIfAborted();
    const options: DownloadLibraryOptions = await itemLibraryOptions(services.library, root);
    signal.throwIfAborted();
    const lyrics = kind === 'lyric';
    const disabled = (lyrics ? options.DisabledLyricFetchers : options.DisabledSubtitleFetchers) ?? [];
    if (providers.every(provider => disabled.some(name => ordinalIgnoreCaseEquals(name, provider.name)))
      || !lyrics && !options.SubtitleDownloadLanguages?.length) continue;
    const rootId = idKey(nativeGuid(root.Id));
    let after: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const ids = await services.store.run(db => downloadCandidateIds(db, definition, rootId, after), { signal });
      if (!ids.length) break;
      for (const Id of ids) {
        signal.throwIfAborted();
        try {
          const item = await services.library.withItemRecord(Id, { signal }, record => record);
          if (lyrics) await downloadLyrics(services, item, options, signal);
          else await downloadSubtitles(services, item, options, providers, signal, onError);
        } catch (error) { signal.throwIfAborted(); onError(error); }
      }
      after = ids.at(-1);
    }
    reportProgress(100 * (index + 1) / roots.length);
  }
  reportProgress(100);
}

export class DownloadMediaTaskWorker extends ScheduledTaskWorker {
  constructor({ key, services, onError = () => {}, ...options }: ScheduledTaskWorkerOptions & { key: DownloadTaskKey; services: DownloadMediaServices }) {
    const definition = tasks[key];
    super({ ...options, onError,
      definition: { key, id: md5Guid(definition.type), nameKey: definition.resource, name: definition.name,
        descriptionKey: definition.resource + 'Description', description: definition.description, categoryKey: 'TasksLibraryCategory',
        category: 'Library', defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 864_000_000_000n }] },
      run: operation => services.runBackground(() => downloadMissing(services, definition, operation, onError)),
    });
  }
}
