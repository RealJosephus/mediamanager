import { XmlError } from '@mediamanager/plugin-sdk/core/xml';
import type { XmlNode } from '@mediamanager/plugin-sdk/core/xml';
import { XmlTokenCursor } from '@mediamanager/plugin-sdk/core/xml-stream';
import { clrTrim, clrWhitespace } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { tryParseClrInt32Enum } from '@mediamanager/plugin-sdk/metadata/clr-enum';
import { dateTicks, MIN_DATE } from '@mediamanager/plugin-sdk/library/records';

const int = (value: string) => /^[+-]?\d+$/u.test(clrTrim(value)) && Number(value) >= -2147483648 && Number(value) <= 2147483647 ? Number(value) : null;
const emptyOffset = { utc: MIN_DATE, offsetDate: MIN_DATE.replace('Z', '+00:00') };
const channelKey = (value: unknown) => typeof value === 'string' ? value.length + ':' + ordinalIgnoreCaseKey(value) : null;
const whitespace = new RegExp(`^[${clrWhitespace}]*$`, 'u');
// CLR's end anchor also matches immediately before one final line feed.
const dateExpression = new RegExp(`^([0-9]{4,14})(?:[${clrWhitespace}]([+-]*[0-9]{1,4}))?\\n?$`, 'u');

interface XmlTvDate {
  utc: string;
  offsetDate: string;
}

interface IndexedXmlNode {
  node: XmlNode;
  end: number;
}

interface LocalizedText {
  value: string;
  language: string | null;
}

interface XmlTvEpisode {
  Title: string | null;
  Series: number | null;
  Episode: number | null;
}

interface XmlTvIcon {
  Source: string | null;
}

interface XmlTvImage {
  Type: string | number;
  Path: string | null;
}

interface XmlTvRating {
  Value: string | null;
  StarRating: number | null;
}

interface ChannelRecord {
  Id: string;
  displayNameGroup: LocalizedText[] | null;
  Number: string | null;
  Icons: XmlTvIcon[] | null;
  error: unknown;
}

interface ProgrammeRecord {
  ChannelId: string;
  StartDate: XmlTvDate;
  EndDate: XmlTvDate;
  startTicks: bigint;
  endTicks: bigint;
  titleGroup: LocalizedText[] | null;
  descGroup: LocalizedText[] | null;
  subTitleGroup: LocalizedText[] | null;
  hasSubTitle: boolean;
  premiereGroup: LocalizedText[] | null;
  categoryGroups: LocalizedText[][];
  ProgramId: string | null;
  Episode: XmlTvEpisode | null;
  Icons: XmlTvIcon[] | null;
  Images: XmlTvImage[] | null;
  Ratings: XmlTvRating[] | null;
  StarRatings: XmlTvRating[] | null;
  CopyrightDate: XmlTvDate | null;
  IsPreviouslyShown: boolean;
  IsNew: boolean;
  IsLive: boolean;
  error: unknown;
}

interface IndexedProgramme {
  position: number;
  after: number;
  record: ProgrammeRecord;
}

interface XmlTvProgramOptions {
  channelId?: string | null;
  startDateUtc?: string | null;
  endDateUtc?: string | null;
  language?: string | null;
  signal?: AbortSignal;
}

/** The pinned reader pads a partial XMLTV timestamp, preserving its offset. */
export function parseXmlTvDate(value: unknown): XmlTvDate | null {
  if (typeof value !== 'string' || !value) return null;
  const match = dateExpression.exec(value); if (!match) return null;
  const digits = match[1] + '20000101000000'.slice(match[1].length);
  const [year, month, day, hour, minute, second] = [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8),
    digits.slice(8, 10), digits.slice(10, 12), digits.slice(12, 14)].map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(hour, minute, second, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  let zone = '+00:00', offset = 0;
  if (match[2]?.length === 5) {
    const raw = match[2]; if (!/^[+-]\d{4}$/u.test(raw)) return null;
    const hours = Number(raw.slice(1, 3)), minutes = Number(raw.slice(3));
    if (hours > 14 || minutes > 59 || hours === 14 && minutes !== 0) return null;
    offset = (hours * 60 + minutes) * (raw[0] === '-' ? -1 : 1);
    zone = offset === 0 ? '+00:00' : raw.slice(0, 3) + ':' + raw.slice(3);
  }
  const wall = date.toISOString().replace('.000Z', '.0000000'); date.setTime(date.getTime() - offset * 60000);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return { utc: date.toISOString().replace('.000Z', '.0000000Z'), offsetDate: wall + zone };
}

// DtdProcessing.Ignore discards declarations without loading their external
// resources or defining entities. Literal/attribute EOL normalization happens
// before the shared cursor decodes numeric character references.
function normalizedXml(source: unknown, rootOnly = false): string {
  const xml = String(source).replace(/\r\n?/gu, '\n');
  const parts = [];
  let index = 0, rootStarted = false, doctypeSeen = false;
  while (index < xml.length) {
    if (xml.startsWith('<!--', index) || xml.startsWith('<![CDATA[', index)) {
      const ending = xml.startsWith('<!--', index) ? '-->' : ']]>', end = xml.indexOf(ending, index + (ending === '-->' ? 4 : 9));
      if (end < 0) throw new XmlError('An XML comment or CDATA section was not closed.');
      parts.push(xml.slice(index, end + ending.length)); index = end + ending.length; continue;
    }
    if (xml.startsWith('<!DOCTYPE', index)) {
      let wsEnd = index + 9;
      while (wsEnd < xml.length && (xml[wsEnd] === ' ' || xml[wsEnd] === '\t' || xml[wsEnd] === '\n')) wsEnd++;
      const nextChar = xml[wsEnd];
      if (rootStarted || doctypeSeen || wsEnd === index + 9 || !nextChar || nextChar === '>' || nextChar === '[' || nextChar === ']') {
        throw new XmlError('The document type declaration is invalid.');
      }
      doctypeSeen = true;
      let quote: string | undefined, depth = 0, end = wsEnd;
      for (; end < xml.length; end++) {
        const char = xml[end];
        if (quote) { if (char === quote) quote = undefined; continue; }
        if (xml.startsWith('<!--', end)) {
          const commentEnd = xml.indexOf('-->', end + 4);
          if (commentEnd < 0) throw new XmlError('A document type comment was not closed.');
          end = commentEnd + 2; continue;
        }
        if (char === '"' || char === "'") quote = char;
        else if (char === '[') depth++;
        else if (char === ']') { if (--depth < 0) throw new XmlError('A document type subset is invalid.'); }
        else if (char === '>' && depth === 0) break;
      }
      if (end >= xml.length || depth !== 0) throw new XmlError('A document type declaration was not closed.');
      index = end + 1; continue;
    }
    if (xml[index] === '<') {
      if (!xml.startsWith('<?', index) && !xml.startsWith('</', index)) rootStarted = true;
      let quote: string | undefined, spanStart = index;
      do {
        const char = xml[index++];
        if (quote) {
          if (char === '\t' || char === '\n') {
            if (index - 1 > spanStart) parts.push(xml.slice(spanStart, index - 1));
            parts.push(' ');
            spanStart = index;
          } else if (char === quote) quote = undefined;
        } else {
          if (char === '"' || char === "'") quote = char;
          else if (char === '>') break;
        }
      } while (index < xml.length);
      if (index > spanStart) parts.push(xml.slice(spanStart, index));
      if (rootOnly && rootStarted) break;
    } else {
      const nextTag = xml.indexOf('<', index);
      const end = nextTag < 0 ? xml.length : nextTag;
      parts.push(xml.slice(index, end));
      index = end;
    }
  }
  return parts.join('');
}

export function hasXmlTvRoot(source: unknown): boolean {
  try {
    const cursor = new XmlTokenCursor(normalizedXml(source, true));
    while (true) {
      const token = cursor.readToken();
      if (token.type === 'comment' || token.type === 'processing-instruction' ||
        token.type === 'text' && whitespace.test(token.value)) continue;
      return token.type === 'start' && token.name === 'tv';
    }
  } catch (cause) {
    if (!(cause instanceof XmlError)) throw cause;
    return false;
  }
}

function document(source: unknown): IndexedXmlNode[] {
  const cursor = new XmlTokenCursor(normalizedXml(source)), roots: XmlNode[] = [];
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') break;
    if (token.type === 'start') roots.push(cursor.readNode(token));
    else if (token.type === 'end' || token.type === 'text' && !whitespace.test(token.value)) throw new XmlError('Invalid content outside the document element.');
  }
  if (roots.length !== 1) throw new XmlError('An XML document must have exactly one root element.');
  const nodes: IndexedXmlNode[] = [];
  const stack = [{ node: roots[0], childIndex: 0, entryIndex: -1 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.entryIndex < 0) {
      frame.entryIndex = nodes.push({ node: frame.node, end: 0 }) - 1;
    }
    if (frame.childIndex < frame.node.children.length) {
      stack.push({ node: frame.node.children[frame.childIndex++], childIndex: 0, entryIndex: -1 });
    } else {
      nodes[frame.entryIndex].end = nodes.length;
      stack.pop();
    }
  }
  return nodes;
}
const scalar = (node: XmlNode): string => {
  if (node.children.length) throw new XmlError('ReadElementContentAsString cannot read an element with child elements.');
  return node.text;
};
const icon = (node: XmlNode): XmlTvIcon | null => {
  const { src, width, height } = node.attributes;
  if (src || width !== undefined && int(width) !== null || height !== undefined && int(height) !== null) return { Source: src || null };
  return null;
};
const systemNames = new Set(['tmdb', 'themoviedb', 'themoviedb.org', 'moviedb', 'tvdb', 'thetvdb', 'thetvdb.com', 'imdb', 'imdb.com']);
const imageTypes = ['Poster', 'Backdrop', 'Still', 'Person', 'Character'];
function image(node: XmlNode): XmlTvImage | null {
  const path = scalar(node), attributes = node.attributes;
  const type = tryParseClrInt32Enum(attributes.type, imageTypes, { ignoreCase: true });
  const populated = type !== null || tryParseClrInt32Enum(attributes.size, ['Small', 'Medium', 'Large'], { ignoreCase: true }) !== null
    || tryParseClrInt32Enum(attributes.orient, ['Portrait', 'Landscape'], { ignoreCase: true }) !== null || systemNames.has(attributes.system ?? '') || !!path;
  return populated ? { Type: type ?? 'Poster', Path: path || null } : null;
}

function selectGroupValue(values: readonly LocalizedText[], language: string | null | undefined, multiple: true): string[];
function selectGroupValue(values: readonly LocalizedText[], language: string | null | undefined, multiple?: false): string | null;
function selectGroupValue(values: readonly LocalizedText[], language: string | null | undefined, multiple = false): string[] | string | null {
  if (multiple) {
    const matching = values.some(entry => entry.language === language);
    return values.filter(entry => !matching || entry.language === language).map(entry => entry.value);
  }
  const chosen = values.find(entry => entry.language === language || ordinalIgnoreCaseEquals(entry.language, language))
    ?? values.find(entry => entry.language == null || !clrTrim(entry.language)) ?? values[0];
  return chosen?.value ?? null;
}
function readGroupValues(content: XmlNode['content'], start: number, all: (value: string) => unknown = () => {}) {
  const first = content[start];
  const name = typeof first === 'string' ? undefined : first.name;
  const values: LocalizedText[] = [];
  let index = start;
  for (; index < content.length; index++) {
    const node = content[index]; if (typeof node === 'string') continue;
    if (node.name !== name) break;
    const value = scalar(node); all(value); values.push({ value, language: node.attributes.lang ?? null });
  }
  return { next: index, values };
}
function firstPosition(nodes: readonly IndexedXmlNode[], name: string): number {
  const tv = nodes.findIndex(entry => entry.node.name === 'tv'); if (tv < 0) return -1;
  const first = nodes.findIndex((entry, index) => index > tv && index < nodes[tv].end && entry.node.name === name);
  return first;
}
function following(nodes: readonly IndexedXmlNode[], start: number, name: string): number {
  for (let index = start; index < nodes.length; index++) if (nodes[index].node.name === name) return index;
  return -1;
}
function numericChannel(value: string): string | null {
  const converted = value.replaceAll('-', '.').replaceAll('_', '.');
  let text = clrTrim(converted);
  if (text.startsWith('(') && text.endsWith(')')) text = clrTrim(text.slice(1, -1));
  text = text.replaceAll('¤', '').replaceAll(',', '');
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text) || /^[+-]?(?:NaN|Infinity)$/iu.test(text)) return converted;
  return null;
}

function groupBytes(values: readonly LocalizedText[]): number {
  let bytes = 64;
  for (const entry of values) bytes += 48 + (entry.value?.length ?? 0) * 2 + (entry.language?.length ?? 0) * 2;
  return bytes;
}

function indexChannelRecord(node: XmlNode): ChannelRecord | null {
  const Id = node.attributes.id;
  if (!Id) return null;
  const record: ChannelRecord = { Id, displayNameGroup: null, Number: null, Icons: null, error: null };
  try {
    for (let index = 0; index < node.content.length;) {
      const child = node.content[index]; if (typeof child === 'string') { index++; continue; }
      if (child.name === 'display-name') {
        const value = readGroupValues(node.content, index, text => { const number = numericChannel(text); if (number !== null) record.Number = number; });
        record.displayNameGroup = value.values; index = value.next;
      } else if (child.name === 'icon') {
        const value = icon(child); if (value) (record.Icons ??= []).push(value); index++;
      } else if (child.name === 'url') { scalar(child); index += 2; }
      else index++;
    }
  } catch (error) { record.error = error; }
  return record;
}

function channelsFromRecords(records: readonly ChannelRecord[], language: string | null | undefined, signal?: AbortSignal) {
  const result = [];
  for (const record of records) {
    signal?.throwIfAborted();
    if (record.error) throw record.error;
    const DisplayName = record.displayNameGroup ? selectGroupValue(record.displayNameGroup, language, false) : null;
    if (DisplayName) result.push({ Id: record.Id, DisplayName, Number: record.Number, Icons: record.Icons ? record.Icons.map(value => ({ ...value })) : null });
  }
  return result;
}

function channelsFromDocument(nodes: readonly IndexedXmlNode[], language: string | null | undefined, signal?: AbortSignal) {
  const records: ChannelRecord[] = [];
  for (let position = firstPosition(nodes, 'channel'); position >= 0; position = following(nodes, nodes[position].end, 'channel')) {
    signal?.throwIfAborted();
    const record = indexChannelRecord(nodes[position].node);
    if (record) records.push(record);
  }
  return channelsFromRecords(records, language, signal);
}

export function readXmlTvChannels(xml: unknown, language: string | null = null) {
  return channelsFromDocument(document(xml), language);
}

function episodeNumber(node: XmlNode, result: ProgrammeRecord): void {
  result.Episode ??= { Title: null, Series: null, Episode: null };
  const system = node.attributes.system;
  if (system === undefined || system === 'onscreen' || !['dd_progid', 'icetv', 'xmltv_ns', 'thetvdb.com', 'imdb.com', 'themoviedb.org', 'SxxExx'].includes(system)) return;
  const value = scalar(node);
  if (system === 'dd_progid') { if (clrTrim(value)) result.ProgramId = value; }
  else if (system === 'xmltv_ns') {
    const pieces = value.replaceAll(' ', '').split('.');
    for (const [index, field] of [[0, 'Series'], [1, 'Episode']] as const) {
      const number = pieces[index] == null ? null : int(pieces[index].split('/')[0]);
      if (number !== null) result.Episode[field] = number + 1 | 0;
    }
  } else if (system === 'SxxExx') {
    const match = /s([0-9]+)e([0-9]+)/iu.exec(value);
    if (match) for (const [index, field] of [[1, 'Series'], [2, 'Episode']] as const) {
      const number = int(match[index]); if (number !== null) result.Episode[field] = number;
    }
  } else if (system === 'themoviedb.org') {
    const pieces = value.split('/').filter(Boolean);
    if (!pieces.length || ordinalIgnoreCaseEquals(pieces[0], 'series') && pieces.length < 2) throw new RangeError('Invalid XMLTV movie database episode number.');
  }
}
function rating(node: XmlNode, star: boolean): XmlTvRating | null {
  const result: XmlTvRating = { Value: null, StarRating: null };
  for (let index = 0; index < node.content.length; index++) {
    const child = node.content[index]; if (typeof child === 'string') continue;
    if (ordinalIgnoreCaseEquals(child.name, 'value')) {
      const value = scalar(child);
      if (star) { if (value.includes('/')) return null; }
      else { if (!value) return null; result.Value = value; }
      // The pinned reader accesses the underlying reader while a subtree is
      // open, then Skip advances its current sibling once more.
      index++;
    } else if (ordinalIgnoreCaseEquals(child.name, 'icon')) icon(child);
  }
  return result;
}

function credits(node: XmlNode): void {
  const types = new Set(['director', 'actor', 'writer', 'adapter', 'producer', 'composer', 'editor', 'presenter', 'commentator', 'guest']);
  for (const credit of node.children) {
    if (!types.has(credit.name)) continue;
    for (let index = 0; index < credit.content.length; index++) {
      const child = credit.content[index]; if (typeof child === 'string') continue;
      if (ordinalIgnoreCaseEquals(child.name, 'image')) { image(child); index++; }
      else if (ordinalIgnoreCaseEquals(child.name, 'url')) { scalar(child); index++; }
    }
  }
}

function indexProgrammeRecord(node: XmlNode, ChannelId: string) {
  const StartDate = parseXmlTvDate(node.attributes.start) ?? emptyOffset, EndDate = parseXmlTvDate(node.attributes.stop) ?? emptyOffset;
  const record: ProgrammeRecord = {
    ChannelId, StartDate, EndDate, startTicks: dateTicks(StartDate.utc), endTicks: dateTicks(EndDate.utc),
    titleGroup: null, descGroup: null, subTitleGroup: null, hasSubTitle: false, premiereGroup: null, categoryGroups: [],
    ProgramId: null, Episode: null, Icons: null, Images: null, Ratings: null, StarRatings: null, CopyrightDate: null,
    IsPreviouslyShown: false, IsNew: false, IsLive: false, error: null,
  };
  let bytes = 256 + ChannelId.length * 2;
  try {
    for (let index = 0; index < node.content.length;) {
      const child = node.content[index]; if (typeof child === 'string') { index++; continue; }
      const name = child.name.toLowerCase();
      if (['title', 'desc', 'sub-title', 'premiere', 'category', 'keyword', 'country'].includes(name)) {
        const value = readGroupValues(node.content, index); index = value.next;
        if (name === 'category') { record.categoryGroups.push(value.values); bytes += groupBytes(value.values); }
        else if (name === 'title') { record.titleGroup = value.values; bytes += groupBytes(value.values); }
        else if (name === 'desc') { record.descGroup = value.values; bytes += groupBytes(value.values); }
        else if (name === 'sub-title') { record.hasSubTitle = true; record.subTitleGroup = value.values; bytes += groupBytes(value.values); }
        else if (name === 'premiere') { record.premiereGroup = value.values; bytes += groupBytes(value.values); }
      } else if (name === 'icon') { const value = icon(child); if (value) { (record.Icons ??= []).push(value); bytes += 48 + (value.Source?.length ?? 0) * 2; } index++; }
      else if (name === 'image') { const value = image(child); if (value) { (record.Images ??= []).push(value); bytes += 64 + (value.Path?.length ?? 0) * 2; } index += 2; }
      else if (name === 'url' || name === 'language' || name === 'orig-language') { scalar(child); index += 2; }
      else if (name === 'episode-num') { episodeNumber(child, record); index++; }
      else if (name === 'new' || name === 'live') { record[name === 'new' ? 'IsNew' : 'IsLive'] = true; index++; }
      else if (name === 'previously-shown') {
        const previous = child.attributes.start ? parseXmlTvDate(child.attributes.start) : null;
        if (!child.attributes.start || previous === null || dateTicks(previous.utc) !== record.startTicks) record.IsPreviouslyShown = true;
        index++;
      } else if (name === 'date') { const value = scalar(child); if (!value) record.CopyrightDate = null; else record.CopyrightDate = parseXmlTvDate(value) ?? record.CopyrightDate; index++; }
      else if (name === 'rating' || name === 'star-rating') {
        const value = rating(child, name === 'star-rating'); if (value) { (record[name === 'rating' ? 'Ratings' : 'StarRatings'] ??= []).push(value); bytes += 48 + (value.Value?.length ?? 0) * 2; } index++;
      } else if (name === 'quality') { scalar(child); index++; }
      else if (name === 'credits') { credits(child); index++; }
      else index++;
    }
  } catch (error) { record.error = error; }
  return { record, bytes };
}

export function indexXmlTv(xml: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const nodes = document(xml), hasTvRoot = nodes[0].node.name === 'tv';
  const channelRecords: ChannelRecord[] = [], channels = new Map<string | null, IndexedProgramme[]>();
  let estimatedBytes = 256;
  for (let position = firstPosition(nodes, 'channel'); position >= 0; position = following(nodes, nodes[position].end, 'channel')) {
    signal?.throwIfAborted();
    const record = indexChannelRecord(nodes[position].node);
    if (record) {
      channelRecords.push(record);
      estimatedBytes += 128 + record.Id.length * 2 + (record.displayNameGroup ? groupBytes(record.displayNameGroup) : 0);
    }
  }
  for (let position = firstPosition(nodes, 'programme'); position >= 0; position = following(nodes, position + 1, 'programme')) {
    signal?.throwIfAborted();
    const entry = nodes[position], ChannelId = entry.node.attributes.channel;
    if (!ChannelId) continue;
    const { record, bytes } = indexProgrammeRecord(entry.node, ChannelId);
    estimatedBytes += bytes;
    const key = channelKey(ChannelId);
    let entries = channels.get(key);
    if (!entries) { entries = []; channels.set(key, entries); }
    entries.push({ position, after: entry.end, record });
  }
  return {
    hasTvRoot,
    estimatedBytes,
    channels: (language?: string | null, signal?: AbortSignal) => channelsFromRecords(channelRecords, language, signal),
    programs: (options: XmlTvProgramOptions) => programsFromIndex(channels.get(channelKey(options.channelId)) ?? [], options),
  };
}

export function readXmlTvPrograms(xml: unknown, options: XmlTvProgramOptions = {}) {
  return indexXmlTv(xml, options.signal).programs(options);
}

function programsFromIndex(entries: readonly IndexedProgramme[], { startDateUtc, endDateUtc, language = null, signal }: XmlTvProgramOptions) {
  const result = [], start = dateTicks(startDateUtc), end = dateTicks(endDateUtc);
  let next = 0;
  for (const { position, after, record } of entries) {
    signal?.throwIfAborted();
    if (position < next || record.endTicks < start || record.startTicks >= end) continue;
    if (record.error) throw record.error;
    const Categories: string[] = [];
    for (const values of record.categoryGroups) Categories.push(...selectGroupValue(values, language, true));
    const Episode = record.Episode || record.hasSubTitle
      ? {
        Title: record.subTitleGroup ? selectGroupValue(record.subTitleGroup, language, false) : null,
        Series: record.Episode?.Series ?? null,
        Episode: record.Episode?.Episode ?? null,
      } : null;
    result.push({
      ChannelId: record.ChannelId,
      StartDate: record.StartDate,
      EndDate: record.EndDate,
      Title: record.titleGroup ? selectGroupValue(record.titleGroup, language, false) : null,
      Description: record.descGroup ? selectGroupValue(record.descGroup, language, false) : null,
      ProgramId: record.ProgramId,
      Categories,
      Episode,
      Icons: record.Icons ? record.Icons.map(value => ({ ...value })) : null,
      Images: record.Images ? record.Images.map(value => ({ ...value })) : null,
      Ratings: record.Ratings ? record.Ratings.map(value => ({ ...value })) : null,
      StarRatings: record.StarRatings ? record.StarRatings.map(value => ({ ...value })) : null,
      CopyrightDate: record.CopyrightDate,
      IsPreviouslyShown: record.IsPreviouslyShown,
      IsNew: record.IsNew,
      IsLive: record.IsLive,
      Premiere: record.premiereGroup ? selectGroupValue(record.premiereGroup, language, false) : null,
    });
    next = after;
  }
  return result;
}

export type XmlTvProgram = ReturnType<typeof programsFromIndex>[number];
export type XmlTvIndex = ReturnType<typeof indexXmlTv>;
