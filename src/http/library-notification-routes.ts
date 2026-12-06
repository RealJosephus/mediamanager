import { BindingError, httpError, noContent, queryValue } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { visitLibraryProviderPaths } from '../library/postgres-library-notifications.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const root = { type: 'object', clrType: 'Jellyfin.Api.Models.LibraryDtos.MediaUpdateInfoDto', reference: 'MediaUpdateInfo' } satisfies JsonModelObjectRule;
const update = { type: 'object', clrType: 'Jellyfin.Api.Models.LibraryDtos.MediaUpdateInfoPathDto', reference: 'MediaUpdatePath', nullable: true } satisfies JsonModelObjectRule;
const schema = { definitions: {
  MediaUpdateInfo: { defaults: { Updates: [] }, required: ['Updates'], fields: {
    Updates: { type: 'array', clrType: 'System.Collections.Generic.IReadOnlyList`1[' + update.clrType + ']', item: update, nullable: true },
  } },
  MediaUpdatePath: { defaults: { Path: null, UpdateType: null }, fields: { Path: string, UpdateType: string } },
} } satisfies JsonModelSchema;

const queryString = (query: QueryValues, name: string) => {
  const value = queryValue(query, name);
  return value == null || clrTrim(value) === '' ? null : value;
};

interface LibraryNotificationServices {
  store?: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  library?: { options?: { expandPath?(path: string | null): string | null | undefined } };
  libraryMonitor?: { reportFileSystemChanged(path: string): unknown };
}

function bindUpdatedMedia(value: unknown, source: string) {
  if (value === null) throw new BindingError('', 'A non-empty request body is required.');
  const dto = validateJsonModel(bindJsonModel(value, { schema, root, source }), { schema, root });
  const updates = dto?.Updates;
  if (!Array.isArray(updates)) throw new TypeError('Expected a bound media update list.');
  return updates.map((item: unknown) => {
    if (item === null) return null;
    if (typeof item === 'object' && 'Path' in item && (item.Path === null || typeof item.Path === 'string')) return item.Path;
    throw new TypeError('Expected a bound media update path.');
  });
}

export function registerLibraryNotificationRoutes(add: RouteRegistrar, { store, library, libraryMonitor }: LibraryNotificationServices) {
  const report = (path: string | null | undefined) => {
    if (!path) throw httpError(400, 'Item path cannot be empty.');
    if (!libraryMonitor) throw httpError(501, 'Library change reporting requires the directory monitor.');
    return libraryMonitor.reportFileSystemChanged(path);
  };
  const visits = (kind: 'Series' | 'Movie', provider: 'Tvdb' | 'Imdb' | 'Tmdb', value: string | null, signal: AbortSignal) => {
    if (!store) throw httpError(501, 'Library change reporting requires PostgreSQL.');
    return store.run(session => visitLibraryProviderPaths(session, { kind, provider, value, signal },
      (path: string | null) => report(library?.options?.expandPath?.(path) ?? path)), { signal });
  };

  add('POST', ['/Library/Series/Added', '/Library/Series/Updated'], async ({ query, signal }) => {
    await visits('Series', 'Tvdb', queryString(query, 'tvdbId'), signal);
    return noContent();
  });
  add('POST', ['/Library/Movies/Added', '/Library/Movies/Updated'], async ({ query, signal }) => {
    const imdb = queryString(query, 'imdbId'), tmdb = queryString(query, 'tmdbId');
    if (imdb !== null || tmdb !== null) await visits('Movie', imdb !== null ? 'Imdb' : 'Tmdb', imdb ?? tmdb, signal);
    return noContent();
  });
  add('POST', '/Library/Media/Updated', async ({ body }) => {
    for (const path of body) await report(path);
    return noContent();
  }, { body: true, bodyType: root.clrType, bodyParameter: 'dto', bindBody: bindUpdatedMedia });
}
