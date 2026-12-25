import { XmlTokenCursor, type XmlStartToken, type XmlToken } from '../core/xml-stream.js';
import { XmlError, type XmlNamespaces, type XmlNode } from '../core/xml.js';
import type { ChunkIterator, ChunkSource } from './contracts.js';

function error(message: string): never { throw new XmlError(message); }
type TextChunks = ChunkSource<unknown>;
export type XmlTextSource = string | TextChunks;
type StreamToken = XmlToken | { type: 'doctype' };
export interface StreamXmlNode extends Omit<XmlNode, 'content' | 'children'> { children: StreamXmlNode[] }

const maxTokenCharacters = 16 * 1024 * 1024;
const maxElementDepth = 256;

// Keep lexical state between chunks. The XML cursor still validates the
// complete token and produces the native error on malformed markup.
function tokenBoundary() {
  let mode: 'prefix' | 'text' | 'tag' | 'doctype' | 'comment' | 'cdata' | 'instruction' = 'prefix';
  let prefix = '', quote = '', previous = '', beforePrevious = '', brackets = 0;
  return (text: string, start: number): number | undefined => {
    for (let index = start; index < text.length; index++) {
      const ch = text[index];
      if (mode === 'prefix') {
        if (!prefix && ch !== '<') mode = 'text';
        else {
          prefix += ch;
          if (prefix === '<!--') mode = 'comment';
          else if (prefix === '<![CDATA[') mode = 'cdata';
          else if (prefix === '<?') mode = 'instruction';
          else if (prefix.toUpperCase() === '<!DOCTYPE') mode = 'doctype';
          else if (['<!--', '<![CDATA[', '<?'].some(value => value.startsWith(prefix))
            || '<!DOCTYPE'.startsWith(prefix.toUpperCase())) continue;
          else { mode = 'tag'; index--; }
          continue;
        }
      }
      if (mode === 'text') {
        const end = text.indexOf('<', index);
        return end < 0 ? undefined : end;
      }
      if (mode === 'tag' || mode === 'doctype') {
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (mode === 'doctype' && ch === '[') brackets++;
        else if (mode === 'doctype' && ch === ']') brackets--;
        else if (ch === '>' && brackets === 0) return index + 1;
      } else {
        if (ch === '>' && (mode === 'instruction' && previous === '?'
          || mode === 'comment' && previous === '-' && beforePrevious === '-'
          || mode === 'cdata' && previous === ']' && beforePrevious === ']')) return index + 1;
        beforePrevious = previous;
        previous = ch;
      }
    }
    return undefined;
  };
}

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
  depth = 0;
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
  async nextText(): Promise<string> {
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      const tail = this.carriage ? '\n' : '';
      this.carriage = false;
      return tail;
    }
    if (typeof next.value !== 'string') throw new TypeError('The XML text decoder must provide string chunks.');
    let value = next.value;
    if (!value.length) return '';
    if (this.first) { this.first = false; if (value.charCodeAt(0) === 0xfeff) value = value.slice(1); }
    const leading = this.carriage ? '\n' : '';
    if (this.carriage && value.startsWith('\n')) value = value.slice(1);
    this.carriage = value.endsWith('\r');
    if (this.carriage) value = value.slice(0, -1);
    return leading + value.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  }
  async prepareToken() {
    const scan = tokenBoundary(), parts: string[] = [];
    let chunk = this.cursor.xml, start = this.cursor.position, length = 0, loaded = false;
    this.consumed ||= start > 0;
    for (;;) {
      const end = scan(chunk, start);
      length += (end ?? chunk.length) - start;
      if (length > maxTokenCharacters) error('The XML token character limit was exceeded.');
      if (end !== undefined || this.ended) {
        if (loaded) {
          const prefix = this.consumed ? ' ' : '';
          this.cursor.xml = prefix + parts.join('') + chunk.slice(start);
          this.cursor.position = prefix.length;
        }
        return { length, complete: end !== undefined };
      }
      if (start < chunk.length) parts.push(chunk.slice(start));
      chunk = await this.nextText();
      loaded = true;
      start = 0;
    }
  }
  async readToken(): Promise<StreamToken> {
    if (this.pending !== undefined) { const token = this.pending; this.pending = undefined; return token; }
    const { length: tokenLength, complete } = await this.prepareToken();
    if(this.allowInternalDtd&&/^<!DOCTYPE\b/iu.test(this.cursor.xml.slice(this.cursor.position, this.cursor.position + 10))){
      const end = tokenLength, declaration = this.cursor.xml.slice(this.cursor.position, this.cursor.position + end);
      if(!complete)error('The document type declaration was not closed.');
      const body=/\[([\s\S]*)\]/u.exec(declaration)?.[1]??'';
      for(const match of body.matchAll(/<!ENTITY\s+([\w.-]+)\s+(["'])([\s\S]*?)\2\s*>/gu))this.entities.set(match[1],match[3]);
      this.cursor.position+=end;return{type:'doctype'};
    }
    if(this.entities.size&&!this.cursor.xml.startsWith('<!--',this.cursor.position)&&!this.cursor.xml.startsWith('<![CDATA[',this.cursor.position)){
      const start=this.cursor.position,text=this.cursor.xml;
      const tokenEnd = start + tokenLength;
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
    const token = this.cursor.readToken();
    if (token.type === 'start') {
      if (this.depth >= maxElementDepth) error('The XML element depth limit was exceeded.');
      if (!token.empty) this.depth++;
    } else if (token.type === 'end') this.depth--;
    return token;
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
}
