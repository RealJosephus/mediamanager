import { existsSync, type BigIntStats } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { containingVolume, linuxVolumes } from '../../src/storage/host-capacity.js';
import { inside } from '../../src/migration/emby/files.js';
import type { ObserveInput } from '../../src/migration/metadata-inventory.js';

type Volumes = Awaited<ReturnType<typeof linuxVolumes>>;
type Locations = {
  source?: string;
  configuration?: string;
  catalog?: string;
  metadata?: string;
  template?: string;
  templateConfiguration?: string;
  templateCatalog?: string;
  templateMetadata?: string;
  destination: string;
};

// These are observations in the reviewing process's namespace. A bind
// mount can share its device with the root filesystem. Neither a mount nor
// a distinct device establishes what an uninstaller will remove.
export function installationLocation(folder: string, program: string, volumes: Volumes | undefined, container: boolean) {
  const volume = volumes && containingVolume(folder, volumes);
  if (volume?.type === 'tmpfs' || volume?.type === 'ramfs') return 'memory';
  if (inside(program, folder) && (!volume || !inside(program, volume.mount) || volume.mount === program)) return 'program';
  if (!volumes) return container ? 'unknown' : 'host';
  if (!volume) return 'unknown';
  if (volume.mount !== '/') return 'mounted';
  if (container) return 'container';
  return volume.type === 'overlay' || volume.type === 'fuse.overlayfs' ? 'unknown' : 'host';
}

type Material = Parameters<ObserveInput>[0] | 'templateCatalog' | 'templateMetadata' | 'templateJournal'
  | 'earlierJellyfin' | 'earlierEmby' | 'earlierJournal';
type Usage = { bytes: bigint; allocated: bigint };

// Use the actual file's device, including nested mounts within artwork.
// File lengths count every name a copy must reproduce. POSIX block usage
// counts a multiply linked inode once, without retaining every path.
export class InstallationFiles {
  readonly devices = new Map<string, Map<Material, Usage>>();
  readonly earlierCatalogs = { verified: 0, unavailable: 0 };
  readonly #links = new Set<string>();

  record(kind: Material, state: BigIntStats) {
    const key = String(state.dev);
    const device = this.devices.get(key) ?? new Map<Material, Usage>();
    this.devices.set(key, device);
    const item = device.get(kind) ?? { bytes: 0n, allocated: 0n };
    item.bytes += state.size;
    if (process.platform !== 'win32') {
      const link = state.nlink > 1n && state.ino ? key + '/' + state.ino : undefined;
      if (!link || !this.#links.has(link)) item.allocated += state.blocks * 512n;
      if (link) this.#links.add(link);
    }
    device.set(kind, item);
  }
}

export async function inspectInstallation(locations: Locations, files = new InstallationFiles()) {
  const program = path.resolve(import.meta.dirname, '../..');
  const linux = process.platform === 'linux';
  const volumes = linux ? await linuxVolumes() : undefined;
  const container = linux && (!!process.env.container || existsSync('/.dockerenv') || existsSync('/run/.containerenv'));
  const capacity = new Map<string, bigint | undefined>();
  const folders = [];
  for (const [role, folder] of Object.entries(locations)) {
    if (!folder) continue;
    // The destination is a new child of the reviewed workspace.
    const target = role === 'destination' ? path.dirname(folder) : folder;
    const location = installationLocation(target, program, volumes, container);
    const mountId = volumes && containingVolume(target, volumes)?.id;
    const state = await lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const device = state?.isDirectory() ? String(state.dev) : undefined;
    if (device !== undefined) {
      const free = await statfs(target, { bigint: true }).then(fs => fs.bavail * fs.bsize, () => undefined);
      const previous = capacity.get(device);
      if (!capacity.has(device) || free !== undefined && (previous === undefined || free < previous)) capacity.set(device, free);
    }
    folders.push({ role, path: folder, location, mountId, device, directoryId: state?.ino.toString() });
  }
  // A nested volume may have no reviewed root of its own. Do not query
  // unrelated paths or infer capacity from an ancestor on a different disk.
  for (const device of [...files.devices.keys()].sort()) if (!capacity.has(device)) capacity.set(device, undefined);
  const storage = [...capacity].map(([device, free]) => ({
    device, availableBytes: free?.toString(),
    files: [...(files.devices.get(device) ?? [])].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([kind, usage]) => ({ kind, bytes: String(usage.bytes),
        ...process.platform !== 'win32' && { allocatedBytes: String(usage.allocated) } })),
  }));
  const { verified, unavailable } = files.earlierCatalogs;
  return { program, folders, storage, ...(verified + unavailable > 0 && { earlierCatalogs: { verified, unavailable } }) };
}

export function describeInstallation(review: Awaited<ReturnType<typeof inspectInstallation>>, setup: boolean) {
  const index = new Map(review.storage.map(({ device }, i) => [device, i]));
  return { ...!setup && { program: review.program },
    ...review.earlierCatalogs && { earlierCatalogs: review.earlierCatalogs },
    volumes: review.storage.map(({ device: _device, files, ...volume }) => {
      // Older clients reject unknown file categories in the primary inventory.
      const earlierFiles = files.filter(row => row.kind.startsWith('earlier'));
      return { ...volume, files: files.filter(row => !row.kind.startsWith('earlier')),
        ...earlierFiles.length && { earlierFiles } };
    }),
    folders: review.folders.map(({ role, path, location, device }) => ({
      role, path, location, ...device !== undefined && { volume: index.get(device) },
    })) };
}
