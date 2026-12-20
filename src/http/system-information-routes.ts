import { BindingError, booleanValue, HttpResult, queryValue } from './binding.js';
import { embyFilePage, embyListOptions } from './emby-list.js';
import { binaryStreamResult } from './binary-result.js';
import { jsonProfile } from './json-profile.js';
import { clrTrim } from '../metadata/whitespace.js';
import { formatServerLog, getServerLogs, openServerLog, selectServerLog } from '../system/server-logs.js';
import { getSystemStorage } from '../system/storage-info.js';
import type { Localization } from '../core/i18n.js';
import type { SystemStorageServices } from '../system/storage-info.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

function bindLogName(query: QueryValues) {
  const name = queryValue(query, 'name');
  if (name === undefined || !clrTrim(name)) throw new BindingError('name', 'The name field is required.');
  return name;
}

export function registerSystemInformationRoutes(add: RouteRegistrar, services: SystemStorageServices,
  localization: Pick<Localization, 'context'>) {
  const policy = 'RequiresElevation';
  const logDirectory = () => services.applicationPaths?.logDirectoryPath;
  add('GET', '/System/Info/Storage', ({ signal }) => getSystemStorage({ applicationPaths: services.applicationPaths,
    imageProcessor: services.imageProcessor, encodingPaths: services.encodingPaths,
    libraryConfiguration: services.libraryConfiguration, fileSystem: services.fileSystem, mediaStorage: services.mediaStorage,
  }, signal), { policy });
  add('GET', '/System/Logs', ({ signal }) => getServerLogs(logDirectory(), localization.context.culture, signal), { policy });
  add('GET', '/System/Logs/Query', async ({ signal, query }) =>
    embyFilePage(query, await getServerLogs(logDirectory(), localization.context.culture, signal)), { policy });
  add('GET', '/System/Logs/Log', async ({ queryInput }) => {
    const selected = await selectServerLog(logDirectory(), queryInput);
    return selected ? binaryStreamResult(options => openServerLog(selected, options), {
      ranges: false, contentType: 'text/plain; charset=utf-8',
    }) : new HttpResult(404, 'Log file not found.', { text: true });
  }, { policy, bindQuery: bindLogName });
  for (const route of ['/System/Logs/{name}/Lines', '/System/Logs/{name}'] as const) {
    const lines = route.endsWith('/Lines');
    add('GET', route, async ({ params, query, request }) => {
      const name = params.name;
      const selected = name && !/[\\/\x00-\x1f\x7f]/u.test(name) && /\.(?:txt|log)$/iu.test(name)
        ? await selectServerLog(logDirectory(), name) : null;
      if (!selected) return new HttpResult(404, 'Log file not found.', { text: true });
      const sanitize = booleanValue(queryValue(query, 'sanitize'), 'sanitize', false);
      const setFilename = booleanValue(queryValue(query, 'setFilename'), 'setFilename', false);
      const profile = jsonProfile(request.headers.accept ?? '');
      const page = lines ? { ...embyListOptions(query), camel: profile === 'CamelCase' } : undefined;
      const contentType = lines ? 'application/json' + (profile ? '; profile="' + profile + '"' : '') + '; charset=utf-8'
        : 'text/plain; charset=utf-8';
      return binaryStreamResult(async options => {
        const handle = await openServerLog(selected, options);
        if (!sanitize && !page) return handle;
        return { statusCode: 200, headers: {}, stream: formatServerLog(handle.stream, sanitize, page), close: () => handle.close() };
      }, { ranges: false, contentType, filename: !lines && setFilename ? name : undefined });
    }, { policy });
  }
}
