import { BindingError, jsonSource } from './binding.js';
import { nativeGuid } from '../users/native.js';
import { withNativeNulls, type LosslessJsonPrimitive } from '../core/json.js';
import { tokenizeJson, type JsonToken, type JsonSpan } from '../core/json-tokens.js';
import { parseJsonDateTime } from './json-date-time.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';

type ModelToken = JsonToken | (JsonSpan & { value: string; properties?: undefined; items?: undefined });
export type JsonModelScalar = 'string' | 'boolean' | 'datetime' | 'integer' | 'long' | 'double' | 'float' | 'guid';

export interface JsonModelReadContext {
  node: ModelToken;
  source: string;
  path: string;
  failure(message?: string, failureEnd?: number): never;
}

export interface ModelRuleOptions {
  nullable?: boolean;
  nullAsDefault?: unknown;
  allowString?: boolean;
  preserveEmptyGuid?: boolean;
  read?(value: LosslessJsonPrimitive | undefined, context: JsonModelReadContext): unknown;
}

export type JsonModelRule = ModelRuleOptions & (
  | { type: JsonModelScalar; clrType: string }
  | { type: 'enum'; clrType: string; values: Readonly<Record<string, number>> }
  | { type: 'object'; clrType: string; reference: string }
  | { type: 'array'; clrType?: string; item: JsonModelRule; converterArrayRoot?: boolean; delimiter?: string }
  | { type: 'dictionary'; clrType?: string; key?: JsonModelRule; item: JsonModelRule }
);

export type JsonModelObject = Record<string, unknown>;

export type JsonModelObjectRule = Extract<JsonModelRule, { type: 'object' }> & {
  read?: undefined;
  nullAsDefault?: JsonModelObject | null;
};

export interface JsonModelDefinition {
  defaults: Readonly<JsonModelObject>;
  fields: Readonly<Record<string, JsonModelRule>>;
  required?: readonly string[];
  nonEmpty?: readonly string[];
  jsonRequired?: readonly string[];
  assign?(value: JsonModelObject, name: string, field: unknown): void;
}

export interface JsonModelSchema {
  definitions: Readonly<Record<string, JsonModelDefinition>>;
}

interface JsonModelBindingOptions {
  schema?: JsonModelSchema | null;
  root?: JsonModelRule | null;
  source?: string | null;
  caseInsensitiveProperties?: boolean;
}

function requestJsonSource(body: unknown): string | null | undefined {
  if (body == null) return undefined;
  // The body reader attaches the original JSON text as an own symbol property.
  const properties: { readonly [jsonSource]?: string | null } = Object(body);
  return properties[jsonSource];
}

function modelDefinition(schema: JsonModelSchema | null | undefined, reference: string) {
  if (schema == null) throw new TypeError(`Cannot read properties of ${schema} (reading 'definitions')`);
  return schema.definitions[reference];
}

export function bindJsonModel(body: unknown, options: JsonModelBindingOptions & { root: JsonModelObjectRule }): JsonModelObject | null | undefined;
export function bindJsonModel(body: unknown, options?: JsonModelBindingOptions): unknown;
export function bindJsonModel(body: unknown,
  { schema, root, source = requestJsonSource(body), caseInsensitiveProperties = true }: JsonModelBindingOptions = {}): unknown {
  const textSource = source ?? JSON.stringify(body, (_key, value: unknown) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value);
  let document: JsonToken;
  try { document = tokenizeJson(textSource); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new BindingError('$', 'The request body is not valid JSON.');
  }
  function convert(node: ModelToken, rule: JsonModelRule, path: string, baseOffset = 0): unknown {
    const { value } = node;
    // JsonNullableStructConverter handles Nullable<TEnum> as well. A blank
    // 3D selector in the native metadata editor sends an empty string.
    const nestedNullable = rule.nullable && ['boolean','integer','long','double','float','datetime','enum'].includes(rule.type);
    const consumed = node.properties || node.items ? node.start + 1 : node.end;
    const failure = (message?: string, failureEnd = consumed): never => {
      const errorPath = nestedNullable ? '$' : path;
      const text = nestedNullable ? textSource.slice(node.start,failureEnd) : textSource.slice(baseOffset,failureEnd);
      const line = text.split('\n').length - 1;
      const position = Buffer.byteLength(text.slice(text.lastIndexOf('\n')+1));
      const type = rule.nullable && rule.type === 'guid' ? `System.Nullable\`1[${rule.clrType}]` : rule.clrType;
      message ??= `The JSON value could not be converted to ${type}.`;
      const error = new BindingError(errorPath,`${message} Path: ${errorPath} | LineNumber: ${line} | BytePositionInLine: ${position}.`);
      Object.assign(error,{ path:errorPath,line,position });
      throw error;
    };
    if (value === null && !node.properties && !node.items && Object.hasOwn(rule, 'nullAsDefault')) return structuredClone(rule.nullAsDefault);
    if (value === null && !node.properties && !node.items || value === '' && nestedNullable) {
      if (rule.nullable) return null;
      return failure();
    }
    if (typeof rule.read === 'function') return rule.read(value, { node, source: textSource, path, failure });
    if (rule.type === 'string') {
      if (node.properties || node.items) return failure("The converter 'Jellyfin.Extensions.Json.Converters.JsonStringConverter' read too much or not enough.");
      if (typeof value === 'string' && !value.isWellFormed()) return failure();
      return typeof value === 'string' ? value : textSource.slice(node.start,node.end);
    }
    if (rule.type === 'boolean') {
      if (typeof value === 'boolean') return value;
      if (rule.allowString && typeof value === 'string' && /^(?:true|false)$/iu.test(clrTrim(value))) return clrTrim(value).toLowerCase() === 'true';
      return failure();
    }
    if (rule.type === 'datetime') {
      try { return parseJsonDateTime(value); }
      catch (error) { if (error instanceof RangeError || error instanceof TypeError) return failure(); throw error; }
    }
    if (rule.type === 'integer' || rule.type === 'long') {
      const text = typeof value === 'string' ? value : textSource.slice(node.start,node.end);
      if (!/^[+-]?\d+$/.test(text) || typeof value === 'boolean') return failure();
      const negative = text.startsWith('-');
      const digits = text.slice(negative || text.startsWith('+') ? 1 : 0).replace(/^0+/u, '');
      if (digits.length > (rule.type === 'long' ? 19 : 10)) return failure();
      const number = BigInt((negative ? '-' : '') + (digits || '0'));
      const min = rule.type === 'long' ? -9223372036854775808n : -2147483648n, max = rule.type === 'long' ? 9223372036854775807n : 2147483647n;
      if (number < min || number > max) return failure();
      return rule.type === 'long' ? number : Number(number);
    }
    if (rule.type === 'double' || rule.type === 'float') {
      const numeric = (number: number) => rule.type === 'float' ? Math.fround(number) : number;
      if (typeof value === 'number') return numeric(value);
      if (typeof value === 'bigint') return numeric(Number(value));
      if (typeof value !== 'string') return failure();
      if (['NaN', 'Infinity', '-Infinity'].includes(value)) return numeric(Number(value));
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return failure();
      const number = Number(value);
      return Number.isFinite(number) ? numeric(number) : failure();
    }
    if (rule.type === 'guid') {
      if (typeof value !== 'string') return failure();
      try { return nativeGuid(value).replaceAll('-','').toLowerCase(); }
      catch {
        throw new BindingError('','The supplied value is invalid.');
      }
    }
    if (rule.type === 'enum') {
      let number: number | undefined;
      if (typeof value === 'string') {
        const text = clrTrim(value);
        if (/^[+-]?\d+$/.test(text)) number = Number(text);
        else {
          number = 0;
          for (const part of text.split(',')) {
            const pair = Object.entries(rule.values).find(([name])=>ordinalIgnoreCaseEquals(name, clrTrim(part)));
            if (!pair) return failure();
            number |= pair[1];
          }
        }
      } else if (typeof value === 'number' && /^-?\d+$/.test(textSource.slice(node.start,node.end))) number = value;
      if (number === undefined || !Number.isInteger(number) || number < -2147483648 || number > 2147483647) return failure();
      return Object.entries(rule.values).find(([,entry])=>entry===number)?.[0] ?? number;
    }
    if (rule.type === 'array') {
      if (node.items) return node.items.map((item,index) => convert(item, rule.item,
        rule.converterArrayRoot ? `$[${index}]` : `${path}[${index}]`, rule.converterArrayRoot ? node.start : baseOffset));
      if (rule.delimiter && typeof value === 'string' && rule.item.type === 'enum') {
        const result: (string | number)[] = [];
        for (const part of value.split(rule.delimiter).filter(Boolean)) {
          const text = clrTrim(part);
          let numeric: number | undefined;
          if (/^[+-]?\d+$/.test(text)) numeric = Number(text);
          else numeric = Object.entries(rule.item.values).find(([name]) => ordinalIgnoreCaseEquals(name, text))?.[1];
          if (numeric === undefined || !Number.isInteger(numeric) || numeric < -2147483648 || numeric > 2147483647) continue;
          result.push(Object.entries(rule.item.values).find(([,entry]) => entry === numeric)?.[0] ?? numeric);
        }
        return result;
      }
      if (rule.delimiter && typeof value === 'string' && ['guid', 'string'].includes(rule.item.type)) {
        return value.split(rule.delimiter).filter(Boolean).flatMap(part => {
          const text = clrTrim(part);
          if (rule.item.type === 'string') return [text];
          try { return [nativeGuid(text).replaceAll('-', '').toLowerCase()]; }
          catch { return []; }
        });
      }
      return failure();
    }
    if (rule.type === 'dictionary') {
      if (!node.properties) return failure();
      return new Map(node.properties.map(([key, item, keySpan]) => [
        !key.isWellFormed() ? convert({ value: key, start: keySpan.start, end: keySpan.end },
          { type: 'string', clrType: 'System.String', nullable: false }, path, baseOffset) :
        rule.key && rule.key.type !== 'string' ? convert({ value: key, start: item.start, end: item.start }, rule.key, `${path}.${key}`, baseOffset) : key,
        convert(item, rule.item, `${path}.${key}`, baseOffset)
      ]));
    }
    if (rule.type === 'object') {
      if (!node.properties) return failure();
      const definition = modelDefinition(schema, rule.reference);
      const result: JsonModelObject = structuredClone(definition.defaults);
      const emptyGuidFields = new Set<string>();
      const present = new Set<string>();
      for (const [key,nodeValue,keySpan] of node.properties) {
        if (!key.isWellFormed()) return failure(undefined, keySpan.end);
        const name = Object.keys(definition.fields).find(name => caseInsensitiveProperties ? ordinalIgnoreCaseEquals(name, key) : name === key);
        if (name) {
          present.add(name);
          const converted = convert(nodeValue,definition.fields[name],`${path}.${key}`,baseOffset);
          if (definition.assign) definition.assign(result, name, converted);
          else result[name] = converted;
          emptyGuidFields.delete(name);
          if (definition.fields[name].type === 'guid' && !definition.fields[name].preserveEmptyGuid && result[name] === '00000000000000000000000000000000') {
            result[name] = null;
            emptyGuidFields.add(name);
          }
        }
      }
      const missing = (definition.jsonRequired ?? []).filter(name => !present.has(name));
      if (missing.length) throw new BindingError(path, `JSON deserialization for type '${rule.clrType}' was missing required properties including: ${missing.map(name => `'${name}'`).join(', ')}.`);
      return emptyGuidFields.size ? withNativeNulls(result,emptyGuidFields) : result;
    }
    throw new TypeError(`Unsupported model property type: ${rule.type}`);
  }
  if (root == null) throw new TypeError(`Cannot read properties of ${root} (reading 'nullable')`);
  return convert(document,root,'$');
}

// ASP.NET validates non-nullable references after deserialization succeeds.
export function validateJsonModel<Value>(value: Value,
  { schema, root, path = '' }: { schema?: JsonModelSchema | null; root: JsonModelRule; path?: string }): Value {
  const errors: Record<string, string[]> = {};
  function visit(value: unknown, rule: JsonModelRule, path: string): void {
    if (value == null) return;
    if (rule.type === 'array') {
      const array: { forEach?: (visitItem: (item: unknown, index: number) => void) => void } = Object(value);
      const { forEach } = array;
      if (typeof forEach !== 'function') throw new TypeError('value.forEach is not a function');
      forEach.call(value, (item, index) => visit(item, rule.item, `${path}[${index}]`));
      return;
    }
    if (rule.type !== 'object') return;
    const definition = modelDefinition(schema, rule.reference);
    const properties: Readonly<JsonModelObject> = Object(value);
    for (const [name,field] of Object.entries(definition.fields)) {
      const fieldPath = path ? `${path}.${name}` : name;
      if (properties[name] == null && definition.required?.includes(name)) errors[fieldPath] = [`The ${name} field is required.`];
      else if (typeof properties[name] === 'string' && clrTrim(properties[name]) === '' && definition.nonEmpty?.includes(name)) errors[fieldPath] = [`The ${name} field is required.`];
      else visit(properties[name],field,fieldPath);
    }
  }
  visit(value,root,path);
  if (Object.keys(errors).length) {
    const error = new BindingError('', 'One or more validation errors occurred.');
    error.errors = errors; error.modelValidated = true;
    throw error;
  }
  return value;
}
