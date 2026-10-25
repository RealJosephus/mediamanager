import { XMLParser, XMLValidator, type X2jOptions } from 'fast-xml-parser';

// Explicit XML-only entity table enables numeric references without enabling HTML entities.
// The pinned parser accepts this table even though its declaration describes only the boolean option.
type XmlParserOptions = Omit<X2jOptions, 'htmlEntities'> & { htmlEntities?: boolean | Record<string, string> };
const NativeXmlParser = XMLParser as new (options?: XmlParserOptions) => XMLParser;
const parser = new NativeXmlParser({
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false,
  parseAttributeValue: false, trimValues: false, ignoreDeclaration: true, ignorePiTags: true, processEntities: true,
  htmlEntities: { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
});

export type XmlAttributes = Record<string, string | undefined>;
export type XmlNamespaces = Record<string, string | undefined>;
export interface XmlNode {
  name: string;
  attributes: XmlAttributes;
  namespaces: XmlNamespaces;
  content: (XmlNode | string)[];
  text: string;
  children: XmlNode[];
}

export class XmlError extends Error {
  constructor(message: string) { super(message); this.name = 'XmlError'; }
}

function hasMarkupDoctype(xml: string) {
  // Single-pass alternation prevents interleaved comments and CDATA sections
  // from hiding a real DOCTYPE declaration across separate replacement passes.
  const withoutCommentsAndCdata = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/gu, ' ');
  return /<!DOCTYPE\b/iu.test(withoutCommentsAndCdata);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAttributes(value: unknown): value is XmlAttributes {
  return isRecord(value) && Object.values(value).every(attribute => typeof attribute === 'string');
}

function xmlRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new XmlError('Invalid ordered XML node.');
  return value;
}

export function readXml(xml: string): XmlNode {
  if (hasMarkupDoctype(xml)) throw new XmlError('DTD declarations are prohibited.');
  const validation = XMLValidator.validate(xml);
  if (validation !== true) throw new XmlError(validation.err.msg);
  function convert(entry: Record<string, unknown>, inheritedNamespaces: XmlNamespaces = {}): XmlNode {
    const name = Object.keys(entry).find((key) => key !== ':@');
    const parts = name === undefined ? undefined : entry[name];
    if (name === undefined || !Array.isArray(parts)) throw new XmlError('Invalid ordered XML element.');
    const attributes = entry[':@'] ?? {};
    if (!isAttributes(attributes)) throw new XmlError('Invalid XML attribute data.');
    const namespaces = { ...inheritedNamespaces, ...Object.fromEntries(Object.entries(attributes).filter(([key]) => key === 'xmlns' || key.startsWith('xmlns:'))) };
    const content = parts.map((value: unknown) => {
      const part = xmlRecord(value);
      return Object.hasOwn(part, '#text') ? String(part['#text']) : convert(part, namespaces);
    });
    return { name, attributes, namespaces, content, text: content.filter((part) => typeof part === 'string').join(''), children: content.filter((part) => typeof part !== 'string') };
  }
  const parsed: unknown = parser.parse(xml);
  if (!Array.isArray(parsed)) throw new XmlError('Invalid ordered XML document.');
  const result = parsed.map(xmlRecord).filter((entry) => !Object.hasOwn(entry, '#text')).map((entry) => convert(entry));
  if (result.length !== 1) throw new XmlError('An XML document must have exactly one root element.');
  return result[0];
}

export const child = (node: Pick<XmlNode, 'children'>, name: string) => node.children.find((entry) => entry.name === name);
export const textOf = (node: Pick<XmlNode, 'children'>, name: string) => child(node, name)?.text;

export function escapeXml(value: unknown) {
  const text = String(value);
  if (/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/.test(text)) throw new XmlError('The value contains an invalid XML character.');
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export const escapeXmlAttribute = (value: unknown) => escapeXml(value).replaceAll('\n', '&#xA;').replaceAll('\r', '&#xD;').replaceAll('\t', '&#x9;');

export function xmlNode(node: XmlNode, subtreeRoot = true): string {
  // XmlWriter.WriteNode preserves mixed-content ordering and carries namespace bindings
  // into the new document. A copied subtree cannot depend on the discarded original root.
  const bindings = subtreeRoot ? { ...node.namespaces, ...node.attributes } : node.attributes;
  const attributes = Object.entries(bindings).map(([name, value]) => ` ${name}="${escapeXmlAttribute(value)}"`).join('');
  const content = node.content.map((part) => typeof part === 'string' ? escapeXml(part) : xmlNode(part, false)).join('');
  return `<${node.name}${attributes}>${content}</${node.name}>`;
}
