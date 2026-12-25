import path from 'node:path';
import { ownStorageDirectory } from '@mediamanager/plugin-sdk/storage/ownership';
import {randomUUID} from 'node:crypto';
import {createNativeCharsetStreamDetector} from '@mediamanager/plugin-sdk/core/native-charset';
import {clrTrim} from '@mediamanager/plugin-sdk/metadata/whitespace';
import {decodeNativeTextStream} from '@mediamanager/plugin-sdk/metadata/native-text-stream';
import {StreamCursor} from '@mediamanager/plugin-sdk/metadata/xml-cursor';
import {XmlError} from '@mediamanager/plugin-sdk/core/xml';
import { operationFailure } from '@mediamanager/plugin-sdk/core/operation-failure';
import type { XmlNamespaces } from '@mediamanager/plugin-sdk/core/xml';
import type { StorageBytes } from '@mediamanager/plugin-sdk/storage/contracts';
import type { StorageFileSystem } from '@mediamanager/plugin-sdk/storage/files';
import type { PluginMemberSession, PluginMemberWriter } from '@mediamanager/plugin-sdk/metadata/member-links';

export type PlaylistSpoolFileSystem = Pick<StorageFileSystem, 'open' | 'createReadStream' | 'rm'> & Partial<Pick<StorageFileSystem, 'retainDirectory'>>;
interface PlaylistMemberSourceOptions {
  extension: string;
  session: PluginMemberSession;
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
async function parseText(source: AsyncIterable<string>, extension: string, session: PluginMemberSession, writer: PluginMemberWriter) {
  await session.withIndex(extension === '.pls' ? 'ordered' : 'unique', async index => {
    let first = true, extended = false, header = false;
    for await (const line of lines(source)) {
      if (first) {
        first = false;
        if (index.kind === 'ordered') { header = line === '[playlist]'; continue; }
        extended = line === '#EXTM3U';
        if (extended) continue;
      }
      if (index.kind === 'ordered') {
        if (!header) continue;
        const prefix = ['File', 'Title', 'Length'].find(key => line.startsWith(key));
        if (!prefix) continue;
        const equals = line.indexOf('='), contents = line.slice(equals + 1);
        if (prefix === 'Title' && !contents) continue;
        const raw = line.slice(prefix.length, equals);
        const position = equals >= prefix.length && /^[+-]?\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : -1;
        await index.put(position, prefix === 'File' ? contents : undefined);
      } else if (!extended) {
        if (!line.startsWith('#')) await writer.append({ Type: 0, Path: line });
      } else {
        if (/^#EXT-X-VERSION:\d$/u.test(line)) throw new SyntaxError('Playlist appears to be a HLS playlist. Use the HLS parser instead.');
        if (/^#EXTINF:(-?\d*),(.*)$/u.test(line) || /^#(EXTALB|EXTART):(.*)$/u.test(line)) continue;
        const property = /^#(EXT.*):(.*)$/u.exec(line);
        if (property) {
          if (!await index.insert(property[1])) throw new TypeError('An item with the same key has already been added.');
          continue;
        }
        if (/^#(?!EXT)/u.test(line)) continue;
        await writer.append({ Type: 0, Path: decodeM3uPath(line) });
        await index.clear();
      }
    }
    if (first && index.kind !== 'ordered') throw new RangeError('Index was out of range.');
    if (index.kind === 'ordered') {
      for await (const value of index.values()) await writer.append({ Type: 0, Path: value });
    }
  });
}
async function parseXml(source: AsyncIterable<string>, writer: PluginMemberWriter){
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
  extension, session, parentId, spoolRoot, fileSystem
}: PlaylistMemberSourceOptions) {
  if(typeof spoolRoot!=='string'||!path.isAbsolute(spoolRoot))throw new TypeError('Playlist parsing requires a state-owned spool root.');
  if (!fileSystem) throw new TypeError('Playlist parsing requires storage access for the spool.');
  const owner=ownStorageDirectory(fileSystem,spoolRoot);fileSystem=owner.fileSystem;
  const filename=path.join(spoolRoot,`playlist-read-${randomUUID()}.tmp`),detector=createNativeCharsetStreamDetector();
  let file: Awaited<ReturnType<PlaylistSpoolFileSystem['open']>> | undefined, writer: PluginMemberWriter | undefined;
  let result: unknown, closed=false,hasShiftControls=false,finishing=false;const errors=[];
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
    writer=await session.createWriter(parentId);
    if(['.wpl','.zpl'].includes(extension))await parseXml(text,writer);else await parseText(text,extension,session,writer);
    finishing=true;result=await writer.finish();
  }catch(error){errors.push(error);if(writer&&!finishing)try{await writer.abort();}catch(error){errors.push(error);}}
  finally{
    if(file&&!closed)try{await file.close();}catch(error){errors.push(error);}
    if(file)try{await fileSystem.rm(filename,{force:true});}catch(error){errors.push(error);}
    try{await owner.close();}catch(error){errors.push(error);}
  }
  // A completed SQL relation is still ours if spool cleanup prevents it from
  // reaching the caller. Release it on the same checked-out session.
  if(errors.length&&result!==undefined)try{await session.release(result);}catch(error){errors.push(error);}
  if(errors.length)throw operationFailure(errors,'The playlist source failed to close.');
  return result;
}
