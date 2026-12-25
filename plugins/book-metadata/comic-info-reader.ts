import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { newNativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { ordinalIgnoreCaseEquals } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { addPerson } from '@mediamanager/plugin-sdk/metadata/people';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import cultureLanguages from './resources/comic-culture-language.json' with { type: 'json' };
import { bookXmlAttributes, bookXmlEntries, decodeBookXml } from './opf-reader.js';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { EntityDecoderOptions } from 'fast-xml-parser';
import type { NativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import type { BookMetadataResult } from './opf-reader.js';

interface ComicXmlNode {
  name: string;
  namespace: string;
  content: (ComicXmlNode | string)[];
  children: ComicXmlNode[];
}
const iso3Languages: Readonly<Record<string, string | undefined>> = cultureLanguages.iso3;

const windowsLanguageTag = /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3})(?:-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*)?(?:-[0-9a-wy-z](?:-[a-z0-9]{2,8})+)*(?:-x(?:-[a-z0-9]{1,8})+)?$/iu;
const privateLanguageTag = /^x(?:-[a-z0-9]{1,8})+$/iu;

export const comicHasText = (value: unknown): value is string => typeof value === 'string' && clrTrim(value) !== '';
export const comicInt32 = (value: string) => {
  const text = clrTrim(value);
  return /^[+-]?\d+$/u.test(text) && Number(text) >= -2147483648 && Number(text) <= 2147483647 ? Number(text) : null;
};
export function comicDate(year: number | null, month: number | null, day: number | null) {
  if (year == null || month == null || day == null || ![year, month, day].every(Number.isInteger)
    || year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (day > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.0000000`;
}
export function comicLanguage(value: string) {
  const name = value.split('\0', 1)[0].replaceAll('_', '-');
  if (name === '') return 'iv';
  // XML metadata fails as a whole for unsupported Windows language tags.
  // Variants follow a region; extensions and private-use subtags follow the name.
  // Other hosts also accept wider unknown and numeric language identifiers.
  if (!/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/u.test(name)
    || process.platform === 'win32' && !windowsLanguageTag.test(name) && !privateLanguageTag.test(name)) {
    throw new RangeError(`Invalid comic language: ${value}`);
  }
  const language = name.split('-', 1)[0].toLowerCase();
  if (language === 'x' && name.includes('-')) return '';
  return language === 'und' ? 'iv' : iso3Languages[language] ?? language;
}
export function addComicPerson(result: Pick<BookMetadataResult, 'People'>, name: string | null | undefined, type: string | number) {
  result.People ??= [];
  if (name == null || name === '') throw new TypeError('A comic credit must have a nonempty name.');
  addPerson(result.People, { Name: name, Type: type, Role: null, SortOrder: null, ImageUrl: null });
}
export function addComicGenre(item: Pick<NativeItemEntity, 'Genres'>, value: string | null | undefined) {
  if (value == null || value === '') throw new TypeError('A comic genre must be nonempty.');
  if (!item.Genres.some(existing => ordinalIgnoreCaseEquals(existing, value))) item.Genres = [...item.Genres, value];
}

/** Parse separately because native XML load errors are swallowed, reader errors are not. */
export function parseComicInfoXml(bytes: Uint8Array | string, { allowDtd = false, preserveWhitespace = true } = {}): ComicXmlNode {
  let text: string;
  try { text = (typeof bytes === 'string' ? bytes : decodeBookXml(bytes)).replaceAll('\r\n', '\n').replaceAll('\r', '\n'); }
  catch (error) {
    const message = failureProperty(error, 'message');
    throw new SyntaxError(message === undefined ? undefined : String(message));
  }
  const validCharacter = (value: number) => value === 9 || value === 10 || value === 13 || value >= 32 && value <= 0xd7ff || value >= 0xe000 && value <= 0xfffd || value >= 0x10000 && value <= 0x10ffff;
  if (!text.isWellFormed() || [...text].some(value => !validCharacter(value.codePointAt(0) ?? 0))) throw new SyntaxError('Invalid XML character.');
  if (!allowDtd && /<!DOCTYPE\b/u.test(text.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/gu, ''))) throw new SyntaxError('DTD declarations are prohibited.');
  text = text.replace(/<!ENTITY\s+([A-Za-z_:][\w.:-]*)\s+(?:SYSTEM\s+(['"])[\s\S]*?\2|PUBLIC\s+(['"])[\s\S]*?\3\s+(['"])[\s\S]*?\4)\s*>/gu,
    (_declaration, name) => `<!ENTITY ${name} "">`);
  const valid = XMLValidator.validate(text);
  if (valid !== true) throw new SyntaxError(valid.err.msg);
  let entities = new Map<string, string>();
  const maxExpandedChars = 10_000_000;
  const maxEntityDepth = 32;
  let expandedChars = 0;
  const entityDecoder: EntityDecoderOptions = {
    reset() { entities = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })); expandedChars = 0; },
    setXmlVersion() {},
    setExternalEntities() {},
    addInputEntities(values) { for (const [name, value] of Object.entries(values)) if (!entities.has(name)) entities.set(name, value); },
    decode(value) {
      const expand = (input: string, active = new Set<string>(), depth = 0): string =>
        input.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z_:][\w.:-]*);/gu, (_reference, name: string) => {
        if (name.startsWith('#')) {
          const point = Number.parseInt(name.slice(name[1] === 'x' ? 2 : 1), name[1] === 'x' ? 16 : 10);
          if (!validCharacter(point)) throw new SyntaxError('Invalid XML character reference.');
          return String.fromCodePoint(point);
        }
        const raw = entities.get(name);
        if (raw === undefined || active.has(name)) throw new SyntaxError('Undeclared or recursive XML entity.');
        if (['amp', 'lt', 'gt', 'quot', 'apos'].includes(name)) return raw;
        if (depth >= maxEntityDepth) throw new SyntaxError('The XML entity expansion depth limit was exceeded.');
        expandedChars += raw.length;
        if (expandedChars > maxExpandedChars) throw new SyntaxError('The XML entity expansion limit was exceeded.');
        const expanded = expand(raw, new Set([...active, name]), depth + 1);
        expandedChars += expanded.length;
        if (expandedChars > maxExpandedChars) throw new SyntaxError('The XML entity expansion limit was exceeded.');
        return expanded;
      });
      return expand(value);
    }
  };
  const parser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
    parseTagValue: false, parseAttributeValue: false, trimValues: false, ignoreDeclaration: true,
    ignorePiTags: true, processEntities: true, cdataPropName: '#cdata', entityDecoder });
  const convert = (entry: Record<string, unknown>, inherited: Readonly<Record<string, string>> = { xml: 'http://www.w3.org/XML/1998/namespace' },
    inheritedSpace = false): ComicXmlNode => {
    const name = Object.keys(entry).find(key => key !== ':@');
    if (name === undefined) throw new SyntaxError('Missing XML element name.');
    const attributes = bookXmlAttributes(entry[':@']), namespaces = { ...inherited };
    for (const [key, value] of Object.entries(attributes)) if (key === 'xmlns') namespaces[''] = value; else if (key.startsWith('xmlns:')) namespaces[key.slice(6)] = value;
    const prefix = name.includes(':') ? name.slice(0, name.indexOf(':')) : '';
    for (const key of [name, ...Object.keys(attributes)]) if (key.includes(':') && !key.startsWith('xmlns:') && !namespaces[key.split(':', 1)[0]]) throw new SyntaxError('Unbound XML namespace prefix.');
    const preserveSpace = attributes['xml:space'] == null ? inheritedSpace : attributes['xml:space'] === 'preserve';
    const content = bookXmlEntries(entry[name]).filter(part => !Object.hasOwn(part, '#text') || preserveWhitespace || preserveSpace || !/^[ \t\r\n]*$/u.test(String(part['#text'])))
      .map(part => Object.hasOwn(part, '#text') ? String(part['#text']) : Object.hasOwn(part, '#cdata')
        ? bookXmlEntries(part['#cdata']).map(value => String(value['#text'] ?? '')).join('') : convert(part, namespaces, preserveSpace));
    return { name: name.includes(':') ? name.slice(name.indexOf(':') + 1) : name, namespace: namespaces[prefix] ?? '', content, children: content.filter(value => typeof value !== 'string') };
  };
  let roots: ComicXmlNode[];
  try {
    const entries = bookXmlEntries(parser.parse(text));
    if (entries.some(entry => Object.hasOwn(entry, '#text') && comicHasText(String(entry['#text'])))) throw new SyntaxError('Text cannot appear outside the XML root element.');
    roots = entries.filter(entry => !Object.hasOwn(entry, '#text') && !Object.keys(entry).some(key => key.startsWith('!'))).map(entry => convert(entry));
  }
  catch (error) {
    const message = failureProperty(error, 'message');
    throw new SyntaxError(message === undefined ? undefined : String(message));
  }
  if (roots.length !== 1) throw new SyntaxError('A comic XML document requires one root element.');
  return roots[0];
}

export function readComicInfo(document: ComicXmlNode): BookMetadataResult | { HasMetadata: false } {
  const root = document;
  const value = (name: string) => {
    if (root.name !== 'ComicInfo' || root.namespace !== '') return null;
    const selected = root.children.find(node => node.name === name && node.namespace === '');
    const inner = (node: ComicXmlNode): string => node.content.map(part => typeof part === 'string' ? part : inner(part)).join('');
    return selected ? inner(selected) : null;
  };
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Book');
  const result: BookMetadataResult = { HasMetadata: false, Item: item, People: null, ResultLanguage: null };
  const string = (name: string, commit: (text: string) => void) => { const text = value(name); if (!comicHasText(text)) return false; commit(text); return true; };
  const integer = (name: string, commit: (number: number) => void) => { const text = value(name), number = comicHasText(text) ? comicInt32(text) : null;
    if (number == null) return false; commit(number); return true; };
  let found = false, manga = false;
  found = string('Title', text => { item.Name = text; }) || found;
  found = string('Manga', text => { manga = ordinalIgnoreCaseEquals(text, 'Yes'); }) || found;
  found = string('Series', text => { item.SeriesName = text; }) || found;
  found = integer('Number', number => { item.IndexNumber = number; }) || found;
  found = string('Summary', text => { item.Overview = text; }) || found;
  found = integer('Year', number => { item.ProductionYear = number; }) || found;
  const [year, month, day] = ['Year', 'Month', 'Day'].map(name => { const text = value(name); return comicHasText(text) ? comicInt32(text) : null; });
  const date = comicDate(year, month, day);
  if (date != null) { item.PremiereDate = date; found = true; }
  found = string('Genre', text => { for (const genre of text.split(',').map(clrTrim)) addComicGenre(item, genre); }) || found;
  found = string('Publisher', text => { item.Studios = [clrTrim(text)]; }) || found;
  found = string('AlternateSeries', text => { if (manga) item.OriginalTitle = text; }) || found;
  if (!found) return { HasMetadata: false };
  result.HasMetadata = true;
  for (const [field, type] of [['Writer', 'Author'], ['Penciller', 'Penciller'], ['Inker', 'Inker'],
    ['Letterer', 'Letterer'], ['CoverArtist', 'CoverArtist'], ['Colourist', 'Colorist']]) {
    const names = value(field);
    if (comicHasText(names)) for (const name of names.split(',').map(clrTrim)) addComicPerson(result, name, type);
  }
  const language = value('LanguageISO');
  if (comicHasText(language)) result.ResultLanguage = comicLanguage(language);
  return result;
}
