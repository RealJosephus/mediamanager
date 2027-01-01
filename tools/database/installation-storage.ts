import { existsSync } from 'node:fs';
import path from 'node:path';
import { containingVolume, linuxVolumes } from '../../src/storage/host-capacity.js';
import { inside } from '../../src/migration/emby/files.js';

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

export async function inspectInstallation(locations: Locations) {
  const program = path.resolve(import.meta.dirname, '../..');
  const linux = process.platform === 'linux';
  const volumes = linux ? await linuxVolumes() : undefined;
  const container = linux && (!!process.env.container || existsSync('/.dockerenv') || existsSync('/run/.containerenv'));
  const folders = Object.entries(locations).flatMap(([role, folder]) => {
    if (!folder) return [];
    // The destination is a new child of the reviewed workspace.
    const target = role === 'destination' ? path.dirname(folder) : folder;
    const location = installationLocation(target, program, volumes, container);
    const mountId = volumes && containingVolume(target, volumes)?.id;
    return [{ role, path: folder, location, mountId }];
  });
  return { program, folders };
}

export function describeInstallation(review: Awaited<ReturnType<typeof inspectInstallation>>, setup: boolean) {
  return { ...!setup && { program: review.program },
    folders: review.folders.map(({ mountId: _mount, ...folder }) => folder) };
}
