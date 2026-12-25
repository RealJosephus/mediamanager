import { pluginSettingsDocument, validatePluginSettings } from '../plugins/settings.js';
import { mountCapabilityNames } from './contracts.js';
import type { MountCapability, StorageInstanceSettings } from './contracts.js';
import type { StorageConfiguration } from '../storage-bootstrap.js';

type Instance = StorageConfiguration['instances'][number];

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function only(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).every(key => keys.includes(key));
}

export function connectionId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value === 'disabled' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/u.test(value)) {
    throw new TypeError('Invalid connection ID.');
  }
}

function subset(value: unknown, allowed: readonly string[]): value is string[] {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(name => allowed.includes(name));
}

export function writePermissions(value: unknown, allowed: readonly MountCapability[]) {
  if (!subset(value, allowed) || !value.includes('replace') && (value.includes('conditionalWrite') || value.includes('atomicReplace'))) {
    throw new TypeError('Invalid write permissions.');
  }
  return Object.fromEntries(allowed.filter(name => value.includes(name)).map(name => [name, true]));
}

export function instanceSettings(input: unknown): StorageInstanceSettings | undefined {
  if (input === undefined) return;
  const settings: unknown = structuredClone(input);
  const invalid = () => new TypeError('Invalid storage instance settings.');
  if (!only(settings, ['label', 'fields', 'defaults', 'required', 'scope', 'permissions'])) throw invalid();
  const { fields, label, defaults, required, scope, permissions } = settings;
  validatePluginSettings(fields);
  if (!fields || typeof label !== 'string' || !label.trim()) throw invalid();
  const visible = fields.filter(field => field.kind !== 'secret').map(field => field.id);
  if (fields.some(field => field.id === 'capabilities' || field.id.length > 80
      || field.kind === 'json' && 'editor' in field && field.editor === 'media-folders'
      || field.kind === 'text' && field.editor === 'user'
      || field.kind !== 'secret' && /(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key)$/iu.test(field.id))
    || !only(defaults, visible) || visible.some(id => !Object.hasOwn(defaults, id))
    || !subset(required, fields.map(field => field.id)) || !subset(scope, visible)
    || !subset(permissions, mountCapabilityNames)) throw invalid();
  const allowed = mountCapabilityNames.filter(name => permissions.includes(name));
  writePermissions(permissions, allowed);
  pluginSettingsDocument(fields, defaults);
  return { label, fields, defaults, required, scope, permissions: allowed };
}

export function secretNames(settings: StorageInstanceSettings) {
  return settings.fields.filter(field => field.kind === 'secret').map(field => field.id);
}

export function connectionValues(settings: StorageInstanceSettings, input: unknown) {
  if (!only(input, Object.keys(settings.defaults))) throw new TypeError('Unexpected storage setting.');
  const document = pluginSettingsDocument(settings.fields, input, settings.defaults);
  for (const id of settings.required) {
    const value = document[id];
    if (Object.hasOwn(document, id) && (value == null || typeof value === 'string' && !value.trim())) {
      throw new TypeError('A required storage setting is missing.');
    }
  }
  return document;
}

export function instanceScope(settings: StorageInstanceSettings, { id, type, config }: Instance) {
  const values = { ...settings.defaults, ...config };
  return ['instance', id, type, settings.scope.map(name => [name, values[name]])];
}

export function describeConnection(settings: StorageInstanceSettings, instance: Instance) {
  const { capabilities = {}, ...input } = instance.config;
  if (!only(capabilities, settings.permissions) || Object.values(capabilities).some(value => typeof value !== 'boolean')) {
    throw new TypeError('Invalid storage capability declaration.');
  }
  const permissions = settings.permissions.filter(name => capabilities[name]);
  writePermissions(permissions, settings.permissions);
  const values = connectionValues(settings, input);
  const assigned = Object.keys(instance.credentials ?? {});
  const secrets = secretNames(settings);
  if (!subset(assigned, secrets) || settings.required.some(id => secrets.includes(id) && !assigned.includes(id))) {
    throw new TypeError('Invalid storage credential selection.');
  }
  return { values, permissions, assigned };
}
