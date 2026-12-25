import { isDeepStrictEqual } from 'node:util';

type Copy = string | Readonly<Record<string, string> & { 'en-US': string }>;
type Choice = { readonly value: string; readonly label: Copy };
type Setting = { readonly id: string; readonly label: Copy; readonly description?: Copy };

/** Package-owned editor declarations. Values and defaults belong to the plugin. */
export type PluginSetting = Setting & (
  | { readonly kind: 'text'; readonly multiline?: boolean; readonly nullable?: boolean; readonly editor?: 'user' }
  | { readonly kind: 'secret'; readonly nullable?: boolean }
  | { readonly kind: 'switch' }
  | { readonly kind: 'json'; readonly shape: 'object'; readonly nullable?: boolean }
  | { readonly kind: 'json'; readonly shape: 'array'; readonly nullable?: boolean; readonly editor?: 'media-folders' | 'http-origins' | 'http-hosts' }
  | { readonly kind: 'number'; readonly integer?: boolean; readonly min?: number; readonly max?: number }
  | { readonly kind: 'select' | 'multiselect'; readonly options: readonly Choice[] }
);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
const keys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key));

function validCopy(value: unknown) {
  if (text(value)) return true;
  if (!record(value) || !Object.hasOwn(value, 'en-US') || !Object.values(value).every(text)) return false;
  try { return Object.keys(value).every(tag => Intl.getCanonicalLocales(tag)[0] === tag); }
  catch { return false; }
}

function validField(field: Record<string, unknown>) {
  const common = ['id', 'label', 'kind', 'description'];
  if (!validCopy(field.label) || field.description !== undefined && !validCopy(field.description)) return false;
  switch (field.kind) {
    case 'text':
      return keys(field, [...common, 'multiline', 'nullable', 'editor'])
        && (field.editor === undefined || field.editor === 'user' && !field.multiline)
        && [field.multiline, field.nullable].every(value => value === undefined || typeof value === 'boolean');
    case 'switch': return keys(field, common);
    case 'secret': return keys(field, [...common, 'nullable']) && (field.nullable === undefined || typeof field.nullable === 'boolean');
    case 'json':
      return keys(field, [...common, 'shape', 'nullable', 'editor']) && (field.shape === 'array' || field.shape === 'object')
        && (field.editor === undefined || field.shape === 'array' && (field.editor === 'media-folders'
          || field.editor === 'http-origins' || field.editor === 'http-hosts'))
        && (field.nullable === undefined || typeof field.nullable === 'boolean');
    case 'number':
      return keys(field, [...common, 'integer', 'min', 'max'])
        && (field.integer === undefined || typeof field.integer === 'boolean')
        && [field.min, field.max].every(value => value === undefined || (field.integer ? Number.isSafeInteger(value) : Number.isFinite(value)))
        && !(typeof field.min === 'number' && typeof field.max === 'number' && field.max < field.min);
    case 'select': case 'multiselect': {
      if (!keys(field, [...common, 'options']) || !Array.isArray(field.options) || !field.options.length) return false;
      const choices = new Set<string>();
      for (const option of field.options) {
        if (!record(option) || !keys(option, ['value', 'label']) || !text(option.value) || !validCopy(option.label)
          || choices.has(option.value)) return false;
        choices.add(option.value);
      }
      return true;
    }
    default: return false;
  }
}

export function validatePluginSettings(settings: unknown): asserts settings is readonly PluginSetting[] | undefined {
  if (settings === undefined) return;
  if (!Array.isArray(settings) || !settings.length) throw new TypeError('Expected a nonempty plugin settings list.');
  const ids = new Set<string>();
  for (const field of settings) {
    if (!record(field) || typeof field.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/u.test(field.id)
      || field.id === 'constructor' || field.id === 'prototype' || ids.has(field.id) || !validField(field)) {
      throw new TypeError('Invalid or duplicate plugin setting declaration.');
    }
    ids.add(field.id);
  }
}

function validValue(field: PluginSetting, value: unknown): boolean {
  switch (field.kind) {
    case 'text': case 'secret': return typeof value === 'string' || field.nullable === true && value === null;
    case 'switch': return typeof value === 'boolean';
    case 'json': {
      if (value === null) return field.nullable === true;
      if (field.shape === 'object') return record(value);
      if (!Array.isArray(value)) return false;
      if (field.editor === 'http-origins') return value.every(validHttpOrigin);
      if (field.editor === 'http-hosts') return value.every(validHttpHost);
      if (field.editor === 'media-folders') return value.every(id => id === null || typeof id === 'string');
      return true;
    }
    case 'number': return typeof value === 'number' && Number.isFinite(value) && (!field.integer || Number.isSafeInteger(value))
      && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
    case 'select': return field.options.some(option => option.value === value);
    case 'multiselect': {
      const choices = new Set(field.options.map(option => option.value));
      return Array.isArray(value) && value.every(entry => typeof entry === 'string' && choices.delete(entry));
    }
  }
}

function validHttpHost(value: unknown) {
  if (typeof value !== 'string' || !value) return false;
  try { return new URL('http://' + value).hostname === value.toLowerCase(); }
  catch { return false; }
}

function validHttpOrigin(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\@?#\s]+\/?$/iu.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}

/** The module may also contain runtime-only state. Only declared keys can supply defaults. */
export function pluginSettingsDocument(settings: readonly PluginSetting[], saved: unknown, effective?: unknown) {
  if (!record(saved)) throw new TypeError('Plugin configuration must be an object.');
  const document = { ...saved };
  for (const field of settings) {
    const key = field.id;
    if (!Object.hasOwn(saved, key) && record(effective) && Object.hasOwn(effective, key)) document[key] = effective[key];
    if (Object.hasOwn(document, key) && !validValue(field, document[key])) {
      throw new TypeError('Invalid plugin setting: ' + key);
    }
  }
  return document;
}

/** Echoing an inherited value during a full document edit keeps it inherited. */
export function pluginSettingOverrides(settings: readonly PluginSetting[], saved: unknown, current: unknown, input: unknown) {
  const result = pluginSettingsDocument(settings, input);
  if (!record(current) || !record(saved)) throw new TypeError('Plugin configuration must be an object.');
  for (const field of settings) {
    const { id } = field, value = result[id];
    if (field.kind === 'text' && field.editor === 'user' && typeof value === 'string' && value !== ''
      && value !== current[id] && !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.test(value)) {
      throw new TypeError('Invalid account for plugin setting: ' + id);
    }
    if (!Object.hasOwn(saved, id) && Object.hasOwn(current, id) && isDeepStrictEqual(result[id], current[id])) delete result[id];
  }
  return result;
}
