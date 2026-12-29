import { XmlError, type XmlAttributes, type XmlNamespaces, type XmlNode } from './xml.js';

const entityValues: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const invalidLiteral = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
const whitespace = /[\t\n\r ]/;
const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
const xmlnsNamespace = 'http://www.w3.org/2000/xmlns/';

export interface XmlStartToken {
  type: 'start';
  name: string;
  attributes: XmlAttributes;
  empty: boolean;
}

export type XmlToken = XmlStartToken
  | { type: 'end'; name: string }
  | { type: 'text'; value: string; cdata?: boolean }
  | { type: 'comment' }
  | { type: 'processing-instruction' }
  | { type: 'eof' };

function isXmlNameStart(codePoint: number) {
  return codePoint === 0x3a || codePoint === 0x5f || codePoint >= 0x41 && codePoint <= 0x5a
    || codePoint >= 0x61 && codePoint <= 0x7a || codePoint >= 0xc0 && codePoint <= 0xd6
    || codePoint >= 0xd8 && codePoint <= 0xf6 || codePoint >= 0xf8 && codePoint <= 0x2ff
    || codePoint >= 0x370 && codePoint <= 0x37d || codePoint >= 0x37f && codePoint <= 0x1fff
    || codePoint >= 0x200c && codePoint <= 0x200d || codePoint >= 0x2070 && codePoint <= 0x218f
    || codePoint >= 0x2c00 && codePoint <= 0x2fef || codePoint >= 0x3001 && codePoint <= 0xd7ff
    || codePoint >= 0xf900 && codePoint <= 0xfdcf || codePoint >= 0xfdf0 && codePoint <= 0xfffd
    || codePoint >= 0x10000 && codePoint <= 0xeffff;
}

function isXmlName(name: string) {
  let first = true;
  for (const character of name) {
    const point = character.codePointAt(0)!;
    if (!isXmlNameStart(point) && (first || !(point === 0x2d || point === 0x2e || point >= 0x30 && point <= 0x39 || point === 0xb7
      || point >= 0x300 && point <= 0x36f || point >= 0x203f && point <= 0x2040))) return false;
    first = false;
  }
  return !first;
}

export function isXmlLocalName(name: string) {
  return !name.includes(':') && isXmlName(name);
}

function xmlError(message: string): never {
  throw new XmlError(message);
}

function decodeText(value: string) {
  if (invalidLiteral.test(value)) xmlError('The document contains an invalid XML character.');
  let result = '';
  for (let index = 0; index < value.length;) {
    const ampersand = value.indexOf('&', index);
    if (ampersand < 0) return result + value.slice(index);
    result += value.slice(index, ampersand);
    const semicolon = value.indexOf(';', ampersand + 1);
    if (semicolon < 0) xmlError('An XML entity reference is missing its semicolon.');
    const reference = value.slice(ampersand + 1, semicolon);
    if (Object.hasOwn(entityValues, reference)) result += entityValues[reference];
    else if (/^#x[0-9a-f]+$/i.test(reference) || /^#[0-9]+$/.test(reference)) {
      const scalar = Number.parseInt(reference[1].toLowerCase() === 'x' ? reference.slice(2) : reference.slice(1), reference[1].toLowerCase() === 'x' ? 16 : 10);
      if (!Number.isSafeInteger(scalar) || scalar > 0x10ffff) xmlError('The numeric XML character reference is outside the Unicode range.');
      // XmlReader(CheckCharacters=false) exposes numeric controls and surrogate
      // code units even though their literal spellings remain invalid XML.
      result += scalar <= 0xffff ? String.fromCharCode(scalar) : String.fromCodePoint(scalar);
    } else xmlError(`Reference to undeclared entity '${reference}'.`);
    index = semicolon + 1;
  }
  return result;
}

export class XmlTokenCursor {
  declare xml: string;
  declare position: number;
  declare pending: XmlToken | undefined;

  constructor(xml: unknown) {
    this.xml = String(xml);
    // XmlReader treats a single leading U+FEFF from a TextReader as the
    // document signature. Our saver intentionally emits that character.
    if (this.xml.charCodeAt(0) === 0xfeff) this.xml = this.xml.slice(1);
    this.position = 0;
    this.pending = undefined;
  }

  skipWhitespace() {
    while (this.position < this.xml.length && whitespace.test(this.xml[this.position])) this.position++;
  }

  readName() {
    const start = this.position;
    while (this.position < this.xml.length && !/[\t\n\r /?>=]/.test(this.xml[this.position])) this.position++;
    if (start === this.position) xmlError('An XML name was expected.');
    const name = this.xml.slice(start, this.position);
    if (!isXmlName(name) || name.split(':').length > 2 || name.startsWith(':') || name.endsWith(':')) {
      xmlError(`'${name}' is not a valid XML name.`);
    }
    return name;
  }

  readUntil(ending: string, message: string) {
    const end = this.xml.indexOf(ending, this.position);
    if (end < 0) xmlError(message);
    const value = this.xml.slice(this.position, end);
    this.position = end + ending.length;
    return value;
  }

  readToken(): XmlToken {
    if (this.pending !== undefined) { const token = this.pending; this.pending = undefined; return token; }
    if (this.position >= this.xml.length) return { type: 'eof' };
    if (this.xml[this.position] !== '<') {
      const start = this.position;
      const end = this.xml.indexOf('<', start);
      this.position = end < 0 ? this.xml.length : end;
      const value = this.xml.slice(start, this.position);
      if (value.includes(']]>')) xmlError("Character data cannot contain ']]>'.");
      return { type: 'text', value: decodeText(value) };
    }
    if (this.xml.startsWith('<!--', this.position)) {
      this.position += 4;
      const value = this.readUntil('-->', 'An XML comment was not closed.');
      if (value.includes('--') || value.endsWith('-')) xmlError('An XML comment cannot contain --.');
      return { type: 'comment' };
    }
    if (this.xml.startsWith('<![CDATA[', this.position)) {
      this.position += 9;
      const value = this.readUntil(']]>', 'A CDATA section was not closed.');
      if (invalidLiteral.test(value)) xmlError('The document contains an invalid XML character.');
      return { type: 'text', value, cdata: true };
    }
    if (this.xml.startsWith('<!', this.position) && /^<!DOCTYPE\b/i.test(this.xml.slice(this.position, this.position + 10))) xmlError('DTD declarations are prohibited.');
    if (this.xml.startsWith('<?', this.position)) {
      const declaration = this.position === 0 && this.xml.startsWith('<?xml', this.position);
      this.position += 2;
      const target = this.readName();
      if (target.toLowerCase() === 'xml' && !declaration) xmlError("The 'xml' processing instruction target is reserved.");
      this.readUntil('?>', 'An XML processing instruction was not closed.');
      return { type: 'processing-instruction' };
    }
    if (this.xml.startsWith('</', this.position)) {
      this.position += 2; this.skipWhitespace();
      const name = this.readName(); this.skipWhitespace();
      if (this.xml[this.position] !== '>') xmlError(`The closing tag '${name}' is malformed.`);
      this.position++;
      return { type: 'end', name };
    }
    if (this.xml.startsWith('<!', this.position)) xmlError('Unsupported XML declaration.');
    this.position++;
    const name = this.readName();
    const attributes: XmlAttributes = Object.create(null);
    while (true) {
      this.skipWhitespace();
      if (this.position >= this.xml.length) xmlError(`The start tag '${name}' was not closed.`);
      if (this.xml.startsWith('/>', this.position)) { this.position += 2; return { type: 'start', name, attributes, empty: true }; }
      if (this.xml[this.position] === '>') { this.position++; return { type: 'start', name, attributes, empty: false }; }
      const attribute = this.readName(); this.skipWhitespace();
      if (this.xml[this.position] !== '=') xmlError(`Attribute '${attribute}' has no value.`);
      this.position++; this.skipWhitespace();
      const quote = this.xml[this.position];
      if (quote !== '"' && quote !== "'") xmlError(`Attribute '${attribute}' must be quoted.`);
      this.position++;
      const end = this.xml.indexOf(quote, this.position);
      if (end < 0) xmlError(`Attribute '${attribute}' was not closed.`);
      if (this.xml.slice(this.position, end).includes('<')) xmlError(`Attribute '${attribute}' contains an invalid '<' character.`);
      if (Object.hasOwn(attributes, attribute)) xmlError(`Duplicate attribute '${attribute}'.`);
      attributes[attribute] = decodeText(this.xml.slice(this.position, end));
      this.position = end + 1;
    }
  }

  peekToken() {
    this.pending ??= this.readToken();
    return this.pending;
  }

  namespacesFor(start: XmlStartToken, inheritedNamespaces: XmlNamespaces = {}): XmlNamespaces {
    const namespaces: XmlNamespaces = Object.assign(Object.create(null), inheritedNamespaces);
    for (const [name, value] of Object.entries(start.attributes)) {
      if (name === 'xmlns') {
        if (value === xmlnsNamespace) xmlError(`The namespace '${xmlnsNamespace}' is reserved.`);
        namespaces[''] = value;
      } else if (name.startsWith('xmlns:')) {
        const prefix = name.slice(6);
        if (prefix === 'xmlns' || value === xmlnsNamespace || prefix === 'xml' && value !== xmlNamespace
          || prefix !== 'xml' && value === xmlNamespace || !value) xmlError(`Invalid namespace declaration '${name}'.`);
        namespaces[prefix] = value;
      }
    }
    namespaces.xml = xmlNamespace;
    const elementPrefix = start.name.includes(':') ? start.name.split(':')[0] : '';
    if (elementPrefix === 'xmlns' || elementPrefix && !Object.hasOwn(namespaces, elementPrefix)) {
      xmlError(`The namespace prefix '${elementPrefix}' is not defined.`);
    }
    const expanded = new Set<string>();
    for (const name of Object.keys(start.attributes)) {
      if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
      const [prefix, local = null] = name.split(':');
      if (local != null && !Object.hasOwn(namespaces, prefix)) xmlError(`The namespace prefix '${prefix}' is not defined.`);
      const key = local == null ? `|${prefix}` : `${namespaces[prefix]}|${local}`;
      if (expanded.has(key)) xmlError(`Duplicate attribute '${name}'.`);
      expanded.add(key);
    }
    return namespaces;
  }

  validateLookahead(token: XmlToken, inheritedNamespaces: XmlNamespaces, parentName: string) {
    if (token.type === 'start') this.namespacesFor(token, inheritedNamespaces);
    if (token.type === 'end' && token.name !== parentName) {
      xmlError(`The '${parentName}' start tag does not match the '${token.name}' end tag.`);
    }
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${parentName}'.`);
    return token;
  }

  readNode(start: XmlStartToken, inheritedNamespaces: XmlNamespaces = {}, { allowChildren = true, depth = 0 } = {}): XmlNode {
    if (depth > 256) xmlError('XML nesting depth exceeds maximum limit.');
    const namespaces = this.namespacesFor(start, inheritedNamespaces);
    const content: XmlNode['content'] = [];
    if (!start.empty) while (true) {
      const token = this.readToken();
      if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
      if (token.type === 'end') {
        if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
        break;
      }
      if (token.type === 'start') {
        if (!allowChildren) xmlError(`The '${start.name}' element cannot contain child elements.`);
        content.push(this.readNode(token, namespaces, { depth: depth + 1 }));
      } else if (token.type === 'text') content.push(token.value);
      // Comments and processing instructions do not contribute to element text.
    }
    return { name: start.name, attributes: start.attributes, namespaces, content,
      text: content.filter(part => typeof part === 'string').join(''),
      children: content.filter(part => typeof part !== 'string') };
  }
}
