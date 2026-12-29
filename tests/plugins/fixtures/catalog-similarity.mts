import type { PluginActivationContext } from '@mediamanager/plugin-sdk/plugin-context';

export async function activate(context: PluginActivationContext) {
  const weights = { genre: 3, tag: 4, director: 7, studio: 8, cast: 6, candidateMultiplier: 2 };
  await context.register('similar', { name: 'Film ratings', kind: 'local', itemTypes: ['Movie'], movieRanking: weights });
  weights.genre = 900;
  await context.register('similar', {
    name: 'Related broadcasts', kind: 'local', itemTypes: ['LiveTvProgram'],
    async select(item, query, signal) {
      signal.throwIfAborted();
      if ('catalog' in query || 'Path' in item || query.user?.Id !== 'viewer' || 'Policy' in query.user) {
        throw new Error('Unexpected catalog access.');
      }
      if (!item.IsSeries) return null;
      return { itemTypes: ['Series'], matchGenres: true, matchTags: query.enableExternalContent };
    },
  });
}
