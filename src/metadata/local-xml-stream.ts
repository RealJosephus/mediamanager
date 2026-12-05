import { XmlTokenCursor, type XmlStartToken, type XmlToken } from '../core/xml-stream.js';
import { XmlError, type XmlNamespaces, type XmlNode } from '../core/xml.js';
import { clrTrim } from './whitespace.js';
import type { ChunkIterator, ChunkSource } from './contracts.js';

function error(message: string): never { throw new XmlError(message); }
const whitespace = (value: string) => /^[\t\n\r ]*$/u.test(value);
const personFields = new Set(['name','Name','role','Role','type','Type','order','sortorder','SortOrder','thumb']);
type TextChunks = ChunkSource<unknown>;
type XmlTextSource = string | TextChunks;
type StreamToken = XmlToken | { type: 'doctype' };
export interface StreamXmlNode extends Omit<XmlNode, 'content' | 'children'> { children: StreamXmlNode[] }
export type StreamingLocalXmlStep = { type: 'traversal' } | { type: 'container-start'; name: string } | { type: 'container-end'; name: string }
  | { type: 'node'; node: StreamXmlNode }
  | { type: 'container-node'; container: string; node: StreamXmlNode };
type ChildRules = Readonly<Record<string, false | ReadonlySet<string>>>;

/** Retain the current lexical token and one structured member, never a member
 * container. Token validation is shared with the pinned synchronous reader. */
export class StreamCursor {
  source: TextChunks;
  iterator: ChunkIterator<unknown>;
  cursor: XmlTokenCursor;
  ended: boolean;
  pending: StreamToken | undefined;
  first: boolean;
  carriage: boolean;
  consumed: boolean;
  allowInternalDtd: boolean;
  entities: Map<string, string>;
  entityCharacters: number;

  constructor(source: XmlTextSource,{allowInternalDtd=false}={}) {
    this.source = typeof source === 'string' ? (async function* () { yield source; })() : source;
    const open: (() => ChunkIterator<unknown>) | undefined = this.source?.[Symbol.asyncIterator] ?? this.source?.[Symbol.iterator];
    if (!open) throw new TypeError('XML requires text chunks.');
    this.iterator = open.call(this.source);
    this.cursor = new XmlTokenCursor(''); this.ended = false; this.pending = undefined;
    this.first = true; this.carriage = false; this.consumed = false;
    this.allowInternalDtd=allowInternalDtd;this.entities=new Map();this.entityCharacters=0;
  }
  async more() {
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      if (this.carriage) this.cursor.xml += '\n';
      this.carriage = false; return;
    }
    if (typeof next.value !== 'string') throw new TypeError('The XML text decoder must provide string chunks.');
    let value = next.value;
    if (!value.length) return;
    if (this.first) { this.first = false; if (value.charCodeAt(0) === 0xfeff) value = value.slice(1); }
    if (this.carriage) { this.cursor.xml += '\n'; if (value.startsWith('\n')) value = value.slice(1); this.carriage = false; }
    if (value.endsWith('\r')) { this.carriage = true; value = value.slice(0,-1); }
    this.cursor.xml += value.replaceAll('\r\n','\n').replaceAll('\r','\n');
  }
  complete() {
    const text = this.cursor.xml, start = this.cursor.position;
    if (start >= text.length) return this.ended;
    if (text[start] !== '<') return text.indexOf('<',start) >= 0 || this.ended;
    const rest = text.slice(start);
    if (rest.length < 9 && ['<!--','<![CDATA[','<?','<!DOCTYPE'].some(prefix => prefix.toLowerCase().startsWith(rest.toLowerCase()))) return this.ended;
    if (rest.startsWith('<!--')) return rest.includes('-->') || this.ended;
    if (rest.startsWith('<![CDATA[')) return rest.includes(']]>') || this.ended;
    if (rest.startsWith('<?')) return rest.includes('?>') || this.ended;
    if(/^<!DOCTYPE\b/iu.test(rest)){
      let quoted: string | null = null, depth=0;
      for(let n=9;n<rest.length;n++){const c=rest[n];if(quoted){if(c===quoted)quoted=null;}
        else if(c==='"'||c==="'")quoted=c;else if(c==='[')depth++;else if(c===']')depth--;else if(c==='>'&&depth===0)return true;}
      return this.ended;
    }
    let quote: string | null | undefined;
    for (let index = start + 1; index < text.length; index++) {
      const value = text[index];
      if (quote) { if (value === quote) quote = null; }
      else if (value === '"' || value === "'") quote = value;
      else if (value === '>') return true;
    }
    return this.ended;
  }
  async readToken(): Promise<StreamToken> {
    if (this.pending !== undefined) { const token = this.pending; this.pending = undefined; return token; }
    if (this.cursor.position) {
      this.cursor.xml = ' ' + this.cursor.xml.slice(this.cursor.position); this.cursor.position = 1; this.consumed = true;
    }
    while (!this.complete()) await this.more();
    if(this.allowInternalDtd&&/^<!DOCTYPE\b/iu.test(this.cursor.xml.slice(this.cursor.position))){
      const source=this.cursor.xml.slice(this.cursor.position);let quote: string | null = null,depth=0,end=-1;
      for(let n=9;n<source.length;n++){const c=source[n];if(quote){if(c===quote)quote=null;}else if(c==='"'||c==="'")quote=c;
        else if(c==='[')depth++;else if(c===']')depth--;else if(c==='>'&&!depth){end=n+1;break;}}
      if(end<0)error('The document type declaration was not closed.');
      const declaration=source.slice(0,end),body=/\[([\s\S]*)\]/u.exec(declaration)?.[1]??'';
      for(const match of body.matchAll(/<!ENTITY\s+([\w.-]+)\s+(["'])([\s\S]*?)\2\s*>/gu))this.entities.set(match[1],match[3]);
      this.cursor.position+=end;return{type:'doctype'};
    }
    if(this.entities.size&&!this.cursor.xml.startsWith('<!--',this.cursor.position)&&!this.cursor.xml.startsWith('<![CDATA[',this.cursor.position)){
      const start=this.cursor.position,text=this.cursor.xml;
      let tokenEnd=text.length;
      if(text[start]!=='<'){const nextTag=text.indexOf('<',start);if(nextTag>=0)tokenEnd=nextTag;}
      else{
        let quote: string | null = null;
        for(let idx=start+1;idx<text.length;idx++){
          const ch=text[idx];
          if(quote){if(ch===quote)quote=null;}
          else if(ch==='"'||ch==="'")quote=ch;
          else if(ch==='>'){tokenEnd=idx+1;break;}
        }
      }
      const maxRounds=Math.max(32,this.entities.size+2);
      let value=text.slice(start,tokenEnd),changed=true;
      for(let round=0;changed;round++){
        if(round>maxRounds)error('The XML entity contains a recursive reference.');
        changed=false;
        value=value.replace(/&([\w.-]+);/gu,(all,name: string)=>{
          const replacement=this.entities.get(name);if(replacement===undefined)return all;changed=true;this.entityCharacters+=replacement.length;
          if(this.entityCharacters>10000000)error('The XML entity expansion limit was exceeded.');return replacement;
        });
      }
      this.cursor.xml=text.slice(0,start)+value+text.slice(tokenEnd);
    }
    return this.cursor.readToken();
  }
  async peekToken() { this.pending ??= await this.readToken(); return this.pending; }
  namespacesFor(start: XmlStartToken, inherited?: XmlNamespaces) { return this.cursor.namespacesFor(start, inherited); }
  validateLookahead(token: StreamToken, inherited: XmlNamespaces, parentName: string) {
    if (token.type !== 'doctype') return this.cursor.validateLookahead(token, inherited, parentName);
  }
  async close() { await this.iterator.return?.(); }
  async readNode(start: XmlStartToken, inherited: XmlNamespaces = {}, { allowChildren = true, keep = true } = {}): Promise<StreamXmlNode> {
    const namespaces = this.namespacesFor(start,inherited), parts: string[] = [], children: StreamXmlNode[] = [];
    if (!start.empty) for (;;) {
      const token = await this.readToken();
      if (token.type === 'eof') error(`Unexpected end of file while reading '${start.name}'.`);
      if (token.type === 'end') {
        if (token.name !== start.name) error(`The '${start.name}' start tag does not match the '${token.name}' end tag.`);
        break;
      }
      if (token.type === 'start') {
        if (!allowChildren) error(`The '${start.name}' element cannot contain child elements.`);
        await this.readNode(token,namespaces,{keep:false});
      } else if (keep && token.type === 'text') parts.push(token.value);
    }
    return { name:start.name,attributes:start.attributes,namespaces,text:parts.join(''),children };
  }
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
