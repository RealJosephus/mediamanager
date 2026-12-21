import assert from 'node:assert/strict';
import { readXml } from '../../../../src/core/xml.js';
import { stringifyNativeJson } from '../../../../src/core/json.js';
import { readTtmlSubtitle } from './read-generated.mts';
import { convertSubtitle } from '../../../../src/playback/subtitles.js';
import { subtitleLayoutProjection } from '../../layout-projection.ts';

export function generatedBodyProjection(text: string, format: string, writer: 'native' | 'node') {
  if (format !== 'ttml') return subtitleLayoutProjection(text, format);
  const qualified = (name: string, namespaces: import('../../../../src/core/xml.js').XmlNamespaces, attribute = false) => {
    const split = name.indexOf(':'), prefix = split < 0 ? '' : name.slice(0, split), local = name.slice(split + 1);
    const uri = prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace'
      : prefix ? namespaces['xmlns:' + prefix] ?? '' : attribute ? '' : namespaces.xmlns ?? '';
    return '{' + uri + '}' + local;
  };
  const project = (node: import('../../../../src/core/xml.js').XmlNode, preserveSpace = false) : unknown => {
    preserveSpace = node.attributes['xml:space'] === 'preserve' || preserveSpace && node.attributes['xml:space'] !== 'default';
    return { name: qualified(node.name, node.namespaces), attributes: Object.fromEntries(Object.entries(node.attributes)
      .filter(([name]) => name !== 'xmlns' && !name.startsWith('xmlns:'))
      .map(([name, value]) => [qualified(name, node.namespaces, true), value] as const)),
      content: node.content.filter((part) => typeof part !== 'string' || preserveSpace || !node.children.length
        || !/^\s*$/u.test(part)).map((part) => typeof part === 'string'
        ? part.replace(/\r\n|\r/gu, '\n') : project(part, preserveSpace)) };
  };
  const root = readXml(text);
  const children = (parent: typeof root, name: string) => parent.children.filter(child =>
    qualified(child.name, child.namespaces) === '{http://www.w3.org/ns/ttml}' + name);
  const styles = children(root, 'head').flatMap(head => children(head, 'styling')).flatMap(group => children(group, 'style'));
  assert.ok(styles.length > 0);
  const bodies = children(root, 'body');
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  // The reference writer still points at s0 when ASS provides only named
  // styles. Check each writer's exact reference before comparing the tree.
  const defined = styles.some(style => style.attributes['xml:id'] === 's0');
  assert.equal(body.attributes.style, defined || writer === 'native' ? 's0' : undefined);
  if (!defined && writer === 'native') delete body.attributes.style;
  return project(root);
}

export function readGeneratedBody(text: string, format: string) {
  return format === 'ttml' ? stringifyNativeJson(readTtmlSubtitle(text)) : convertSubtitle(text, format, 'json', { copyTimestamps: true });
}
