import { BindingError, HttpResult, queryValue } from './binding.js';
import { embyFilePage } from './emby-list.js';
import { binaryStreamResult } from './binary-result.js';
import { clrTrim } from '../metadata/whitespace.js';
import { getServerLogs, openServerLog, selectServerLog } from '../system/server-logs.js';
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
}
