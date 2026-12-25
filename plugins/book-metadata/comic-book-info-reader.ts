import { newNativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { ordinalIgnoreCaseEquals } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { tryParseClrInt32Enum } from '@mediamanager/plugin-sdk/metadata/clr-enum';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { addComicGenre, addComicPerson, comicDate, comicHasText, comicLanguage } from './comic-info-reader.js';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { BookMetadataResult } from './opf-reader.js';

const personKinds = ['Unknown', 'Actor', 'Director', 'Composer', 'Writer', 'GuestStar', 'Producer', 'Conductor', 'Lyricist',
  'Arranger', 'Engineer', 'Mixer', 'Remixer', 'Creator', 'Artist', 'AlbumArtist', 'Author', 'Illustrator', 'Penciller',
  'Inker', 'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator', 'Narrator'];
function invalid(message?: string): never { throw new SyntaxError(message); }
type ComicJsonNode = { type: 'object'; entries: [string, ComicJsonNode][] }
  | { type: 'array'; values: ComicJsonNode[] }
  | { type: 'string'; value: string }
  | { type: 'null' | 'boolean' | 'number'; raw: string };
const stringFields = ['series', 'title', 'publisher', 'language', 'genre', 'comments', 'country'] as const;
const integerFields = ['publicationMonth', 'publicationYear', 'issue', 'numberOfIssues', 'volume', 'numberOfVolumes', 'rating'] as const;
interface ComicCredit { person: string | null; role: string | null }
type ComicBookInfo = Partial<Record<typeof stringFields[number], string | null>>
  & Partial<Record<typeof integerFields[number], number | null>>
  & { tags: (string | null)[] | null; credits: (ComicCredit | null)[] | null };

// Keep duplicate properties and number token spelling: the native string
// converter consumes raw scalar text, and earlier invalid assignments fail.
function jsonTree(text: string) {
  try { JSON.parse(text); } catch (error) {
    const message = failureProperty(error, 'message');
    invalid(message === undefined ? undefined : String(message));
  }
  let position = 0;
  const space = () => { while (/[\u0009\u000a\u000d\u0020]/u.test(text[position] ?? 'x')) position++; };
  const parse = (depth = 0): ComicJsonNode => {
    space(); if (depth > 64) invalid('Comic JSON exceeds the native maximum depth.');
    const start = position, first = text[position++];
    if (first === '{') {
      const entries: [string, ComicJsonNode][] = []; space();
      while (text[position] !== '}') {
        const key = parse(depth + 1); space(); position++;
        if (key.type !== 'string') invalid('A comic JSON object requires a string property name.');
        entries.push([key.value, parse(depth + 1)]); space();
        if (text[position] === ',') { position++; continue; } break;
      }
      position++; return { type: 'object', entries };
    }
    if (first === '[') {
      const values: ComicJsonNode[] = []; space();
      while (text[position] !== ']') { values.push(parse(depth + 1)); space(); if (text[position] === ',') { position++; continue; } break; }
      position++; return { type: 'array', values };
    }
    if (first === '"') {
      while (text[position] !== '"') { if (text[position] === '\\') position++; position++; }
      position++;
      const value: unknown = JSON.parse(text.slice(start, position));
      if (typeof value !== 'string') invalid('Expected a comic JSON string.');
      return { type: 'string', value };
    }
    while (position < text.length && !/[\u0009\u000a\u000d\u0020,\]}]/u.test(text[position])) position++;
    const raw = text.slice(start, position);
    return { type: raw === 'null' ? 'null' : raw === 'true' || raw === 'false' ? 'boolean' : 'number', raw };
  };
  return parse();
}
function string(node: ComicJsonNode) {
  if (node.type === 'null') return null;
  if (node.type === 'string') return node.value;
  if (node.type === 'number' || node.type === 'boolean') return node.raw;
  return invalid('A comic string member cannot contain an object or array.');
}
function integer(node: ComicJsonNode) {
  if (node.type === 'null') return null;
  const raw = node.type === 'string' ? node.value : node.type === 'number' ? node.raw : '';
  if (!/^[+-]?\d+$/u.test(raw) || Number(raw) < -2147483648 || Number(raw) > 2147483647) return invalid('Invalid comic Int32 member.');
  return Number(raw);
}
function list<Value>(node: ComicJsonNode, decode: (node: ComicJsonNode) => Value) {
  if (node.type === 'null') return null;
  if (node.type !== 'array') return invalid('Comic list members require an array.');
  return node.values.map(decode);
}
function credit(node: ComicJsonNode) {
  if (node.type === 'null') return null;
  if (node.type !== 'object') return invalid('Comic credits require objects.');
  const result: ComicCredit = { person: null, role: null };
  for (const [name, value] of node.entries) if (name === 'person' || name === 'role') result[name] = string(value);
  return result;
}
function metadata(node: ComicJsonNode) {
  if (node.type === 'null') return null;
  if (node.type !== 'object') return invalid('ComicBookInfo metadata requires an object.');
  const result: ComicBookInfo = { tags: [], credits: [] };
  for (const [name, value] of node.entries) {
    const stringField = stringFields.find(field => field === name);
    const integerField = integerFields.find(field => field === name);
    if (stringField !== undefined) result[stringField] = string(value);
    else if (integerField !== undefined) result[integerField] = integer(value);
    else if (name === 'credits') result.credits = list(value, credit);
    else if (name === 'tags') result.tags = list(value, string);
  }
  return result;
}

export function readComicBookInfo(comment: string | Uint8Array): BookMetadataResult | { HasMetadata: false } {
  const root = jsonTree(typeof comment === 'string' ? comment : Buffer.from(comment).toString('utf8'));
  if (root.type === 'null') throw new TypeError('ComicBookInfo deserialization returned null.');
  if (root.type !== 'object') return invalid('ComicBookInfo requires a JSON object.');
  let comic: ComicBookInfo | null = null;
  for (const [name, value] of root.entries) {
    if (name === 'ComicBookInfo/1.0') comic = metadata(value);
    else if (name === 'appID' || name === 'lastModified') string(value);
  }
  if (comic == null) return { HasMetadata: false };
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Book');
  const result: BookMetadataResult = { HasMetadata: false, Item: item, People: null, ResultLanguage: null };
  let found = false;
  for (const [name, field] of [['title', 'Name'], ['series', 'SeriesName'], ['comments', 'Overview']] as const)
    if (comicHasText(comic[name])) { item[field] = comic[name]; found = true; }
  if (comicHasText(comic.genre)) { addComicGenre(item, comic.genre); found = true; }
  if (comicHasText(comic.publisher)) { item.Studios = [clrTrim(comic.publisher)]; found = true; }
  if (comic.publicationYear != null) { item.ProductionYear = comic.publicationYear; found = true; }
  if (comic.issue != null) { item.IndexNumber = comic.issue; found = true; }
  if (comic.tags == null) throw new TypeError('Comic tags are null.');
  if (comic.tags.length) { item.Tags = [...comic.tags]; found = true; }
  if (comic.publicationYear != null && comic.publicationMonth != null) {
    item.PremiereDate = comicDate(comic.publicationYear, comic.publicationMonth, 1); found = true;
  }
  if (!found) return { HasMetadata: false };
  result.HasMetadata = true;
  if (comic.language != null) try { result.ResultLanguage = comicLanguage(comic.language); } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  if (comic.credits == null) throw new TypeError('Comic credits are null.');
  for (const person of comic.credits) {
    if (person == null) throw new TypeError('A comic credit is null.');
    if (person.person == null || person.role == null) continue;
    let name = person.person;
    if (name.includes(',')) { const parts = name.split(','); name = parts[1].replace(/^ +| +$/gu, '') + ' ' + parts[0].replace(/^ +| +$/gu, ''); }
    const type = ordinalIgnoreCaseEquals(person.role, 'Colorer') ? 'Colorist' : tryParseClrInt32Enum(person.role, personKinds) ?? 'Unknown';
    addComicPerson(result, name, type);
  }
  return result;
}
