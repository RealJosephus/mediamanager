import { ordinalIgnoreCaseEquals } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import type { MetadataDiscoveryItem, MetadataExtension, MetadataProvider, ProviderIdTarget } from '@mediamanager/plugin-sdk/metadata/contract';

interface ExternalUrlItem extends ProviderIdTarget {
  SeriesProviderIds?: object | null;
  Type?: string | null;
  IndexNumber?: number | null;
}
interface ExternalUrlProvider extends MetadataProvider {
  kind: 'externalUrl';
  getExternalUrls(item: ExternalUrlItem): string[];
}
const providerId = (item: ProviderIdTarget, key: string): unknown => Object.entries(item.ProviderIds ?? {}).find(([name]) => ordinalIgnoreCaseEquals(name, key))?.[1];
export const defaultServer = 'https://musicbrainz.org';

function identifierProviders(): MetadataProvider[] {
  const audio = ['Audio', 'AudioBook'], album = [...audio, 'MusicAlbum'];
  const rows: readonly [string, string, string | null, string[], ((item: MetadataDiscoveryItem & { IsMovie?: boolean | null }) => boolean)?][] = [
    ['Comic Vine', 'ComicVine', null, ['Book']],
    ['Comic Vine', 'ComicVine', 'Person', ['Person']],
    ['Google Books', 'GoogleBooks', null, ['Book']],
    ['IMDb', 'Imdb', null, ['Movie', 'MusicVideo', 'Series', 'Episode', 'Trailer', 'LiveTvProgram'],
      item => item.Type !== 'LiveTvProgram' || item.IsMovie === true],
    ['IMDb', 'Imdb', 'Person', ['Person']],
    ['IMVDb', 'IMVDb', null, ['MusicVideo']],
    ['ISBN', 'ISBN', null, ['Book']],
    ['MusicBrainz', 'MusicBrainzAlbum', 'Album', album],
    ['MusicBrainz', 'MusicBrainzAlbumArtist', 'AlbumArtist', audio],
    ['MusicBrainz', 'MusicBrainzArtist', 'Artist', ['MusicArtist']],
    ['MusicBrainz', 'MusicBrainzArtist', 'OtherArtist', album],
    ['MusicBrainz', 'MusicBrainzRecording', 'Recording', audio],
    ['MusicBrainz', 'MusicBrainzReleaseGroup', 'ReleaseGroup', album],
    ['MusicBrainz', 'MusicBrainzTrack', 'Track', audio],
    ['TheAudioDb', 'AudioDbAlbum', null, ['MusicAlbum']],
    ['TheAudioDb', 'AudioDbArtist', 'Artist', ['MusicArtist']],
    ['TheAudioDb', 'AudioDbAlbum', 'Album', audio],
    ['TheAudioDb', 'AudioDbArtist', 'OtherArtist', album],
    ['Zap2It', 'Zap2It', null, ['Series']],
  ];
  return rows.map(([Name, Key, Type, itemTypes, supports]) => ({
    id: Key + (Type ?? '') + 'ExternalId', name: Name, kind: 'externalId', order: 0, itemTypes, supports,
    getExternalIdInfo: () => ({ Name, Key, Type }),
  }));
}

export function createExternalLinksPlugin(musicBrainzServer = defaultServer) {
  const rows = [
    ['ComicVine','Comic Vine','https://comicvine.gamespot.com/',['Person','Book']],
    ['GoogleBooks','Google Books','https://books.google.com/books?id=',['Book']],
    ['ISBN','ISBN','https://search.worldcat.org/search?q=bn:',['Book']],
    ['MusicBrainzAlbum','MusicBrainz Album','/release/',['MusicAlbum']],
    ['MusicBrainzAlbumArtist','MusicBrainz Album Artist','/artist/',['MusicAlbum']],
    ['MusicBrainzArtist','MusicBrainz Artist','/artist/',['MusicArtist','Person']],
    ['MusicBrainzReleaseGroup','MusicBrainz Release Group','/release-group/',['MusicAlbum']],
    ['MusicBrainzTrack','MusicBrainz Track','/track/',['Audio','AudioBook']],
    ['AudioDbAlbum','TheAudioDb Album','https://www.theaudiodb.com/album/',['MusicAlbum']],
    ['AudioDbArtist','TheAudioDb Artist','https://www.theaudiodb.com/artist/',['MusicArtist','Person']],
    ['Zap2It','Zap2It','http://tvlistings.zap2it.com/overview.html?programSeriesId=',['*']],
  ] as const;
  const providers: ExternalUrlProvider[] = rows.map(([key, name, base, itemTypes]) => ({
    id: key + 'ExternalUrlProvider', name, kind: 'externalUrl', itemTypes,
    getExternalUrls(item) {
      const id = providerId(item, key);
      const prefix = base.startsWith('/') ? musicBrainzServer.replace(/\/+$/, '') + base : base;
      return id ? [prefix + id] : [];
    },
  }));
  providers.push({
    id: 'ImdbExternalUrlProvider', name: 'IMDb', kind: 'externalUrl', itemTypes: ['*'],
    getExternalUrls(item) {
      if (item.Type === 'Season') {
        const seriesId = providerId({ ProviderIds: item.SeriesProviderIds }, 'Imdb');
        return seriesId && item.IndexNumber != null
          ? ['https://www.imdb.com/title/' + seriesId + '/episodes/?season=' + item.IndexNumber] : [];
      }
      const id = providerId(item, 'Imdb');
      return id ? ['https://www.imdb.com/' + (item.Type === 'Person' ? 'name' : 'title') + '/' + id] : [];
    },
  });
  return { id: 'external-links', name: 'External links', providers: [...providers, ...identifierProviders()] } satisfies MetadataExtension;
}
