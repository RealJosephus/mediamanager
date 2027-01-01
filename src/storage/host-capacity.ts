import { readFile, realpath, stat, statfs } from 'node:fs/promises';
import path from 'node:path';

export function parseLinuxVolumes(table: string) {
  return table.split('\n').flatMap(entry => {
    const separator = entry.indexOf(' - ');
    if (separator < 0) return [];
    const [id, , , , encoded] = entry.slice(0, separator).split(' ');
    const type = entry.slice(separator + 3).split(' ', 1)[0];
    if (!encoded?.startsWith('/') || !type || !/^\d+$/u.test(id)) return [];
    const mount = encoded.replace(/\\([0-7]{3})/gu, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8)));
    return [{ id, mount, type }];
  });
}

export async function linuxVolumes() {
  try {
    return parseLinuxVolumes(await readFile('/proc/self/mountinfo', 'utf8'));
  } catch {
    // Other Unix environments are not guaranteed to expose procfs.
    return [];
  }
}

export function containingVolume(target: string, volumes: ReturnType<typeof parseLinuxVolumes>) {
  return volumes.filter(({ mount }) => target === mount || target.startsWith(mount === '/' ? mount : mount + '/'))
    .sort((left, right) => right.mount.length - left.mount.length)[0];
}

async function volumeRoot(filename: string) {
  const device = (await stat(filename, { bigint: true })).dev;
  let root = filename;
  for (let parent = path.dirname(root); root !== parent; parent = path.dirname(root)) {
    if ((await stat(parent, { bigint: true })).dev !== device) break;
    root = parent;
  }
  return root;
}

/** Read capacity available to this process from the filesystem owning a path. */
export async function hostFolderCapacity(filename: string, { signal }: { signal?: AbortSignal } = {}) {
  signal?.throwIfAborted();
  const target = await realpath(filename);
  const { bavail, blocks, bsize } = await statfs(target, { bigint: true });
  if (bsize <= 0n || bavail < 0n || blocks < bavail) return null;
  const volumes = process.platform === 'linux' ? await linuxVolumes() : [];
  const mounted = containingVolume(target, volumes);
  const deviceId = mounted?.mount ?? (process.platform === 'win32' ? path.parse(target).root : await volumeRoot(target));
  const type = mounted?.type ?? '';
  const storageType = deviceId.startsWith('\\\\') || /^(?:nfs[0-9]*|cifs|smb[0-9]*|9p|afs|fuse\.sshfs)$/u.test(type) ? 'Network'
    : /^(?:tmpfs|ramfs)$/u.test(type) ? 'Ram'
      : /^(?:iso9660|udf)$/u.test(type) ? 'CDRom'
        : 'Fixed';
  signal?.throwIfAborted();
  return { freeBytes: bavail * bsize, usedBytes: (blocks - bavail) * bsize, deviceId, storageType };
}
