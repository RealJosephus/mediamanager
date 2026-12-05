import { BindingError } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObject, type JsonModelObjectRule,
  type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';

const lookupKinds = { Movie: 'MovieInfo', Trailer: 'TrailerInfo', MusicVideo: 'MusicVideoInfo', Series: 'SeriesInfo',
  BoxSet: 'BoxSetInfo', MusicArtist: 'ArtistInfo', MusicAlbum: 'AlbumInfo', Person: 'PersonLookupInfo', Book: 'BookInfo' };
export type RemoteSearchType = keyof typeof lookupKinds;
export const remoteSearchTypes = Object.keys(lookupKinds).filter((name): name is RemoteSearchType => Object.hasOwn(lookupKinds, name));
const string = { type: 'string', nullable: true, clrType: 'System.String' } satisfies JsonModelRule;
const integer = { type: 'integer', nullable: true, clrType: 'System.Int32' } satisfies JsonModelRule;
const date = { type: 'datetime', nullable: true, clrType: 'System.DateTime' } satisfies JsonModelRule;
const boolean = { type: 'boolean', clrType: 'System.Boolean' } satisfies JsonModelRule;
const guid = { type: 'guid', clrType: 'System.Guid' } satisfies JsonModelRule;
const dictionary = { type: 'dictionary', nullable: true, clrType: 'System.Collections.Generic.Dictionary`2[System.String,System.String]', item: string } satisfies JsonModelRule;
const strings = { type: 'array', nullable: true, clrType: 'System.Collections.Generic.IReadOnlyList`1[System.String]', item: string } satisfies JsonModelRule;
const object = (reference: string, clrType: string): JsonModelObjectRule => ({ type: 'object', nullable: true, reference, clrType });
const song = object('song', 'MediaBrowser.Controller.Providers.SongInfo');
const songs = { type: 'array', nullable: true, clrType: 'System.Collections.Generic.List`1[MediaBrowser.Controller.Providers.SongInfo]', item: song } satisfies JsonModelRule;
const result = object('result', 'MediaBrowser.Model.Providers.RemoteSearchResult');
const lookupDefaults = { ProviderIds: {}, IsAutomated: true };
const lookupFields = { Name: string, OriginalTitle: string, Path: string, MetadataLanguage: string, MetadataCountryCode: string,
  ProviderIds: dictionary, Year: integer, IndexNumber: integer, ParentIndexNumber: integer, PremiereDate: date, IsAutomated: boolean };
const specialFields: Readonly<Partial<Record<RemoteSearchType, Readonly<Record<string, JsonModelRule>>>>> = {
  MusicVideo: { Artists: strings },
  MusicArtist: { SongInfos: songs },
  MusicAlbum: { SongInfos: songs, ArtistProviderIds: dictionary, AlbumArtists: strings },
  Book: { SeriesName: string },
};
const specialDefaults: Readonly<Partial<Record<RemoteSearchType, JsonModelObject>>> = {
  MusicArtist: { SongInfos: [] }, MusicAlbum: { SongInfos: [], ArtistProviderIds: {}, AlbumArtists: [] }
};
const definitions = {
  song: { defaults: { ...lookupDefaults, Artists: [], AlbumArtists: [] },
    fields: { ...lookupFields, Album: string, Artists: strings, AlbumArtists: strings } },
  result: { defaults: { ProviderIds: {}, Artists: [] }, required: ['ProviderIds', 'Artists'],
    fields: { Name: string, ProviderIds: dictionary, ProductionYear: integer, IndexNumber: integer, IndexNumberEnd: integer,
      ParentIndexNumber: integer, PremiereDate: date, ImageUrl: string, SearchProviderName: string, Overview: string,
      AlbumArtist: result, Artists: { type: 'array', nullable: true, clrType: 'MediaBrowser.Model.Providers.RemoteSearchResult[]', item: result } } },
} satisfies JsonModelSchema['definitions'];

function nativeDictionaries(model: JsonModelObject): JsonModelObject;
function nativeDictionaries(model: unknown): unknown;
function nativeDictionaries(model: unknown): unknown {
  if (model instanceof Map) return Object.fromEntries(model);
  if (Array.isArray(model)) return model.map(nativeDictionaries);
  if (model && typeof model === 'object') return Object.fromEntries(Object.entries(model).map(([key, value]) => [key, nativeDictionaries(value)]));
  return model;
}

function bind(body: unknown, source: string | null | undefined, root: JsonModelObjectRule, schema: JsonModelSchema, name: string) {
  const bound = bindJsonModel(body, { schema, root, source });
  if (bound == null) throw new BindingError(name, `The ${name} field is required.`);
  return nativeDictionaries(validateJsonModel(bound, { schema, root }));
}

function isRemoteSearchQuery(value: JsonModelObject): value is RemoteMetadataSearchQuery {
  const { SearchInfo, ItemId, SearchProviderName, IncludeDisabledProviders } = value;
  if ((ItemId != null && typeof ItemId !== 'string') || (SearchProviderName != null && typeof SearchProviderName !== 'string')
    || (IncludeDisabledProviders !== undefined && typeof IncludeDisabledProviders !== 'boolean')) return false;
  if (SearchInfo == null) return true;
  if (typeof SearchInfo !== 'object' || Array.isArray(SearchInfo)) return false;
  const info: Readonly<Record<string, unknown>> = Object(SearchInfo);
  return (info.MetadataLanguage == null || typeof info.MetadataLanguage === 'string')
    && (info.MetadataCountryCode == null || typeof info.MetadataCountryCode === 'string');
}

export function remoteSearchBinding(type: RemoteSearchType) {
  const lookup = object('lookup', 'MediaBrowser.Controller.Providers.' + lookupKinds[type]);
  const query = object('query', 'MediaBrowser.Controller.Providers.RemoteSearchQuery`1[' + lookup.clrType + ']');
  const schema = { definitions: { ...definitions,
    lookup: { defaults: { ...lookupDefaults, ...specialDefaults[type] }, fields: { ...lookupFields, ...specialFields[type] } },
    query: { defaults: { IncludeDisabledProviders: false, ItemId: null }, fields: {
      SearchInfo: lookup, ItemId: guid, SearchProviderName: string, IncludeDisabledProviders: boolean,
    } },
  } } satisfies JsonModelSchema;
  return { bindBody(body: unknown, source?: string | null) {
    const value = bind(body, source, query, schema, 'query');
    if (!isRemoteSearchQuery(value)) throw new TypeError('Expected a bound remote search query.');
    return value;
  }, bodyType: query.clrType };
}

export const bindSearchResult = (body: unknown, source?: string | null) => bind(body, source, result, { definitions }, 'searchResult');
import type { RemoteMetadataSearchQuery } from '../metadata/remote-lookup.js';
