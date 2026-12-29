import { XmlError, type XmlAttributes, type XmlNamespaces, type XmlNode } from '@mediamanager/plugin-sdk/core/xml';
import { XmlTokenCursor, type XmlStartToken } from '@mediamanager/plugin-sdk/core/xml-stream';

const isXmlWhitespace = (value: string) => /^[\t\n\r ]*$/.test(value);

type ScalarNames = ReadonlySet<string> | ((name: string) => boolean);

interface StreamVideoOptions {
  streamVideoFields: boolean;
}

interface NfoXmlOptions extends Partial<StreamVideoOptions> {
  scalarNames?: ScalarNames;
  streamActor?: boolean;
  streamRatings?: boolean;
  streamFileInfo?: boolean;
  streamFanart?: boolean;
  streamMovieSet?: boolean;
  streamTraversal?: boolean;
}

export type NfoXmlStep =
  | { type: 'start'; name: string; attributes: XmlAttributes }
  | { type: 'node'; node: XmlNode }
  | { type: 'fanart-thumb'; node: XmlNode }
  | { type: 'rating'; name: string | undefined; value: string }
  | { type: 'video-field'; name: string; value: string }
  | { type: 'set-name'; value: string }
  | { type: 'subtitle-language' }
  | { type: 'traversal' };

function xmlError(message: string): never {
  throw new XmlError(message);
}

function* readRatingsSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces): Generator<NfoXmlStep, void, void> {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (token.name !== 'rating') { cursor.readNode(token, namespaces); continue; }
    const ratingNamespaces = cursor.namespacesFor(token, namespaces);
    if (token.empty) continue;
    while (true) {
      const child = cursor.readToken();
      if (child.type === 'eof') xmlError(`Unexpected end of file while reading '${token.name}'.`);
      if (child.type === 'end') {
        if (child.name !== token.name) xmlError(`The '${token.name}' start tag does not match the '${child.name}' end tag.`);
        break;
      }
      if (child.type !== 'start') continue;
      if (child.name !== 'value') { cursor.readNode(child, ratingNamespaces); continue; }
      const value = cursor.readNode(child, ratingNamespaces, { allowChildren: false });
      cursor.validateLookahead(cursor.peekToken(), ratingNamespaces, token.name);
      yield { type: 'rating', name: token.attributes.name, value: value.text };
    }
  }
}

function* readVideoSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces): Generator<NfoXmlStep, void, void> {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (!['format3d', 'aspect', 'width', 'height', 'durationinseconds'].includes(token.name)) {
      cursor.readNode(token, namespaces); continue;
    }
    const value = cursor.readNode(token, namespaces, { allowChildren: false });
    cursor.validateLookahead(cursor.peekToken(), namespaces, start.name);
    yield { type: 'video-field', name: token.name, value: value.text };
  }
}

function* readSubtitleSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces): Generator<NfoXmlStep, void, void> {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (token.name !== 'language') { cursor.readNode(token, namespaces); continue; }
    cursor.readNode(token, namespaces, { allowChildren: false });
    cursor.validateLookahead(cursor.peekToken(), namespaces, start.name);
    yield { type: 'subtitle-language' };
  }
}

function* readStreamDetailsSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces,
  { streamVideoFields }: StreamVideoOptions): Generator<NfoXmlStep, void, void> {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (token.name === 'video' && streamVideoFields) yield* readVideoSteps(cursor, token, namespaces);
    else if (token.name === 'video') cursor.readNode(token, namespaces);
    else if (token.name === 'subtitle') yield* readSubtitleSteps(cursor, token, namespaces);
    else cursor.readNode(token, namespaces);
  }
}

function* readFileInfoSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces,
  options: StreamVideoOptions): Generator<NfoXmlStep, void, void> {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (token.name === 'streamdetails') yield* readStreamDetailsSteps(cursor, token, namespaces, options);
    else cursor.readNode(token, namespaces);
  }
}

function readFieldsNode(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces, scalarChildren: ReadonlySet<string>): XmlNode {
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  const content: XmlNode['content'] = [];
  if (!start.empty) while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      break;
    }
    if (token.type === 'start') content.push(cursor.readNode(token, namespaces, { allowChildren: !scalarChildren.has(token.name) }));
    else if (token.type === 'text') content.push(token.value);
  }
  return { name: start.name, attributes: start.attributes, namespaces, content,
    text: content.filter(part => typeof part === 'string').join(''),
    children: content.filter(part => typeof part !== 'string') };
}

const personFields = new Set(['name', 'Name', 'role', 'Role', 'type', 'Type', 'order', 'sortorder', 'SortOrder', 'thumb']);
const readActorNode = (cursor: XmlTokenCursor, start: XmlStartToken, namespaces: XmlNamespaces) => readFieldsNode(cursor, start, namespaces, personFields);

function* readFanartContainer(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces,
  state: { found: boolean }, depth = 0): Generator<NfoXmlStep, void, void> {
  if (depth > 256) xmlError('XML nesting depth exceeds maximum limit.');
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  if (start.empty) return;
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      return;
    }
    if (token.type !== 'start') continue;
    if (!state.found && token.name === 'thumb') {
      state.found = true;
      const node = cursor.readNode(token, namespaces, { allowChildren: false, depth: depth + 1 });
      cursor.validateLookahead(cursor.peekToken(), namespaces, start.name);
      yield { type: 'fanart-thumb', node };
    } else if (!state.found) {
      yield* readFanartContainer(cursor, token, namespaces, state, depth + 1);
    } else {
      cursor.readNode(token, namespaces, { depth: depth + 1 });
    }
  }
}

function* readFanartSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces): Generator<NfoXmlStep, void, void> {
  yield* readFanartContainer(cursor, start, inheritedNamespaces, { found: false });
}

interface DetailedXmlNode extends Omit<XmlNode, 'children' | 'content'> {
  children: DetailedXmlNode[];
  content: ({ type: 'node'; node: DetailedXmlNode } | { type: 'text'; value: string; cdata: boolean })[];
}

function readDetailedNode(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces, depth = 0): DetailedXmlNode {
  if (depth > 256) xmlError('XML nesting depth exceeds maximum limit.');
  const namespaces = cursor.namespacesFor(start, inheritedNamespaces);
  const content: DetailedXmlNode['content'] = [];
  if (!start.empty) while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) xmlError(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      break;
    }
    if (token.type === 'start') content.push({ type: 'node', node: readDetailedNode(cursor, token, namespaces, depth + 1) });
    else if (token.type === 'text') content.push({ type: 'text', value: token.value, cdata: token.cdata === true });
  }
  return { name: start.name, attributes: start.attributes, namespaces, content,
    text: content.filter(part => part.type === 'text').map(part => part.value).join(''),
    children: content.filter(part => part.type === 'node').map(part => part.node) };
}

function* readMovieSetSteps(cursor: XmlTokenCursor, start: XmlStartToken, inheritedNamespaces: XmlNamespaces,
  rootName: string): Generator<NfoXmlStep, void, void> {
  // MovieNfoParser first calls ReadInnerXml. No collection name is observable
  // until the whole outer set and the following root token are valid.
  const node = readDetailedNode(cursor, start, inheritedNamespaces);
  cursor.validateLookahead(cursor.peekToken(), inheritedNamespaces, rootName);
  for (const part of node.content) {
    if (part.type === 'text') {
      // ParseSetXml reacts to direct Text, but not Whitespace or CDATA.
      if (!part.cdata && !isXmlWhitespace(part.value)) {
        yield { type: 'set-name', value: part.value };
        return;
      }
      continue;
    }
    if (part.node.name !== 'name') continue;
    // ReadElementContentAsString throws on a nested element. ParseSetXml
    // swallows that exception while retaining earlier name assignments.
    if (part.node.children.length) return;
    yield { type: 'set-name', value: part.node.text };
  }
}

function nextContentToken(cursor: XmlTokenCursor) {
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'comment' || token.type === 'processing-instruction') continue;
    if (token.type === 'text' && isXmlWhitespace(token.value)) continue;
    return token;
  }
}

// A node event is deliberately yielded only after the token following its end
// tag has been lexed. This mirrors XmlReader.ReadElementContentAs* advancing to
// the next node before returning its value. Attribute-only native effects are
// represented by the earlier start event.
export function* readXmlSteps(xml: unknown, {
  scalarNames = new Set<string>(), streamActor = true, streamRatings = true, streamFileInfo = true, streamVideoFields = true,
  streamFanart = true, streamMovieSet = false, streamTraversal = false,
}: NfoXmlOptions = {}): Generator<NfoXmlStep, void, void> {
  const cursor = new XmlTokenCursor(xml);
  const root = nextContentToken(cursor);
  if (root.type !== 'start') xmlError('An NFO document must have exactly one root element.');
  const namespaces = cursor.namespacesFor(root, {});
  if (root.empty) {
    if (nextContentToken(cursor).type !== 'eof') xmlError('An NFO document must have exactly one root element.');
    return;
  }
  while (true) {
    const token = cursor.readToken();
    if (token.type === 'eof') xmlError(`Unexpected end of file while reading '${root.name}'.`);
    if (token.type === 'comment' || token.type === 'processing-instruction') continue;
    // BaseNfoParser advances past direct root text without importing it.
    if (token.type === 'text') {
      if (streamTraversal) yield { type: 'traversal' };
      continue;
    }
    if (token.type === 'end') {
      if (token.name !== root.name) xmlError(`The '${root.name}' start tag does not match the '${token.name}' end tag.`);
      if (streamTraversal) yield { type: 'traversal' };
      if (nextContentToken(cursor).type !== 'eof') xmlError('An NFO document must have exactly one root element.');
      return;
    }
    cursor.namespacesFor(token, namespaces);
    yield { type: 'start', name: token.name, attributes: token.attributes };
    if (token.name === 'actor' && streamActor) {
      yield { type: 'node', node: readActorNode(cursor, token, namespaces) };
    } else if (token.name === 'ratings' && streamRatings) {
      yield* readRatingsSteps(cursor, token, namespaces);
    } else if (token.name === 'fileinfo' && streamFileInfo) {
      yield* readFileInfoSteps(cursor, token, namespaces, { streamVideoFields });
    } else if (token.name === 'fanart' && streamFanart) {
      yield* readFanartSteps(cursor, token, namespaces);
    } else if (token.name === 'set' && streamMovieSet) {
      yield* readMovieSetSteps(cursor, token, namespaces, root.name);
    } else {
      const scalar = typeof scalarNames === 'function' ? scalarNames(token.name) : scalarNames.has(token.name);
      const node = cursor.readNode(token, namespaces, { allowChildren: !scalar });
      cursor.validateLookahead(cursor.peekToken(), namespaces, root.name);
      yield { type: 'node', node };
    }
  }
}
