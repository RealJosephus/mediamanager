import { nonemptyId } from './records.js';
import { mediaSourceCount } from './media-versions.js';

interface ProtocolItem { IsFileProtocol?: boolean | null; Path?: string | null }
interface OwnedMediaItem extends ProtocolItem {
  Id: string;
  Type: string;
  ParentId?: string | null;
  PrimaryVersionId?: string | null;
  AdditionalParts?: { length: number } | null;
  LocalAlternateVersions?: { length: number } | null;
  MediaSourceCount?: number | null;
  IsInMixedFolder?: boolean | null;
}
type MediaVersionState = Parameters<typeof mediaSourceCount>[1];

export const isFileProtocol = (item: ProtocolItem) => item.IsFileProtocol ?? (!!item.Path && !/^(?:http|rtsp|rtmp|rtp|ftp|udp)/i.test(item.Path)
  && (!item.Path.includes('://') || /^file:\/\//i.test(item.Path)));

/** Native virtual SupportsOwnedItems, including Folder/Audio/Episode overrides. */
export function supportsOwnedItems(item: OwnedMediaItem, state?: MediaVersionState | null) {
  if (['Audio', 'AudioBook'].includes(item.Type)) return false;
  if (item.Type === 'Episode') return Boolean(item.AdditionalParts?.length || item.LocalAlternateVersions?.length
    || (state ? mediaSourceCount(item, state) : item.MediaSourceCount ?? 1) > 1);
  if (item.Type === 'UserRootFolder') return true;
  return Boolean(nonemptyId(item.ParentId) && isFileProtocol(item));
}

export function searchesContainingFolderForExtras(item: OwnedMediaItem, state?: MediaVersionState | null) {
  return isFileProtocol(item) && supportsOwnedItems(item, state) && !item.IsInMixedFolder
    && !['Folder', 'CollectionFolder', 'UserRootFolder', 'AggregateFolder'].includes(item.Type);
}
