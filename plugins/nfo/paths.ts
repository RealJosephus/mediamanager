import path from 'node:path';
import { identityPathStyle } from '@mediamanager/plugin-sdk/storage/uri';
import type { StorageTimestamp } from '@mediamanager/plugin-sdk/storage/contracts';

export interface NfoPathItem {
  Type: string;
  Path?: string | null;
  VideoType?: string | number | null;
  IsPlaceHolder?: boolean;
  IsInMixedFolder?: boolean;
}

export interface NfoPathContext {
  accessPath?: string | null;
  containingFolderPath?: string | null;
  seriesPath?: string | null;
  seriesSeason?: boolean;
}

const discTypes: ReadonlySet<unknown> = new Set(['Dvd', 'BluRay']);
const names: Readonly<Record<string, string | undefined>> = { Series: 'tvshow.nfo', Season: 'season.nfo', MusicAlbum: 'album.nfo', MusicArtist: 'artist.nfo' };

export function nfoPaths(item: NfoPathItem, { accessPath = item.Path, containingFolderPath, seriesPath, seriesSeason = false }: NfoPathContext = {}): string[] {
  if (!accessPath?.startsWith('/')) throw new TypeError('An absolute VFS access path is required for NFO access.');
  const containing = containingFolderPath ?? (discTypes.has(item.VideoType) && !item.IsPlaceHolder ? accessPath : path.posix.dirname(accessPath));
  const changeExtension = (value: string) => value.slice(0, value.length - path.posix.extname(value).length) + '.nfo';
  if (seriesSeason) return [path.posix.join(accessPath, 'tvshow.nfo'), ...(seriesPath ? [path.posix.join(seriesPath, 'tvshow.nfo')] : [])];
  const filename = names[item.Type];
  if (filename) return [path.posix.join(accessPath, filename)];
  if (item.Type === 'Episode') return [changeExtension(accessPath)];
  if (!['Movie', 'Video', 'MusicVideo'].includes(item.Type)) throw new TypeError(`Unsupported NFO item type: ${item.Type}`);
  const result: string[] = [];
  if (item.VideoType === 'Dvd' && !item.IsPlaceHolder) result.push(path.posix.join(containing, 'VIDEO_TS', 'VIDEO_TS.nfo'));
  if (!item.IsInMixedFolder && item.Type === 'Movie') result.push(path.posix.join(containing, 'movie.nfo'));
  result.push(!item.IsPlaceHolder && discTypes.has(item.VideoType) ? path.posix.join(containing, path.posix.basename(containing) + '.nfo') : changeExtension(accessPath));
  return result;
}

// File access and directory monitoring use different namespaces. Keep the
// sidecar's relative location, but report it beside the item's identity path.
export function nfoMonitorPath(item: NfoPathItem, context: NfoPathContext = {}): string {
  const accessPath = context.accessPath ?? item.Path;
  const sidecar = nfoPaths(item, context)[0];
  if (typeof accessPath !== 'string' || typeof item.Path !== 'string') throw new TypeError('NFO monitoring requires an item identity path.');
  const relative = path.posix.relative(accessPath, sidecar);
  const api = identityPathStyle(item.Path) === 'windows' ? path.win32 : path.posix;
  return api.resolve(item.Path, ...relative.split('/'));
}

const timestamp = (value: StorageTimestamp | null | undefined) => value == null ? -62135596800000 : new Date(typeof value === 'string' && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
  ? value.replace(' ', 'T') + 'Z' : value).valueOf();
function submillisecondTicks(value: StorageTimestamp | null | undefined): number {
  const fraction = typeof value === 'string' && /\d\d:\d\d:\d\d\.\d{3}(\d{1,4})/u.exec(value);
  return fraction ? Number(fraction[1].padEnd(4, '0')) : 0;
}

export function nfoHasChanged(modified: StorageTimestamp | null | undefined, dateLastSaved: StorageTimestamp | null | undefined): boolean {
  const milliseconds = timestamp(modified) - timestamp(dateLastSaved);
  // At exactly one minute in Date precision, the remaining 100 ns ticks decide.
  return milliseconds > 60_000 || milliseconds === 60_000 && submillisecondTicks(modified) > submillisecondTicks(dateLastSaved);
}
