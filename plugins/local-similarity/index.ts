import type { PluginActivationContext, PluginSimilarItem, PluginSimilarMovieRanking,
  PluginSimilarSelection } from '@mediamanager/plugin-sdk/plugin-context';

const name = 'Local Genre/Tag';

export const ranking = {
  genre: 10, tag: 5, studio: 5, director: 50, cast: 15, candidateMultiplier: 3,
} satisfies PluginSimilarMovieRanking;

export function select(item: Pick<PluginSimilarItem, 'Type' | 'IsMovie' | 'IsSeries'>,
  { enableExternalContent }: { enableExternalContent: boolean }): PluginSimilarSelection | null {
  const match = { matchGenres: true, matchTags: true };
  if (item.Type === 'LiveTvProgram') {
    if (item.IsMovie) return { ...match, groupByMetadataKey: true,
      itemTypes: enableExternalContent ? ['Movie', 'Trailer', 'LiveTvProgram'] : ['Movie'] };
    // The native Program kind has no repository mapping for an unclassified broadcast.
    return item.IsSeries ? { ...match, itemTypes: ['Series'] } : null;
  }
  if (!item.Type) return null;
  return { ...match, itemTypes: [item.Type], excludeArtists: item.Type !== 'Series' };
}

export async function activate(context: PluginActivationContext) {
  await context.register('similar', { name, kind: 'local', itemTypes: ['Movie', 'Trailer'], movieRanking: ranking });
  await context.register('similar', { name, kind: 'local',
    itemTypes: ['Series', 'MusicArtist', 'MusicAlbum', 'Audio', 'LiveTvProgram'], select });
}
