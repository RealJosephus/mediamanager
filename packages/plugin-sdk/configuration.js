import { createConfigurationReader } from '../../src/core/configuration-xml.js';
import { createConfigurationWriter, loadConfigurationFile } from '../../src/core/configuration-file.js';
import { wireGuid } from '../../src/users/native.js';
import model from '../../src/core/resources/configuration-model.json' with { type: 'json' };

export function createConfigurationBinding({ getCurrent, save, fields = {} }) {
  if (typeof getCurrent !== 'function' || typeof save !== 'function') throw new TypeError('A plugin configuration binding requires current-value and save operations.');
  return Object.freeze({ getCurrent, save, fields });
}

export const namedConfigurationCodec = root => nativeConfiguration(model, root);

function validateInteger(value, type) {
  let numeric;
  if (typeof value === 'bigint') numeric = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) numeric = BigInt(value);
  else return false;
  const bits = type.bits ?? 32, signed = type.signed !== false;
  const limit = 1n << BigInt(bits - (signed ? 1 : 0));
  return numeric >= (signed ? -limit : 0n) && numeric < limit;
}

function validateValue(model, value, type, nullable, name) {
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
    const valid = Array.isArray(type.members) && type.members.some(member => member.name === value || member.xml === value
      || member.value === value || typeof value === 'bigint' && BigInt(member.value) === value);
    if (!valid) throw new TypeError(`Invalid plugin configuration field: ${name}`);
    return;
  }
  if (kind === 'array') {
    if (!Array.isArray(value)) throw new TypeError(`Invalid plugin configuration field: ${name}`);
    for (let index = 0; index < value.length; index++) {
      validateValue(model, value[index], type.item, type.nullableItem === true, `${name}[${index}]`);
    }
    return;
  }
  if (kind === 'object') {
    if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`Invalid plugin configuration field: ${name}`);
    const nested = model.definitions?.[type.reference];
    if (!nested) throw new TypeError(`Invalid plugin configuration field: ${name}`);
    validateObject(model, value, nested, name);
    return;
  }
  throw new TypeError(`Invalid plugin configuration field: ${name}`);
}

function validateObject(model, values, definition, prefix = '') {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new TypeError(`Invalid plugin configuration field: ${prefix || '(root)'}`);
  }
  for (const [name, value] of Object.entries(values)) {
    const label = prefix ? `${prefix}.${name}` : name;
    if (!Object.hasOwn(definition.fields, name)) throw new TypeError(`Unknown plugin configuration field: ${label}`);
    const field = definition.fields[name];
    validateValue(model, value, field.type, field.nullable === true, label);
  }
}

function mergeConfiguration(model, definition, base, values) {
  const merged = { ...base, ...values };
  for (const [name, value] of Object.entries(values)) {
    const { type } = definition.fields[name];
    if (type.kind === 'object' && value !== null) {
      merged[name] = mergeConfiguration(model, model.definitions[type.reference], base?.[name], value);
    }
  }
  return merged;
}

export function nativeConfiguration(model, root) {
  const reader=createConfigurationReader(model), serialize=createConfigurationWriter(model);
  const definition=model.definitions[model.roots[root].type.reference];
  return {
    reader, serialize,
    fields:Object.fromEntries(Object.entries(definition.fields).map(([name,field])=>[name,{...field.type,nullable:field.nullable}])),
    async load(filename, options={}) {return filename?loadConfigurationFile(filename,root,{...options,reader,serialize}):reader.defaultConfiguration(root);},
    validate(values, base=reader.defaultConfiguration(root)) {
      validateObject(model, values, definition);
      const merged = mergeConfiguration(model, definition, base, values);
      return reader.parseConfigurationXml(serialize(root,merged),root);
    }
  };
}
