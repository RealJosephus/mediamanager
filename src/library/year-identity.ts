import path from 'node:path';
import { getNewItemId } from '../core/identity.js';
import { nativeGuid } from '../users/native.js';

interface YearIdentityOptions {
  programDataPath?: string | null;
  metadataPath?: string | null;
  configuration?: { EnableCaseSensitiveItemIds?: boolean; EnableNormalizedItemByNameIds?: boolean | null };
}
export function nativeYearIdentity(name: string, { programDataPath: root, metadataPath, configuration = {} }: YearIdentityOptions) {
  if (!root) throw Object.assign(new Error('Year metadata requires the native program data path.'), { code: 'metadata-context-required' });
  const pathApi = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? path.win32 : path.posix;
  const relative = pathApi.join('Year', name);
  const yearPath = pathApi.join(metadataPath ?? pathApi.join(root, 'metadata'), relative);
  return { Id: nativeGuid(getNewItemId(yearPath, 'MediaBrowser.Controller.Entities.Year', {
    programDataPath: root, enableCaseSensitiveItemIds: configuration.EnableCaseSensitiveItemIds,
    forceCaseInsensitive: configuration.EnableNormalizedItemByNameIds ?? true,
  })), Path: yearPath, StoredPath: `%MetadataPath%${pathApi.sep}${relative}` };
}
