import { VIDEO_TYPES } from './records.js';
import { hasFileProtocol } from './delete-permission.js';

export function canDownloadItem(item: { Type: string; Path?: string | null; VideoType?: string | null },
  user: { Policy?: { EnableContentDownloading?: boolean } | null } | null = null) {
  const supported = item.Type === 'Photo' || hasFileProtocol(item) && (
    ['Audio', 'AudioBook', 'Book'].includes(item.Type)
    || VIDEO_TYPES.has(item.Type) && item.VideoType !== 'Dvd' && item.VideoType !== 'BluRay');
  if (!supported || !user) return supported;
  if (!user.Policy) throw new TypeError('Content downloading requires an authoritative user policy.');
  return user.Policy.EnableContentDownloading === true;
}
