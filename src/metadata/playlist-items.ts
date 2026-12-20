import path from 'node:path';
import { detectNativeCharset } from '../core/native-charset.js';
import { decodeNativeText, decodeNativeTextEncoding } from '../core/native-text.js';
import { newNativeItemEntity, releaseNativeItemLinks } from '../library/native-item-entity.js';
import { nativeDirectoryName, nativeFileName } from '../library/native-path.js';
import { probeFileChanged } from '../storage/probe-lifecycle.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { child, readXml } from '../core/xml.js';
import { MetadataImageAssets } from './image-assets.js';
import { StorageError } from '../storage/errors.js';
import { decodeM3uPath, parsePlaylistMemberRelation, unescapePlaylistXml } from './playlist-member-source.js';
import { failureProperty, operationFailure } from '../core/operation-failure.js';
import type { ImageAssetFileSystem } from './image-assets.js';
import type { PlaylistMemberSession, PlaylistMemberStore, PlaylistMemberWriter, PlaylistSpoolFileSystem } from './playlist-member-source.js';
import type { VirtualFileSystem } from '../storage/vfs.js';

type Awaitable<Value> = Value | PromiseLike<Value>;
interface PlaylistItem {
  Path: string | null;
  IsFileProtocol?: boolean | null;
  DateModified?: string | null;
}
interface PlaylistPathContext {
  playlistLibraryRoots(): Awaitable<readonly string[]>;
  playlistFileExists(path: string | null | undefined): Awaitable<boolean>;
  findMetadataItemByPath(path: string, isFolder: null): Awaitable<{ Id: string } | null | undefined>;
}
interface PlaylistProviderContext extends Partial<PlaylistPathContext> {
  fileSystem?: PlaylistSpoolFileSystem;
  spoolRoot?: string | null;
  localPath?: string | null;
  localRoot?: string | null;
  accessPath?: string | null;
}
interface PlaylistStore extends PlaylistMemberStore {
  withSession<Result>(operation: (session: PlaylistMemberSession) => Awaitable<Result>): Awaitable<Result>;
  pages(links: unknown, options: { session: PlaylistMemberSession }): AsyncIterable<readonly { Path?: string | null }[]>;
  flushReleases(): unknown;
}
interface PlaylistProviderOptions {
  fileSystem?: ImageAssetFileSystem & PlaylistSpoolFileSystem;
  vfs?: Pick<VirtualFileSystem, 'stat' | 'openRead'>;
  linkedChildren?: PlaylistStore;
  spoolRoot?: string | null;
}

const playlistNativeType = 'MediaBrowser.Controller.Playlists.Playlist';
export const playlistFileExtensions = Object.freeze(['.m3u', '.m3u8', '.pls', '.wpl', '.zpl']);
const supported = new Set<string>(playlistFileExtensions);

const windowsPath = (value: string | null | undefined) => /^[A-Za-z]:[\\/]|^\\\\/u.test(value ?? '');

function extension(value: string | null | undefined) {
  const name = nativeFileName(value, { windows: windowsPath(value) });
  if (typeof name !== 'string') return '';
  const dot = name.lastIndexOf('.');
  return dot < 0 || dot === name.length - 1 ? '' : name.slice(dot);
}

function lines(value: string) {
  // StringSplitOptions.RemoveEmptyEntries runs before Select(Trim), so a line
  // containing only whitespace survives as an empty parsed entry.
  return value.split(/\r|\n/u).filter(line => line.length > 0).map(line => line.trim());
}

export function parseM3uPlaylist(value: string) {
  const source = lines(value);
  if (!source.length) throw new RangeError('Index was out of range.');
  if (source[0] !== '#EXTM3U') return source.filter(line => !line.startsWith('#'));
  source.shift();
  if (source.some(line => /^#EXT-X-VERSION:\d$/u.test(line))) {
    throw new SyntaxError('Playlist appears to be a HLS playlist. Use the HLS parser instead.');
  }
  const result = [];
  let custom = new Set<string>();
  for (const line of source) {
    if (/^#EXTINF:(-?\d*),(.*)$/u.test(line) || /^#(EXTALB|EXTART):(.*)$/u.test(line)) continue;
    const property = /^#(EXT.*):(.*)$/u.exec(line);
    if (property) {
      if (custom.has(property[1])) throw new TypeError('An item with the same key has already been added.');
      custom.add(property[1]); continue;
    }
    if (/^#(?!EXT)/u.test(line)) continue;
    result.push(decodeM3uPath(line));
    custom = new Set();
  }
  return result;
}

function plsNumber(line: string, prefix: string) {
  const equals = line.indexOf('=');
  if (equals < prefix.length) return -1;
  const value = line.slice(prefix.length, equals);
  return /^[+-]?\d+$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : -1;
}

export function parsePlsPlaylist(value: string) {
  const source = lines(value);
  if (!source.length || source[0] !== '[playlist]') return [];
  const entries = new Map<number, { number: number; path: string | null }>();
  for (const line of source) {
    let prefix;
    if (line.startsWith('File')) prefix = 'File';
    else if (line.startsWith('Title')) prefix = 'Title';
    else if (line.startsWith('Length')) prefix = 'Length';
    else continue;
    const equals = line.indexOf('='), contents = line.slice(equals + 1);
    if (prefix === 'Title' && !contents) continue;
    const number = plsNumber(line, prefix);
    let entry = entries.get(number);
    if (!entry) entries.set(number, entry = { number, path: null });
    if (prefix === 'File') entry.path = contents;
  }
  return [...entries.values()].sort((left, right) => left.number - right.number).map(entry => entry.path);
}

function nullReference(): never { throw new TypeError('Object reference not set to an instance of an object.'); }

function readPlaylistXml(value: string) {
  // XDocument.Parse accepts internal entities. Keep that observable behavior
  // without enabling external entity resolution in the shared NFO parser.
  const declaration = /<!DOCTYPE\s+[^\s>]+\s*\[([\s\S]*?)\]\s*>/iu.exec(value);
  if (!declaration) return readXml(value);
  const entities = new Map<string, string>();
  let remainder = declaration[1];
  const entity = /<!ENTITY\s+([A-Za-z_][\w.:-]*)\s+(?:"([^"]*)"|'([^']*)')\s*>/giu;
  remainder = remainder.replace(entity, (_, name: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
    entities.set(name, doubleQuoted ?? singleQuoted ?? ''); return '';
  });
  if (remainder.trim() || /\b(?:SYSTEM|PUBLIC)\b/iu.test(declaration[0])) throw new Error('Unsupported XML document type declaration.');
  let expanded = value.slice(0, declaration.index) + value.slice(declaration.index + declaration[0].length);
  let expandedChars = expanded.length;
  const maxPasses = Math.min(entities.size + 1, 32);
  for (let pass = 0; pass <= maxPasses; pass++) {
    let changed = false;
    expanded = expanded.replace(/&([A-Za-z_][\w.:-]*);/gu, (match, name: string) => {
      const replacement = entities.get(name);
      if (replacement === undefined) return match;
      if (pass === maxPasses) throw new Error('The XML entity contains a recursive reference.');
      changed = true;
      expandedChars += replacement.length;
      if (expandedChars > 10_000_000) throw new Error('The XML entity expansion limit was exceeded.');
      return replacement;
    });
    if (!changed) break;
    if (expanded.length > 10_000_000) throw new Error('The XML entity expansion limit was exceeded.');
  }
  return readXml(expanded);
}

export function parseWplPlaylist(value: string) {
  const root = readPlaylistXml(value);
  if (root.name !== 'smil' || root.attributes.xmlns) return nullReference();
  if (!child(root, 'head')) return nullReference();
  const result = [];
  for (const body of root.children.filter(node => node.name === 'body')) {
    for (const sequence of body.children.filter(node => node.name === 'seq')) {
      for (const media of sequence.children.filter(node => node.name === 'media')) {
        result.push(unescapePlaylistXml(media.attributes.src));
      }
    }
  }
  return result;
}

export function decodePlaylistText(bytes: Uint8Array, playlistExtension: string) {
  if (['.wpl', '.zpl'].includes(playlistExtension)) return decodeNativeText(bytes);
  const detected = detectNativeCharset(bytes, { stream: true }).details?.[0];
  const encoding = detected?.encoding && detected.confidence >= Math.fround(0.5) ? detected.encoding : 'utf-8';
  return decodeNativeTextEncoding(bytes, encoding);
}

export function parsePlaylist(bytes: Uint8Array, playlistExtension: string) {
  const value = decodePlaylistText(bytes, playlistExtension);
  if (['.m3u', '.m3u8'].includes(playlistExtension)) return parseM3uPlaylist(value);
  if (playlistExtension === '.pls') return parsePlsPlaylist(value);
  if (['.wpl', '.zpl'].includes(playlistExtension)) return parseWplPlaylist(value);
  return [];
}

export function makeNativeAbsolutePath(folderPath: string | null | undefined, filePath: string): string;
export function makeNativeAbsolutePath(folderPath: string | null | undefined, filePath: string | null | undefined): string | null | undefined;
export function makeNativeAbsolutePath(folderPath: string | null | undefined, filePath: string | null | undefined) {
  if (filePath == null || String(filePath).trim() === '') return filePath;
  const windows = windowsPath(folderPath) || windowsPath(filePath), api = windows ? path.win32 : path.posix;
  if (api.isAbsolute(filePath) && (!windows || filePath[0] !== '\\')) return filePath;
  if (filePath.startsWith('\\\\')) return filePath;
  const relative = filePath[0] === '\\' ? filePath.slice(1) : filePath;
  try { return typeof folderPath === 'string' ? api.resolve(folderPath, relative) : filePath; }
  catch { return filePath; }
}

async function resolvePlaylistPath(itemPath: string | null | undefined, playlistPath: string | null, roots: readonly string[], context: PlaylistPathContext) {
  let candidate = makeNativeAbsolutePath(nativeDirectoryName(playlistPath, { windows: windowsPath(playlistPath) }), itemPath);
  if (candidate == null) return nullReference();
  const exists = (filename: string) => {
    const key = ordinalIgnoreCaseKey(filename);
    return roots.some(root => isWithinPlaylistRoot(key, root)) && context.playlistFileExists(filename);
  };
  if (!await exists(candidate)) {
    let found = false;
    for (const form of ['NFC', 'NFD']) {
      let normalized;
      try {
        if (candidate.normalize(form) === candidate) continue;
        normalized = candidate.normalize(form);
      } catch { return null; }
      if (await exists(normalized)) { candidate = normalized; found = true; break; }
    }
    if (!found) return null;
  }
  const found = await context.findMetadataItemByPath(candidate, null);
  return found ? { ItemId: found.Id, Type: 'Manual' as const } : null;
}

export function isWithinPlaylistRoot(candidateKey: string, root: string) {
  const api = windowsPath(root) ? path.win32 : path.posix;
  if (!api.isAbsolute(root) || !api.isAbsolute(candidateKey) || windowsPath(candidateKey) !== windowsPath(root)) return false;
  const rootKey = api.normalize(ordinalIgnoreCaseKey(root));
  const candidate = api.normalize(candidateKey);
  const prefix = rootKey.endsWith(api.sep) ? rootKey : rootKey + api.sep;
  return candidate === rootKey || candidate + api.sep === rootKey || candidate.startsWith(prefix);
}

function hasPlaylistPathContext(context: PlaylistProviderContext): context is PlaylistProviderContext & PlaylistPathContext {
  return typeof context.playlistLibraryRoots === 'function' && typeof context.playlistFileExists === 'function'
    && typeof context.findMetadataItemByPath === 'function';
}
function missingSource(error: unknown) {
  const code = failureProperty(error, 'code');
  return code === 'not-found' || code === 'ENOENT' || code === 'ENOTDIR';
}
export function createPlaylistItemsPlugin({ fileSystem, vfs, linkedChildren, spoolRoot }: PlaylistProviderOptions = {}) {
  const media = () => { if (!vfs) throw new StorageError('unmapped-path', 'External playlist metadata requires mapped media storage.'); return vfs; };
  const requireLinks = () => {
    if (!linkedChildren) throw new TypeError('Playlist metadata requires the runtime SQL link importer.');
    return linkedChildren;
  };
  const localAssets = (context: PlaylistProviderContext) => {
    if (!context.localRoot) throw new TypeError('State-local playlists require an authorized state root.');
    return new MetadataImageAssets({ fileSystem, stateRoots: [context.localRoot] });
  };
  const stat = (itemPath: string, context: PlaylistProviderContext) => context.localPath ? localAssets(context).stat(context.localPath)
    : media().stat(context.accessPath ?? itemPath);
  const getMetadata = async (item: PlaylistItem, context: PlaylistProviderContext = {}) => {
    const resultItem = newNativeItemEntity(playlistNativeType);
    resultItem.Path = item.Path;
    const itemExtension = extension(item.Path).toLowerCase();
    const itemPath = item.Path;
    if (!itemExtension || itemPath == null) return { Item: resultItem, HasMetadata: false };
    const accessPath = context.accessPath ?? itemPath;
    let directory = false;
    try { directory = (await stat(itemPath, context)).kind === 'directory'; }
    catch (error) { if (!missingSource(error)) directory = false; }
    if (directory || !supported.has(itemExtension)) return { Item: resultItem, HasMetadata: false };
    if (!hasPlaylistPathContext(context)) throw new TypeError('Playlist item metadata requires authoritative library path context.');
    const roots=await context.playlistLibraryRoots();
    const handle=await(context.localPath?localAssets(context).openRead(context.localPath):media().openRead(accessPath));
    const errors = [];
    let hasMetadata = false;
    try {
      const links = requireLinks();
      await links.withSession(async session => {
        let parsed: unknown, writer: PlaylistMemberWriter | undefined, finishing = false;
        try {
          parsed = await parsePlaylistMemberRelation(handle.stream, { extension: itemExtension, linkedChildren: links, session,
            parentId: resultItem.Id, spoolRoot: context.spoolRoot ?? spoolRoot, fileSystem: context.fileSystem ?? fileSystem });
          writer = await links.createWriter({ session, parentId: resultItem.Id });
          for await (const page of links.pages(parsed, { session })) for (const row of page) {
            const linked = await resolvePlaylistPath(row.Path, item.Path, roots, context);
            if (linked) await writer.append(linked);
          }
          if (writer.count) { finishing = true; resultItem.LinkedChildren = await writer.finish(); hasMetadata = true; }
        } catch (error) { errors.push(error); }
        finally {
          if (!finishing) try { await writer?.abort(); } catch (error) { errors.push(error); }
          try { if (parsed !== undefined) await links.release(parsed, { session }); } catch (error) { errors.push(error); }
        }
      });
    } catch (error) { errors.push(error); }
    try { await handle.close(); } catch (error) { errors.push(error); }
    if (errors.length) try { releaseNativeItemLinks(resultItem); } catch (error) { errors.push(error); }
    try { await requireLinks().flushReleases(); }
    catch (error) {
      const undelivered = errors.length === 0;
      errors.push(error);
      if (undelivered) {
        try { releaseNativeItemLinks(resultItem); } catch (error) { errors.push(error); }
        try { await requireLinks().flushReleases(); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length) throw operationFailure(errors, 'The playlist metadata operation failed.');
    return { Item: resultItem, HasMetadata: hasMetadata,
      OrderedPlaylistMembers: hasMetadata && ['.m3u', '.m3u8'].includes(itemExtension) };
  };
  const provider = {
    id: 'PlaylistItemsProvider', name: 'Playlist Item Provider', kind: 'local', itemTypes: ['Playlist'],
    order: 100, forced: true, getMetadata,
    async hasChanged(item: PlaylistItem, context: PlaylistProviderContext = {}) {
      if (!item.Path || !item.IsFileProtocol) return false;
      try {
        const info = await stat(item.Path, context);
        return info.kind === 'file' && probeFileChanged(item, info.modified);
      } catch (error) { if (missingSource(error)) return false; throw error; }
    }
  };
  return { id: 'playlist-items', name: 'Playlist Item Provider', providers: [provider], getMetadata };
}
