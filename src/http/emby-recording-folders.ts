import { HttpResult, httpError } from './binding.js';
import { bindLiveTvConfiguration } from './live-tv-configuration-binding.js';
import { libraryPhysicalLocations } from '../library/postgres-library-folders.js';
import { nativeFileSystemPathKey } from '../library/root-folder-file-data.js';
import { dtoId, nonemptyId } from '../library/records.js';
import type { LiveTvConfigurationValue } from '../core/live-tv-configuration-store.js';
import type { LibraryConfigurationService } from '../library/library-configuration-service.js';
import type { RouteBindingContext } from './route-contracts.js';

export interface RecordingLibraryServices {
  serverId?: string;
  library?: Parameters<typeof libraryPhysicalLocations>[0];
  libraryConfiguration?: Pick<LibraryConfigurationService, 'getVirtualFolders'>;
  libraryScanHost?: Parameters<typeof libraryPhysicalLocations>[1];
}

const groups = ['Recording', 'MovieRecording', 'SeriesRecording'] as const;
type Group = typeof groups[number];
type Destination = { id: string; key: string; name: string; path: string };
type Locations = Record<Group, Destination[]>;

/** Match each configured library path to its indexed physical folder, never
 * the virtual collection id. An unscanned or ambiguous path is not a target. */
async function destinations(services: RecordingLibraryServices, signal?: AbortSignal): Promise<Locations> {
  const { library, libraryScanHost, libraryConfiguration } = services;
  if (!library || !libraryScanHost || !libraryConfiguration) throw new HttpResult(503);
  const folders = await libraryConfiguration.getVirtualFolders();
  const physical = await libraryPhysicalLocations(library, libraryScanHost, signal);
  return recordingDestinations(folders, physical);
}

type RecordingLibrary = Pick<Awaited<ReturnType<LibraryConfigurationService['getVirtualFolders']>>[number],
  'Name' | 'CollectionType' | 'Locations'>;

export function recordingDestinations(folders: readonly RecordingLibrary[],
  physical: readonly { id: string; path: string | null }[]): Locations {
  const byPath = new Map<string, string | null>(), byId = new Map<string, string | null>();
  for (const row of physical) {
    const key = nativeFileSystemPathKey(row.path);
    if (!key || !nonemptyId(row.id)) continue;
    const id = dtoId(row.id);
    byPath.set(key, byPath.has(key) && byPath.get(key) !== id ? null : id);
    byId.set(id, byId.has(id) && byId.get(id) !== key ? null : key);
  }
  const result: Locations = { Recording: [], MovieRecording: [], SeriesRecording: [] };
  for (const { Name, CollectionType, Locations } of folders) {
    const group = CollectionType === 'movies' ? 'MovieRecording' : CollectionType === 'tvshows' ? 'SeriesRecording'
      : CollectionType == null || CollectionType === 'mixed' ? 'Recording' : null;
    if (!group) continue;
    const rows = result[group];
    for (const path of Locations) {
      const key = nativeFileSystemPathKey(path);
      if (!key) continue;
      const id = byPath.get(key);
      if (!id || byId.get(id) !== key || rows.some(entry => entry.id === id)) continue;
      rows.push({ id, key, path, name: Name });
    }
  }
  // Show just enough of each path to distinguish equally named destinations.
  // Multiple disks often use the same last directory within one library.
  for (const group of groups) {
    const rows = result[group];
    const labels = rows.map(row => {
      const parts = row.path.split(/[\\/]/u).filter(Boolean);
      return { prefix: row.name, parts };
    });
    for (const [index, row] of rows.entries()) {
      const { prefix, parts } = labels[index]!;
      if (!parts.length) continue;
      let depth = 1;
      while (depth < parts.length && labels.some((other, i) => i !== index && other.prefix === prefix &&
        other.parts.slice(-depth).join('/') === parts.slice(-depth).join('/'))) depth++;
      row.name = prefix + ' - ' + parts.slice(-depth).join('/');
    }
  }
  return result;
}

export async function availableRecordingOptions(services: RecordingLibraryServices, signal?: AbortSignal) {
  const locations = await destinations(services, signal);
  return Object.fromEntries(groups.map(group => [group + 'Folders', locations[group].map(row => ({
    Id: row.id, Name: row.name, Type: 'Folder', ServerId: services.serverId,
  }))]));
}

export async function embyRecordingConfiguration(services: RecordingLibraryServices, current: LiveTvConfigurationValue,
  signal?: AbortSignal) {
  if (!current || !groups.some(group => current[`${group}Path`])) return current;
  const locations = await destinations(services, signal);
  const result: Record<string, unknown> = { ...current };
  for (const group of groups) {
    const field = `${group}Path` as const;
    const key = nativeFileSystemPathKey(current[field]);
    const match = key && locations[group].find(row => row.key === key);
    if (!match) continue;
    result[group + 'FolderId'] = match.id;
    // Modern Web hides the path inputs but resubmits their values. Clearing
    // the selected destination must not restore a stale hidden path.
    delete result[field];
  }
  return result;
}

export function bindRecordingConfiguration(body: unknown, source: string, context: RouteBindingContext) {
  const configuration = bindLiveTvConfiguration(body, source);
  const ids = new Map<Group, string>();
  if (context.embyClient && body && typeof body === 'object') {
    for (const [field, value] of Object.entries(body)) {
      const group = groups.find(name => (name + 'FolderId').toLowerCase() === field.toLowerCase());
      if (!group || value == null || value === '') continue;
      if (typeof value !== 'string' || !/^[a-f0-9]{32}$/iu.test(value) || ids.has(group))
        throw httpError(400, 'Invalid recording folder id.');
      ids.set(group, value.toLowerCase());
    }
  }
  return { configuration, ids };
}

export async function resolveRecordingConfiguration(services: RecordingLibraryServices,
  { configuration, ids }: ReturnType<typeof bindRecordingConfiguration>, signal?: AbortSignal) {
  if (ids.size) {
    const locations = await destinations(services, signal);
    for (const [group, id] of ids) {
      const selected = locations[group].find(row => row.id === id);
      if (!selected) throw httpError(400, 'The recording folder is unavailable for this content type.');
      configuration[group + 'Path'] = selected.path;
    }
  }
  return configuration;
}
