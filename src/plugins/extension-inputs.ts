import type { RouteContext } from '../http/route-contracts.js';
import type { IntroProvider } from '../library/intro-providers.js';
import type { RefreshLibraryTaskOptions } from '../tasks/refresh-library-task.js';
import type { PluginIntroProvider, PluginIntroReference, PluginRouteContext, PluginTaskOptions } from './extension-contracts.js';

const credentials = new Set(['apikey', 'api_key', 'x-emby-token', 'x-mediabrowser-token',
  'authorization', 'x-emby-authorization', 'access_token']);

export function pluginRouteInput(context: RouteContext): PluginRouteContext {
  const { auth, params, body, signal, embyClient, embyPath, remoteEndPoint } = context;
  const query = new URLSearchParams();
  for (const [name, value] of context.query) {
    if (!credentials.has(name.toLowerCase())) query.append(name, value);
  }
  return {
    auth: Object.freeze({ IsAuthenticated: auth.IsAuthenticated, UserId: auth.UserId,
      IsAdministrator: auth.IsAdministrator, IsApiKey: auth.IsApiKey }),
    params: Object.freeze({ ...params }), query, body: structuredClone(body), signal, embyClient, embyPath, remoteEndPoint,
  };
}

export function pluginTaskInput(options: RefreshLibraryTaskOptions): PluginTaskOptions {
  const { localization, onError, programDataPath, configurationDirectoryPath, dataPath, pluginAdmission } = options;
  return Object.freeze({ onError, programDataPath, configurationDirectoryPath, dataPath, pluginAdmission,
    localization: localization?.text && Object.freeze({ text: localization.text.bind(localization) }) });
}

export function pluginIntroInput(item: Parameters<IntroProvider['getIntros']>[0],
  options: Parameters<IntroProvider['getIntros']>[1]): Parameters<PluginIntroProvider['getIntros']> {
  const { Id, Type, Name, OriginalTitle, ProductionYear, Genres, Tags, ProviderIds } = item;
  const ids = ProviderIds instanceof Map ? ProviderIds.entries() : Object.entries(ProviderIds ?? {});
  const user = options.user, name = user && 'Name' in user ? user.Name : undefined;
  return [{
    Id, Type, Name, OriginalTitle: typeof OriginalTitle === 'string' ? OriginalTitle : null, ProductionYear,
    Genres: Genres?.filter(value => value != null), Tags: Tags?.filter(value => value != null),
    ProviderIds: Object.fromEntries(ids),
  }, {
    signal: options.signal,
    user: user ? Object.freeze({ Id: user.Id, ...(typeof name === 'string' && { Name: name }) }) : null,
  }];
}

export function copyIntroReferences(value: unknown, signal: AbortSignal): PluginIntroReference[] {
  if (!value || typeof value !== 'object' || !(Symbol.iterator in value) || typeof value[Symbol.iterator] !== 'function') {
    throw new TypeError('An intro provider must supply an iterable of references.');
  }
  const batch: PluginIntroReference[] = [];
  signal.throwIfAborted();
  for (const { ItemId, Path } of value as Iterable<PluginIntroReference>) {
    signal.throwIfAborted();
    if (ItemId != null && typeof ItemId !== 'string' || Path != null && typeof Path !== 'string') {
      throw new TypeError('An intro reference must use a string ID or path.');
    }
    batch.push({ ...(ItemId != null && { ItemId }), ...(Path != null && { Path }) });
  }
  return batch;
}
