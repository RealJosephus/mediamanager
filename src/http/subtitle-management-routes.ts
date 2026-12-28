import { BindingError, booleanValue, guidValue, integerValue, httpError, noContent, notFound, queryValue } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { decodeBase64Body } from './base64-body.js';
import { reviewedMediaWrite, type MediaRevisionEditor } from './reviewed-media-write.js';
import { withNativeFloats } from '../core/json.js';
import { failureProperty, withCleanup } from '../core/operation-failure.js';
import { lowerInvariant } from '../core/identity.js';
import { VIDEO_TYPES, idKey, nonemptyId } from '../library/records.js';
import { nativePathWithin, sameNativePath } from '../library/native-path.js';
import { internalImagePath } from '../metadata/image-paths.js';
import { subtitleDestinations, saveSubtitle, downloadSubtitle, subtitleFormats } from '../playback/subtitle-storage.js';
import { clrTrim } from '../metadata/whitespace.js';
import { searchRemoteSubtitles, readRemoteSubtitle } from '../playback/remote-subtitles.js';
import { BinaryResult } from './binary-result.js';
import { getMimeType } from './mime-types.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { SubtitleDestinationLibrary, SubtitleDestinationOptions } from '../playback/subtitle-storage.js';
import type { SubtitleExtension } from '../playback/remote-subtitles.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteParameters, RoutePolicyContext, RouteRegistrar } from './route-contracts.js';
import { subtitlePermissions } from '../users/subtitle-permissions.js';
import { permissionNames } from '../users/native.js';
import type { LyricService } from '../lyrics/service.js';

const dto = 'Jellyfin.Api.Models.SubtitleDtos.UploadSubtitleDto';
const strings = ['Language', 'Format', 'Data'];
const flags = ['IsForced', 'IsHearingImpaired'];
const root = { type: 'object', reference: 'UploadSubtitle', clrType: dto } satisfies JsonModelObjectRule;
const schema = { definitions: { UploadSubtitle: {
  defaults: Object.fromEntries([...strings.map(name => [name, '']), ...flags.map(name => [name, false])]),
  fields: Object.fromEntries([
    ...strings.map(name => [name, { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule]),
    ...flags.map(name => [name, { type: 'boolean', clrType: 'System.Boolean' } satisfies JsonModelRule]),
  ]),
  required: strings, nonEmpty: strings,
} } } satisfies JsonModelSchema;
const refreshOptions = { MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true } as const;

function bindUpload(body: unknown, source: string) {
  if (body == null) throw new BindingError('', 'A non-empty request body is required.');
  const parsed = validateJsonModel(bindJsonModel(body, { schema, root, source }), { schema, root });
  const { Language, Format, Data, IsForced, IsHearingImpaired } = parsed ?? {};
  if (typeof Language !== 'string' || typeof Format !== 'string' || typeof Data !== 'string'
    || typeof IsForced !== 'boolean' || typeof IsHearingImpaired !== 'boolean') throw new TypeError('Expected a bound subtitle upload.');
  return { Language, Format, Data, IsForced, IsHearingImpaired };
}

interface SubtitleItem { Id: string; Type: string; Path?: string | null; PrimaryVersionId?: string | null }
interface SubtitleLibrary extends SubtitleDestinationLibrary {
  withItemRecord<Result>(id: string, options: { user?: RouteAuthentication['User'] }, operation: (item: SubtitleItem) => Result): Promise<Result>;
  options: SubtitleDestinationLibrary['options'] & { expandPath?(path: string | null | undefined): string | null | undefined };
}
interface SubtitleMetadata {
  queue(id: string, options: typeof refreshOptions, priority: number): Promise<unknown>;
  refreshLiveItem(item: SubtitleItem, options: typeof refreshOptions): unknown;
}
type SubtitleErrorHandler = (error: unknown) => unknown;

async function withVisibleItem(library: SubtitleLibrary, itemId: string | undefined, auth: RouteAuthentication,
  operation: (item: SubtitleItem) => unknown, { video = false } = {}) {
  if (itemId === undefined || !nonemptyId(itemId)) throw httpError(400, "Guid can't be empty. (Parameter 'id')");
  let entered = false;
  try {
    return await library.withItemRecord(itemId, { user: auth.User }, async item => {
      entered = true;
      return video && !VIDEO_TYPES.has(item.Type) ? notFound() : operation(item);
    });
  } catch (error) {
    if (!entered && failureProperty(error, 'status') === 404) return notFound();
    throw error;
  }
}

function queueRefresh(metadata: SubtitleMetadata | undefined, item: SubtitleItem, onError: SubtitleErrorHandler) {
  if (!metadata) throw new TypeError('Subtitle metadata refresh is unavailable.');
  void metadata.queue(item.Id, refreshOptions, 0).catch(onError);
}

function editionGroup(item: SubtitleItem) {
  return idKey(nonemptyId(item.PrimaryVersionId) ? item.PrimaryVersionId : item.Id);
}

// Emby identifies the card and the selected media source separately. Both
// must be visible to the caller and belong to the same set of versions.
function withSubtitleSource(library: SubtitleLibrary, context: RouteContext, id: string | undefined,
  operation: (item: SubtitleItem) => unknown, explicitSource = context.embyClient,
  lyricOperation?: (item: SubtitleItem) => unknown) {
  return withVisibleItem(library, id, context.auth, item => {
    const source = explicitSource && guidValue(queryValue(context.query, 'mediaSourceId'), 'mediaSourceId');
    if (!VIDEO_TYPES.has(item.Type)) {
      return context.embyClient && lyricOperation && source && source === id && (item.Type === 'Audio' || item.Type === 'AudioBook')
        ? lyricOperation(item) : notFound();
    }
    if (!source || source === id) return operation(item);
    return withVisibleItem(library, source, context.auth, version =>
      editionGroup(item) === editionGroup(version) ? operation(version) : notFound(), { video: true });
  }, { video: !(context.embyClient && lyricOperation) });
}

function requiredRouteValue(value: string | undefined, name: string) {
  if (!value || !clrTrim(value)) throw new BindingError(name, 'The ' + name + ' field is required.');
  return value;
}

type SubtitleStore = Pick<PostgresStore<PostgresDatabase>, 'run'>;
interface SubtitleRouteServices {
  lyrics?: Pick<LyricService, 'deleteSidecar'>;
  store?: SubtitleStore;
  library?: SubtitleLibrary;
  metadata?: SubtitleMetadata;
  metadataEditor?: MediaRevisionEditor;
  libraryMonitor?: { reportFileSystemChangeBeginning(path: string): unknown; reportFileSystemChangeComplete(path: string, changed: boolean): unknown };
  libraryMonitorHost?: { invalidate(path: string): unknown };
  onError?: SubtitleErrorHandler;
  storage?: SubtitleDestinationOptions['storage'] & { withGeneration?<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>> };
  playback?: SubtitleDestinationOptions['playback'];
  fileSystem?: StorageFileSystem;
  plugins?: { entries(kind: 'subtitle'): readonly SubtitleExtension[] };
}

const itemId = (_query: QueryValues, params: RouteParameters) => guidValue(params.itemId, 'itemId');
const bindDeleteIndex = (query: QueryValues, params: RouteParameters) => ({ itemId: itemId(query, params), index: integerValue(params.index, 'index') });
const bindRemoteSearch = (query: QueryValues, params: RouteParameters) => ({ itemId: itemId(query, params),
  language: requiredRouteValue(params.language, 'language'), isPerfectMatch: booleanValue(queryValue(query, 'isPerfectMatch'), 'isPerfectMatch') });
const bindRemoteDownload = (query: QueryValues, params: RouteParameters) => ({ itemId: itemId(query, params),
  subtitleId: requiredRouteValue(params.subtitleId, 'subtitleId') });
const bindProviderId = (_query: QueryValues, params: RouteParameters) => requiredRouteValue(params.subtitleId, 'subtitleId');

export function registerSubtitleManagementRoutes(add: RouteRegistrar, services: SubtitleRouteServices) {
  const { store, library, metadata, libraryMonitor, libraryMonitorHost, onError = () => {} } = services;
  if (!library) return;
  const destinations = subtitleDestinations({ library, storage: services.storage, playback: services.playback,
    fileSystem: services.fileSystem, libraryMonitor, libraryMonitorHost });
  const { metadataFiles, mediaFiles } = destinations;
  const withStorageGeneration = services.storage?.withGeneration ?? (<Result>(operation: () => Result) => operation());
  const path = '/Videos/{itemId}/Subtitles';
  const delegated = ({ auth, embyClient }: RoutePolicyContext, action: 'download' | 'remove') =>
    embyClient && auth.User && !auth.IsAdministrator && subtitlePermissions(auth.User.Permissions)[action];
  const policy = (context: RoutePolicyContext) => delegated(context, 'download') ? 'Default' : 'SubtitleManagement';
  const removal = (context: RoutePolicyContext) => delegated(context, 'remove') ? 'Default' : 'RequiresElevation';
  const providers = () => services.plugins?.entries('subtitle') ?? [];
  add('POST', path, context => withVisibleItem(library, context.queryInput, context.auth, async item => {
    if (!metadata) throw httpError(503, 'Subtitle storage is unavailable.');
    const upload = context.body, format = lowerInvariant(upload.Format);
    if (!subtitleFormats.has(format)) throw httpError(400, "Unsupported subtitle format: '" + upload.Format + "'");
    const bytes = decodeBase64Body(upload.Data);
    const save = async () => { await saveSubtitle(destinations, item, upload, format, bytes, context.signal); };
    const review = reviewedMediaWrite(services.metadataEditor, context, context.queryInput);
    await (review ? review.commit(save) : save());
    queueRefresh(metadata, item, onError);
    return noContent();
  }, { video: true }), { policy: 'SubtitleManagement', body: true, bindBody: bindUpload, bodyParameter: 'body', bodyType: dto, bindQuery: itemId });

  async function removeStoredSubtitle(owner: SubtitleStore, item: SubtitleItem, index: number | undefined) {
    const stream = await owner.run(async db => (await db.rows('MediaStreamInfos', {
      where: { ItemId: item.Id, StreamType: 2, StreamIndex: index }, limit: 1,
    }))[0]);
    if (!stream) throw new RangeError('The subtitle stream was not found.');
    if (!stream.IsExternal) throw httpError(400, 'Only external subtitles can be deleted.');
    const streamPath = stream.Path;
    if (streamPath != null && typeof streamPath !== 'string') throw new TypeError('Expected the stored subtitle path.');
    const identity = library?.options.expandPath?.(streamPath) ?? streamPath;
    if (!identity || sameNativePath(identity, item.Path)) throw httpError(400, 'An external subtitle path is required.');
    const metadataPath = library?.options.metadataPath;
    const fileSystem = metadataPath && nativePathWithin(identity, internalImagePath(item, metadataPath)) ? metadataFiles : mediaFiles;
    if (!fileSystem) throw httpError(503, 'Subtitle storage is unavailable.');
    libraryMonitor?.reportFileSystemChangeBeginning(identity);
    await withCleanup(async () => {
      try { await fileSystem.unlink(identity); }
      catch (error) {
        const code = failureProperty(error, 'code');
        if (error instanceof AggregateError || code !== 'ENOENT' && code !== 'not-found') throw error;
      }
    }, [() => libraryMonitor?.reportFileSystemChangeComplete(identity, false)], 'Subtitle deletion and monitor completion failed.');
    await libraryMonitorHost?.invalidate(identity);
  }

  for (const [method, suffix] of [['DELETE', '/{index}'], ['POST', '/{index}/Delete']] as const) {
    add(method, [path + suffix, '/Items/{itemId}/Subtitles' + suffix], context => withSubtitleSource(library, context, context.queryInput.itemId, async item => {
      if (!metadata || !store) throw httpError(503, 'Subtitle storage is unavailable.');
      const remove = async () => { await withStorageGeneration(() => removeStoredSubtitle(store, item, context.queryInput.index)); };
      const review = reviewedMediaWrite(services.metadataEditor, context, idKey(item.Id));
      await (review ? review.commit(remove) : remove());
      await metadata.refreshLiveItem(item, refreshOptions);
      return noContent();
    }, context.embyClient || method === 'POST', async item => {
      // The hosted editor routes an external lyric through the media stream
      // menu. A subtitle-only delegate cannot remove a song's lyric file.
      if (!context.auth.IsAdministrator && !context.auth.User?.Permissions.some(permission =>
        permission.Kind === permissionNames.indexOf('EnableLyricManagement') && permission.Value)) throw httpError(403, 'Forbidden');
      const index = context.queryInput.index;
      if (index == null || index < 0 || !services.lyrics) return notFound();
      const review = reviewedMediaWrite(services.metadataEditor, context, idKey(item.Id));
      await services.lyrics.deleteSidecar(item, index, { signal: context.signal, commit: review?.commit });
      return noContent();
    }), { policy: removal, bindQuery: bindDeleteIndex });
  }

  const remote = '/Items/{itemId}/RemoteSearch/Subtitles';
  add('GET', remote + '/{language}', context => withSubtitleSource(library, context, context.queryInput.itemId, async item => {
    const forced = context.embyClient ? booleanValue(queryValue(context.query, 'isForced'), 'isForced') : undefined;
    const impaired = context.embyClient ? booleanValue(queryValue(context.query, 'isHearingImpaired'), 'isHearingImpaired') : undefined;
    const active = providers();
    if (!active.length) return [];
    const results = await searchRemoteSubtitles(active, item, context.queryInput, {}, { signal: context.signal, onError });
    if (!context.embyClient) return results;
    return results.flatMap(({ Forced, HearingImpaired, ...row }) => {
      if (forced !== undefined && forced !== Forced || impaired !== undefined && impaired !== HearingImpaired) return [];
      return [withNativeFloats({ ...row, IsForced: Forced, IsHearingImpaired: HearingImpaired,
        Language: row.ThreeLetterISOLanguageName }, ['CommunityRating', 'FrameRate'])];
    });
  }), { policy, bindQuery: bindRemoteSearch });
  add('POST', remote + '/{subtitleId}', context => withSubtitleSource(library, context, context.queryInput.itemId, async item => {
    const review = reviewedMediaWrite(services.metadataEditor, context, idKey(item.Id));
    // Keep provider I/O outside the write lock. Recheck the reviewed item
    // after the download, just before committing the new file.
    await review?.check();
    try {
      if (context.embyClient && (!metadata || !store)) throw httpError(503, 'Subtitle storage is unavailable.');
      const saved = await downloadSubtitle(destinations, providers(), item, context.queryInput.subtitleId, context.signal, review?.commit);
      if (context.embyClient && metadata && store) {
        await metadata.refreshLiveItem(item, refreshOptions);
        const tracks = await store.run(db => db.rows('MediaStreamInfos', { where: { ItemId: item.Id, StreamType: 2 } }));
        const added = tracks.find(track => track.IsExternal && typeof track.Path === 'string'
          && sameNativePath(saved, library.options.expandPath?.(track.Path) ?? track.Path));
        return { NewIndex: added?.StreamIndex ?? null };
      }
      queueRefresh(metadata, item, onError);
    } catch (error) {
      if (review || context.embyClient) throw error;
      onError(error);
    }
    return noContent();
  }), { policy, bindQuery: bindRemoteDownload });
  add('GET', '/Providers/Subtitles/Subtitles/{subtitleId}', async context => {
    const result = await readRemoteSubtitle(providers(), context.queryInput, context.signal);
    const format = typeof result.format === 'string' && /^[a-z0-9]+$/iu.test(result.format) ? result.format.toLowerCase() : '';
    const contentType = ['ass', 'ssa', 'srt', 'sub', 'smi', 'sami', 'ttml', 'vtt', 'idx', 'sup'].includes(format)
      ? getMimeType('file.' + format) : 'application/octet-stream';
    return BinaryResult.bytes(result.bytes, contentType, {
      headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment' },
    });
  }, { policy, bindQuery: bindProviderId });
}
