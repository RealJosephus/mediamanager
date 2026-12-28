import { decodeConfigurationXml } from '../core/configuration-xml.js';
import { XmlTokenCursor } from '../core/xml-stream.js';
import { escapeXml } from '../core/xml.js';

export function rebaseSystemConfiguration(bytes: ArrayLike<number>, paths: Readonly<Record<string, string>>,
  { allowNewMetadataPath = false } = {}): Buffer {
  const cursor = new XmlTokenCursor(decodeConfigurationXml(bytes));
  let root;
  do { root = cursor.readToken(); }
  while (root.type === 'comment' || root.type === 'text' || root.type === 'processing-instruction');
  if (root.type !== 'start') throw new Error('Missing server configuration root.');
  const namespaces = cursor.namespacesFor(root);
  const start = cursor.position;
  const remaining = new Map(Object.entries(paths));
  let result = '', offset = 0;
  while (remaining.size) {
    const token = cursor.readToken();
    if (token.type === 'end' || token.type === 'eof') {
      if (allowNewMetadataPath && token.type === 'end' && remaining.size === 1 && remaining.has('MetadataPath')
        && !root.empty && !namespaces['']) {
        const end = cursor.xml.lastIndexOf('</', cursor.position - 1);
        result += cursor.xml.slice(offset, end) + '<MetadataPath>' + escapeXml(remaining.get('MetadataPath')) + '</MetadataPath>';
        offset = end;
        break;
      }
      throw new Error(`Missing configured Jellyfin path: ${remaining.keys().next().value}`);
    }
    if (token.type !== 'start') continue;
    const contentStart = cursor.position;
    const node = cursor.readNode(token, namespaces);
    if (!remaining.has(node.name) || node.namespaces['']) continue;
    if (allowNewMetadataPath && token.empty && node.name === 'MetadataPath') {
      const open = cursor.xml.lastIndexOf('<', contentStart - 1);
      if (open < start) throw new Error('Invalid metadata path element');
      result += cursor.xml.slice(offset, open) + '<MetadataPath>' + escapeXml(remaining.get(node.name)) + '</MetadataPath>';
      offset = cursor.position;
      remaining.delete(node.name);
      continue;
    }
    if (token.empty || node.children.length) throw new Error(`Invalid configured Jellyfin path: ${node.name}`);
    result += cursor.xml.slice(offset, contentStart) + escapeXml(remaining.get(node.name)).replaceAll('\r', '&#xD;');
    offset = cursor.xml.lastIndexOf('</', cursor.position - 1);
    remaining.delete(node.name);
  }
  result += cursor.xml.slice(offset);
  result = result.replace(/^<\?xml\s[^?]*\?>/u, declaration =>
    declaration.replace(/(\sencoding\s*=\s*)(["'])[^"']+\2/u, '$1"utf-8"'));
  return Buffer.from(result, 'utf8');
}
