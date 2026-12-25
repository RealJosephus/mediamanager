// TagLibSharp image-reader attribution and license: resources/photo-tags-notice.txt.
import { inflateSync } from 'node:zlib';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { calendarDateToUtc } from '@mediamanager/plugin-sdk/metadata/calendar-date';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { dateTicks } from '@mediamanager/plugin-sdk/library/records';
import { epochTicks, formatUtcTicks } from '@mediamanager/plugin-sdk/core/format';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';

const namespaces = { rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', dc: 'http://purl.org/dc/elements/1.1/',
  xmp: 'http://ns.adobe.com/xap/1.0/', tiff: 'http://ns.adobe.com/tiff/1.0/', exif: 'http://ns.adobe.com/exif/1.0/' };
function fail(message: string): never { throw Object.assign(new Error(message), { code: 'invalid-photo-tags' }); }
const maxPhotoTextBytes = 16 * 1024 * 1024;
const terminated = (value: string) => value.split('\0', 1)[0];
const uint = (value: string | null | undefined) => {
  if (value == null || !/^[+-]?\d+$/u.test(clrTrim(value))) return null;
  const number = Number(value); return Number.isSafeInteger(number) && number >= 0 && number <= 0xffffffff ? number : null;
};
const rationalText = (value: string | null | undefined) => {
  if (value == null || clrTrim(value) === '') return null;
  const parts = value.split('/'), parsed = parts.map(value => {
    const text = clrTrim(value).replaceAll(',', '');
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text)) {
      const parsedNumber = Number(text);
      return Number.isFinite(parsedNumber) ? parsedNumber : null;
    }
    return null;
  });
  if (parts.length === 1) return parsed[0];
  if (parts.length !== 2 || parsed[0] == null || parsed[1] == null || parsed[1] === 0) return null;
  const ratio = parsed[0] / parsed[1];
  return Number.isFinite(ratio) ? ratio : null;
};

function calendarValid(year: number, month: number, day: number, hour: number, minute: number, second: number) {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(hour, minute, second, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
const wallTicks = (year: number, month: number, day: number, hour: number, minute: number, second: number, fraction = 0n) => {
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(hour, minute, second, 0);
  return epochTicks + BigInt(date.valueOf()) * 10000n + fraction;
};
function parseCaptureDate(value: string | null | undefined, exif = false) {
  if (!value) return null;
  const text = exif ? value : clrTrim(value);
  const match = exif ? /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)$/u.exec(text)
    : /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?)?(Z|[+-]\d\d:\d\d)?$/iu.exec(text);
  if (match) {
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(value => Number(value ?? 0));
    if (!calendarValid(year, month, day, hour, minute, second)) return null;
    const fraction = BigInt((match[7] ?? '').slice(0, 7).padEnd(7, '0'));
    const localTicks = wallTicks(year, month, day, hour, minute, second, fraction);
    if (!exif && match[8]) {
      const zone = match[8];
      const offset = zone.toUpperCase() === 'Z' ? 0 : (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4))) * (zone[0] === '-' ? -1 : 1);
      if (Math.abs(offset) > 840 || Number(zone.slice(4)) > 59) return null;
      const instant = localTicks - BigInt(offset) * 600000000n;
      const date = new Date(Number((instant - epochTicks) / 10000n));
      const premiere = wallTicks(date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), fraction);
      return { DateCreated: formatUtcTicks(instant), PremiereDate: formatUtcTicks(premiere), ProductionYear: date.getFullYear() };
    }
    const instant = dateTicks(calendarDateToUtc(year, month, day)) + BigInt(hour * 3600 + minute * 60 + second) * 10000000n + fraction;
    return { DateCreated: formatUtcTicks(instant), PremiereDate: formatUtcTicks(localTicks), ProductionYear: year };
  }
  if (exif) return null;
  const milliseconds = Date.parse(text);
  if (!Number.isFinite(milliseconds)) return null;
  const date = new Date(milliseconds), instant = epochTicks + BigInt(milliseconds) * 10000n;
  return { DateCreated: formatUtcTicks(instant), PremiereDate: formatUtcTicks(wallTicks(date.getFullYear(), date.getMonth() + 1,
    date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), BigInt(date.getMilliseconds()) * 10000n)), ProductionYear: date.getFullYear() };
}
function captureDate(value: string | null | undefined, exif = false) {
  try { return parseCaptureDate(value, exif); }
  catch { return null; }
}

interface PhotoTagGroup {
  Title?: string | null;
  Comment?: string | null;
  Keywords?: string[];
  Make?: string | null;
  Model?: string | null;
  Software?: string | null;
  DateTime?: ReturnType<typeof captureDate>;
  Orientation?: number | null;
  Rating?: number | null;
  ExposureTime?: number | null;
  FocalLength?: number | null;
  ISOSpeedRatings?: number | null;
  Latitude?: number | null;
  Longitude?: number | null;
  Altitude?: number | null;
}

interface ParsedPhotoFile {
  Width: number;
  Height: number;
  exif?: ReturnType<typeof tiffTags>;
  xmp?: PhotoTagGroup | null;
  iim?: PhotoTagGroup | null;
  other?: PhotoTagGroup[];
}

type XmpScope = Readonly<Record<string, string>>;
type XmpCollectionType = 'Alt' | 'Bag' | 'Seq';
type XmpProperty = { type: 'Simple'; value: string } | { type: 'Struct' }
  | { type: XmpCollectionType; values: { value: string; language?: string }[] };
interface XmpElement {
  ns: string;
  local: string;
  attributes: Readonly<Record<string, string>>;
  scope: XmpScope;
  nodes: readonly unknown[];
  children(): XmpElement[];
  text(): string;
}
function xmpAttributes(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) fail('Invalid embedded XMP attributes.');
  const entries = Object.entries(value).map(([name, entry]: [string, unknown]): [string, string] => {
    if (typeof entry !== 'string') fail('Invalid embedded XMP attribute.');
    return [name, entry];
  });
  return Object.fromEntries(entries);
}

function xmpTags(text: string): PhotoTagGroup {
  if (XMLValidator.validate(text) !== true) fail('Invalid embedded XMP document.');
  const parsed: unknown = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '',
    trimValues: false, parseTagValue: false, parseAttributeValue: false, ignoreDeclaration: true }).parse(text);
  if (!Array.isArray(parsed)) fail('Invalid embedded XMP document.');
  const properties = new Map<string, XmpProperty>();
  const expanded = (name: string, scope: XmpScope): [string, string] => {
    const colon = name.indexOf(':');
    return colon < 0 ? [scope[''] ?? '', name] : [scope[name.slice(0, colon)] ?? '', name.slice(colon + 1)];
  };
  const elements = (nodes: readonly unknown[], inherited: XmpScope): XmpElement[] => nodes.flatMap(node => {
    if (node == null || typeof node !== 'object' || Array.isArray(node)) fail('Invalid embedded XMP element.');
    const value: Readonly<Record<string, unknown>> = Object(node);
    return Object.entries(value).filter(([name]) => ![':@', '#text', '#comment'].includes(name) && !name.startsWith('?')).map(([name, children]) => {
      if (!Array.isArray(children)) fail('Invalid embedded XMP element.');
      const members: readonly unknown[] = children;
      const attributes = xmpAttributes(value[':@']), scope = { ...inherited };
      for (const [key, value] of Object.entries(attributes)) if (key === 'xmlns') scope[''] = value; else if (key.startsWith('xmlns:')) scope[key.slice(6)] = value;
      const [ns, local] = expanded(name, scope);
      return { ns, local, attributes, scope, nodes: members, children: () => elements(members, scope),
        text: () => { const value = members.map(value => failureProperty(value, '#text') ?? '').join('');
          return /^[ \t\r\n]*$/u.test(value) ? '' : value; } };
    });
  });
  const property = (node: XmpElement): XmpProperty => {
    const children = node.children(), collection = children.find((child): child is XmpElement & { local: XmpCollectionType } =>
      child.ns === namespaces.rdf && (child.local === 'Alt' || child.local === 'Bag' || child.local === 'Seq'));
    if (collection) return { type: collection.local, values: collection.children().filter(child => child.ns === namespaces.rdf && child.local === 'li')
      .map(child => ({ value: child.text(), language: child.attributes['xml:lang'] })) };
    const qualified = children.find(child => child.ns === namespaces.rdf && child.local === 'value');
    if (qualified) return property(qualified);
    return children.length ? { type: 'Struct' } : { type: 'Simple', value: node.attributes['rdf:resource'] ?? node.text() };
  };
  function walk(nodes: readonly unknown[], scope: XmpScope = { xml: 'http://www.w3.org/XML/1998/namespace' }) {
    for (const node of elements(nodes, scope)) {
      if (node.ns === namespaces.rdf && node.local === 'Description') {
        for (const [name, value] of Object.entries(node.attributes)) {
          const [ns, local] = expanded(name, node.scope);
          if (ns && ![namespaces.rdf, 'http://www.w3.org/XML/1998/namespace'].includes(ns) && !name.startsWith('xmlns')) properties.set(ns + '|' + local, { type: 'Simple', value });
        }
        for (const child of node.children()) properties.set(child.ns + '|' + child.local, property(child));
      } else walk(node.nodes, node.scope);
    }
  }
  walk(parsed);
  const get = (ns: keyof typeof namespaces, name: string) => properties.get(namespaces[ns] + '|' + name);
  const simple = (ns: keyof typeof namespaces, name: string) => { const node = get(ns, name); return node?.type === 'Simple' ? node.value : null; };
  const alt = (ns: keyof typeof namespaces, name: string) => { const node = get(ns, name); return node?.type === 'Simple' ? node.value
    : node?.type === 'Alt' ? (node.values.find(value => value.language === 'x-default') ?? node.values[0])?.value ?? null : null; };
  const collection = (ns: keyof typeof namespaces, name: string) => {
    const node = get(ns, name);
    return node ? 'values' in node ? node.values.map(value => value.value) : [] : null;
  };
  return { Title: alt('dc', 'title'), Comment: alt('dc', 'description') ?? alt('exif', 'UserComment'), Keywords: collection('dc', 'subject') ?? [],
    Make: simple('tiff', 'Make'), Model: simple('tiff', 'Model'), Software: simple('xmp', 'CreatorTool'), Rating: uint(simple('xmp', 'Rating')),
    DateTime: captureDate(simple('xmp', 'CreateDate')), Orientation: uint(simple('tiff', 'Orientation')),
    ExposureTime: rationalText(simple('exif', 'ExposureTime')), FocalLength: rationalText(simple('exif', 'FocalLength')),
    ISOSpeedRatings: uint(collection('exif', 'ISOSpeedRatings')?.[0]) ?? uint(simple('exif', 'ISOSpeedRating')) };
}

interface TiffEntry { type: number; count: number; start: number; data: Buffer }
type TiffDirectory = ReadonlyMap<number, TiffEntry>;
function tiffTags(bytes: Buffer, cr2 = false) {
  if (bytes.length < 8 || !['II', 'MM'].includes(bytes.toString('ascii', 0, 2))) fail('Invalid TIFF byte order.');
  const little = bytes[0] === 73;
  const check = (offset: number, length: number) => { if (!Number.isSafeInteger(offset) || offset < 0 || length < 0 || offset + length > bytes.length) fail('Truncated TIFF entry.'); };
  const u16 = (offset: number) => { check(offset, 2); return little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset); };
  const u32 = (offset: number) => { check(offset, 4); return little ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset); };
  const i32 = (offset: number) => { check(offset, 4); return little ? bytes.readInt32LE(offset) : bytes.readInt32BE(offset); };
  if (u16(2) !== 42) fail('Invalid TIFF header.');
  if (cr2 && (bytes.length < 16 || !bytes.subarray(8, 12).equals(Buffer.from([67, 82, 2, 0])))) fail('Invalid CR2 header.');
  const sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8], visited = new Set<number>();
  function directory(offset: number, wanted: ReadonlySet<number>): TiffDirectory {
    const entries = new Map<number, TiffEntry>(); if (!offset) return entries;
    if (visited.has(offset)) fail('Cyclic TIFF directories.'); visited.add(offset);
    const count = u16(offset); check(offset + 2, count * 12 + 4);
    for (let index = 0; index < count; index++) {
      const base = offset + 2 + 12 * index, tag = u16(base), type = u16(base + 2), count = u32(base + 4), length = (sizes[type] ?? 0) * count;
      if (!sizes[type] || count > 0x10000000) continue;
      const start = length <= 4 ? base + 8 : u32(base + 8);
      // TagLib records an out-of-file data pointer as an undefined entry;
      // other fields in the same directory remain readable.
      if (start > bytes.length) continue;
      check(start, length);
      if (wanted.has(tag)) entries.set(tag, { type, count, start, data: bytes.subarray(start, start + length) });
    }
    return entries;
  }
  const first = directory(u32(4), new Set([0x100, 0x101, 0x10e, 0x10f, 0x110, 0x112, 0x131, 700, 0x8769, 0x8825]));
  const number = (entries: TiffDirectory, tag: number) => {
    const entry = entries.get(tag);
    if (entry?.count !== 1) return null;
    return entry.type === 3 ? u16(entry.start) : entry.type === 4 ? u32(entry.start) : null;
  };
  const exif = directory(number(first, 0x8769) ?? 0, new Set([0xa002, 0xa003, 0x829a, 0x8827, 0x9003, 0x9201, 0x9202, 0x920a, 0x9286]));
  const gps = directory(number(first, 0x8825) ?? 0, new Set([1, 2, 3, 4, 5, 6]));
  let textBudget = maxPhotoTextBytes;
  const readText = (data: Buffer, encoding: BufferEncoding = 'utf8') => {
    textBudget -= data.length;
    if (textBudget < 0) fail('TIFF text exceeds the metadata size limit.');
    return data.toString(encoding);
  };
  const string = (entries: TiffDirectory, tag: number) => {
    const entry = entries.get(tag);
    return entry?.type === 2 ? terminated(readText(entry.data)) : null;
  };
  const fraction = (entry: TiffEntry, index = 0) => {
    const read = entry.type === 10 ? i32 : u32, start = entry.start + index * 8;
    const denominator = read(start + 4);
    return denominator === 0 ? 0 : read(start) / denominator;
  };
  const rational = (entries: TiffDirectory, tag: number, unsigned = false) => {
    const entry = entries.get(tag);
    return entry?.count === 1 && (entry.type === 5 || !unsigned && entry.type === 10) ? fraction(entry) : null;
  };
  const coordinate = (tag: number, reference: number, maximum: number, negative: string) => {
    const entry = gps.get(tag), direction = string(gps, reference);
    if (entry?.type !== 5 || entry.count !== 3 || direction == null) return null;
    const value = (fraction(entry) + fraction(entry, 1) / 60 + fraction(entry, 2) / 3600) * (direction === negative ? -1 : 1);
    return Math.max(-maximum, Math.min(value, maximum));
  };
  let comment = string(first, 0x10e);
  const user = exif.get(0x9286);
  if (user && user.count > 4 && user.type !== 2 && ![3, 4, 5, 10].includes(user.type)) {
    const data = user.data, prefix = data.subarray(0, 8).toString('latin1');
    if (prefix === 'ASCII\0\0\0') comment = terminated(readText(data.subarray(8), 'latin1'));
    else if (prefix === 'UNICODE\0' || prefix === 'Unicode\0') comment = terminated(readText(data.subarray(8)));
    else if (data[0] === 0 && data.length >= 8) comment = terminated(readText(data.subarray(8), 'latin1'));
    else comment = terminated(readText(data));
  }
  const altitude = rational(gps, 6), altitudeRef = gps.get(5), xmp = first.get(700);
  return { Width: number(cr2 ? exif : first, cr2 ? 0xa002 : 0x100) ?? 0, Height: number(cr2 ? exif : first, cr2 ? 0xa003 : 0x101) ?? 0,
    xmp: xmp ? readText(xmp.data) : undefined, Aperture: rational(exif, 0x9202, true), ShutterSpeed: rational(exif, 0x9201, true),
    tags: { Make: string(first, 0x10f), Model: string(first, 0x110), Software: string(first, 0x131), Comment: comment,
      Orientation: number(first, 0x112), DateTime: captureDate(string(exif, 0x9003), true), ExposureTime: rational(exif, 0x829a),
      FocalLength: rational(exif, 0x920a), ISOSpeedRatings: number(exif, 0x8827), Latitude: coordinate(2, 1, 90, 'S'),
      Longitude: coordinate(4, 3, 180, 'W'), Altitude: altitude == null ? null : altitude * (altitudeRef?.type === 1 && altitudeRef.count === 1 && altitudeRef.data[0] === 1 ? -1 : 1) } };
}

function iimTags(bytes: Buffer) {
  if (!bytes.subarray(0, 20).equals(Buffer.from('Photoshop 3.0\0' + '8BIM\x04\x04', 'latin1'))) return null;
  const length = bytes[20] ?? 0, start = 20 + (length > 0 ? 1 + length + 4 : 6);
  const result: PhotoTagGroup & { Keywords: string[] } = { Keywords: [] }; let found = false;
  for (let offset = start; offset + 5 <= bytes.length;) {
    const next = bytes.indexOf(Buffer.from([28, 2]), offset); if (next < 0 || next + 5 > bytes.length) break;
    const tag = bytes[next + 2], size = bytes.readUInt16BE(next + 3), value = bytes.subarray(next + 5, next + 5 + size).toString('latin1');
    if (tag === 5) result.Title = value; else if (tag === 120) result.Comment = value; else if (tag === 25) result.Keywords.push(value);
    found = true; offset = next + 5 + size;
  }
  return found ? result : null;
}
function jpegTags(bytes: Buffer): ParsedPhotoFile {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) fail('Invalid JPEG header.');
  let Width = 0, Height = 0;
  let exif: ParsedPhotoFile['exif'], xmp: ParsedPhotoFile['xmp'], iim: ParsedPhotoFile['iim'], comment: string | undefined;
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 255) fail('Invalid JPEG marker.');
    while (bytes[offset] === 255) offset++;
    const code = bytes[offset++]; if ([0xda, 0xd9].includes(code)) break;
    if (code === 0x01 || code >= 0xd0 && code <= 0xd7) continue;
    if (offset + 2 > bytes.length) fail('Truncated JPEG segment.');
    const length = bytes.readUInt16BE(offset); if (length < 2 || offset + length > bytes.length) fail('Truncated JPEG segment.');
    const data = bytes.subarray(offset + 2, offset + length); offset += length;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(code) && data.length >= 5) { Height = data.readUInt16BE(1); Width = data.readUInt16BE(3); }
    else if (code === 0xe1 && data.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) exif = tiffTags(data.subarray(6));
    else if (code === 0xe1 && data.subarray(0, 29).equals(Buffer.from('http://ns.adobe.com/xap/1.0/\0'))) xmp = xmpTags(data.subarray(29).toString('utf8'));
    else if (code === 0xed) { const tag = iimTags(data); if (tag) iim = tag; }
    else if (code === 0xfe && comment == null) comment = data.toString('utf8');
  }
  return { Width, Height, exif, xmp, iim, other: comment == null ? [] : [{ Comment: comment }] };
}
function crc(bytes: Uint8Array) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let index = 0; index < 8; index++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1; } return (value ^ 0xffffffff) >>> 0; }
function pngTags(bytes: Buffer): ParsedPhotoFile {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) fail('Invalid PNG header.');
  let Width = 0, Height = 0, ended = false, textBudget = maxPhotoTextBytes;
  let xmp: ParsedPhotoFile['xmp'];
  const texts = new Map<string, string>();
  const inflate = (value: Buffer) => {
    if (textBudget <= 0) fail('PNG text exceeds the metadata size limit.');
    try { return inflateSync(value, { maxOutputLength: textBudget }); }
    catch { fail('Invalid compressed PNG metadata.'); }
  };
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > bytes.length) fail('Truncated PNG chunk.');
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (['IHDR', 'iTXt', 'tEXt', 'zTXt', 'IEND'].includes(type)
      && crc(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) fail('Invalid PNG checksum.');
    offset += 12 + length;
    if (type === 'IHDR') { if (data.length !== 13) fail('Invalid PNG dimensions.'); Width = data.readUInt32BE(0); Height = data.readUInt32BE(4); }
    else if (type === 'IEND') { ended = true; break; }
    else if (['tEXt', 'zTXt', 'iTXt'].includes(type)) {
      const separator = data.indexOf(0); if (separator < 1 || separator > 79) fail('Invalid PNG keyword.');
      const keyword = data.toString('utf8', 0, separator); let value = data.subarray(separator + 1);
      if (type === 'zTXt') {
        if (!value.length) fail('Missing PNG compression method.'); if (value[0] !== 0) continue;
        value = inflate(value.subarray(1));
      } else if (type === 'iTXt') {
        if (value.length < 2) fail('Missing PNG compression bytes.');
        const [compressed, method] = value;
        if (compressed > 1 || method !== 0) continue;
        const languageEnd = value.indexOf(0, 2);
        const translatedEnd = languageEnd < 0 ? -1 : value.indexOf(0, languageEnd + 1);
        if (translatedEnd < 0) fail('Incomplete PNG international text header.');
        value = value.subarray(translatedEnd + 1);
        if (compressed) value = inflate(value);
      }
      textBudget -= value.length;
      if (textBudget < 0) fail('PNG text exceeds the metadata size limit.');
      if (type === 'iTXt' && keyword === 'XML:com.adobe.xmp') {
        xmp = xmpTags(value.toString('utf8'));
        continue;
      }
      if (type === 'zTXt') {
        if (keyword === 'xmp') fail('An unprofiled PNG xmp text chunk cannot be read by the native tag reader.');
        if (keyword.startsWith('Raw profile type')) {
          const parts = value.toString('utf8').split('\n');
          if (parts.length < 4) fail('Invalid PNG raw profile.');
          if (parts[1].toLowerCase() === 'xmp') { xmp = xmpTags(parts.slice(3).map(line => Buffer.from(line, 'hex').toString('utf8').replace(/^\0+|\0+$/gu, '')).join('')); continue; }
        }
      }
      if (!texts.has(keyword)) texts.set(keyword, value.toString('utf8'));
    }
  }
  if (!ended) fail('PNG has no end marker.');
  return { Width, Height, xmp, other: [{ Title: texts.get('Title'), Comment: texts.get('Description') || texts.get('Comment'),
    Software: texts.get('Software'), DateTime: captureDate(texts.get('Creation Time')) }] };
}

/** Decode the image-tag semantics of the pinned TagLibSharp 2.3 reader.
 * Static original-file bytes enter through the caller's storage asset scope. */
export function readPhotoTags(bytes: Buffer, extension: string) {
  let parsed: ParsedPhotoFile;
  if (['.jpg', '.jpeg'].includes(extension)) parsed = jpegTags(bytes);
  else if (extension === '.png') parsed = pngTags(bytes);
  else if (['.tiff', '.cr2'].includes(extension)) {
    const exif = tiffTags(bytes, extension === '.cr2'); parsed = { Width: exif.Width, Height: exif.Height, exif,
      xmp: exif.xmp ? xmpTags(exif.xmp) : null };
  } else throw Object.assign(new Error('The native tag reader does not support this photo format.'), { code: 'unsupported-photo-tags' });
  let xmp = parsed.xmp ?? parsed.iim;
  if (parsed.xmp && parsed.iim) {
    xmp = { ...parsed.xmp }; for (const field of ['Title', 'Comment'] as const) if (!xmp[field]) xmp[field] = parsed.iim[field];
  }
  const orderedGroups: (PhotoTagGroup | null | undefined)[] = [xmp, parsed.exif?.tags, ...parsed.other ?? []];
  const groups = orderedGroups.filter(group => group != null);
  const first = <Key extends keyof PhotoTagGroup>(name: Key, predicate: (value: NonNullable<PhotoTagGroup[Key]>) => boolean) =>
    groups.map(group => group[name]).find((value): value is NonNullable<PhotoTagGroup[Key]> => value != null && predicate(value));
  const value = <Key extends keyof PhotoTagGroup>(name: Key) => first(name, () => true) ?? null;
  const text = (name: 'Make' | 'Model' | 'Software' | 'Title' | 'Comment') => first(name, value => value !== '') ?? null;
  const Genres: string[] = [];
  return { Width: parsed.Width, Height: parsed.Height, Aperture: parsed.exif?.Aperture, ShutterSpeed: parsed.exif?.ShutterSpeed,
    Make: text('Make'), Model: text('Model'), Software: text('Software'), Title: text('Title'), Comment: text('Comment') ?? '',
    Keywords: first('Keywords', value => value.length > 0) ?? [], Genres, Rating: value('Rating'), DateTime: value('DateTime'),
    Orientation: first('Orientation', value => value >= 1 && value <= 8) ?? 0,
    ExposureTime: value('ExposureTime'), FocalLength: value('FocalLength'), ISOSpeedRatings: value('ISOSpeedRatings'),
    Latitude: value('Latitude'), Longitude: value('Longitude'), Altitude: value('Altitude') };
}
