import type { XmlStartToken } from '@mediamanager/plugin-sdk/core/xml-stream';
import { XmlError, type XmlNamespaces } from '@mediamanager/plugin-sdk/core/xml';
import { StreamCursor as XmlCursor, type StreamXmlNode, type XmlTextSource } from '@mediamanager/plugin-sdk/metadata/xml-cursor';
import { clrTrim } from '@mediamanager/plugin-sdk/metadata/whitespace';
export type { StreamXmlNode } from '@mediamanager/plugin-sdk/metadata/xml-cursor';

function error(message: string): never { throw new XmlError(message); }
const whitespace = (value: string) => /^[\t\n\r ]*$/u.test(value);
const personFields = new Set(['name','Name','role','Role','type','Type','order','sortorder','SortOrder','thumb']);
export type StreamingLocalXmlStep = { type: 'traversal' } | { type: 'container-start'; name: string } | { type: 'container-end'; name: string }
  | { type: 'node'; node: StreamXmlNode }
  | { type: 'container-node'; container: string; node: StreamXmlNode };
type ChildRules = Readonly<Record<string, false | ReadonlySet<string>>>;

class StreamCursor extends XmlCursor {
  async fieldsNode(start: XmlStartToken, inherited: XmlNamespaces, fields: ReadonlySet<string>): Promise<StreamXmlNode> {
    const namespaces = this.namespacesFor(start,inherited), latest = new Map<string, StreamXmlNode>();
    if (!start.empty) for (;;) {
      const token = await this.readToken();
      if (token.type === 'eof') error(`Unexpected end of file while reading '${start.name}'.`);
      if (token.type === 'end') {
        if (token.name !== start.name) error(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
        break;
      }
      if (token.type === 'start') {
        const known = fields.has(token.name), node = await this.readNode(token,namespaces,{allowChildren:!known,keep:known});
        if (known) {
          // Int32.TryParse failure preserves the preceding valid assignment.
          // Keep its last valid field while still validating every XML token.
          if(fields===personFields&&['order','sortorder','SortOrder'].includes(node.name)){
            const number=clrTrim(node.text).replace(/\0+$/u,'');
            if(!/^[+-]?\d+$/u.test(number)||Number(number)<-2147483648||Number(number)>2147483647)continue;
          }
          latest.delete(node.name); latest.set(node.name,node);
        }
      }
    }
    return { name:start.name,attributes:start.attributes,namespaces,text:'',children:[...latest.values()] };
  }
}
async function content(cursor: StreamCursor) {
  for (;;) { const token = await cursor.readToken(); if (!['comment','processing-instruction'].includes(token.type) && !(token.type === 'text' && whitespace(token.value))) return token; }
}
async function peekLocal(cursor: StreamCursor) {
  while (['comment','processing-instruction'].includes((await cursor.peekToken()).type)) await cursor.readToken();
  return cursor.peekToken();
}
async function* container(cursor: StreamCursor,start: XmlStartToken,inherited: XmlNamespaces,children: ChildRules): AsyncGenerator<StreamingLocalXmlStep> {
  const namespaces = cursor.namespacesFor(start,inherited);
  yield {type:'container-start',name:start.name};
  for (;;) {
    const token = await cursor.readToken();
    if (token.type === 'eof') error(`Unexpected end of file while reading '${start.name}'.`);
    if (token.type === 'end') {
      if (token.name !== start.name) error(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
      yield {type:'container-end',name:start.name}; yield {type:'traversal'}; return;
    }
    if (token.type !== 'start') continue;
    const fields = children[token.name];
    if (fields instanceof Set) {
      const node = await cursor.fieldsNode(token,namespaces,fields);
      if (!token.empty) yield {type:'container-node',container:start.name,node};
      else cursor.validateLookahead(await peekLocal(cursor),namespaces,start.name);
    } else {
      const node = await cursor.readNode(token,namespaces,{allowChildren:fields !== false,keep:fields === false});
      cursor.validateLookahead(await peekLocal(cursor),namespaces,start.name);
      if (fields === false) yield {type:'container-node',container:start.name,node};
    }
  }
}
interface StreamingLocalXmlOptions { scalarNames?: ReadonlySet<string> | ((name: string) => boolean); type?: string }
export async function* readLocalXmlStepsStreaming(source: XmlTextSource,{scalarNames,type}: StreamingLocalXmlOptions = {}): AsyncGenerator<StreamingLocalXmlStep> {
  const containers: Readonly<Record<string, ChildRules>> = { TagLines:{Tagline:false},Genres:{Genre:false},Studios:{Studio:false},Tags:{Tag:false},Trailers:{Trailer:false},Persons:{Person:personFields,Actor:personFields},
    ...(type === 'Playlist' ? {Shares:{Share:new Set(['UserId','CanEdit'])},PlaylistItems:{PlaylistItem:new Set(['Path','ItemId'])}}
      : {CollectionItems:{CollectionItem:new Set(['Path','ItemId'])}}) };
  const cursor = new StreamCursor(source);
  try {
    const root = await content(cursor);
    if (root.type !== 'start') error('An XML document must have exactly one root element.');
    const namespaces = cursor.namespacesFor(root,{});
    if (root.empty) { if ((await content(cursor)).type !== 'eof') error('An XML document must have exactly one root element.'); return; }
    for (;;) {
      const token = await cursor.readToken();
      if (token.type === 'eof') error(`Unexpected end of file while reading '${root.name}'.`);
      if (['comment','processing-instruction'].includes(token.type)) continue;
      yield {type:'traversal'};
      if (token.type === 'end') {
        if (token.name !== root.name) error(`The '${root.name}' start tag does not match the '${token.name}' end tag.`);
        if ((await content(cursor)).type !== 'eof') error('An XML document must have exactly one root element.'); return;
      }
      if (token.type !== 'start') continue;
      cursor.namespacesFor(token,namespaces);
      if (Object.hasOwn(containers,token.name) && !token.empty) yield* container(cursor,token,namespaces,containers[token.name]);
      else {
        if (!scalarNames) throw new TypeError("Cannot read properties of undefined (reading 'has')");
        const scalar = typeof scalarNames === 'function' ? scalarNames(token.name) : scalarNames.has(token.name);
        const node = await cursor.readNode(token,namespaces,{allowChildren:!scalar,keep:scalar});
        cursor.validateLookahead(await peekLocal(cursor),namespaces,root.name);
        yield {type:'node',node};
      }
    }
  } finally { await cursor.close(); }
}
