import { guidValue, integerValue, queryValue } from './binding.js';
import { trickplayPlaylist, trickplayTile } from '../playback/trickplay.js';
import type { QueryValues } from './binding.js';
import type { RouteParameters, RouteRegistrar } from './route-contracts.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { TrickplayLibrary } from '../playback/trickplay.js';

interface TrickplayRouteServices {
  library?: TrickplayLibrary;
  store?: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  fileSystem?: Pick<StorageFileSystem, 'accessPath' | 'vfs'>;
  previewMediaFiles?: Pick<StorageFileSystem, 'accessPath' | 'vfs'>;
}

export function registerTrickplayRoutes(add: RouteRegistrar, { library, store, fileSystem, previewMediaFiles }: TrickplayRouteServices) {
  if (!library || !store || !fileSystem) return;
  const bind = (context: { query: QueryValues; params: RouteParameters }) => {
    const itemId = guidValue(context.params.itemId, 'itemId');
    return [guidValue(queryValue(context.query, 'mediaSourceId'), 'mediaSourceId', itemId),
      integerValue(context.params.width, 'width')] as const;
  };
  add('GET', '/Videos/{itemId}/Trickplay/{width}/tiles.m3u8', context => trickplayPlaylist({ library, store },
    ...bind(context), { user: context.auth.User, token: context.auth.Token, embyClient: context.embyClient, signal: context.signal }));
  add('GET', '/Videos/{itemId}/Trickplay/{width}/{index}.jpg', context => trickplayTile({ library, store, fileSystem, previewMediaFiles },
    ...bind(context), integerValue(context.params.index, 'index'), { user: context.auth.User, signal: context.signal }));
}
