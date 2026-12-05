import { createConfigurationReader } from '@mediamanager/server-runtime/core/configuration-xml.js';
import { createConfigurationWriter, loadConfigurationFile } from '@mediamanager/server-runtime/core/configuration-file.js';
import { wireGuid } from '@mediamanager/server-runtime/users/native.js';
import model from '@mediamanager/server-runtime/core/resources/configuration-model.json' with { type: 'json' };
import type {
  ConfigurationDefinition, ConfigurationEnumMember, ConfigurationModel, ConfigurationType, ConfigurationValues
} from '@mediamanager/server-runtime/core/configuration-contract.js';
import type * as fs from 'node:fs/promises';

export interface NativeConfigurationLoadOptions {
  fileSystem?: typeof fs;
  onError?: (error?: unknown) => void;
  processors?: number;
  rewriteValid?: boolean;
}

export interface ConfigurationBinding<Current, Input, Saved> {
  readonly getCurrent: () => Current;
  readonly save: (value: Input) => Saved;
  readonly fields: Readonly<Record<string, unknown>>;
}

export function createConfigurationBinding<Current, Input, Saved>(
  { getCurrent, save, fields = {} }: Omit<ConfigurationBinding<Current, Input, Saved>, 'fields'> & { fields?: Readonly<Record<string, unknown>> }
): ConfigurationBinding<Current, Input, Saved> {
  if (typeof getCurrent !== 'function' || typeof save !== 'function') throw new TypeError('A plugin configuration binding requires current-value and save operations.');
  return Object.freeze({ getCurrent, save, fields });
}

export const namedConfigurationCodec = (root: string) => nativeConfiguration(model, root);

function validateInteger(value: unknown, type: ConfigurationType) {
  let numeric: bigint;
  if (typeof value === 'bigint') numeric = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) numeric = BigInt(value);
  else return false;
  const bits = type.bits ?? 32, signed = type.signed !== false;
  const limit = 1n << BigInt(bits - (signed ? 1 : 0));
  return numeric >= (signed ? -limit : 0n) && numeric < limit;
}

function invalidField(name: string): never {
  throw new TypeError(`Invalid plugin configuration field: ${name}`);
}

function isConfigurationObject(value: unknown): value is ConfigurationValues {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectDefinition(model: ConfigurationModel, type: ConfigurationType, name: string) {
  const nested = type.reference === undefined ? undefined : model.definitions?.[type.reference];
  if (!nested) invalidField(name);
  return nested;
}

function validateValue(model: ConfigurationModel, value: unknown, type: ConfigurationType, nullable: boolean, name: string): void {
  const kind = type.kind;
  if (value === null) {
    if (!nullable && kind !== 'string' && kind !== 'array') throw new TypeError(`Invalid plugin configuration field: ${name}`);
    return;
  }
  if (kind === 'boolean') { if (typeof value !== 'boolean') throw new TypeError(`Invalid plugin configuration field: ${name}`); return; }
  if (kind === 'string') { if (typeof value !== 'string') throw new TypeError(`Invalid plugin configuration field: ${name}`); return; }
  if (kind === 'integer') { if (!validateInteger(value, type)) throw new TypeError(`Invalid plugin configuration field: ${name}`); return; }
  if (kind === 'number') { if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`Invalid plugin configuration field: ${name}`); return; }
  if (kind === 'guid') {
    if (typeof value !== 'string') throw new TypeError(`Invalid plugin configuration field: ${name}`);
    try { wireGuid(value); } catch { throw new TypeError(`Invalid plugin configuration field: ${name}`); }
    return;
  }
  if (kind === 'enum') {
    const valid = Array.isArray(type.members) && type.members.some((member: ConfigurationEnumMember) => member.name === value || member.xml === value
      || member.value === value || typeof value === 'bigint' && BigInt(member.value) === value);
    if (!valid) throw new TypeError(`Invalid plugin configuration field: ${name}`);
    return;
  }
  if (kind === 'array') {
    if (!Array.isArray(value) || !type.item) invalidField(name);
    for (let index = 0; index < value.length; index++) {
      validateValue(model, value[index], type.item, type.nullableItem === true, `${name}[${index}]`);
    }
    return;
  }
  if (kind === 'object') {
    if (!isConfigurationObject(value)) invalidField(name);
    validateObject(model, value, objectDefinition(model, type, name), name);
    return;
  }
  throw new TypeError(`Invalid plugin configuration field: ${name}`);
}

function validateObject(model: ConfigurationModel, values: unknown, definition: ConfigurationDefinition, prefix = ''): asserts values is ConfigurationValues {
  if (!isConfigurationObject(values)) {
    throw new TypeError(`Invalid plugin configuration field: ${prefix || '(root)'}`);
  }
  for (const [name, value] of Object.entries(values)) {
    const label = prefix ? `${prefix}.${name}` : name;
    if (!Object.hasOwn(definition.fields, name)) throw new TypeError(`Unknown plugin configuration field: ${label}`);
    const field = definition.fields[name];
    validateValue(model, value, field.type, field.nullable === true, label);
  }
}

function mergeConfiguration(
  model: ConfigurationModel, definition: ConfigurationDefinition, base: ConfigurationValues | undefined, values: ConfigurationValues
): ConfigurationValues {
  const merged = { ...base, ...values };
  for (const [name, value] of Object.entries(values)) {
    const { type } = definition.fields[name];
    if (type.kind === 'object' && isConfigurationObject(value)) {
      const previous = base?.[name];
      merged[name] = mergeConfiguration(model, objectDefinition(model, type, name), isConfigurationObject(previous) ? previous : undefined, value);
    }
  }
  return merged;
}

export function nativeConfiguration(model: ConfigurationModel, root: string) {
  const reader = createConfigurationReader(model), serialize = createConfigurationWriter(model);
  const definition=model.definitions[model.roots[root].type.reference];
  return {
    reader, serialize,
    fields:Object.fromEntries(Object.entries(definition.fields).map(([name,field])=>[name,{...field.type,nullable:field.nullable}])),
    async load(filename?: string | null, options: NativeConfigurationLoadOptions = {}): Promise<ConfigurationValues | null> {
      return filename ? loadConfigurationFile(filename, root, { ...options, reader, serialize }) : reader.defaultConfiguration(root);
    },
    validate(values: unknown, base: ConfigurationValues = reader.defaultConfiguration(root)): ConfigurationValues | null {
      validateObject(model, values, definition);
      const merged = mergeConfiguration(model, definition, base, values);
      return reader.parseConfigurationXml(serialize(root,merged),root);
    }
  };
}
