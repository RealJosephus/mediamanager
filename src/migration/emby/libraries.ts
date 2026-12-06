import { catalogSet, select, type CatalogStore } from './catalog-store.js';
import path from 'node:path';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { defaultLibraryOptions, deserializeLibraryOptions } from '../../library/options.js';
import { serializeLibraryOptions } from '../../library/library-options-store.js';
import { decodeConfigurationXml } from '../../core/configuration-xml.js';
import { failureProperty } from '../../core/operation-failure.js';
import { escapeXml, escapeXmlAttribute } from '../../core/xml.js';
import type { XmlNamespaces } from '../../core/xml.js';
import { XmlTokenCursor } from '../../core/xml-stream.js';
import type { XmlStartToken } from '../../core/xml-stream.js';
import type { JsonToken } from '../../core/json-tokens.js';
import { ordinalIgnoreCaseKey } from '../../storage/ordinal-comparer.js';
import { assetInventory, directory as ordinaryDirectory, exists, inventory } from './files.js';
import { editObjectFields, itemTypes, jsonProperty, same } from './format.js';
import type { ExchangeChange, ExchangeReport, ExchangeRow, ExchangeRows, RetainFieldBaseline, RetainRowBaseline } from './exchange-contracts.js';

type XmlSpan = [start: number, end: number, value: string];
type XmlElementSpan = XmlStartToken & {
  namespaces: XmlNamespaces; start: number; end: number; contentStart: number;
  contentEnd: number; children: XmlElementSpan[]; text: string;
};
type RetainedMember<Key> = { key: Key | undefined; raw: string };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
function entries(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError('Expected a library option array');
  return value;
}
function locations(value: unknown): readonly string[] {
  const paths = entries(value);
  if (!paths.every(isString)) throw new TypeError('Expected native library locations');
  return paths;
}

const keys = [
  'EnableRealtimeMonitor',
  'EnableChapterImageExtraction',
  'ExtractChapterImagesDuringLibraryScan',
  'SaveLocalMetadata',
  'PreferredMetadataLanguage',
  'MetadataCountryCode',
  'MetadataSavers',
  'SubtitleDownloadLanguages',
  'EnableEmbeddedTitles',
  'SaveSubtitlesWithMedia',
];
export function commonLibraryOptions(value: unknown = {}): Record<string, unknown> {
  const options: Record<string, unknown> = Object(value ?? {});
  return Object.fromEntries(keys.filter(k => Object.hasOwn(options, k)).map(k => [k, options[k]]));
}
export const libraryLocations = (options: Record<string, unknown>) => entries(options.PathInfos ?? [])
  .map(info => failureProperty(info, 'Path')).filter((value): value is string => typeof value === 'string' && value.length > 0);

function retainedMembers<Key>(previous: readonly RetainedMember<Key>[], values: readonly Key[], write: (key: Key) => string) {
  const byKey = new Map<Key, string[]>();
  for (const { key, raw } of previous) {
    if (key === undefined) continue;
    const matches = byKey.get(key);
    if (matches) matches.push(raw);
    else byKey.set(key, [raw]);
  }
  return values.map(key => byKey.get(key)?.shift() ?? write(key));
}

export function editEmbyLibraryOptions(original: string | null | undefined, value: ExchangeRow, fields: readonly string[]) {
  const current: unknown = original ? JSON.parse(original) : {};
  if (!record(current)) throw new Error('Expected JSON object');
  const edits: Record<string, unknown> = {};
  if (fields.includes('CollectionType') && current.ContentType !== value.CollectionType)
    edits.ContentType = value.CollectionType;
  if (fields.includes('Options')) for (const [key, option] of Object.entries(commonLibraryOptions(value.Options)))
    if (!same(current[key], option)) edits[key] = option;
  if (fields.includes('Locations') && !same(libraryLocations(current), value.Locations)) {
    edits.PathInfos = (raw: string, array: JsonToken | undefined) => {
      if (array && !array.items && array.value !== null) throw new Error('Expected a PathInfos array');
      const previous = (array?.items ?? []).map(node => {
        const key = jsonProperty(node, 'Path')?.value;
        return { key: typeof key === 'string' && key ? key : undefined, raw: raw.slice(node.start, node.end) };
      });
      const paths = retainedMembers(previous, locations(value.Locations), Path => JSON.stringify({ Path }));
      const members = previous.map(member => member.key === undefined ? member.raw : paths.shift()).filter(Boolean);
      return '[' + [...members, ...paths].join(',') + ']';
    };
  }
  return editObjectFields(original, edits);
}

function xmlSpans(xml: string): XmlElementSpan {
  const cursor = new XmlTokenCursor(xml);
  function element(token: XmlStartToken, start: number, inherited?: XmlNamespaces): XmlElementSpan {
    const namespaces = cursor.namespacesFor(token, inherited);
    const node: XmlElementSpan = { ...token, namespaces, start, contentStart: cursor.position,
      contentEnd: cursor.position, end: cursor.position, children: [], text: '' };
    while (!token.empty) {
      const offset = cursor.position;
      const current = cursor.readToken();
      cursor.validateLookahead(current, namespaces, token.name);
      if (current.type === 'end') {
        node.contentEnd = offset;
        break;
      }
      if (current.type === 'start') node.children.push(element(current, offset, namespaces));
      if (current.type === 'text') node.text += current.value;
    }
    node.end = cursor.position;
    return node;
  }
  for (;;) {
    const start = cursor.position, token = cursor.readToken();
    if (token.type === 'start') return element(token, start);
    if (token.type === 'eof') throw new Error('Missing LibraryOptions root');
  }
}
const xmlChildren = (node: XmlElementSpan, name: string) => node.children.filter(entry => entry.name === name && !entry.namespaces['']);
function xmlChild(node: XmlElementSpan, name: string): XmlElementSpan | undefined {
  const matches = xmlChildren(node, name);
  if (matches.length > 1) throw new Error('Ambiguous library XML element ' + name);
  return matches[0];
}
const xsi = 'http://www.w3.org/2001/XMLSchema-instance';
const nilAttribute = (node: XmlElementSpan) => Object.keys(node.attributes).find(name => name.endsWith(':nil') &&
  node.namespaces[name.split(':')[0]] === xsi);
const text = (value: unknown) => escapeXml(value).replaceAll('\r', '&#xD;');
function replaceSpans(xml: string, spans: XmlSpan[]) {
  for (const [start, end, value] of spans.sort((a, b) => b[0] - a[0]))
    xml = xml.slice(0, start) + value + xml.slice(end);
  return xml;
}
function withContents(xml: string, node: XmlElementSpan, contents: string, nil = false) {
  const nilName = nilAttribute(node);
  if (!node.empty && !nilName && !nil)
    return xml.slice(node.start, node.contentStart) + contents + xml.slice(node.contentEnd, node.end);
  const attrs = Object.entries(node.attributes).filter(([key]) => key !== nilName);
  if (nil) {
    const prefix = Object.keys(node.namespaces).find(key => node.namespaces[key] === xsi && key);
    if (prefix) attrs.push([prefix + ':nil', 'true']);
    else attrs.push(['xmlns:xsi', xsi], ['xsi:nil', 'true']);
  }
  const attributes = attrs.map(([key, value]) => ' ' + key + '="' + escapeXmlAttribute(value) + '"').join('');
  return '<' + node.name + attributes + '>' + contents + '</' + node.name + '>';
}
function xmlListContents(xml: string, node: XmlElementSpan | undefined, values: readonly unknown[], childName: string,
  memberKey: (child: XmlElementSpan) => unknown, write: (value: unknown) => string) {
  if (!node || node.empty) return values.map(write).join('');
  const children = xmlChildren(node, childName).map(child => ({
    child, key: memberKey(child), raw: xml.slice(child.start, child.end),
  })).filter(entry => entry.key !== undefined);
  const next = retainedMembers(children, values, write);
  const spans = children.map<XmlSpan>(({ child }) => [child.start - node.contentStart, child.end - node.contentStart,
    next.shift() ?? '']);
  return replaceSpans(xml.slice(node.contentStart, node.contentEnd), spans) + next.join('');
}
export function editJellyfinLibraryOptions(bytes: Buffer | null | undefined, value: ExchangeRow, fields: readonly string[]): Buffer {
  if (!bytes) {
    const options = defaultLibraryOptions();
    if (fields.includes('Options')) Object.assign(options, commonLibraryOptions(value.Options));
    if (fields.includes('Locations')) options.PathInfos = locations(value.Locations).map(Path => ({ Path }));
    const serialized: { bytes: Buffer; failure?: unknown } = serializeLibraryOptions(options);
    if (serialized.failure) throw serialized.failure;
    return serialized.bytes;
  }
  const original = decodeConfigurationXml(bytes), root = xmlSpans(original);
  const current: Record<string, unknown> = deserializeLibraryOptions(original), edits: Record<string, unknown> = {};
  if (fields.includes('Options')) for (const [key, option] of Object.entries(commonLibraryOptions(value.Options)))
    if (!same(current[key], option)) edits[key] = option;
  if (fields.includes('Locations') && !same(libraryLocations(current), value.Locations))
    edits.PathInfos = value.Locations;
  if (!Object.keys(edits).length) return bytes;
  const added: string[] = [], spans: XmlSpan[] = [];
  for (const [key, option] of Object.entries(edits)) {
    const node = xmlChild(root, key);
    const array = ['PathInfos', 'MetadataSavers', 'SubtitleDownloadLanguages'].includes(key);
    let contents: string;
    if (key === 'PathInfos') contents = xmlListContents(original, node, entries(option ?? []), 'MediaPathInfo',
      child => xmlChild(child, 'Path')?.text || undefined,
      value => '<MediaPathInfo><Path>' + text(value) + '</Path></MediaPathInfo>');
    else if (array) contents = xmlListContents(original, node, entries(option ?? []), 'string',
      child => ['true', '1'].includes(child.attributes[nilAttribute(child) ?? '']?.trim() ?? '') ? null : child.text,
      value => value == null ? '<string xmlns:xsi="' + xsi + '" xsi:nil="true"/>' : '<string>' + text(value) + '</string>');
    else contents = option == null ? '' : text(option);
    if (node) spans.push([node.start, node.end,
      option == null && !array ? '' : withContents(original, node, contents, option == null)]);
    else if (option != null) added.push('<' + key + '>' + contents + '</' + key + '>');
  }
  if (root.empty && added.length) spans.push([root.start, root.end, withContents(original, root, added.join(''))]);
  else if (added.length) spans.push([root.contentEnd, root.contentEnd, added.join('')]);
  const updated = replaceSpans(original, spans).replace(/^<\?xml\s[^?]*\?>/u, declaration =>
    declaration.replace(/(\sencoding\s*=\s*)(["'])[^"']+\2/u, '$1"utf-8"'));
  return Buffer.from(updated, 'utf8');
}
function libraryDirectoryName(folder: ExchangeRow) {
  const nativePath = folder.Path;
  if (nativePath && typeof nativePath !== 'string') throw new TypeError('Expected a native library path');
  const candidate = typeof nativePath === 'string' && nativePath ? path.win32.basename(nativePath) : folder.Name;
  if (typeof candidate !== 'string' || !candidate || candidate === '.' || candidate === '..' || /[\\/:]/u.test(candidate))
    throw new Error('Cannot identify the options directory for ' + folder.Name);
  return candidate;
}
const libraryConfigRoot = (instance: string) => path.join(instance, 'data', 'root', 'default');
const filename = (instance: string, folder: ExchangeRow) => path.join(libraryConfigRoot(instance), libraryDirectoryName(folder), 'options.xml');

export async function reconcileJellyfinLibraryRemovals(changes: Iterable<ExchangeChange>, instance: string, {
  sourceRows, targetRows, previousSource, previousTargetAssets, report, retainRowBaseline, store,
}: { sourceRows: ExchangeRows; targetRows: ExchangeRows; previousSource: ExchangeRows; previousTargetAssets?: unknown;
  report: ExchangeReport; retainRowBaseline?: RetainRowBaseline | null; store?: CatalogStore }) {
  const deletions = catalogSet<string>(store);
  const retainedDirectories = new Set<string>();
  for (const { key, value } of changes) {
    if (!value) deletions.add(key);
    else if (key.startsWith('item/') && value.type === itemTypes[4])
      retainedDirectories.add(ordinalIgnoreCaseKey(libraryDirectoryName(value)));
  }
  const libraries = new Map<string, string[]>();
  for (const [key, row] of targetRows) {
    if (!key.startsWith('item/') || row.type !== itemTypes[4]) continue;
    const name = libraryDirectoryName(row);
    const keys = libraries.get(name);
    if (keys) keys.push(key);
    else libraries.set(name, [key]);
  }
  for (const [name, keys] of libraries) {
    if (keys.some(key => !deletions.has(key))) retainedDirectories.add(ordinalIgnoreCaseKey(name));
  }
  const baseline = assetInventory(previousTargetAssets);
  const excludedDirectories = new Set<string>(), conflicts = new Set<string>(), removals = new Map<string, string[]>();
  for (const [name, keys] of libraries) {
    if (!keys.some(key => previousSource.get(key)?.type === itemTypes[4] && !sourceRows.has(key))) continue;
    // Stale source-side files cannot recreate a deleted library or remove
    // configuration from a library retained by the row reconciler.
    excludedDirectories.add(name);
    if (retainedDirectories.has(ordinalIgnoreCaseKey(name))) continue;
    const directory = path.join(libraryConfigRoot(instance), name);
    if (!await exists(directory)) continue;
    const prefix = name + '/';
    const current = (await lstat(directory)).isDirectory() ? await inventory(directory) : null;
    const beforeMembers = Object.keys(baseline.members).filter(member => member.startsWith(prefix));
    const beforeDirectories = new Set(baseline.directories.filter(member => member.startsWith(prefix)));
    if (!current || !baseline.directories.includes(name) || Object.keys(current.members).length !== beforeMembers.length
      || Object.entries(current.members).some(([member, hash]) => baseline.members[prefix + member] !== hash)
      || current.directories.length !== beforeDirectories.size
      || current.directories.some(member => !beforeDirectories.has(prefix + member))) {
      for (const key of keys) {
        conflicts.add(key);
        retainRowBaseline?.(key);
        report('conflict', 'item', key.slice(5), 'deletion', 'target library configuration directory has edits');
      }
    } else removals.set(directory, keys);
  }
  const allowed = select(changes, ({ key, value }) => Boolean(value) || !conflicts.has(key));
  return { heldDeletions: [...conflicts].filter(key => deletions.has(key)).length,
    changes: Array.isArray(changes) ? [...allowed] : allowed, excludedDirectories,
    async removeDeletedLibraries(committedRows: ExchangeRows) {
      for (const [directory, keys] of removals) {
        if (keys.every(key => !committedRows.has(key))) await rm(await ordinaryDirectory(directory), { recursive: true });
      }
    } };
}

export async function readJellyfinLibraryOptions(view: { rows: Map<string, ExchangeRow> }, instance: string) {
  for (const [key, row] of view.rows) {
    if (!key.startsWith('item/') || row.type !== itemTypes[4]) continue;
    const file = filename(instance, row);
    const options: Record<string, unknown> = (await exists(file))
      ? deserializeLibraryOptions(decodeConfigurationXml(await readFile(file)))
      : defaultLibraryOptions();
    row.Options = commonLibraryOptions(options);
    if (Array.isArray(options.PathInfos) && options.PathInfos.length) row.Locations = libraryLocations(options);
    view.rows.set(key, row);
  }
}
export async function writeJellyfinLibraryOptions(changes: Iterable<ExchangeChange>, instance: string, report: ExchangeReport,
  { retainFieldBaseline }: { retainFieldBaseline?: RetainFieldBaseline } = {}) {
  for (const { key, value, fields } of changes) {
    if (
      !key.startsWith('item/') ||
      !value || value.type !== itemTypes[4] ||
      !fields.some((f) => ['Options', 'Locations'].includes(f))
    )
      continue;
    const file = filename(instance, value);
    const before = (await exists(file)) ? await readFile(file) : null;
    let bytes: Buffer;
    try {
      bytes = editJellyfinLibraryOptions(before, value, fields);
    } catch (error) {
      for (const field of fields) if (['Options', 'Locations'].includes(field)) retainFieldBaseline?.(key, field);
      report('conflict', 'item', key.slice(5), 'Options', failureProperty(error, 'message'));
      continue;
    }
    if (bytes === before) continue;
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes);
  }
}
