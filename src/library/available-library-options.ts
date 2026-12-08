import path from 'node:path';
import { defaultImageOptions } from '../metadata/images.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { nativeItemTypes, newNativeItemEntity } from './native-item-entity.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { Localization } from '../core/i18n.js';
import type { MetadataRegistry } from '../metadata/registry.js';
import type { PluginHost } from '../plugins/host.js';
import type { SimilarItemsManager } from './similar-items.js';
import type { NativeItemEntity } from './native-item-entity.js';

// Jellyfin.Data.Enums.CollectionType is distinct from CollectionTypeOptions.
const collectionTypes = ['unknown', 'movies', 'tvshows', 'music', 'musicvideos', 'trailers', 'homevideos', 'boxsets',
  'books', 'photos', 'livetv', 'playlists', 'folders'];
const privateCollectionTypes = ['tvshowseries', 'tvgenres', 'tvgenre', 'tvlatest', 'tvnextup', 'tvresume', 'tvfavoriteseries',
  'tvfavoriteepisodes', 'movielatest', 'movieresume', 'moviemovies', 'moviecollection', 'moviefavorites', 'moviegenres', 'moviegenre'];
const collectionCodes = new Map<string, number>([...collectionTypes.map((name, index) => [name, index] as const),
  ...privateCollectionTypes.map((name, index) => [name, index + 101] as const)]);
const mixedTypes = ['Series', 'Season', 'Episode', 'Movie'];
const representativeKinds: Readonly<Record<string, readonly string[] | undefined>> = {
  boxsets: ['BoxSet'], playlists: ['Playlist'], movies: ['Movie'], tvshows: mixedTypes.slice(0, 3), books: ['Book', 'AudioBook'],
  music: ['MusicArtist', 'MusicAlbum', 'Audio', 'MusicVideo'], homevideos: ['Video', 'Photo'], photos: ['Video', 'Photo'],
  musicvideos: ['MusicVideo'],
};
const entityTypes = new Map(nativeItemTypes.map(nativeType => [nativeType.split('.').at(-1), nativeType]));
const localSimilarityTypes = new Set(['Movie', 'Series', 'Audio', 'MusicArtist', 'MusicAlbum']);
const videoTypes = new Set(['Movie', 'Episode', 'MusicVideo', 'Video']);
const audioTypes = new Set(['Audio', 'AudioBook']);
const defaultMetadataProviders = new Set(['thetvdb', 'theaudiodb', 'musicbrainz']);
const defaultImageProviders = new Set(['thetvdb', 'screen grabber', 'theaudiodb', 'image extractor']);

type MetadataTypeOptions = NonNullable<ServerConfigurationValues['MetadataOptions']>[number];
type NamedProvider = { name?: unknown };
type ImageKind = string | number;
interface SummaryProvider extends NamedProvider {
  name: string;
  imageSource?: string | null;
  imageTypes?: readonly ImageKind[] | null;
  imageTypesFor?(item: NativeItemEntity, options: { signal?: AbortSignal }): readonly ImageKind[] | PromiseLike<readonly ImageKind[]> | undefined;
  defaultEnabledFor?(itemType: string, kind: 'metadata' | 'image'): boolean;
}
type SummaryTypeOptions = { collectionType?: string | null; newLibrary?: boolean; signal?: AbortSignal };
export interface LibraryOptionsInspectionServices {
  configuration?: ServerConfigurationValues | null;
  metadata?: { registry: { discover(options: Parameters<MetadataRegistry['discover']>[0]): readonly SummaryProvider[] } };
  plugins?: Pick<PluginHost, 'entries'>;
  mediaSegments?: { providers(): readonly NamedProvider[] };
  similarItems?: Pick<SimilarItemsManager, 'discoverProviders'>;
  localization?: Pick<Localization, 'context'>;
  applicationPaths?: { metadataPath?: string | null };
}

function itemTypes(input: string | null | undefined) {
  const text = clrTrim(input ?? '').toLowerCase();
  let index: number | undefined;
  if (/^[+-]?\d+$/u.test(text)) index = Number(text);
  else {
    const values = text.split(',').map(name => collectionCodes.get(clrTrim(name)));
    if (values.every(value => value !== undefined)) index = values.reduce((bits, value) => bits | value, 0);
  }
  return index === undefined ? mixedTypes : representativeKinds[collectionTypes[index]] ?? mixedTypes;
}

const hasName = (names: readonly (string | null)[] | null | undefined, name: string) =>
  (names ?? []).some(value => value != null && ordinalIgnoreCaseEquals(value, name));
const optionList = <Provider extends NamedProvider>(providers: readonly Provider[], isEnabled: (provider: Provider, name: string) => boolean = () => true) => {
  const seen = new Set<string>(), result = [];
  for (const provider of providers) {
    const name = provider.name;
    if (typeof name !== 'string') throw new TypeError('A library option provider requires a name.');
    const key = ordinalIgnoreCaseKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ Name: name, DefaultEnabled: isEnabled(provider, name) });
  }
  return result;
};

function matchesType(options: MetadataTypeOptions, type: string): options is NonNullable<MetadataTypeOptions> {
  if (!options) throw new TypeError("Cannot read properties of null (reading 'ItemType')");
  return ordinalIgnoreCaseEquals(options.ItemType ?? '', type);
}

function fetcherEnabled(provider: SummaryProvider, name: string, type: string, globalOptions: readonly MetadataTypeOptions[], newLibrary: boolean, images: boolean) {
  if (!newLibrary) {
    const configuration = globalOptions.find((value): value is NonNullable<MetadataTypeOptions> => matchesType(value, type));
    return !hasName(images ? configuration?.DisabledImageFetchers : configuration?.DisabledMetadataFetchers, name);
  }
  if (typeof provider.defaultEnabledFor === 'function') {
    return provider.defaultEnabledFor(type, images ? 'image' : 'metadata');
  }
  const known = name.toLowerCase();
  return (images ? defaultImageProviders : defaultMetadataProviders).has(known);
}

export async function availableLibraryOptions(services: LibraryOptionsInspectionServices, { collectionType, newLibrary = false, signal }: SummaryTypeOptions = {}) {
  const types = itemTypes(collectionType), configuration = services.configuration ?? {};
  const globalOptions = configuration.MetadataOptions ?? [], registry = services.metadata?.registry;
  const saverDefaults = globalOptions.filter((entry): entry is NonNullable<MetadataTypeOptions> => types.some(type => matchesType(entry, type)));
  const allSavers: NamedProvider[] = [], allReaders: NamedProvider[] = [], subtitles: NamedProvider[] = [], lyrics: NamedProvider[] = [], segments: NamedProvider[] = [], typeOptions = [];
  const subtitleProviders = services.plugins?.entries('subtitle') ?? [], lyricProviders = services.plugins?.entries('lyric') ?? [];
  const segmentProviders = services.mediaSegments?.providers() ?? [];
  const compare = new Intl.Collator(services.localization?.context?.culture || 'en-US').compare;
  for (const type of types) {
    signal?.throwIfAborted();
    const noSummary = type === 'Photo' || type === 'Playlist';
    const nativeType = entityTypes.get(type);
    if (!nativeType) throw new TypeError(`Unrecognized library item type '${type}'.`);
    const item = newNativeItemEntity(nativeType);
    item.Path = path.join(services.applicationPaths?.metadataPath ?? path.sep, 'dummy');
    item.ParentId = '00000000-0000-0000-0000-000000000001';
    const discover = (kind: string) => noSummary ? [] : registry?.discover({ item, kind, globalOptions: configuration, includeDisabled: true }) ?? [];
    const imageProviders = discover('image'), supported = new Set<ImageKind>();
    for (const source of ['remote', 'dynamic']) for (const provider of imageProviders.filter(provider => provider.imageSource === source)) {
      const available = await (provider.imageTypesFor?.(item, { signal }) ?? provider.imageTypes ?? []);
      for (const value of available) supported.add(value);
    }
    allSavers.push(...[...discover('saver')].sort((a, b) => compare(a.name, b.name)));
    allReaders.push(...discover('local'));
    if (type === 'Movie' || type === 'Episode') subtitles.push(...subtitleProviders.filter(provider => provider.supportedMediaTypes?.includes(type)));
    if (audioTypes.has(type)) lyrics.push(...lyricProviders);
    if (videoTypes.has(type) || audioTypes.has(type)) segments.push(...segmentProviders);
    const local = localSimilarityTypes.has(type) ? [{ name: 'Local Genre/Tag', kind: 'local', itemTypes: [type] }] : [];
    const similar = noSummary ? [] : (services.similarItems?.discoverProviders(type, local) ?? local);
    typeOptions.push({ Type: type, MetadataFetchers: optionList(discover('remote'), (provider, name) => fetcherEnabled(provider, name, type, globalOptions, newLibrary, false)),
      ImageFetchers: optionList(imageProviders, (provider, name) => fetcherEnabled(provider, name, type, globalOptions, newLibrary, true)),
      SimilarItemProviders: optionList<NamedProvider & { kind?: unknown }>(similar, provider => provider.kind === 'local'), SupportedImageTypes: [...supported],
      DefaultImageOptions: Object.entries(defaultImageOptions[type] ?? {}).map(([Type, [Limit, MinWidth]]) => ({ Type, Limit, MinWidth })) });
  }
  return { MetadataSavers: optionList(allSavers, (_provider, name) => !newLibrary && (!saverDefaults.length
    || saverDefaults.some(entry => !hasName(entry.DisabledMetadataSavers, name)))), MetadataReaders: optionList(allReaders),
  SubtitleFetchers: optionList(subtitles), LyricFetchers: optionList(lyrics), MediaSegmentProviders: optionList(segments), TypeOptions: typeOptions };
}
