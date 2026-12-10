import { HttpResult, integerValue, queryValue } from './binding.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';
import type { CrossSourceWatchStore } from '../sessions/cross-source-watch.js';
import { domainError } from '../users/native.js';

interface CrossSourceWatchRoutes {
  crossSourceWatch?: Pick<CrossSourceWatchStore, 'ingest' | 'list'>;
}

function account(auth: RouteAuthentication) {
  if (auth.IsApiKey || !auth.User) throw domainError(403, 'A personal account is required for cross-source watch state.');
  return auth.User.Id;
}

export function registerCrossSourceWatchRoutes(add: RouteRegistrar, { crossSourceWatch }: CrossSourceWatchRoutes) {
  if (!crossSourceWatch) return;
  add('POST', '/Users/Me/ExternalWatchHistory', async context => new HttpResult(200,
    await crossSourceWatch.ingest(account(context.auth), context.body, context.signal),
    { headers: { 'Cache-Control': 'private, no-store' } }), {
    body: true, bindBody: body => body, abortOnDisconnect: true,
  });

  add('GET', '/Users/Me/ExternalWatchHistory', async context => {
    const userId = account(context.auth);
    const field = (name: string) => queryValue(context.query, name);
    const offset = integerValue(field('StartIndex'), 'StartIndex', 0);
    const limit = integerValue(field('Limit'), 'Limit', 40);
    if (offset < 0 || limit < 1 || limit > 100) throw domainError(400, 'Invalid watch state page.');
    const result = await crossSourceWatch.list(userId, { offset, limit, domain: field('Domain'), providerIds: {
      tmdb: field('Tmdb'), imdb: field('Imdb'), tvdb: field('Tvdb'), musicbrainz: field('MusicBrainz'), anilist: field('AniList'),
    } }, context.signal);
    return new HttpResult(200, result, { headers: { 'Cache-Control': 'private, no-store' } });
  }, { abortOnDisconnect: true });
}
