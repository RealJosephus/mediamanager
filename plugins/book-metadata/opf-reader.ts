import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { newNativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import { ordinalIgnoreCaseKey } from '@mediamanager/plugin-sdk/storage/ordinal-comparer';
import { parseInvariantDate } from '@mediamanager/plugin-sdk/core/invariant-date-parse';
import { mimeToExtension } from '@mediamanager/plugin-sdk/http/mime-types';
import { addPerson } from '@mediamanager/plugin-sdk/metadata/people';
import { clrTrim, clrWhitespace } from '@mediamanager/plugin-sdk/metadata/whitespace';
import { roundEven } from '@mediamanager/plugin-sdk/core/format';
import { failureProperty } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { EntityDecoderOptions } from 'fast-xml-parser';
import type { NativeItemEntity } from '@mediamanager/plugin-sdk/library/native-item-entity';
import type { MetadataLogger, MetadataPerson } from '@mediamanager/plugin-sdk/metadata/contract';

type BookXmlEntry = Record<string, unknown>;
type XmlNamespaceMap = Readonly<Record<string, string>>;
type XmlEntity = { value: string; external: boolean };
type EntityBudget = (count: number) => void;
interface DocumentType {
  xml: string;
  declarations?: string;
  defaults: Map<string, Map<string, string>>;
  entities: Map<string, XmlEntity>;
}
interface OpfXmlNode {
  localName: string;
  namespace: string;
  attributes: Record<string, string>;
  namespaces: XmlNamespaceMap;
  content: (OpfXmlNode | string)[];
}
export interface BookMetadataResult {
  HasMetadata: boolean;
  Item: NativeItemEntity;
  People: MetadataPerson[] | null;
  ResultLanguage: string | null;
}

function isBookXmlEntry(value: unknown): value is BookXmlEntry {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}
export function bookXmlEntries(value: unknown): readonly BookXmlEntry[] {
  if (!Array.isArray(value) || !value.every(isBookXmlEntry)) throw xmlError('Invalid XML document structure.');
  return value;
}
export function bookXmlAttributes(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (!isBookXmlEntry(value) || !isStringDictionary(value)) throw xmlError('Invalid XML attributes.');
  return value;
}
const isStringDictionary = (value: BookXmlEntry): value is Record<string, string> =>
  Object.values(value).every(text => typeof text === 'string');

const dc = 'http://purl.org/dc/elements/1.1/';
const opf = 'http://www.idpf.org/2007/opf';
const containerNamespace = 'urn:oasis:names:tc:opendocument:xmlns:container';
const initialsWhitespace = new RegExp(`[${clrWhitespace}]`, 'u');
const xmlError = (message?: string) => Object.assign(new SyntaxError(message), { code: 'invalid-book-xml' });
const validCharacter = (value: number) => value === 9 || value === 10 || value === 13 || value >= 32 && value <= 0xd7ff || value >= 0xe000 && value <= 0xfffd || value >= 0x10000 && value <= 0x10ffff;

export function decodeBookXml(input: Uint8Array) {
  const bytes = Buffer.from(input), signature = bytes.subarray(0, 4).toString('hex');
  let encoding = 'utf-8', offset = 0;
  if (signature.startsWith('fffe0000')) { encoding = 'utf-32le'; offset = 4; }
  else if (signature.startsWith('0000feff')) { encoding = 'utf-32be'; offset = 4; }
  else if (signature.startsWith('efbbbf')) offset = 3;
  else if (signature.startsWith('fffe')) { encoding = 'utf-16le'; offset = 2; }
  else if (signature.startsWith('feff')) { encoding = 'utf-16be'; offset = 2; }
  else if (signature.startsWith('3c000000')) encoding = 'utf-32le';
  else if (signature.startsWith('0000003c')) encoding = 'utf-32be';
  else if (signature.startsWith('3c00')) encoding = 'utf-16le';
  else if (signature.startsWith('003c')) encoding = 'utf-16be';
  const decode = (value: Buffer, name: string) => {
    if (name.startsWith('utf-32')) {
      if (value.length % 4) throw xmlError('Incomplete XML character.');
      let text = '';
      for (let index = 0; index < value.length; index += 4) {
        const point = name === 'utf-32be' ? value.readUInt32BE(index) : value.readUInt32LE(index);
        if (point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) throw xmlError('Invalid XML character.');
        text += String.fromCodePoint(point);
      }
      return text;
    }
    if (['iso-8859-1', 'latin1', 'latin-1'].includes(name)) return value.toString('latin1');
    return new TextDecoder(name, { fatal: true, ignoreBOM: true }).decode(value);
  };
  try {
    const unit = encoding.startsWith('utf-32') ? 4 : encoding.startsWith('utf-16') ? 2 : 1;
    const probeBytes = bytes.subarray(offset, offset + Math.floor((bytes.length - offset) / unit) * unit);
    const probe = unit === 1 ? probeBytes.toString('latin1') : encoding.startsWith('utf-32') ? decode(probeBytes, encoding)
      : new TextDecoder(encoding, { ignoreBOM: true }).decode(probeBytes);
    const declarationEnd = probe.startsWith('<?xml') ? probe.indexOf('?>') : -1;
    const declaration = declarationEnd < 0 ? null
      : /^<\?xml[ \t\r\n]+[^?]*?\bencoding[ \t\r\n]*=[ \t\r\n]*(['"])([^'"]+)\1/u.exec(probe.slice(0, declarationEnd));
    if (declaration) {
      const name = declaration[2].toLowerCase();
      if (name === 'utf-16' || name === 'utf-32') {
        if (!encoding.startsWith(name)) throw xmlError('XML encoding requires a Unicode signature.');
        // The designated Native book reader applies the declaration's UTF-32LE interpretation.
        if (name === 'utf-32') encoding = 'utf-32le';
      } else encoding = name;
    }
    return decode(bytes.subarray(offset), encoding);
  } catch (error) {
    if (failureProperty(error, 'code') === 'invalid-book-xml') throw error;
    const message = failureProperty(error, 'message');
    throw xmlError(message === undefined ? undefined : String(message));
  }
}

function readDocumentType(xml: string, consumeEntityCharacters: EntityBudget): DocumentType {
  let index = 0;
  while (index < xml.length) {
    if (/\s/u.test(xml[index])) { index++; continue; }
    const end = xml.startsWith('<!--', index) ? xml.indexOf('-->', index + 4) + 3
      : xml.startsWith('<?', index) ? xml.indexOf('?>', index + 2) + 2 : null;
    if (end != null) { if (end <= index) throw xmlError('Unclosed XML declaration.'); index = end; continue; }
    break;
  }
  if (!xml.startsWith('<!DOCTYPE', index)) return { xml, declarations: '', defaults: new Map(), entities: new Map() };
  const start = index;
  let quote: string | null = null, depth = 0, subset = -1, declarations = '';
  for (; index < xml.length; index++) {
    const value = xml[index];
    if (quote) { if (value === quote) quote = null; continue; }
    if (xml.startsWith('<!--', index)) { const end = xml.indexOf('-->', index + 4); if (end < 0) throw xmlError('Unclosed XML comment.'); index = end + 2; continue; }
    if (value === '"' || value === "'") quote = value;
    else if (value === '[') { if (depth++ === 0) subset = index + 1; }
    else if (value === ']') { if (--depth === 0) declarations = xml.slice(subset, index); }
    else if (value === '>' && depth === 0) break;
  }
  if (index === xml.length) throw xmlError('Unclosed XML document type.');
  const entities = new Map<string, XmlEntity>(), parameters = new Map<string, string>(), defaults = new Map<string, Map<string, string>>();
  const paramEntityRe = /%([A-Za-z_:][\w.:-]*);/uy;
  const entityDeclRe = /<!ENTITY\s+(%\s+)?([A-Za-z_:][\w.:-]*)\s+(?:(['"])([\s\S]*?)\3|(?:SYSTEM\s+(['"])[\s\S]*?\5|PUBLIC\s+(['"])[\s\S]*?\6\s+(['"])[\s\S]*?\7)(?:\s+NDATA\s+[\w.:-]+)?)\s*>/uy;
  const otherDeclRe = /<!(?:ELEMENT|ATTLIST|NOTATION)\s+/uy;
  const parseSubset = (input: string) => {
    const frames: { input: string; cursor: number; name?: string }[] = [{ input, cursor: 0 }];
    const active = new Set<string>();
    while (frames.length) {
      const frame = frames[frames.length - 1], input = frame.input;
      let cursor = frame.cursor;
      if (cursor >= input.length) { frames.pop(); if (frame.name !== undefined) active.delete(frame.name); continue; }
      if (/\s/u.test(input[cursor])) { frame.cursor++; continue; }
      if (input.startsWith('<!--', cursor)) { const end = input.indexOf('-->', cursor + 4); if (end < 0) throw xmlError('Unclosed XML comment.'); frame.cursor = end + 3; continue; }
      paramEntityRe.lastIndex = cursor;
      const parameter = paramEntityRe.exec(input);
      if (parameter) {
        const name = parameter[1];
        const replacement = parameters.get(name);
        if (replacement === undefined || active.has(name)) throw xmlError('Undeclared or recursive XML parameter entity.');
        frame.cursor += parameter[0].length;
        consumeEntityCharacters(replacement.length);
        active.add(name); frames.push({ input: replacement, cursor: 0, name }); continue;
      }
      entityDeclRe.lastIndex = cursor;
      const entity = entityDeclRe.exec(input);
      if (entity) {
        if (entity[1]) {
          if (!parameters.has(entity[2])) parameters.set(entity[2], entity[4] ?? '');
        } else if (!entities.has(entity[2])) {
          entities.set(entity[2], { value: entity[4] ?? '', external: entity[4] == null });
        }
        frame.cursor = cursor + entity[0].length; continue;
      }
      otherDeclRe.lastIndex = cursor;
      const declaration = otherDeclRe.exec(input);
      if (!declaration) throw xmlError('Invalid XML document type.');
      let end = cursor + declaration[0].length, quoted: string | null = null;
      for (; end < input.length; end++) {
        const value = input[end]; if (quoted) { if (value === quoted) quoted = null; }
        else if (value === '"' || value === "'") quoted = value;
        else if (value === '>') break;
      }
      if (end === input.length) throw xmlError('Unclosed XML declaration.');
      if (input.startsWith('<!ATTLIST', cursor)) {
        let body = input.slice(cursor + declaration[0].length, end);
        const element = /^([^\s]+)\s*/u.exec(body); if (!element) throw xmlError('Invalid XML attribute declaration.');
        body = body.slice(element[0].length);
        const attributes = defaults.get(element[1]) ?? new Map<string, string>(); defaults.set(element[1], attributes);
        while (body.length) {
          const attribute = /^\s*([^\s]+)\s+(?:CDATA|IDREFS?|ID|ENTITIES|ENTITY|NMTOKENS?|(?:NOTATION\s+)?\([^)]*\))\s+(?:(?:#FIXED\s+)?(['"])([\s\S]*?)\2|#(?:IMPLIED|REQUIRED))\s*/u.exec(body);
          if (!attribute) throw xmlError('Invalid XML default attribute.');
          if (attribute[2] && !attributes.has(attribute[1])) attributes.set(attribute[1], attribute[3]);
          body = body.slice(attribute[0].length);
        }
      }
      cursor = end + 1;
      frame.cursor = cursor;
    }
  };
  parseSubset(declarations);
  return { xml: xml.slice(0, start) + xml.slice(index + 1), defaults, entities };
}

function expandDocumentEntities(xml: string, entities: ReadonlyMap<string, XmlEntity>, consumeEntityCharacters: EntityBudget, attributeOnly = false) {
  const entityRefRe = /&([A-Za-z_:][\w.:-]*);/uy;
  const output: string[] = [], active = new Set<string>();
  const frames: { input: string; index: number; attributeOnly: boolean; markup: boolean; quote: string | null; name?: string }[] =
    [{ input: xml, index: 0, attributeOnly, markup: false, quote: null }];
  while (frames.length) {
    const frame = frames[frames.length - 1], input = frame.input;
    if (frame.index >= input.length) { frames.pop(); if (frame.name !== undefined) active.delete(frame.name); continue; }
    const index = frame.index;
    if (!frame.attributeOnly && !frame.markup && !frame.quote) {
      const node = input.startsWith('<![CDATA[', index) ? { term: ']]>', offset: 9 }
        : input.startsWith('<!--', index) ? { term: '-->', offset: 4 }
        : input.startsWith('<?', index) ? { term: '?>', offset: 2 } : null;
      if (node) {
        const end = input.indexOf(node.term, index + node.offset); if (end < 0) throw xmlError('Unclosed XML node.');
        output.push(input.slice(index, end + node.term.length)); frame.index = end + node.term.length; continue;
      }
    }
    const value = input[index];
    if (value === '&') {
      entityRefRe.lastIndex = index;
      const reference = entityRefRe.exec(input);
      if (reference) {
        const name = reference[1]; frame.index += reference[0].length;
        if (['amp', 'lt', 'gt', 'quot', 'apos'].includes(name)) { output.push(reference[0]); continue; }
        const entity = entities.get(name), attribute = frame.attributeOnly || Boolean(frame.quote);
        if (!entity || active.has(name)) throw xmlError('Undeclared or recursive XML entity.');
        if (attribute && (entity.external || entity.value.includes('<'))) throw xmlError('Invalid entity in XML attribute.');
        consumeEntityCharacters(entity.value.length); active.add(name);
        frames.push({ input: entity.value, index: 0, attributeOnly: attribute, name, markup: false, quote: null }); continue;
      }
    }
    if (!/[&<>"']/u.test(value)) {
      const special = /[&<>"']/gu; special.lastIndex = index;
      const end = special.exec(input)?.index ?? input.length;
      output.push(input.slice(index, end)); frame.index = end; continue;
    }
    output.push(frame.name && frame.attributeOnly && value === '"' ? '&quot;'
      : frame.name && frame.attributeOnly && value === "'" ? '&apos;' : value);
    if (!frame.attributeOnly) {
      if (frame.quote) { if (value === frame.quote) frame.quote = null; }
      else if (frame.markup) { if (value === '"' || value === "'") frame.quote = value; else if (value === '>') frame.markup = false; }
      else if (value === '<') frame.markup = true;
    }
    frame.index++;
  }
  return output.join('');
}

/** Raw XML documents select their encoding before parsing; a TextReader would
 * discard the declaration's encoding and has a different input contract. */
export function parseOpfDocument(input: Uint8Array): OpfXmlNode {
  let xml = decodeBookXml(input);
  if (!xml.isWellFormed()) throw xmlError('Invalid XML character.');
  for (const value of xml) if (!validCharacter(value.codePointAt(0) ?? 0)) throw xmlError('Invalid XML character.');
  let entityCharacters = 0;
  const consumeEntityCharacters = (count: number) => {
    entityCharacters += count;
    if (entityCharacters > 10000000) throw xmlError('The XML document exceeds MaxCharactersFromEntities.');
  };
  const documentType = readDocumentType(xml, consumeEntityCharacters);
  for (const attributes of documentType.defaults.values()) for (const [key, value] of attributes) {
    attributes.set(key, expandDocumentEntities(value, documentType.entities, consumeEntityCharacters, true));
  }
  xml = expandDocumentEntities(documentType.xml, documentType.entities, consumeEntityCharacters);
  const validation = XMLValidator.validate(xml);
  if (validation !== true) throw xmlError(validation.err.msg);
  const containsCarriageReturns = xml.includes('\r');
  let carriageReturn = '';
  if (containsCarriageReturns) {
    let marker = 0xe000;
    const used = new Set(xml);
    while (marker <= 0x10ffff && (used.has(String.fromCodePoint(marker)) || (marker >= 0xd800 && marker <= 0xdfff))) marker++;
    if (marker > 0x10ffff) throw xmlError('Unable to allocate carriage-return preservation marker.');
    carriageReturn = String.fromCodePoint(marker);
  }
  const protectedChunks: string[] = [];
  let markup = false, quote: string | null = null, subset = 0;
  for (let index = 0; containsCarriageReturns && index < xml.length; index++) {
    if (!markup && (xml.startsWith('<![CDATA[', index) || xml.startsWith('<!--', index))) {
      const cdata = xml.startsWith('<![CDATA[', index), end = xml.indexOf(cdata ? ']]>' : '-->', index + (cdata ? 9 : 4)) + 3;
      const value = xml.slice(index, end);
      protectedChunks.push(cdata ? value.replaceAll('\r', carriageReturn) : value); index = end - 1; continue;
    }
    const value = xml[index];
    if (quote) { protectedChunks.push(value === '\r' ? carriageReturn : value); if (value === quote) quote = null; }
    else if (markup) {
      protectedChunks.push(value);
      if (value === '"' || value === "'") quote = value;
      else if (value === '[') subset++;
      else if (value === ']') subset--;
      else if (value === '>' && subset === 0) markup = false;
    } else { protectedChunks.push(value === '\r' ? carriageReturn : value); if (value === '<') markup = true; }
  }
  const protectedXml = containsCarriageReturns ? protectedChunks.join('') : xml;
  const restore = (value: string) => containsCarriageReturns ? value.replaceAll(carriageReturn, '\r') : value;
  let entities = new Map<string, string>();
  const entityDecoder: EntityDecoderOptions = {
    reset() { entities = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })); },
    setXmlVersion() {},
    setExternalEntities() {},
    addInputEntities(values) { for (const [name, value] of Object.entries(values)) if (!entities.has(name)) entities.set(name, value); },
    decode(value) {
      const expand = (input: string, active = new Set<string>()): string => input.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z_:][\w.:-]*);/gu, (_reference, name: string) => {
        if (name.startsWith('#')) {
          const point = Number.parseInt(name.slice(name[1] === 'x' ? 2 : 1), name[1] === 'x' ? 16 : 10);
          if (!Number.isSafeInteger(point) || point < 0) return '\uFFFD';
          if (point <= 0xffff) return String.fromCharCode(point);
          if (point > 0x10ffff) return '\uFFFD\uFFFD';
          return String.fromCodePoint(point);
        }
        const entity = entities.get(name);
        if (entity === undefined || active.has(name)) throw xmlError('Undeclared or recursive XML entity.');
        if (['amp', 'lt', 'gt', 'quot', 'apos'].includes(name)) return entity;
        return expand(entity, new Set([...active, name]));
      });
      return expand(value).toWellFormed();
    }
  };
  let nodes: readonly BookXmlEntry[];
  try { nodes = bookXmlEntries(new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false,
    parseAttributeValue: false, trimValues: false, ignoreDeclaration: true, ignorePiTags: true, processEntities: true,
    cdataPropName: '#cdata', maxNestedTags: 512, entityDecoder }).parse(protectedXml)); }
  catch (error) {
    const message = failureProperty(error, 'message');
    throw xmlError(message === undefined ? undefined : String(message));
  }
  const build = (entry: BookXmlEntry, inherited: XmlNamespaceMap = { xml: 'http://www.w3.org/XML/1998/namespace' },
    inheritedSpace = false): OpfXmlNode => {
    const name = Object.keys(entry).find(key => ![':@', '#text', '#comment'].includes(key));
    if (name === undefined) throw xmlError('Missing XML element name.');
    const attributes = Object.fromEntries(Object.entries(bookXmlAttributes(entry[':@'])).map(([name, value]) => [name, restore(value).toWellFormed()]));
    const namespaces = { ...inherited };
    for (const [key, value] of documentType.defaults.get(name) ?? []) if (!Object.hasOwn(attributes, key)) {
      attributes[key] = entityDecoder.decode(value);
    }
    for (const [key, value] of Object.entries(attributes)) if (key === 'xmlns') namespaces[''] = value; else if (key.startsWith('xmlns:')) namespaces[key.slice(6)] = value;
    if (namespaces.xml !== 'http://www.w3.org/XML/1998/namespace' || Object.hasOwn(namespaces, 'xmlns')
      || Object.entries(namespaces).some(([key, value]) => value === 'http://www.w3.org/2000/xmlns/' || key !== 'xml' && value === 'http://www.w3.org/XML/1998/namespace')) throw xmlError('Invalid XML namespace declaration.');
    const qualified = (value: string) => { const colon = value.indexOf(':'); return colon < 0 ? ['', value] : [value.slice(0, colon), value.slice(colon + 1)]; };
    const [prefix, localName] = qualified(name);
    if (prefix && !namespaces[prefix]) throw xmlError('Unbound XML prefix.');
    const expandedAttributes = new Set<string>();
    for (const key of Object.keys(attributes)) {
      const [attributePrefix, attributeName] = qualified(key);
      if (attributePrefix && attributePrefix !== 'xmlns' && !namespaces[attributePrefix]) throw xmlError('Unbound XML attribute prefix.');
      const expanded = (attributePrefix ? namespaces[attributePrefix] : '') + '\0' + attributeName;
      if (expandedAttributes.has(expanded)) throw xmlError('Duplicate expanded XML attribute name.');
      expandedAttributes.add(expanded);
    }
    const preserveSpace = attributes['xml:space'] == null ? inheritedSpace : attributes['xml:space'] === 'preserve';
    const content = bookXmlEntries(entry[name]).filter(value => !Object.hasOwn(value, '#comment')
      && (!Object.hasOwn(value, '#text') || preserveSpace || !/^[ \t\r\n]*$/u.test(String(value['#text']))))
      .map(value => Object.hasOwn(value, '#text') ? restore(String(value['#text'])).toWellFormed() : Object.hasOwn(value, '#cdata')
        ? restore(bookXmlEntries(value['#cdata']).map(part => String(part['#text'] ?? '')).join('')).toWellFormed() : build(value, namespaces, preserveSpace));
    return { localName, namespace: namespaces[prefix] ?? '', attributes, namespaces, content };
  };
  const roots = nodes.filter(entry => !Object.hasOwn(entry, '#text') && !Object.hasOwn(entry, '#comment'));
  if (roots.length !== 1 || nodes.some(entry => Object.hasOwn(entry, '#text') && clrTrim(String(entry['#text'])))) throw xmlError('XML must have one root element.');
  return build(roots[0]);
}

function text(node: OpfXmlNode | null | undefined) {
  if (!node) return '';
  const parts: string[] = [], stack: (OpfXmlNode | string)[] = [node];
  while (stack.length) {
    const current = stack[stack.length - 1]; stack.pop();
    if (typeof current === 'string') { parts.push(current); continue; }
    for (let i = current.content.length - 1; i >= 0; i--) stack.push(current.content[i]);
  }
  return parts.join('');
}
function all(node: OpfXmlNode) {
  const result: OpfXmlNode[] = [], stack = [node];
  while (stack.length) {
    const current = stack[stack.length - 1]; stack.pop();
    result.push(current);
    for (let i = current.content.length - 1; i >= 0; i--) {
      const child = current.content[i];
      if (typeof child !== 'string') stack.push(child);
    }
  }
  return result;
}
type OpfNodePredicate = (node: OpfXmlNode) => boolean;
const select = (document: OpfXmlNode, namespace: string, name: string, predicate: OpfNodePredicate = () => true) =>
  all(document).filter(node => node.namespace === namespace && node.localName === name && predicate(node));
const first = (...args: Parameters<typeof select>): OpfXmlNode | undefined => select(...args)[0];
const nonblank = (value: string) => clrTrim(value) !== '';
const literal = (value: string) => {
  if (value.includes("'")) throw Object.assign(new SyntaxError('Invalid OPF XPath predicate.'), { code: 'invalid-book-xpath' });
  return value;
};
const attribute = (node: OpfXmlNode, namespace: string, name: string) => Object.entries(node.attributes).find(([key]) => {
  const colon = key.indexOf(':'); return colon >= 0 && key.slice(colon + 1) === name && node.namespaces[key.slice(0, colon)] === namespace;
})?.[1];

function dateOnly(value: string) {
  const parsed = parseInvariantDate(value); if (parsed == null) return null;
  const date = new Date(parsed), wallclock = new Date(0);
  wallclock.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate()); wallclock.setUTCHours(0, 0, 0, 0);
  return { PremiereDate: wallclock.toISOString().replace('.000Z', '.0000000Z'), ProductionYear: date.getFullYear() };
}

export function readOpfMetadata(document: OpfXmlNode, {
  signal, logger = { error() {} }
}: { signal?: AbortSignal; logger?: MetadataLogger } = {}): BookMetadataResult {
  signal?.throwIfAborted();
  const nodes = all(document);
  const selectIndexed = (namespace: string, name: string, predicate: OpfNodePredicate = () => true) =>
    nodes.filter(node => node.namespace === namespace && node.localName === name && predicate(node));
  const firstIndexed = (namespace: string, name: string, predicate: OpfNodePredicate = () => true) =>
    nodes.find(node => node.namespace === namespace && node.localName === name && predicate(node));
  const titlesById = new Map<string, OpfXmlNode>();
  for (const node of selectIndexed(dc, 'title')) {
    const id = node.attributes.id;
    if (id !== undefined && !titlesById.has(id)) titlesById.set(id, node);
  }
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Book');
  let title = '';
  for (const node of selectIndexed(opf, 'meta', node => node.attributes.property === 'title-type')) {
    const id = literal((node.attributes.refines ?? '').replace(/^#+/u, ''));
    const found = titlesById.get(id);
    if (found && text(node).toLowerCase() === 'main') title = text(found);
  }
  if (title === '') { const node = firstIndexed(dc, 'title'); if (node && nonblank(text(node))) title = text(node); }
  item.Name = title;
  item.ForcedSortName = null;
  for (const node of selectIndexed(opf, 'meta', node => node.attributes.property === 'file-as')) {
    const id = literal((node.attributes.refines ?? '').replace(/^#+/u, ''));
    if (titlesById.has(id)) { item.ForcedSortName = text(node); break; }
  }
  if (item.ForcedSortName == null) item.ForcedSortName = firstIndexed(opf, 'meta', node => node.attributes.name === 'calibre:title_sort')?.attributes.content ?? null;
  const scalar = (name: string, apply: (value: string) => void, predicate?: OpfNodePredicate) => {
    const node = firstIndexed(dc, name, predicate);
    if (node && nonblank(text(node))) apply(text(node));
  };
  scalar('description', value => { item.Overview = value; });
  scalar('publisher', value => { item.Studios = [value]; });
  for (const [scheme, key] of [['AMAZON', 'Amazon'], ['GOOGLE', 'GoogleBooks'], ['ISBN', 'ISBN']]) scalar('identifier', value => { item.ProviderIds = { ...item.ProviderIds, [key]: clrTrim(value) }; }, node => attribute(node, opf, 'scheme') === scheme);
  scalar('date', value => { const date = dateOnly(value); if (date) Object.assign(item, date); });
  const genres: string[] = [];
  for (const node of selectIndexed(dc, 'subject')) for (const value of text(node).split(/\/|&|,|;| - /u).map(clrTrim).filter(Boolean)) {
    if (!genres.some(genre => ordinalIgnoreCaseKey(genre) === ordinalIgnoreCaseKey(value))) genres.push(value);
  }
  item.Genres = genres;
  for (const [name, field] of [['calibre:series_index', 'IndexNumber'], ['calibre:rating', 'CommunityRating']]) {
    const value = firstIndexed(opf, 'meta', node => node.attributes.name === name)?.attributes.content;
    if (value == null || value === '') continue;
    try {
      const normalized = clrTrim(value), numeric = /^[+-]?(?:(?:\d+(?:,\d*)*)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(normalized)
        ? Number(normalized.replaceAll(',', '')) : /^(?:[+-]?Infinity|NaN)$/iu.test(normalized) ? Number(normalized) : null;
      if (numeric == null) throw new TypeError('Invalid OPF number.');
      const converted = roundEven(numeric);
      if (!Number.isFinite(converted) || converted < -2147483648 || converted > 2147483647) throw new RangeError('OPF number exceeds Int32.');
      item[field] = field === 'CommunityRating' ? Math.fround(converted) : converted;
    } catch (error) { logger.error(error, 'Error converting OPF number to Int32.'); }
  }
  const series = firstIndexed(opf, 'meta', node => node.attributes.name === 'calibre:series')?.attributes.content;
  if (series != null && series !== '') item.SeriesName = series;
  let people: MetadataPerson[] | null = null;
  const roles: Readonly<Record<string, string>> = { arr: 'Arranger', art: 'Artist', edt: 'Editor', ill: 'Illustrator', lyr: 'Lyricist', mus: 'AlbumArtist', nrt: 'Narrator', oth: 'Unknown', trl: 'Translator' };
  for (const creator of selectIndexed(dc, 'creator')) for (let name of text(creator).split(';').map(clrTrim).filter(Boolean)) {
    const comma = name.indexOf(','), parts = comma < 0 ? [] : [name.slice(0, comma), name.slice(comma + 1)].map(value => clrTrim(value.replace(/^,+/u, ''))).filter(Boolean);
    if (parts.length === 2) name = parts[1] + ' ' + parts[0];
    name = name.replace(/\./gu, (period, offset, source) => offset > 0 && /^\p{L}$/u.test(source[offset - 1]) && offset + 1 < source.length && !initialsWhitespace.test(source[offset + 1]) ? '. ' : period);
    const role = creator.attributes['opf:role'];
    addPerson(people ??= [], { Name: name, Type: Object.hasOwn(roles, role) ? roles[role] : 'Author' });
  }
  let language: string | null = null; scalar('language', value => { language = value; });
  return { HasMetadata: true, Item: item, People: people, ResultLanguage: language };
}

// Path.Combine retains relative separators and dot segments; archive keys must
// not pass through a filesystem path normalizer before exact entry lookup.
export function combineOpfPath(directory: string | null | undefined, filename: string) {
  if (process.platform !== 'win32') {
    if (!directory || filename.startsWith('/')) return filename;
    return directory + (directory.endsWith('/') ? '' : '/') + filename;
  }
  if (!directory || /^[\\/]|^[A-Za-z]:/u.test(filename)) return filename;
  return directory + (/[\\/]$/u.test(directory) ? '' : '\\') + filename;
}

export function readOpfCoverPath(document: OpfXmlNode, directory: string) {
  const manifest = (node: OpfXmlNode | undefined) => {
    const href = node?.attributes.href, mimeType = node?.attributes['media-type'];
    if (!href || !mimeType || !mimeToExtension(mimeType)) return null;
    return { path: combineOpfPath(directory, href), mimeType };
  };
  const predicates: OpfNodePredicate[] = [node => node.attributes.properties === 'cover-image',
    node => node.attributes.id === 'cover' && node.attributes['media-type'] === 'image/*', node => node.attributes.id === '*cover-image'];
  for (const predicate of predicates) {
    const result = manifest(first(document, opf, 'item', predicate)); if (result) return result;
  }
  const content = first(document, opf, 'meta', node => node.attributes.name === 'cover')?.attributes.content;
  if (!content) return null;
  const combined = literal(combineOpfPath('Images', content));
  const byHref = first(document, opf, 'item', node => node.attributes.href === combined);
  const mimeType = byHref?.attributes['media-type'];
  if (mimeType && mimeToExtension(mimeType)) return { path: combineOpfPath(directory, combined), mimeType };
  return manifest(first(document, opf, 'item', node => node.attributes.id === literal(content)));
}

export function readEpubContentPath(document: OpfXmlNode) {
  return first(document, containerNamespace, 'rootfile')?.attributes['full-path'] ?? null;
}
