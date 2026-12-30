import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { opendir, lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { decodeConfigurationXml } from '../core/configuration-xml.js';
import { failureProperty } from '../core/operation-failure.js';
import { parseLibraryOptions } from '../library/options.js';
import { assertPortableMountStorageConfiguration, canonicalIdentityRoot, canonicalPortableMountContract,
  type PortableMount, type PortableMountContract } from '../storage/portable-mount-contract.js';
import { identityPathStyle } from '../storage/uri.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';

const local = process.platform === 'win32' ? 'windows' : 'posix';
const inside = (parent: string, child: string) => {
  const suffix = path.relative(parent, child);
  return !path.isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + path.sep);
};

/** Read the paths the native library actually records. Media files are
 * never enumerated recursively. URI credentials do not belong in a plan. */
export async function nativeLibraryRoots(programData: string) {
  const root = path.join(programData, 'root', 'default');
  const roots = new Map<string, PortableMount>();
  let unsupported = 0;
  const add = (value: string | null | undefined) => {
    if (!value) return;
    const pathStyle = identityPathStyle(value);
    if (pathStyle === 'uri') { unsupported++; return; }
    let identityRoot: string;
    try { identityRoot = canonicalIdentityRoot(value, pathStyle); }
    catch { unsupported++; return; }
    const caseSensitive = pathStyle !== 'windows';
    const key = caseSensitive ? identityRoot : ordinalIgnoreCaseKey(identityRoot);
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
    roots.set(key, { identityRoot, pathStyle, caseSensitive, accessRoot: '/media/' + hash,
      mountId: 'library-' + hash, returnPolicy: 'required' });
  };
  let entries: Dirent[];
  try {
    if (path.relative(await realpath(root), root)) throw new Error('Review linked library settings before migration');
    entries = await readdir(root, { withFileTypes: true });
  }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; entries = []; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) { unsupported++; continue; }
    if (!entry.isDirectory()) continue;
    const folder = path.join(root, entry.name);
    for (const member of await readdir(folder, { withFileTypes: true })) {
      if (!/^(?:options\.xml|.+\.mblink)$/iu.test(member.name)) continue;
      if (!member.isFile()) { unsupported++; continue; }
      const file = path.join(folder, member.name);
      if ((await lstat(file)).size > 16 * 1024 * 1024) throw new Error('Library settings are too large to inspect');
      const bytes = await readFile(file);
      if (/\.mblink$/iu.test(member.name)) add(bytes.toString('utf8').replace(/^\uFEFF/u, '').trim());
      else for (const info of parseLibraryOptions(decodeConfigurationXml(bytes)).PathInfos) add(info?.Path);
    }
  }
  return { mounts: [...roots.values()], unsupported };
}

// Keep only mount points. The Fs field can identify private remote accounts.
export function rcloneMountPoints(input: unknown): string[] {
  const entries = failureProperty(input, 'mountPoints');
  if (!Array.isArray(entries) || entries.length > 1024) throw new Error('Expected rclone mount/listmounts JSON');
  return entries.map(entry => {
    const point = typeof entry === 'string' ? entry : failureProperty(entry, 'MountPoint');
    if (typeof point !== 'string') throw new Error('Invalid mount point');
    return canonicalIdentityRoot(local === 'windows' && /^[a-z]:$/iu.test(point) ? point + '\\' : point, local);
  });
}

export function linuxRcloneMounts(mountinfo: string) {
  const result = [];
  for (const line of mountinfo.split('\n')) {
    const [details, fs] = line.split(' - ');
    if (!fs?.startsWith('fuse.rclone ')) continue;
    const target = details.split(' ')[4];
    if (target?.startsWith('/')) result.push(target.replace(/\\([0-7]{3})/gu,
      (_, code: string) => String.fromCharCode(parseInt(code, 8))));
  }
  return result;
}

export function localFolders(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected original path to local path pairs');
  return new Map(Object.entries(value).map(([key, folder]) => [key, canonicalIdentityRoot(folder, local)]));
}

async function checkFolder(directory: string) {
  try {
    if (path.relative(await realpath(directory), directory)) return 'linked';
    const handle = await opendir(directory, { bufferSize: 1 });
    try { return await handle.read() ? 'readable' : 'empty'; }
    finally { await handle.close(); }
  } catch (error) {
    const code = failureProperty(error, 'code');
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : code === 'EACCES' || code === 'EPERM' ? 'denied' : 'unavailable';
  }
}

async function mediaDirectoryId(root: string) {
  const entry = await lstat(root, { bigint: true });
  if (!entry.isDirectory() || path.relative(await realpath(root), root)) throw Error('The media directory changed during review.');
  return createHash('sha256').update(JSON.stringify([root, String(entry.dev), String(entry.ino)])).digest('hex');
}

export type ReviewedMediaFolder = { root: string; status: string; directoryId?: string };

export async function reviewMediaDirectory(root: string): Promise<ReviewedMediaFolder> {
  const status = await checkFolder(root);
  const directoryId = status === 'readable' || status === 'empty' ? await mediaDirectoryId(root) : undefined;
  return { root, status, directoryId };
}

// A mount can disappear during a long conversion or while the administrator
// reviews the result. A directory at the same path may now be a different one.
export async function mediaFoldersUnchanged(folders: readonly ReviewedMediaFolder[]) {
  for (const { root, status, directoryId } of folders) {
    if (!directoryId || await checkFolder(root) !== status || await mediaDirectoryId(root) !== directoryId) return false;
  }
  return true;
}

export async function planLocalMedia(programData: string, persisted: PortableMountContract, overrides = new Map<string, string>(),
  points: string[] = [], configuredPath?: (identityPath: string) => string | null | undefined) {
  const pinned = canonicalPortableMountContract(persisted);
  const { mounts, unsupported } = pinned.mounts.length ? { mounts: pinned.mounts, unsupported: 0 } : await nativeLibraryRoots(programData);
  const folders = new Map(overrides);
  if (process.platform === 'linux') {
    const info = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
    points = [...points, ...linuxRcloneMounts(info)];
  }
  const rclone = [...new Set(points)].sort((a, b) => b.length - a.length);
  const rows = [];
  for (const mount of mounts) {
    const { identityRoot, accessRoot, pathStyle, caseSensitive } = mount;
    const manual = folders.get(identityRoot);
    folders.delete(identityRoot);
    // An imported UNC path must not initiate an outbound network login.
    const original = pathStyle !== local ? 'other-platform' : identityRoot.startsWith('\\\\') && manual !== identityRoot
      ? 'network-review' : await checkFolder(identityRoot);
    const configured = manual === undefined ? configuredPath?.(identityRoot) : undefined;
    const root = manual ?? configured ?? identityRoot;
    const status = configured === null ? 'virtual' : root !== identityRoot ? await checkFolder(root) : original;
    const point = configured === null ? undefined : pathStyle === local || manual || configured ? rclone.find(value => inside(value, root)) : undefined;
    const ready = status === 'readable' && (root !== path.parse(root).root || !!manual) || !!manual && status === 'empty';
    const directoryId = status === 'readable' || status === 'empty' ? await mediaDirectoryId(root) : undefined;
    rows.push({ identityRoot, accessRoot, style: pathStyle, caseSensitive, root, status, ready, directoryId,
      original, rcloneMount: point, returnAction: !ready || root !== identityRoot ? 'restore-original-path'
        : point ? 'keep-rclone-mounted' : 'verify-original-path' });
  }
  if (folders.size) throw new Error('A supplied path is not a recorded media root. Review the inventory before mapping.');
  const ready = !unsupported && rows.every(row => row.ready);
  const definition = {
    instances: rows.map(({ root }, i) => ({ id: 'media-' + (i + 1), type: 'local', config: { root, writable: false } })),
    mounts: rows.map(({ accessRoot, caseSensitive }, i) =>
      ({ path: accessRoot, instanceId: 'media-' + (i + 1), root: '/', caseSensitive, capabilities: {} })),
    prefixes: rows.map(({ identityRoot, accessRoot, style, caseSensitive }) =>
      ({ identityRoot, accessRoot, style, caseSensitive, purpose: 'library', returnAccess: 'Restore the original media path before returning.' })),
  };
  if (ready) assertPortableMountStorageConfiguration(pinned, definition);
  return { ready, unsupported, pinned: !!pinned.mounts.length, folders: rows, rclone, definition };
}
