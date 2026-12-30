import { isDeepStrictEqual } from 'node:util';
import { saveProxy } from '../playback/stream-proxy.js';
import { mountCapabilityNames } from './contracts.js';
import { sealCredentials } from './credentials.js';
import { connectionId, connectionValues, describeConnection, instanceScope, only, record, secretNames, writePermissions } from './instance-settings.js';
import { editMount, mountView, systemMount } from './management-mounts.js';
import type { StorageConfiguration, StorageExtension, StorageInspection } from '../storage-bootstrap.js';

type Extensions = ReadonlyMap<string, StorageExtension>;
type Instance = StorageConfiguration['instances'][number];

export function managementView(owner: StorageInspection, extensions: Extensions) {
  const { definition, revision, registry } = owner;
  const types = [...extensions].flatMap(([type, extension]) => {
    const declarations = extension.instanceSettings;
    return declarations ? [{ type, ...declarations }] : [];
  });
  const system = new Set(definition.mounts.filter(row => systemMount(definition, row)).map(row => row.instanceId));
  const instances = definition.instances.map(instance => {
    const { id, type } = instance;
    const available = owner.isInstanceAdmitted(id) && registry.hasInstance(id);
    const provider = types.find(declaration => declaration.type === type);
    const capabilities = available && registry.getInstance(id).capabilities;
    const writes = mountCapabilityNames.filter(name => capabilities && capabilities[name]);
    const base = { id, type, available, writes };
    if (provider && !system.has(id)) {
      try { return { ...base, editable: true, ...describeConnection(provider, instance) }; }
      catch { /* Invalid persisted input must not expose unapproved field values. */ }
    }
    return { ...base, editable: false, values: {}, permissions: [], assigned: [] };
  });
  const mounts = definition.mounts.map(mount => mountView(owner, mount));
  const roots = owner.portableMountContract?.mounts;
  const libraryRoots = roots?.length ? roots.map(mount => mount.identityRoot) : null;
  return structuredClone({ revision, types, instances, mounts, libraryRoots, streamProxy: owner.proxy.status,
    matroskaProxy: definition.matroskaProxy ?? { mode: 'disabled' as const } });
}

type Review = ReturnType<typeof managementView>;

function target(input: Record<string, unknown>, rows: readonly { id: string }[]) {
  const { id, action } = input;
  if (typeof action !== 'string' || typeof id !== 'string') throw new TypeError('Expected a connection ID.');
  const index = rows.findIndex(row => row.id === id);
  if (action.startsWith('create-')) {
    connectionId(id);
    if (index >= 0) throw new TypeError('This connection ID is in use.');
  } else if (index < 0) throw new TypeError('Unknown connection.');
  return { id, index };
}

async function editInstance(filename: string, next: StorageConfiguration, view: Review, input: Record<string, unknown>) {
  const { id, index } = target(input, next.instances);
  const previous = next.instances[index];
  if (previous && !view.instances[index].editable) throw new TypeError('Choose an editable connection.');
  if (input.action === 'remove-instance') {
    if (!only(input, ['id', 'revision', 'action']) || next.mounts.some(row => row.instanceId === id)) {
      throw new TypeError('Remove the associated mounts first.');
    }
    next.instances.splice(index, 1);
    return;
  }
  const settings = view.types.find(row => row.type === input.type);
  if (!settings || previous && settings.type !== previous.type
    || !only(input, ['action', 'id', 'revision', 'type', 'values', 'secrets', 'permissions'])) {
    throw new TypeError('Invalid storage connection.');
  }
  const config = connectionValues(settings, input.values);
  const capabilities = writePermissions(input.permissions, settings.permissions);
  if (settings.permissions.length) config.capabilities = capabilities;
  const instance: Instance = { id, type: settings.type, config };
  const scope = instanceScope(settings, instance);
  const same = !!previous && isDeepStrictEqual(instanceScope(settings, previous), scope);
  const credentials = await sealCredentials(filename, scope, secretNames(settings), input.secrets, previous?.credentials, same);
  if (Object.keys(credentials).length) instance.credentials = credentials;
  describeConnection(settings, instance);
  if (previous) {
    if (!same) for (const mount of next.mounts) if (mount.instanceId === id) delete mount.streamDelivery;
    next.instances[index] = instance;
  } else next.instances.push(instance);
}

async function editProxy(filename: string, next: StorageConfiguration, input: Record<string, unknown>) {
  const profiles = next.streamProxies ?? [];
  const { id, index } = target(input, profiles);
  if (input.action === 'remove-proxy') {
    if (!only(input, ['id', 'revision', 'action']) || next.streamProxy === id ||
      next.matroskaProxy?.mode === 'external' && next.matroskaProxy.profile === id) throw new TypeError('Disable the selected proxy first.');
    profiles.splice(index, 1);
    if (!profiles.length) delete next.streamProxies;
  } else {
    if (!only(input, ['id', 'revision', 'action', 'url', 'secrets'])) throw new TypeError('Invalid stream proxy.');
    const saved = await saveProxy(filename, id, input.url, input.secrets, profiles[index]);
    if (index >= 0) profiles[index] = saved;
    else profiles.push(saved);
    next.streamProxies = profiles;
  }
}

export async function managedConfiguration(filename: string, owner: StorageInspection, extensions: Extensions,
  input: Record<string, unknown>) {
  const next = structuredClone(owner.definition);
  const review = managementView(owner, extensions);
  switch (input.action) {
    case 'create-library-source': {
      // One reviewed change. Do not leave an orphaned connection if the
      // mount conflicts or the adapter cannot read the selected folder.
      const { identityRoot, style, caseSensitive, returnAccess, ...connection } = input;
      if (typeof connection.id !== 'string' || !Array.isArray(connection.permissions) || connection.permissions.length)
        throw new TypeError('Expected a read-only connection.');
      await editInstance(filename, next, review, { ...connection, action: 'create-instance' });
      editMount(owner, next, [{ id: connection.id, editable: true, available: true, writes: [] }], {
        action: 'create-mount', instanceId: connection.id, identityRoot, style, caseSensitive, returnAccess,
        purpose: 'library', root: '/', writes: [],
      });
      break;
    }
    case 'create-instance': case 'update-instance': case 'remove-instance':
      await editInstance(filename, next, review, input);
      break;
    case 'create-proxy': case 'update-proxy': case 'remove-proxy':
      await editProxy(filename, next, input);
      break;
    case 'create-mount': case 'update-mount': case 'remove-mount':
      editMount(owner, next, review.instances, input);
      break;
    default: throw new TypeError('Unknown storage operation.');
  }
  return next;
}

// The full mapping editor works with presence flags. Only reviewed connection
// edits above can assign or clear individual credentials.
function entries(input: unknown, key: 'instances' | 'streamProxies') {
  if (!record(input) || !Array.isArray(input[key])) return [];
  return input[key].filter(record);
}

function presence(value: unknown) {
  return record(value) ? Object.fromEntries(Object.keys(value).map(name => [name, true])) : undefined;
}

export function publicConfiguration(input: unknown) {
  const result = structuredClone(input);
  for (const key of ['instances', 'streamProxies'] as const) {
    for (const entry of entries(result, key)) {
      if (Object.hasOwn(entry, 'credentials')) entry.credentials = presence(entry.credentials);
    }
  }
  return result;
}

export function restoreCredentials(input: unknown, previous: StorageConfiguration) {
  const next = structuredClone(input);
  // Editors predating the dedicated delivery setting must not reset it or
  // overwrite a newer selection through an unversioned configuration upload.
  if (record(next)) {
    if (Object.hasOwn(next, 'matroskaProxy') && !isDeepStrictEqual(next.matroskaProxy, previous.matroskaProxy ?? { mode: 'disabled' })) {
      throw new TypeError('Use the delivery editor to change the Matroska proxy.');
    }
    if (previous.matroskaProxy) next.matroskaProxy = structuredClone(previous.matroskaProxy);
  }
  for (const key of ['instances', 'streamProxies'] as const) {
    const saved = new Map(previous[key]?.map(row => [row.id, row.credentials]));
    for (const entry of entries(next, key)) {
      if (typeof entry.id !== 'string') throw new TypeError('Missing connection ID.');
      const credentials = saved.get(entry.id);
      if (!isDeepStrictEqual(entry.credentials, presence(credentials))) throw new TypeError('Use the connection editor to set credentials.');
      if (credentials) entry.credentials = structuredClone(credentials);
    }
  }
  return next;
}
