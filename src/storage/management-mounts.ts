import { randomUUID } from 'node:crypto';
import { failureProperty } from '../core/operation-failure.js';
import { mountCapabilityNames } from './contracts.js';
import { only, writePermissions } from './instance-settings.js';
import { isWithin, normalizePath } from './paths.js';
import { identityPathStyle, parseSourceUri } from './uri.js';
import { isMountCaseInsensitive } from './vfs.js';
import type { StorageConfiguration, StorageInspection } from '../storage-bootstrap.js';
import type { MountCapability } from './contracts.js';

type Instance = { id: string; editable: boolean; available: boolean; writes: MountCapability[] };
type Mount = StorageConfiguration['mounts'][number];
type Prefix = StorageConfiguration['prefixes'][number];
const access = (prefix: Prefix) => normalizePath(prefix.accessRoot);

function containing(definition: StorageConfiguration, path: string) {
  return definition.prefixes.filter(prefix => isWithin(path, access(prefix)))
    .sort((a, b) => access(b).length - access(a).length)[0];
}

export function systemMount(definition: StorageConfiguration, mount: Mount) {
  const path = normalizePath(mount.path);
  return isWithin(path, '/__application') || definition.prefixes.some(prefix =>
    prefix.purpose === 'application' && (isWithin(access(prefix), path) || isWithin(path, access(prefix))));
}

export function mountView(owner: StorageInspection, declaration: Mount) {
  const { definition, vfs, identityMap, metadataIdentityMap, portableMountContract } = owner;
  const { mount } = vfs.resolveMount(declaration.path);
  const { path, instanceId, root } = mount;
  const prefix = containing(definition, path);
  const purpose = prefix?.purpose ?? 'library', style = prefix?.style ?? 'posix';
  let identityRoot = '';
  if (prefix && access(prefix) === path) identityRoot = prefix.identityRoot;
  else if (prefix && style !== 'uri') {
    identityRoot = (purpose === 'metadata' ? metadataIdentityMap : identityMap).identityFor(path).identityPath;
  }
  const editable = !!identityRoot && !systemMount(definition, declaration);
  const pinned = !!portableMountContract?.mounts.some(row => isWithin(row.accessRoot, path));
  const removable = editable && !pinned
    && !definition.bindings?.some(binding => isWithin(normalizePath(binding.accessPath), path))
    && !definition.ignorePrefixes?.some(row => isWithin(access(row), path))
    && !definition.mounts.some(other => other !== declaration && isWithin(normalizePath(other.path), path))
    && !definition.prefixes.some(row => row !== prefix && isWithin(access(row), path));
  return { path, instanceId, root, identityRoot, purpose, style, returnAccess: declaration.returnAccess ?? prefix?.returnAccess ?? '',
    caseSensitive: !isMountCaseInsensitive(mount), writes: mountCapabilityNames.filter(name => mount.capabilities[name]),
    editable, removable, pinned };
}

function addMount(owner: StorageInspection, next: StorageConfiguration, input: Record<string, unknown>, mount: Omit<Mount, 'path'>) {
  const { identityRoot, purpose, style, returnAccess } = input;
  if (typeof identityRoot !== 'string' || /[\0\r\n]/u.test(identityRoot) || typeof returnAccess !== 'string' || !returnAccess.trim()
    || purpose !== 'library' && purpose !== 'metadata' || style !== 'uri' && style !== 'posix' && style !== 'windows'
    || style !== identityPathStyle(identityRoot)) throw new TypeError('Invalid storage path binding.');
  if (style === 'uri' && (!parseSourceUri(identityRoot, { prefix: true }).origin || !URL.parse(identityRoot)?.host)) {
    throw new TypeError('A source URI must specify an origin.');
  }
  const mapping = purpose === 'metadata' ? owner.metadataIdentityMap : owner.identityMap;
  let inherited;
  try { inherited = mapping.resolve({ identityPath: identityRoot, style }); }
  catch (error) { if (failureProperty(error, 'code') !== 'not-found') throw error; }
  const parent = inherited && containing(next, inherited);
  if (parent && parent.purpose === 'application' && style !== 'uri' && purpose !== 'metadata') {
    throw new TypeError('Application storage is reserved.');
  }
  if (inherited && parent && style !== 'uri' && (parent.purpose === 'metadata') === (purpose === 'metadata')) {
    if (access(parent) === inherited || next.mounts.some(row => normalizePath(row.path) === inherited)) {
      throw new TypeError('This storage path already has a mount.');
    }
    next.mounts.push({ ...mount, path: inherited, returnAccess });
    return;
  }
  if (owner.portableMountContract?.mounts.length && purpose === 'library' && style !== 'uri') {
    throw new TypeError('Use a path within an imported media root.');
  }
  const accessRoot = '/locations/' + randomUUID();
  next.prefixes.push({ identityRoot, purpose, style, returnAccess, caseSensitive: mount.caseSensitive, accessRoot });
  next.mounts.push({ ...mount, path: accessRoot });
}

export function editMount(owner: StorageInspection, next: StorageConfiguration, instances: Instance[], input: Record<string, unknown>) {
  const { action, path, instanceId, caseSensitive, writes } = input;
  const current = owner.definition.mounts.find(row => normalizePath(row.path) === path);
  const view = current && mountView(owner, current);
  if (action !== 'create-mount' && !view?.editable) throw new TypeError('Choose an editable mount.');
  if (action === 'remove-mount') {
    if (!view?.removable || !only(input, ['action', 'revision', 'path'])) throw new TypeError('Cannot remove this mount.');
    next.mounts = next.mounts.filter(row => normalizePath(row.path) !== path);
    next.prefixes = next.prefixes.filter(prefix => access(prefix) !== path);
    return;
  }
  const keys = ['action', 'revision', 'instanceId', 'root', 'caseSensitive', 'writes'];
  const instance = instances.find(row => row.id === instanceId && row.editable && row.available);
  if (!instance || typeof caseSensitive !== 'boolean') throw new TypeError('Choose an available connection and path comparison.');
  const root = normalizePath(input.root);
  const capabilities = writePermissions(writes, instance.writes);
  const binding = { root, instanceId: instance.id, caseSensitive, capabilities };
  if (action === 'create-mount' && only(input, [...keys, 'identityRoot', 'purpose', 'style', 'returnAccess'])) {
    return addMount(owner, next, input, binding);
  }
  if (action !== 'update-mount' || !view || !only(input, [...keys, 'path']) || view.pinned && view.caseSensitive !== caseSensitive) {
    throw new TypeError('Invalid mount update.');
  }
  const mount = next.mounts.find(row => normalizePath(row.path) === path);
  if (!mount) throw new TypeError('Missing mount.');
  if (view.instanceId !== instanceId || view.root !== root) delete mount.streamDelivery;
  Object.assign(mount, binding);
  const prefix = next.prefixes.find(prefix => access(prefix) === path);
  if (prefix && !view.pinned) prefix.caseSensitive = caseSensitive;
}
