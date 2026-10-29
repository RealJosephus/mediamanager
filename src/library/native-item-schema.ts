type NativeItemFamily = 'base' | 'folder' | 'video' | 'audio' | 'photo' | 'book';
type NativeItemDefinition = [nativeType: string, type: string, family: NativeItemFamily, requiresJson: boolean,
  mediaType: string, unratedType: string, resolverCreation: boolean];

const definitions: readonly NativeItemDefinition[] = [
  ['MediaBrowser.Controller.Entities.Folder', 'Folder', 'folder', true, 'Unknown', 'Other', true],
  ['MediaBrowser.Controller.Entities.AggregateFolder', 'AggregateFolder', 'folder', true, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.UserRootFolder', 'UserRootFolder', 'folder', true, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.CollectionFolder', 'CollectionFolder', 'folder', true, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.UserView', 'UserView', 'folder', true, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Channels.Channel', 'Channel', 'folder', true, 'Unknown', 'Other', false],
  ['Emby.Server.Implementations.Playlists.PlaylistsFolder', 'PlaylistsFolder', 'folder', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Playlists.Playlist', 'Playlist', 'folder', true, 'Unknown', 'Other', true],
  ['MediaBrowser.Controller.Entities.Movies.Movie', 'Movie', 'video', true, 'Video', 'Movie', true],
  ['MediaBrowser.Controller.Entities.Video', 'Video', 'video', true, 'Video', 'Other', true],
  ['MediaBrowser.Controller.Entities.TV.Episode', 'Episode', 'video', true, 'Video', 'Series', true],
  ['MediaBrowser.Controller.Entities.TV.Series', 'Series', 'folder', true, 'Unknown', 'Series', true],
  ['MediaBrowser.Controller.Entities.TV.Season', 'Season', 'folder', false, 'Unknown', 'Series', true],
  ['MediaBrowser.Controller.Entities.Movies.BoxSet', 'BoxSet', 'folder', true, 'Unknown', 'Movie', true],
  ['MediaBrowser.Controller.Entities.Audio.Audio', 'Audio', 'audio', true, 'Audio', 'Music', true],
  ['MediaBrowser.Controller.Entities.AudioBook', 'AudioBook', 'audio', false, 'Audio', 'Book', true],
  ['MediaBrowser.Controller.Entities.MusicVideo', 'MusicVideo', 'video', true, 'Video', 'Music', true],
  ['MediaBrowser.Controller.Entities.Trailer', 'Trailer', 'video', true, 'Video', 'Trailer', true],
  ['MediaBrowser.Controller.LiveTv.LiveTvProgram', 'LiveTvProgram', 'base', false, 'Unknown', 'LiveTvProgram', false],
  ['MediaBrowser.Controller.LiveTv.LiveTvChannel', 'LiveTvChannel', 'base', true, 'Video', 'LiveTvChannel', false],
  ['MediaBrowser.Controller.Entities.Audio.MusicAlbum', 'MusicAlbum', 'folder', false, 'Unknown', 'Music', true],
  ['MediaBrowser.Controller.Entities.Audio.MusicArtist', 'MusicArtist', 'folder', false, 'Unknown', 'Music', true],
  ['MediaBrowser.Controller.Entities.Person', 'Person', 'base', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.Genre', 'Genre', 'base', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.Audio.MusicGenre', 'MusicGenre', 'base', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.Studio', 'Studio', 'base', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.Year', 'Year', 'base', false, 'Unknown', 'Other', false],
  ['MediaBrowser.Controller.Entities.Photo', 'Photo', 'photo', true, 'Photo', 'Other', true],
  ['MediaBrowser.Controller.Entities.PhotoAlbum', 'PhotoAlbum', 'folder', false, 'Unknown', 'Other', true],
  ['MediaBrowser.Controller.Entities.Book', 'Book', 'book', false, 'Book', 'Book', true]
];

const fixedUnratedTypes = new Set(['Movie', 'Episode', 'Series', 'Season', 'BoxSet', 'AudioBook',
  'MusicVideo', 'Trailer', 'LiveTvProgram', 'LiveTvChannel', 'MusicAlbum', 'MusicArtist', 'Book']);
const artistTypes = new Set(['Audio', 'AudioBook', 'MusicVideo', 'MusicAlbum']);
const albumArtistTypes = new Set(['Audio', 'AudioBook', 'MusicAlbum']);
const seriesTypes = new Set(['Episode', 'Season', 'AudioBook', 'Book']);
const displayedBaseTypes = new Set(['Genre', 'MusicGenre', 'Studio']);
const descriptors = new Map(definitions.map(([nativeType, type, family, requiresJson, mediaType, unratedType, resolverCreation]) => [nativeType,
  Object.freeze({ nativeType, type, family, requiresJson, mediaType, unratedType, resolverCreation,
    isFolder: family === 'folder', isHidden: type === 'PlaylistsFolder',
    isDisplayedAsFolder: family === 'folder' || displayedBaseTypes.has(type),
    sourceAwareUnrated: !fixedUnratedTypes.has(type), hasArtist: artistTypes.has(type),
    hasAlbumArtist: albumArtistTypes.has(type), hasSeries: seriesTypes.has(type), dynamicFolder: type === 'MusicArtist' })]));

export const nativeItemTypes = Object.freeze([...descriptors.keys()]);
export type NativeItemDescriptor = NonNullable<ReturnType<typeof descriptors.get>>;

/** Native discriminators are exact full CLR names, never leaf-name guesses. */
export function nativeItemDescriptor(nativeType: unknown): NativeItemDescriptor {
  const descriptor = typeof nativeType === 'string' ? descriptors.get(nativeType) : undefined;
  if (!descriptor) throw new TypeError(`Unimplemented native entity constructor: ${nativeType}`);
  return descriptor;
}

export function isResolverNativeItemType(nativeType: unknown) {
  return typeof nativeType === 'string' && descriptors.get(nativeType)?.resolverCreation === true;
}

export type JsonValueSpec = { kind: string; nullable?: boolean; readOnly?: boolean; enumValues?: readonly (string | null)[] };
export type NativeJsonField = JsonValueSpec & { name: string };

// This contract follows JsonDefaults' actual type metadata. Repository-only
// fields and ignored runtime properties never enter a serialized entity.
export const field = (name: string, kind: string, nullable = false, readOnly = false): Readonly<NativeJsonField> =>
  Object.freeze({ name, kind, nullable, readOnly });
export const baseFields = [field('Size', 'long', true), field('Container', 'string', true), field('IsHD', 'bool', false, true),
  field('IsShortcut', 'bool'), field('ShortcutPath', 'string', true), field('Width', 'int'), field('Height', 'int'),
  field('DateLastSaved', 'date'), field('RemoteTrailers', 'MediaUrl[]', true)];
const folderFields = [field('IsRoot', 'bool')];
const videoFields = [field('AdditionalParts', 'string[]', true), field('LocalAlternateVersions', 'string[]', true),
  field('LinkedAlternateVersions', 'LinkedChild[]', true), field('Timestamp', 'Timestamp', true),
  field('SubtitleFiles', 'string[]', true), field('AudioFiles', 'string[]', true), field('HasSubtitles', 'bool'),
  field('IsPlaceHolder', 'bool'), field('DefaultVideoStreamIndex', 'int', true), field('VideoType', 'VideoType'),
  field('IsoType', 'IsoType', true), field('Video3DFormat', 'Video3DFormat', true), field('AspectRatio', 'string', true)];
const audioFields = [field('HasLyrics', 'bool', true), field('LyricFiles', 'string[]', true)];
const photoFields = [field('CameraMake', 'string', true), field('CameraModel', 'string', true), field('Software', 'string', true),
  field('ExposureTime', 'double', true), field('FocalLength', 'double', true), field('Orientation', 'Orientation', true),
  ...['Aperture', 'ShutterSpeed', 'Latitude', 'Longitude', 'Altitude'].map(name => field(name, 'double', true)),
  field('IsoSpeedRating', 'int', true)];
export const nestedFields: Readonly<Record<string, readonly NativeJsonField[]>> = {
  MediaUrl: [field('Url', 'string', true), field('Name', 'string', true)],
  LinkedChild: [field('Path', 'string', true), field('Type', 'LinkedChildType'), field('LibraryItemId', 'string', true),
    field('ItemId', 'guid', true)],
  PlaylistUserPermissions: [field('UserId', 'guid'), field('CanEdit', 'bool')]
};
export const enumValues: Readonly<Record<string, readonly (string | null)[]>> = {
  VideoType: ['VideoFile', 'Iso', 'Dvd', 'BluRay'], IsoType: ['Dvd', 'BluRay'],
  Video3DFormat: ['HalfSideBySide', 'FullSideBySide', 'FullTopAndBottom', 'HalfTopAndBottom', 'MVC'],
  Timestamp: ['None', 'Zero', 'Valid'], SeriesStatus: ['Continuing', 'Ended', 'Unreleased'],
  DayOfWeek: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  TrailerType: [null, 'ComingSoonToTheaters', 'ComingSoonToDvd', 'ComingSoonToStreaming', 'Archive', 'LocalTrailer'],
  LinkedChildType: ['Manual', 'Shortcut', 'LocalAlternateVersion', 'LinkedAlternateVersion'],
  MediaType: ['Unknown', 'Video', 'Audio', 'Photo', 'Book'],
  ChannelType: ['TV', 'Radio'],
  Orientation: [null, 'TopLeft', 'TopRight', 'BottomRight', 'BottomLeft', 'LeftTop', 'RightTop', 'RightBottom', 'LeftBottom'],
  CollectionType: Object.assign(['unknown', 'movies', 'tvshows', 'music', 'musicvideos', 'trailers', 'homevideos',
    'boxsets', 'books', 'photos', 'livetv', 'playlists', 'folders'], {
    101: 'tvshowseries', 102: 'tvgenres', 103: 'tvgenre', 104: 'tvlatest', 105: 'tvnextup', 106: 'tvresume',
    107: 'tvfavoriteseries', 108: 'tvfavoriteepisodes', 109: 'movielatest', 110: 'movieresume', 111: 'moviemovies',
    112: 'moviecollection', 113: 'moviefavorites', 114: 'moviegenres', 115: 'moviegenre'
  })
};

export function nativeItemJsonContract(nativeType: unknown) {
  const descriptor = nativeItemDescriptor(nativeType);
  let prefix: readonly NativeJsonField[] = [];
  switch (descriptor.type) {
    case 'AggregateFolder': prefix = [field('VirtualChildren', 'entity[]', false, true), field('PhysicalLocationsList', 'string[]', true), ...folderFields]; break;
    case 'CollectionFolder': prefix = [field('PhysicalLocationsList', 'string[]', true), field('PhysicalFolderIds', 'guid[]', true),
      field('CollectionType', 'CollectionType', true), ...folderFields]; break;
    case 'UserView': prefix = [field('ViewType', 'CollectionType', true), field('DisplayParentId', 'guid'), field('UserId', 'guid', true), ...folderFields]; break;
    case 'Playlist': prefix = [field('OwnerUserId', 'guid'), field('OpenAccess', 'bool'), field('Shares', 'PlaylistUserPermissions[]', true),
      field('PlaylistMediaType', 'MediaType'), ...folderFields]; break;
    case 'Movie': prefix = [field('TmdbCollectionName', 'string', true), ...videoFields]; break;
    case 'Episode': prefix = [...['AirsBeforeSeasonNumber', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'IndexNumberEnd']
      .map(name => field(name, 'int', true)), ...videoFields]; break;
    case 'Trailer': prefix = [field('TrailerTypes', 'TrailerType[]', true), ...videoFields]; break;
    case 'Series': prefix = [field('AirDays', 'DayOfWeek[]', true), field('AirTime', 'string', true), field('DisplayOrder', 'string', true),
      field('Status', 'SeriesStatus', true), ...folderFields]; break;
    case 'BoxSet': prefix = [field('DisplayOrder', 'string', true), field('LibraryFolderIds', 'guid[]', true), ...folderFields]; break;
    case 'MusicAlbum': prefix = [field('AlbumArtists', 'string[]', true), field('Artists', 'string[]', true), ...folderFields]; break;
    case 'Photo': prefix = photoFields; break;
    case 'LiveTvChannel': prefix = [field('Number', 'string', true), field('ChannelType', 'ChannelType')]; break;
    case 'LiveTvProgram': prefix = [field('SeriesName', 'string', true)]; break;
    case 'Book': prefix = [field('SupportsPlayedStatus', 'bool', false, true), field('SupportsPositionTicksResume', 'bool', false, true)]; break;
    default: prefix = descriptor.family === 'video' ? videoFields : descriptor.family === 'audio' ? audioFields
      : descriptor.family === 'folder' ? folderFields : [];
  }
  return Object.freeze([...prefix, ...baseFields]);
}

/**
 * Frozen source-of-truth projection consumed by PostgreSQL's typed Data gate.
 * Read-only properties are ignored by Json.NET before conversion, so they are
 * deliberately absent. The SQL validator must validate every occurrence of
 * every remaining known property, including duplicates and nested entries.
 */
export function nativeItemJsonValidationManifest() {
  const property = ({ kind, nullable }: NativeJsonField) => ({ kind, nullable: Boolean(nullable) });
  return {
    contracts: Object.fromEntries(nativeItemTypes.flatMap(nativeType => {
      if (!nativeItemDescriptor(nativeType).requiresJson) return [];
      return [[nativeType, Object.fromEntries(nativeItemJsonContract(nativeType)
        .filter(entry => !entry.readOnly).map(entry => [entry.name, property(entry)]))]];
    })),
    enums: Object.fromEntries(Object.entries(enumValues).map(([kind, values]) => [kind, [...values]])),
    nested: Object.fromEntries(Object.entries(nestedFields).map(([kind, fields]) =>
      [kind, Object.fromEntries(fields.filter(entry => !entry.readOnly)
        .map(entry => [entry.name, property(entry)]))])),
  };
}
