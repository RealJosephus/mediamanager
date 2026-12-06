import * as fs from 'node:fs/promises';
import path from 'node:path';
import { EOL } from 'node:os';
import model from './configuration-model.js';
import type { ConfigurationModel, ConfigurationType, ConfigurationValues } from './configuration-contract.js';
import { defaultConfiguration, readConfigurationDocument, type ConfigurationReader } from './configuration-xml.js';
import { failureProperty } from './operation-failure.js';
import type { XmlAttributes, XmlNamespaces, XmlNode } from './xml.js';

const schemaInstance = 'http://www.w3.org/2001/XMLSchema-instance';
const xmlEscapes: Readonly<Record<string, string | undefined>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const xmlText = (value: unknown) => String(value).replace(/[&<>\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, character =>
  xmlEscapes[character] ?? `&#x${character.charCodeAt(0).toString(16).toUpperCase()};`);
const xmlAttribute = (value: unknown) => xmlText(value).replaceAll('"', '&quot;').replaceAll('\t', '&#x9;').replaceAll('\n', '&#xA;').replaceAll('\r', '&#xD;');

interface WritableNode {
  name: string;
  attributes: XmlAttributes;
  namespaces?: XmlNamespaces;
  scalar?: { value: unknown; type: ConfigurationType };
  content?: (WritableNode | string)[];
  children?: XmlNode[];
}

interface GeneratedNode extends WritableNode {
  content?: GeneratedNode[];
}

interface SerializeOptions {
  source?: XmlNode;
}

export interface ConfigurationWriter {
  (root: string, value: unknown, options?: SerializeOptions): Buffer;
  chunks(root: string, value: unknown, options?: SerializeOptions): Iterable<string>;
}

const local = (node: Pick<WritableNode, 'name'>) => node.name.split(':').at(-1) ?? node.name;
const namespace = (node: Pick<WritableNode, 'name' | 'namespaces'>) => node.namespaces?.[node.name.includes(':') ? node.name.split(':')[0] : ''] ?? '';

export function createConfigurationWriter(model: ConfigurationModel): ConfigurationWriter {
function scalar(value: unknown, type: ConfigurationType) {
  if (type.kind === 'boolean') return value ? 'true' : 'false';
  if (type.kind === 'enum') {
    const member = type.members?.find(member => member.name === value || member.value === value
      || typeof value === 'bigint' && BigInt(member.value) === value) ?? type.members?.find(member => member.xml === value);
    if (!member) throw Object.assign(new RangeError(`Invalid ${type.name} configuration value.`), { code: 'invalid-configuration-value' });
    return member.xml;
  }
  if (type.kind === 'number') {
    if (Number.isNaN(value)) return 'NaN'; if (value === Infinity) return 'INF'; if (value === -Infinity) return '-INF';
    if (Object.is(value, -0)) return '-0';
    if (typeof value !== 'number' && !(value instanceof Number)) throw new TypeError('value.toExponential is not a function');
    const exponent = Number(value.toExponential().split('e')[1]);
    if (exponent < -4 || exponent >= 17) {
      const [mantissa, power] = value.toExponential().split('e');
      return mantissa + 'E' + (power.startsWith('-') ? '-' : '+') + Math.abs(Number(power)).toString().padStart(2, '0');
    }
    return String(value);
  }
  return String(value);
}

function valueNode(name: string, value: unknown, type: ConfigurationType, nullable = false): GeneratedNode | null {
  if (value == null) return nullable ? { name, attributes: { 'xsi:nil': 'true' }, content: [] } : null;
  if (type.kind === 'object') {
    if (type.reference === undefined) throw new TypeError('Missing configuration object type.');
    const definition = model.definitions[type.reference], content: GeneratedNode[] = [];
    const properties: Readonly<ConfigurationValues> = Object(value);
    for (const fieldName of definition.order) {
      const field = definition.fields[fieldName];
      if (field.defaultValue != null && properties[fieldName] === field.defaultValue) continue;
      const fieldValue = properties[fieldName];
      const node = valueNode(field.element, fieldValue, field.type, field.nullable);
      if (node) content.push(node);
    }
    return { name, attributes: {}, content };
  }
  if (type.kind === 'array') {
    if (!Array.isArray(value)) throw new TypeError('value.map is not a function');
    const { element, item } = type;
    if (element === undefined || item === undefined) throw new TypeError('Missing configuration array item type.');
    return { name, attributes: {}, content: value.map((entry: unknown) => valueNode(element, entry, item, type.nullableItem)).filter(node => node !== null) };
  }
  return { name, attributes: {}, scalar: { value, type } };
}

function* render(node: WritableNode, depth = 0, inherited: XmlNamespaces = {}): Generator<string, void, void> {
  const scalarText = node.scalar && scalar(node.scalar.value, node.scalar.type);
  const content = scalarText === undefined ? node.content ?? [] : scalarText === '' ? [] : [scalarText];
  const spacing = '  '.repeat(depth), attributes = { ...node.attributes };
  for (const [prefix, uri] of Object.entries(node.namespaces ?? {})) {
    if (prefix === 'xml' || inherited[prefix] === uri) continue;
    attributes[prefix === '' ? 'xmlns' : 'xmlns:' + prefix] ??= uri;
  }
  const namespaces = { ...inherited, ...Object.fromEntries(Object.entries(attributes).filter(([name]) => name === 'xmlns' || name.startsWith('xmlns:')).map(([name, value]) => [name === 'xmlns' ? '' : name.slice(6), value])) };
  const open = '<' + node.name + Object.entries(attributes).map(([name, value]) => ` ${name}="${xmlAttribute(value)}"`).join('');
  if (!content.length) { yield spacing + open + ' />'; return; }
  // Original unmodeled subtrees retain their own text, including the absence
  // of whitespace between children. Formatting must not add new content.
  const mixed = Array.isArray(node.children) || content.some(value => typeof value === 'string');
  yield spacing + open + '>';
  try {
    for (const child of content) {
      if (typeof child === 'string') yield xmlText(child);
      else { if (!mixed) yield EOL; yield* render(child, mixed ? 0 : depth + 1, namespaces); }
    }
  } finally {
    // A formatter failure still closes its already emitted containers. A file
    // write failure remains the caller's physical partial-file boundary.
    yield (mixed ? '' : EOL + spacing) + `</${node.name}>`;
  }
}

function preservedNode(original: XmlNode | undefined, current: GeneratedNode, type: ConfigurationType): WritableNode {
  if (!original) return current;
  const attributes = Object.fromEntries(Object.entries(original.attributes).filter(([name]) =>
    !(name.includes(':') && name.split(':')[1] === 'nil' && original.namespaces[name.split(':')[0]] === schemaInstance)));
  const node: WritableNode = { ...current, attributes: { ...attributes, ...current.attributes }, namespaces: original.namespaces };
  if (type.kind !== 'object' && type.kind !== 'array') return node;
  const currentChildren = current.content ?? [];
  if (type.kind === 'array') {
    const item = type.item;
    if (item === undefined) throw new TypeError('Missing configuration array item type.');
    const items = original.children.filter(child => namespace(child) === '' && local(child) === type.element);
    let position = 0;
    node.content = original.content.filter(value => typeof value === 'string' ? value.trim() !== '' : namespace(value) !== '' || local(value) !== type.element);
    node.content.push(...currentChildren.map(child => preservedNode(items[position++], child, item)));
    return node;
  }
  if (type.reference === undefined) throw new TypeError('Missing configuration object type.');
  const definition = model.definitions[type.reference], output = new Map(currentChildren.map(child => [local(child), child]));
  const known = new Map(Object.values(definition.fields).map(field => [field.element, field.type]));
  const lastArrays = new Map<string, XmlNode>();
  for (const part of original.children) if (namespace(part) === '' && known.get(local(part))?.kind === 'array') {
    const nil = Object.entries(part.attributes).find(([name]) => name.includes(':') && name.split(':')[1] === 'nil' && part.namespaces[name.split(':')[0]] === schemaInstance)?.[1];
    if (!['true', '1'].includes(nil?.trim() ?? '')) lastArrays.set(local(part), part);
  }
  const used = new Set<string>();
  const content: (WritableNode | string)[] = [];
  for (const part of original.content) {
    if (typeof part === 'string') { if (part.trim() !== '') content.push(part); continue; }
    const name = local(part);
    const field = known.get(name);
    if (namespace(part) !== '' || !field) { content.push(part); continue; }
    const replacement = output.get(name);
    if (!replacement) continue;
    if (field.kind === 'array' && lastArrays.has(name) && lastArrays.get(name) !== part) { content.push(part); continue; }
    if (used.has(name)) { content.push(part); continue; }
    used.add(name); content.push(preservedNode(part, replacement, field));
  }
  for (const child of currentChildren) if (!used.has(local(child))) content.push(child);
  // Retain unknown content while writing modeled values in their serialization
  // order, including the durable prefix of a formatter failure.
  const order = new Map(definition.order.map((name, index) => [definition.fields[name].element, index]));
  const modeled = content.filter((part): part is WritableNode => typeof part !== 'string' && namespace(part) === '' && known.has(local(part)))
    .sort((left, right) => (order.get(local(left)) ?? NaN) - (order.get(local(right)) ?? NaN));
  let position = 0;
  node.content = content.map(part => typeof part !== 'string' && namespace(part) === '' && known.has(local(part)) ? modeled[position++] : part);
  return node;
}

function* chunks(root: string, value: unknown, { source }: SerializeOptions = {}): Generator<string, void, void> {
  const definition = model.roots[root]; if (!definition) throw new TypeError('Unknown configuration kind.');
  const node = valueNode(definition.element, value, definition.type);
  if (node == null) throw new TypeError('A native configuration object is required.');
  node.attributes = { 'xmlns:xsi': schemaInstance, 'xmlns:xsd': 'http://www.w3.org/2001/XMLSchema' };
  const document = source ? preservedNode(source, node, definition.type) : node;
  yield '<?xml version="1.0" encoding="utf-8"?>' + EOL;
  yield* render(document);
}

function serializeConfiguration(root: string, value: unknown, options?: SerializeOptions) { return Buffer.from([...chunks(root, value, options)].join('')); }
serializeConfiguration.chunks = chunks;
return serializeConfiguration;
}
export const serializeConfiguration = createConfigurationWriter(model);

interface ConfigurationWriteHandle {
  write(bytes: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
  close(): Promise<unknown>;
  abort?(): Promise<unknown>;
}

export interface ConfigurationReadFileSystem {
  readFile(filename: string): Promise<Uint8Array>;
}

interface ConfigurationLoadFileSystem extends ConfigurationReadFileSystem {
  stat(filename: string): Promise<{ isFile(): boolean; mode?: number }>;
  mkdir(directory: string, options: { recursive: true }): Promise<unknown>;
  writeFile(filename: string, bytes: Uint8Array): Promise<unknown>;
}

export interface ConfigurationWriteFileSystem {
  open(filename: string, mode: 'w'): Promise<ConfigurationWriteHandle>;
}

interface ConfigurationWriteOptions extends SerializeOptions {
  fileSystem?: ConfigurationWriteFileSystem;
  writer?: Pick<ConfigurationWriter, 'chunks'>;
}

interface ConfigurationReadOptions {
  fileSystem?: ConfigurationReadFileSystem;
  processors?: number;
  reader?: Pick<ConfigurationReader, 'readConfigurationDocument'>;
}

interface ConfigurationLoadOptions extends ConfigurationReadOptions {
  fileSystem?: ConfigurationLoadFileSystem;
  onError?(error: unknown): void;
  rewriteValid?: boolean;
  reader?: Pick<ConfigurationReader, 'readConfigurationDocument' | 'defaultConfiguration'>;
  serialize?(root: string, value: unknown, options?: SerializeOptions): Buffer;
}

export async function writeConfigurationFile(filename: string, root: string, value: unknown,
  { fileSystem = fs, source, writer = serializeConfiguration }: ConfigurationWriteOptions = {}) {
  const file = await fileSystem.open(filename, 'w'), failures: unknown[] = [];
  try {
    for (const chunk of writer.chunks(root, value, { source })) {
      const bytes = Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
        if (!bytesWritten) throw Object.assign(new Error('The configuration write made no progress.'), { code: 'EIO' });
        offset += bytesWritten;
      }
    }
  } catch (error) { failures.push(error); }
  try {
    if (failures.length && typeof file.abort === 'function') await file.abort();
    else await file.close();
  } catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const primary = failures[0], message = failureProperty(primary, 'message') ?? 'Configuration save failed.';
    const error = new AggregateError(failures, `${message}`, { cause: primary });
    throw Object.assign(error, Object.fromEntries(['code', 'status', 'statusCode']
      .filter(name => failureProperty(primary, name) !== undefined).map(name => [name, failureProperty(primary, name)])));
  }
}

export async function readConfigurationFile(filename: string, root: string,
  { fileSystem = fs, processors, reader = { readConfigurationDocument } }: ConfigurationReadOptions = {}) {
  return reader.readConfigurationDocument(await fileSystem.readFile(filename), root, { processors }).value;
}

export async function loadConfigurationFile(filename: string, root: string,
  { fileSystem = fs, onError = () => {}, processors, rewriteValid = true, reader = { readConfigurationDocument, defaultConfiguration },
    serialize = serializeConfiguration }: ConfigurationLoadOptions = {}) {
  let bytes: Uint8Array | undefined, value: ConfigurationValues | null, source: XmlNode | undefined, recovered = false;
  try {
    bytes = await fileSystem.readFile(filename);
    const document = reader.readConfigurationDocument(bytes, root, { processors }); value = document.value; source = document.node;
  } catch (error) {
    if (failureProperty(error, 'code') !== 'ENOENT') onError(error);
    value = reader.defaultConfiguration(root, { processors });
    recovered = true;
  }
  if (!rewriteValid && !recovered) return value;
  const canonical = serialize(root, value);
  if (!bytes || !canonical.equals(bytes)) {
    let info;
    try { info = await fileSystem.stat(filename); } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    if (process.platform === 'win32' && info?.isFile() && typeof info.mode === 'number' && !(info.mode & 0o222)) throw Object.assign(new Error('Native configuration is read-only.'), { code: 'EACCES' });
    await fileSystem.mkdir(path.dirname(filename), { recursive: true });
    await fileSystem.writeFile(filename, serialize(root, value, { source }));
  }
  return value;
}
