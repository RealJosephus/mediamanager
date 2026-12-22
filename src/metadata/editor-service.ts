import path from 'node:path';
import { loadLocalizationData } from '../core/localization-data.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { nativeContainsSubPath } from '../library/native-path.js';
import { idKey, libraryError, nonemptyId } from '../library/records.js';
import { parentChainForItem } from '../library/collection-membership.js';
import { rootCollectionType } from '../library/root-collection-type.js';
import { loadPostgresMetadataRows } from '../library/postgres-library-query.js';
import { clrTrim } from './whitespace.js';
import { metadataEditRevision } from './edit-revision.js';
import type { ContentTypeOverride, ServerConfigurationStore, ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { Localization } from '../core/i18n.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';
import type { LibraryState } from '../library/records.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { MetadataStore } from './persistence.js';
import type { MetadataDiscoveryItem, MetadataProvider, MetadataRegistry } from './registry.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
interface EditorProjectionItem {
  Type: string;
  NativeType?: string | null;
  Path?: string | null;
  IsFolder?: boolean;
  IsStacked?: boolean;
  AdditionalParts?: readonly unknown[] | null;
  IsPlaceHolder?: boolean;
  VideoType?: string | number | null;
  CollectionType?: unknown;
  IsVirtualItem?: boolean;
  ChannelId?: string | null;
  IsMovie?: boolean;
}
interface ExternalIdInfo { Name: string; Key: string; Type: string | null }
interface ExternalIdProvider extends MetadataProvider { getExternalIdInfo?(): ExternalIdInfo }
type ExternalIdItem = MetadataDiscoveryItem & { IsMovie?: boolean | null };
type EditorState = LibraryState<PostgresDatabase>;
type ContentTypeLibrary = Parameters<typeof rootCollectionType<EditorState>>[0];
export interface MetadataEditorLibrary extends ContentTypeLibrary {
  store: Pick<MetadataStore, 'run' | 'serializeWrites'>;
  options: { externalUrlRegistry?: Pick<MetadataRegistry<ExternalIdProvider>, 'discover'> };
  load(db: PostgresDatabase, user: UserSnapshot | null, options: { includeUserData: false; baseRows: readonly object[] }): Awaitable<EditorState>;
  isItemVisible(item: NativeItemEntity, user: UserSnapshot, state: EditorState): Awaitable<boolean>;
}
type EditorConfiguration = Pick<ServerConfigurationValues, 'ContentTypes' | 'MetadataCountryCode'>;
interface EditorServiceOptions {
  library?: MetadataEditorLibrary;
  configuration?: EditorConfiguration;
  configurationStore?: Pick<ServerConfigurationStore, 'updateContentTypes'>;
  localization?: Pick<Localization, 'text' | 'context'>;
  localizationData?: ReturnType<typeof loadLocalizationData>;
}
interface EditorRequestOptions { user?: UserSnapshot | null }

const knownItemTypes = new Set([
  'AggregateFolder', 'Audio', 'AudioBook', 'Book', 'BoxSet', 'Channel', 'CollectionFolder', 'Episode', 'Folder',
  'Genre', 'LiveTvChannel', 'LiveTvProgram', 'Movie', 'MusicAlbum', 'MusicArtist', 'MusicGenre', 'MusicVideo',
  'Person', 'Photo', 'PhotoAlbum', 'Playlist', 'PlaylistsFolder', 'Season', 'Series', 'Studio', 'Trailer',
  'UserRootFolder', 'UserView', 'Video', 'Year'
]);
const itemByNameTypes = new Set(['Genre', 'MusicArtist', 'MusicGenre', 'Person', 'Studio', 'Year']);
const collectionFolderTypes = new Set(['CollectionFolder', 'PlaylistsFolder']);
const videoTypes = new Set(['Episode', 'Movie', 'MusicVideo', 'Trailer', 'Video']);
const collectionTypes = new Set([
  'unknown', 'movies', 'tvshows', 'music', 'musicvideos', 'trailers', 'homevideos', 'boxsets', 'books', 'photos',
  'livetv', 'playlists', 'folders', 'tvshowseries', 'tvgenres', 'tvgenre', 'tvlatest', 'tvnextup', 'tvresume',
  'tvfavoriteseries', 'tvfavoriteepisodes', 'movielatest', 'movieresume', 'moviemovies', 'moviecollection',
  'moviefavorites', 'moviegenres', 'moviegenre'
]);

const supports = (...types: string[]) => (item: ExternalIdItem) => item.Type != null && types.includes(item.Type);
const supportsAudio = (item: ExternalIdItem) => item.Type === 'Audio' || item.Type === 'AudioBook';
const externalIds: (ExternalIdInfo & { supports(item: ExternalIdItem): boolean })[] = [
  { Name: 'Comic Vine', Key: 'ComicVine', Type: null, supports: supports('Book') },
  { Name: 'Comic Vine', Key: 'ComicVine', Type: 'Person', supports: supports('Person') },
  { Name: 'Google Books', Key: 'GoogleBooks', Type: null, supports: supports('Book') },
  { Name: 'IMDb', Key: 'Imdb', Type: null, supports: item => item.Type != null && ['Movie', 'MusicVideo', 'Series', 'Episode', 'Trailer'].includes(item.Type)
    || item.Type === 'LiveTvProgram' && item.IsMovie === true },
  { Name: 'IMDb', Key: 'Imdb', Type: 'Person', supports: supports('Person') },
  { Name: 'IMVDb', Key: 'IMVDb', Type: null, supports: supports('MusicVideo') },
  { Name: 'ISBN', Key: 'ISBN', Type: null, supports: supports('Book') },
  { Name: 'MusicBrainz', Key: 'MusicBrainzAlbum', Type: 'Album', supports: item => supportsAudio(item) || item.Type === 'MusicAlbum' },
  { Name: 'MusicBrainz', Key: 'MusicBrainzAlbumArtist', Type: 'AlbumArtist', supports: supportsAudio },
  { Name: 'MusicBrainz', Key: 'MusicBrainzArtist', Type: 'Artist', supports: supports('MusicArtist') },
  { Name: 'MusicBrainz', Key: 'MusicBrainzArtist', Type: 'OtherArtist', supports: item => supportsAudio(item) || item.Type === 'MusicAlbum' },
  { Name: 'MusicBrainz', Key: 'MusicBrainzRecording', Type: 'Recording', supports: supportsAudio },
  { Name: 'MusicBrainz', Key: 'MusicBrainzReleaseGroup', Type: 'ReleaseGroup', supports: item => supportsAudio(item) || item.Type === 'MusicAlbum' },
  { Name: 'MusicBrainz', Key: 'MusicBrainzTrack', Type: 'Track', supports: supportsAudio },
  { Name: 'TheAudioDb', Key: 'AudioDbAlbum', Type: null, supports: supports('MusicAlbum') },
  { Name: 'TheAudioDb', Key: 'AudioDbArtist', Type: 'Artist', supports: supports('MusicArtist') },
  { Name: 'TheAudioDb', Key: 'AudioDbAlbum', Type: 'Album', supports: supportsAudio },
  { Name: 'TheAudioDb', Key: 'AudioDbArtist', Type: 'OtherArtist', supports: item => supportsAudio(item) || item.Type === 'MusicAlbum' },
  { Name: 'Zap2It', Key: 'Zap2It', Type: null, supports: supports('Series') }
];

function capabilityError(message: string) {
  return libraryError(501, message);
}

export function assertKnownItem(item: Pick<EditorProjectionItem, 'Type' | 'NativeType'>) {
  if (!knownItemTypes.has(item.Type)) {
    throw capabilityError(`Metadata editor projection is not implemented for native item type '${item.NativeType ?? item.Type}'.`);
  }
}

function collectionType(item: EditorProjectionItem) {
  const value = item.Type === 'PlaylistsFolder' ? 'playlists' : item.CollectionType ?? null;
  if (value !== null && (typeof value !== 'string' || !collectionTypes.has(value))) {
    throw capabilityError(`Metadata editor content type '${value}' is not supported.`);
  }
  return value;
}

export function containingFolderPath(item: EditorProjectionItem) {
  if (item.IsFolder) return item.Path;
  if (videoTypes.has(item.Type) && !(item.IsStacked || item.AdditionalParts?.length) && item.IsPlaceHolder !== true
    && (item.VideoType === 'BluRay' || item.VideoType === 'Dvd')) return item.Path;
  if (typeof item.Path !== 'string' || !item.Path) return null;
  const api = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/u.test(item.Path) ? path.win32 : path.posix;
  return api.dirname(item.Path);
}

export function editedContentTypes(types: readonly (ContentTypeOverride | null)[], folder: string, contentType: string | null | undefined) {
  const updated = types.filter((pair): pair is ContentTypeOverride => {
    if (pair === null) throw new TypeError("Cannot read properties of null (reading 'Name')");
    return pair.Name != null && Boolean(clrTrim(pair.Name)) && !ordinalIgnoreCaseEquals(pair.Name, folder);
  });
  if (contentType != null && clrTrim(contentType)) updated.push({ Name: folder, Value: contentType });
  return updated;
}

function contentTypeOverrides(configuration: EditorConfiguration): ContentTypeOverride[] {
  if (configuration.ContentTypes == null) return [];
  if (!Array.isArray(configuration.ContentTypes)) {
    throw capabilityError('Metadata editor content-type configuration is unavailable.');
  }
  const entries: readonly (ContentTypeOverride | null)[] = configuration.ContentTypes;
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object' || entry.Name != null && typeof entry.Name !== 'string' || entry.Value != null && typeof entry.Value !== 'string') {
      throw capabilityError('Metadata editor content-type configuration is invalid.');
    }
    return entry;
  });
}

function trimEndingDirectorySeparator(value: string) {
  const windows = process.platform === 'win32';
  const api = windows ? path.win32 : path.posix;
  const separator = (character: string | undefined) => character === '/' || windows && character === '\\';
  return value.length > api.parse(value).root.length && separator(value.at(-1)) ? value.slice(0, -1) : value;
}

function fileSystemPathEquals(left: string, right: string) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left.trim() || !right.trim()) return false;
  left = trimEndingDirectorySeparator(left);
  right = trimEndingDirectorySeparator(right);
  return process.platform === 'win32' ? ordinalIgnoreCaseEquals(left, right) : left === right;
}

function configuredType(item: EditorProjectionItem, configuration: EditorConfiguration, { inherit = false } = {}) {
  if (collectionFolderTypes.has(item.Type)) return collectionType(item);
  const target = containingFolderPath(item);
  if (!target) return null;
  const match = contentTypeOverrides(configuration).find(entry => entry.Name
    && (fileSystemPathEquals(entry.Name, target) || inherit && nativeContainsSubPath(target, entry.Name)));
  return typeof match?.Value === 'string' && collectionTypes.has(match.Value) ? match.Value : null;
}

async function inheritedType(item: NativeItemEntity, state: EditorState, configuration: EditorConfiguration, library: ContentTypeLibrary) {
  const userRoot = state.items.find(candidate => candidate.Type === 'UserRootFolder');
  if (!userRoot) throw capabilityError('Metadata editor content types require the native user root.');
  const inherited = await rootCollectionType(library, item, state);
  if (inherited !== null) {
    if (typeof inherited !== 'string' || !collectionTypes.has(inherited)) throw capabilityError(`Metadata editor content type '${inherited}' is not supported.`);
    return inherited;
  }
  let value: string | null = null;
  for (const parent of parentChainForItem(item, state)) value = configuredType(parent, configuration) ?? value;
  return value;
}

function itemSource(item: EditorProjectionItem) {
  if (item.Type === 'Channel' || nonemptyId(item.ChannelId)) return 'Channel';
  if (item.Type === 'LiveTvChannel' || item.Type === 'LiveTvProgram') return 'LiveTV';
  return 'Library';
}

async function contentTypeFields(item: NativeItemEntity, state: EditorState, configuration: EditorConfiguration,
  localization: Pick<Localization, 'text'>, library: ContentTypeLibrary) {
  if (item.IsVirtualItem || collectionFolderTypes.has(item.Type) || ['UserView', 'AggregateFolder', 'LiveTvChannel'].includes(item.Type)
    || itemByNameTypes.has(item.Type) || itemSource(item) !== 'Library') return { ContentTypeOptions: [] };
  const inherited = await inheritedType(item, state, configuration, library);
  const configured = configuredType(item, configuration);
  if (inherited !== null && configured === null) return { ContentTypeOptions: [] };
  let options = [
    ['Inherit', ''], ['Movies', 'movies'], ['Music', 'music'], ['Shows', 'tvshows'],
    ['HomeVideos', 'homevideos'], ['MusicVideos', 'musicvideos'], ['Photos', 'photos']
  ].map(([Name, Value]) => ({ Name: localization.text(Name), Value }));
  if (inherited === null || inherited === 'tvshows' || inherited === 'movies') {
    options = options.filter(option => option.Value === '' || option.Value === 'tvshows' || option.Value === 'movies');
  }
  return { ContentType: configured, ContentTypeOptions: options };
}

export class MetadataEditorService {
  #closed = false;
  #pending = new Set<Promise<unknown>>();
  declare readonly library: MetadataEditorLibrary;
  declare readonly configurationStore: EditorServiceOptions['configurationStore'];
  declare readonly configuration: EditorConfiguration;
  declare readonly localization: NonNullable<EditorServiceOptions['localization']>;
  declare readonly localizationData: NonNullable<EditorServiceOptions['localizationData']>;
  constructor(options: EditorServiceOptions = {}) {
    const { library, configuration = {}, configurationStore, localization, localizationData = loadLocalizationData() } = options;
    if (!library?.store || typeof library.load !== 'function') throw new TypeError('MetadataEditorService requires a LibraryService.');
    if (!localization?.text) throw new TypeError('MetadataEditorService requires localization.');
    if (!localizationData?.countries || !localizationData?.cultures || !localizationData?.parentalRatings) {
      throw new TypeError('MetadataEditorService requires localization data.');
    }
    Object.assign(this, { library, configurationStore, localization, localizationData });
    Object.defineProperty(this, 'configuration', { get() { const { configuration: current = configuration } = options; return current; } });
  }

  updateContentType(itemId: string | undefined, contentType: string | undefined,
    { user = null, check }: EditorRequestOptions & { check?: () => Promise<void> } = {}) {
    if (this.#closed) return Promise.reject(libraryError(503, 'Metadata editing is closing.'));
    const update = async (database: PostgresDatabase) => {
      const state = await this.library.load(database, user, {
        includeUserData: false,
        baseRows: await loadPostgresMetadataRows(database, itemId),
      });
      try {
        const item = state.byId.get(idKey(itemId));
        if (!item || user && !await this.library.isItemVisible(item, user, state)) throw libraryError(404, 'Item not found.');
        assertKnownItem(item);
        if (!this.configurationStore) throw capabilityError('Server configuration persistence is unavailable.');
        const folder = containingFolderPath(item);
        if (typeof folder !== 'string' || !clrTrim(folder)) {
          if (check) await check();
          return;
        }
        await this.configurationStore.updateContentTypes(types => editedContentTypes(types, folder, contentType), check);
      } finally { await state.dispose({ session: database }); }
    };
    // Keep the item and its containing folder stable. The optional precondition
    // runs in the configuration queue, after any earlier system.xml replacement.
    const operation = check ? this.library.store.serializeWrites(update) : this.library.store.run(update);
    this.#pending.add(operation);
    void operation.then(() => this.#pending.delete(operation), () => this.#pending.delete(operation));
    return operation;
  }

  async close() { this.#closed = true; await Promise.allSettled([...this.#pending]); }

  externalIdInfos(item: ExternalIdItem) {
    return externalIds.filter(provider => provider.supports(item)).map(({ Name, Key, Type }) => ({ Name, Key, Type })).concat(
      (this.library.options.externalUrlRegistry?.discover({ item, kind: 'externalId' }) ?? []).map(provider => {
        const getExternalIdInfo = provider.getExternalIdInfo;
        if (typeof getExternalIdInfo !== 'function') throw new TypeError('provider.getExternalIdInfo is not a function');
        return getExternalIdInfo.call(provider);
      }));
  }

  async get(itemId: string | undefined, options: EditorRequestOptions = {}) {
    return (await this.getSnapshot(itemId, options)).value;
  }

  // The condition applies to admission. The queued job runs detached and
  // observes the current library options and field locks when it executes.
  admitRefresh(itemId: string, options: EditorRequestOptions, verify: (revision: unknown) => void, submit: () => void) {
    return this.commitReviewedEdit(itemId, options, verify, submit);
  }

  commitReviewedEdit(itemId: string, options: EditorRequestOptions, verify: (revision: unknown) => void,
    commit: () => void | Promise<void>) {
    return this.library.store.serializeWrites(async () => {
      verify((await this.getSnapshot(itemId, options)).revision);
      await commit();
    });
  }

  async getSnapshot(itemId: string | undefined, { user = null }: EditorRequestOptions = {}) {
    return this.library.store.run(async database => {
      const state = await this.library.load(database, user, {
        includeUserData: false,
        baseRows: await loadPostgresMetadataRows(database, itemId, { includeChildren: false }),
      });
      try {
        const item = state.byId.get(idKey(itemId));
        if (!item || user && !await this.library.isItemVisible(item, user, state)) {
          throw libraryError(404, 'Item not found.');
        }
        assertKnownItem(item);
        const fields = await contentTypeFields(item, state, this.configuration, this.localization, this.library);
        const value = {
          ParentalRatingOptions: this.localizationData.parentalRatings(this.configuration.MetadataCountryCode || 'US'),
          Countries: structuredClone(this.localizationData.countries),
          Cultures: structuredClone(this.localizationData.cultures(this.localization.context.culture)),
          ExternalIdInfos: this.externalIdInfos(item),
          ContentType: fields.ContentType,
          ContentTypeOptions: fields.ContentTypeOptions
        };
        // Native clients can store a custom type that does not appear in the
        // choices. Replacing it still changes this folder's reviewed state.
        const folder = containingFolderPath(item);
        const overrides = folder && Array.isArray(this.configuration.ContentTypes)
          ? this.configuration.ContentTypes.filter(entry => typeof entry?.Name === 'string' && ordinalIgnoreCaseEquals(entry.Name, folder))
          : [];
        return { value, revision: [value, await metadataEditRevision(database, item.Id), overrides] };
      } finally { await state.dispose({ session: database }); }
    }, { readOnly: true, isolation: 'repeatable-read', lockTimeoutMs: 250 });
  }
}
