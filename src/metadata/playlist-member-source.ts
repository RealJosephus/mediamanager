import path from 'node:path';
import { ownStorageDirectory } from '../storage/ownership.js';
import {randomUUID} from 'node:crypto';
import {createNativeCharsetStreamDetector} from '../core/native-charset.js';
import {nativeTextBytes,decodeNativeTextBytes} from '../database/native-text.js';
import {quoteIdentifier as q} from '../database/model.js';
import {clrTrim} from './whitespace.js';
import {decodeNativeTextStream} from './native-text-stream.js';
import {StreamCursor} from './local-xml-stream.js';
import {XmlError} from '../core/xml.js';
import { operationFailure } from '../core/operation-failure.js';
import type { XmlNamespaces } from '../core/xml.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { NativeLinkSession } from '../library/native-item-entity-contracts.js';
import type { StorageBytes } from '../storage/contracts.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ExactInteger } from '../storage/range.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
export type PlaylistMemberSession = NativeLinkSession & Pick<PostgresDatabase, 'discardConnection'>;
export type PlaylistSpoolFileSystem = Pick<StorageFileSystem, 'open' | 'createReadStream' | 'rm'> & Partial<Pick<StorageFileSystem, 'retainDirectory'>>;
interface PlaylistMember { Type: 0 | 'Manual'; Path?: string | null; ItemId?: string }
interface IndexedPlaylistEntry { number: ExactInteger; path: Uint8Array | null }
export interface PlaylistMemberWriter {
  count: bigint | number;
  append(member: PlaylistMember): unknown;
  finish(): unknown;
  abort(): unknown;
}
export interface PlaylistMemberStore {
  createWriter(options: { session: PlaylistMemberSession; parentId: string }): Awaitable<PlaylistMemberWriter>;
  release(links: unknown, options: { session: PlaylistMemberSession }): unknown;
}
interface PlaylistMemberSourceOptions {
  extension: string;
  linkedChildren: PlaylistMemberStore;
  session: PlaylistMemberSession;
  parentId: string;
  spoolRoot?: string | null;
  fileSystem?: PlaylistSpoolFileSystem;
}

async function* lines(source: AsyncIterable<string> | Iterable<string>) {
  const parts: string[] = [];
  let length = 0;
  for await (const text of source) {
    let start = 0;
    for (const match of text.matchAll(/[\r\n]/gu)) {
      length += match.index - start;
      if (length > 1024 * 1024) throw new RangeError('Playlist line exceeds the character limit.');
      if (length) yield clrTrim(parts.join('') + text.slice(start, match.index));
      parts.length = 0;
      length = 0;
      start = match.index + 1;
    }
    if (start < text.length) {
      length += text.length - start;
      if (length > 1024 * 1024) throw new RangeError('Playlist line exceeds the character limit.');
      parts.push(text.slice(start));
    }
  }
  if (length) yield clrTrim(parts.join(''));
}
export function decodeM3uPath(value: string) {
  // PlaylistsNET leaves literal plus signs alone unless the path contains a URL escape.
  if (!/%[0-9a-f]{2}/iu.test(value)) return value;
  // Decode the entire entry as one value, including literal ampersands.
  return new URLSearchParams('path=' + value.replaceAll('&', '%26')).get('path');
}
export const unescapePlaylistXml = (value: string | null | undefined) => value==null?value:value.replaceAll('&amp;','&').replaceAll('&apos;',"'").replaceAll('&quot;','"').replaceAll('&gt;','>').replaceAll('&lt;','<');
async function parseText(source: AsyncIterable<string>, extension: string, session: PlaylistMemberSession,
  writer: PlaylistMemberWriter, onDropFailure: (error: unknown) => void) {
  const temporary=q('playlist_parse_'+randomUUID().replaceAll('-',''));
  await session.client.query(extension==='.pls'?`CREATE TEMP TABLE ${temporary}(number bigint PRIMARY KEY,path bytea)`:`CREATE TEMP TABLE ${temporary}(name bytea PRIMARY KEY)`);
  const errors=[];
  try{
    let first=true,extended=false,header=false;
    for await(const line of lines(source)){
      if(first){first=false;if(extension==='.pls'){header=line==='[playlist]';continue;}extended=line==='#EXTM3U';if(extended)continue;}
      if(extension==='.pls'){
        if(!header)continue;let prefix;if(line.startsWith('File'))prefix='File';else if(line.startsWith('Title'))prefix='Title';else if(line.startsWith('Length'))prefix='Length';else continue;
        const equals=line.indexOf('='),contents=line.slice(equals+1);if(prefix==='Title'&&!contents)continue;
        const raw=line.slice(prefix.length,equals),number=equals>=prefix.length&&/^[+-]?\d+$/u.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):-1;
        await session.client.query(`INSERT INTO ${temporary}(number,path) VALUES ($1,$2) ON CONFLICT(number) DO UPDATE SET path=${prefix==='File'?'EXCLUDED.path':`${temporary}.path`}`,[number,prefix==='File'?nativeTextBytes(contents):null]);
      }else if(!extended){if(!line.startsWith('#'))await writer.append({Type:0,Path:line});}
      else{
        if(/^#EXT-X-VERSION:\d$/u.test(line))throw new SyntaxError('Playlist appears to be a HLS playlist. Use the HLS parser instead.');
        if(/^#EXTINF:(-?\d*),(.*)$/u.test(line)||/^#(EXTALB|EXTART):(.*)$/u.test(line))continue;
        const property=/^#(EXT.*):(.*)$/u.exec(line);
        if(property){const result=await session.client.query(`INSERT INTO ${temporary}(name) VALUES ($1) ON CONFLICT DO NOTHING`,[nativeTextBytes(property[1])]);
          if(!result.rowCount)throw new TypeError('An item with the same key has already been added.');continue;}
        if(/^#(?!EXT)/u.test(line))continue;
        await writer.append({Type:0,Path:decodeM3uPath(line)});await session.client.query(`DELETE FROM ${temporary}`);
      }
    }
    if(first&&extension!=='.pls')throw new RangeError('Index was out of range.');
    if(extension==='.pls')for(let after: ExactInteger | null=null;;){
      const { rows }: { rows: IndexedPlaylistEntry[] } = await session.client.query<IndexedPlaylistEntry>(
        `SELECT number,path FROM ${temporary} WHERE $1::bigint IS NULL OR number>$1 ORDER BY number LIMIT 128`, [after]);
      if (!rows.length) break;
      for (const row of rows) await writer.append({ Type: 0, Path: row.path == null ? null : decodeNativeTextBytes(row.path, 'runtime') });
      after = rows[rows.length - 1].number;
    }
  }catch(error){errors.push(error);}
  try{await session.client.query(`DROP TABLE ${temporary}`);}
  catch(error){errors.push(error);onDropFailure(error);}
  if(errors.length)throw operationFailure(errors,'The playlist text parser failed to close.');
}
async function parseXml(source: AsyncIterable<string>, writer: PlaylistMemberWriter){
  const cursor=new StreamCursor(source,{allowInternalDtd:true}),stack: string[]=[],namespaces: XmlNamespaces[]=[];let root=false,ended=false,head=false,wrongRoot=false;
  const errors=[];
  try{for(;;){const token=await cursor.readToken();if(token.type==='eof'){if(stack.length)throw new XmlError('Unexpected end of file.');break;}
    if(token.type==='comment'||token.type==='processing-instruction')continue;
    if(token.type==='doctype'){if(root)throw new XmlError('A document type must precede the root element.');continue;}
    if(token.type==='text'){if(!stack.length&&clrTrim(token.value))throw new XmlError('Data at the root level is invalid.');continue;}
    if(token.type==='end'){if(stack.at(-1)!==token.name)throw new XmlError('An XML closing tag does not match.');stack.pop();namespaces.pop();if(!stack.length)ended=true;continue;}
    if(!root){root=true;wrongRoot=token.name!=='smil'||Boolean(token.attributes.xmlns);}
    else if(ended)throw new XmlError('There are multiple root elements.');
    const inherited=namespaces.at(-1)??{},current=cursor.namespacesFor(token,inherited);
    if(stack.length===1&&token.name==='head'&&!current[''])head=true;
    if(stack.length===3&&stack[0]==='smil'&&stack[1]==='body'&&stack[2]==='seq'&&token.name==='media'&&!current[''])await writer.append({Type:0,Path:unescapePlaylistXml(token.attributes.src)});
    if(!token.empty){stack.push(token.name);namespaces.push(current);}else if(!stack.length)ended=true;
  }
  if(!root)throw new XmlError('Root element is missing.');if(wrongRoot||!head)throw new TypeError('Object reference not set to an instance of an object.');
  }catch(error){errors.push(error);}
  try{await cursor.close();}catch(error){errors.push(error);}
  if(errors.length)throw operationFailure(errors,'The playlist XML parser failed to close.');
}
/** Freeze the bytes once for charset detection, then parse into SQL before any
 * path resolution. Whole-document parser failures therefore publish no links. */
export async function parsePlaylistMemberRelation(source: StorageBytes, {
  extension, linkedChildren, session, parentId, spoolRoot, fileSystem
}: PlaylistMemberSourceOptions) {
  if(typeof spoolRoot!=='string'||!path.isAbsolute(spoolRoot))throw new TypeError('Playlist parsing requires a state-owned spool root.');
  if (!fileSystem) throw new TypeError('Playlist parsing requires storage access for the spool.');
  const owner=ownStorageDirectory(fileSystem,spoolRoot);fileSystem=owner.fileSystem;
  const filename=path.join(spoolRoot,`playlist-read-${randomUUID()}.tmp`),detector=createNativeCharsetStreamDetector();
  let file: Awaited<ReturnType<PlaylistSpoolFileSystem['open']>> | undefined, writer: PlaylistMemberWriter | undefined;
  let result: unknown, dropFailure: unknown, closed=false,hasShiftControls=false,finishing=false,dropFailed=false;const errors=[];
  try{
    file=await fileSystem.open(filename,'wx');
    let inputBytes = 0;
    for await(const chunk of source){
      inputBytes += chunk.byteLength;
      if (inputBytes > 256 * 1024 * 1024) throw new RangeError('Playlist exceeds the input spool byte limit.');
      const bytes=Buffer.from(chunk);detector.append(bytes);hasShiftControls ||= bytes.includes(0x1b)||bytes.includes(0x0e)||bytes.includes(0x0f);
      for(let offset=0;offset<bytes.length;){const result=await file.write(bytes.subarray(offset));
        if(!result.bytesWritten)throw new Error('The playlist input spool write made no progress.');offset+=result.bytesWritten;}}
    await file.close();closed=true;const detected=detector.finish().details?.[0];
    const encoding=['.wpl','.zpl'].includes(extension)?'utf-8':detected?.encoding&&detected.confidence>=Math.fround(0.5)?detected.encoding:'utf-8';
    const text=decodeNativeTextStream(fileSystem.createReadStream(filename),{encoding,hasShiftControls});
    writer=await linkedChildren.createWriter({session,parentId});
    if(['.wpl','.zpl'].includes(extension))await parseXml(text,writer);else await parseText(text,extension,session,writer,error=>{dropFailed=true;dropFailure=error;});
    finishing=true;result=await writer.finish();
  }catch(error){errors.push(error);if(writer&&!finishing)try{await writer.abort();}catch(error){errors.push(error);}}
  finally{
    // Retire a connection with an uncertain parser TEMP table only after the
    // member writer has had its own opportunity to drain and drop its table.
    if(dropFailed)session.discardConnection(dropFailure);
    if(file&&!closed)try{await file.close();}catch(error){errors.push(error);}
    if(file)try{await fileSystem.rm(filename,{force:true});}catch(error){errors.push(error);}
    try{await owner.close();}catch(error){errors.push(error);}
  }
  // A completed SQL relation is still ours if spool cleanup prevents it from
  // reaching the caller. Release it on the same checked-out session.
  if(errors.length&&result!==undefined)try{await linkedChildren.release(result,{session});}catch(error){errors.push(error);}
  if(errors.length)throw operationFailure(errors,'The playlist source failed to close.');
  return result;
}
