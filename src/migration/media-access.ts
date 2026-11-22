import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { parseLosslessJson } from '../core/json.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresRowsOptions } from '../database/postgres-contracts.js';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { identityPathStyle } from '../storage/uri.js';

const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const digest = /^[0-9a-f]{64}$/u;
const integer = /^(?:0|[1-9][0-9]*)$/u;
const stateAssetId = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const originalTextSubtitleCodecs = {
  ass: new Set(['ass']),
  srt: new Set(['srt', 'subrip']),
  // FFmpeg reports SSA files as the ASS codec; Jellyfin selects the parser from the external filename.
  ssa: new Set(['ass', 'ssa']),
  smi: new Set(['sami']),
  vtt: new Set(['vtt', 'webvtt']),
};
type TextSubtitleFormat = keyof typeof originalTextSubtitleCodecs;
interface RangeExpectation { start: string; end: string; sha256: string }
interface ByteExpectation { bytes: string; sha256: string; range?: RangeExpectation }
type NativeMediaSidecar = { identityPath: string; expected: ByteExpectation } & (
  | { kind: 'subtitle'; streamIndex: number }
  | { kind: 'nfo' }
);
interface NativeMediaItem {
  itemId: string;
  identityPath: string;
  identityRoot: string;
  expected: ByteExpectation & { range: RangeExpectation };
  sidecars: NativeMediaSidecar[];
}
interface MediaAccessDatabase {
  rows(table: string, options: PostgresRowsOptions): readonly object[] | PromiseLike<readonly object[]>;
}
interface NativeMediaVerificationOptions {
  database: MediaAccessDatabase;
  baseUrl: string | URL;
  accessToken: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}
type MediaAccessReference = { itemId: string; identityPath: string; sidecars: number };
type MediaAccessDeclaration = { declarationValid: true; accessVerified: false; scope: 'explicit-items'; references: MediaAccessReference[] };
type RequestRecord = {
  route: string; status: number; range?: string; contentType: string | null;
  contentLength: string | null; contentRange: string | null;
};
type DirectoryRequirement = { path: string; type: 'File' | 'Directory' };
type DirectoryObservation = { directory: string; required: DirectoryRequirement[] };
type Observation = { verified: boolean; status?: number; error?: unknown };
type ByteDigest = { bytes: string; sha256: string; matched: boolean };
type ByteObservation = Observation & Partial<ByteDigest>;
type DirectoryResult = Observation & {
  directory?: string;
  entries?: { Name: unknown; Path: unknown; Type: unknown }[];
};
type SidecarResult = ByteObservation & {
  kind: NativeMediaSidecar['kind'];
  identityPath: string;
  format: TextSubtitleFormat | 'nfo' | undefined;
  access?: 'native-filesystem';
  regularFile?: true;
  resolvedWithinRoot?: true;
};
export interface MediaItemResult {
  itemId: string;
  identityPath: string;
  enumeration: DirectoryResult[];
  playbackInfo: Observation & { body?: unknown };
  original: ByteObservation;
  range: ByteObservation;
  sidecars: SidecarResult[];
  verified: boolean;
}

function fail(message: string): never { throw new TypeError(`Invalid media access plan: ${message}`); }
const keys = (value: unknown, allowed: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail('unknown or missing declaration object');
  return Object(value);
};
function fields(value: unknown): Record<string, unknown> {
  if (value == null) throw new TypeError('Native observation is missing its data');
  return Object(value);
}
function observedText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Native observation is missing its text value');
  return value;
}
const pathApi = (value: string) => identityPathStyle(value) === 'windows' ? path.win32 : path.posix;
const pathKey = (value: string) => {
  const api = pathApi(value); let normalized = api.normalize(value);
  if (normalized.length > api.parse(normalized).root.length) normalized = normalized.replace(/[\\/]+$/u, '');
  return api === path.win32 ? ordinalIgnoreCaseKey(normalized) : normalized;
};
function absolute(value: unknown): string {
  if (typeof value !== 'string' || !value || /[\0\r\n]/u.test(value) || /(^|[\\/])\.\.?([\\/]|$)/u.test(value)
    || !pathApi(value).isAbsolute(value) || value.includes('://')) fail('identity paths must be absolute filesystem paths without traversal');
  if ((pathApi(value) === path.win32 || /^[\\/]{2}/u.test(value))
    && !/^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)(?![?.][\\/])[^\\/]+[\\/][^\\/]+)/u.test(value)) fail('Windows identities require a drive or UNC share');
  return value;
}
function contains(root: string, filename: string): boolean {
  const api = pathApi(root);
  if (pathApi(filename) !== api) return false;
  const rootKey = pathKey(root), fileKey = pathKey(filename);
  if (fileKey === rootKey) return false;
  const separator = rootKey.endsWith(api.sep) ? '' : api.sep;
  return fileKey.startsWith(rootKey + separator);
}
function isTextSubtitleFormat(value: string): value is TextSubtitleFormat {
  return Object.hasOwn(originalTextSubtitleCodecs, value);
}
function originalTextSubtitleFormat(filename: string): TextSubtitleFormat | undefined {
  const extension = pathApi(filename).extname(filename).slice(1).toLowerCase();
  return isTextSubtitleFormat(extension) ? extension : undefined;
}
const movieType = 'MediaBrowser.Controller.Entities.Movies.Movie';

function changeExtension(filename: string, extension: string): string {
  const api = pathApi(filename);
  const separator = api === path.win32 ? Math.max(filename.lastIndexOf('\\'), filename.lastIndexOf('/')) : filename.lastIndexOf('/');
  const dot = filename.lastIndexOf('.');
  return `${dot > separator ? filename.slice(0, dot) : filename}${extension}`;
}
function nativeNfoPaths(row: Record<string, unknown>): string[] {
  const filename = row.Path;
  if (typeof filename !== 'string') throw new TypeError('Native item path is missing');
  const api = pathApi(filename);
  const paths: string[] = [];
  if (row.IsInMixedFolder === false && row.Type === movieType) paths.push(api.join(api.dirname(filename), 'movie.nfo'));
  paths.push(changeExtension(filename, '.nfo'));
  return paths.filter((candidate, index) => paths.findIndex(value => pathKey(value) === pathKey(candidate)) === index);
}
function nativeNfoPath(row: Record<string, unknown>, filename: string): boolean {
  return nativeNfoPaths(row).some(candidate => pathKey(candidate) === pathKey(filename));
}
function expectation(input: unknown, requireRange: true): ByteExpectation & { range: RangeExpectation };
function expectation(input: unknown, requireRange?: false): ByteExpectation;
function expectation(input: unknown, requireRange = false): ByteExpectation {
  const value = keys(input, ['bytes', 'sha256', 'range']);
  if (typeof value.bytes !== 'string' || !integer.test(value.bytes) || BigInt(value.bytes) > 9223372036854775807n
    || typeof value.sha256 !== 'string' || !digest.test(value.sha256)) fail('byte counts and SHA-256 are required');
  if (requireRange && !value.range) fail('media requires an explicit range expectation');
  const expected: ByteExpectation = { bytes: value.bytes, sha256: value.sha256 };
  if (value.range) {
    const range = keys(value.range, ['start', 'end', 'sha256']);
    const { start, end, sha256 } = range;
    if (typeof start !== 'string' || !integer.test(start) || typeof end !== 'string' || !integer.test(end) || typeof sha256 !== 'string'
      || !digest.test(sha256) || BigInt(start) > BigInt(end) || BigInt(end) >= BigInt(value.bytes)) fail('invalid byte range expectation');
    expected.range = { start, end, sha256 };
  }
  return expected;
}

/** Validate declarations against current native rows. This performs no access and never verifies a migration. */
async function inspectMediaAccessPlan(input: unknown, database: MediaAccessDatabase): Promise<{
  declaration: MediaAccessDeclaration; items: NativeMediaItem[];
}> {
  const plan = keys(input, ['scope', 'items']);
  if (plan.scope !== 'explicit-items' || !Array.isArray(plan.items)) fail('scope must be explicit-items with an items array');
  const seen = new Set<string>(), references: MediaAccessReference[] = [], items: NativeMediaItem[] = [];
  const declarations: readonly unknown[] = plan.items;
  for (const value of declarations) {
    const item = keys(value, ['itemId', 'identityPath', 'identityRoot', 'enumeration', 'read', 'expected', 'sidecars']);
    const { itemId } = item;
    if (typeof itemId !== 'string' || !guid.test(itemId) || seen.has(itemId.toLowerCase())) fail('invalid or duplicate item ID');
    seen.add(itemId.toLowerCase());
    const identityPath = absolute(item.identityPath), identityRoot = absolute(item.identityRoot);
    if (!contains(identityRoot, identityPath)) fail('media is outside its identity root');
    const enumeration = keys(item.enumeration, ['kind', 'root']), read = keys(item.read, ['kind']);
    if (enumeration.kind !== 'native-filesystem' || enumeration.root !== identityRoot || read.kind !== 'native-local-media-proxy') fail('unsupported enumeration or read scheme');
    const expected = expectation(item.expected, true);
    if (!Array.isArray(item.sidecars)) fail('sidecars must be explicit, including an empty array');
    const selected = (await database.rows('BaseItems', { where: { Id: itemId } }))[0];
    if (!selected) fail('original item ID or Path differs from current native state');
    const row = fields(selected);
    if (row.Id !== itemId || row.Path !== identityPath) fail('original item ID or Path differs from current native state');
    const data = row.Data ? fields(parseLosslessJson(observedText(row.Data))) : {};
    if (row.IsFolder || row.IsVirtualItem || (row.MediaType !== 'Audio' && row.MediaType !== 'Video') || data.IsShortcut
      || data.VideoType && data.VideoType !== 'VideoFile' && data.VideoType !== 0) fail('only concrete filesystem audio/video files are supported');
    const streams = await database.rows('MediaStreamInfos', { where: { ItemId: itemId } });
    const sidecarPaths = new Set<string>(), sidecars: NativeMediaSidecar[] = [];
    const declaredSidecars: readonly unknown[] = item.sidecars;
    for (const value of declaredSidecars) {
      const kind = failureProperty(value, 'kind');
      if (kind !== 'subtitle' && kind !== 'nfo') fail('unsupported sidecar scheme');
      const sidecar = keys(value, kind === 'subtitle' ? ['kind', 'identityPath', 'streamIndex', 'read', 'expected']
        : ['kind', 'identityPath', 'read', 'expected', 'stateAssetId']);
      const filename = absolute(sidecar.identityPath), read = keys(sidecar.read, ['kind']);
      const expected = expectation(sidecar.expected);
      if (!contains(identityRoot, filename) || sidecarPaths.has(pathKey(filename)) || pathKey(filename) === pathKey(identityPath)) fail('duplicate or out-of-root sidecar');
      sidecarPaths.add(pathKey(filename));
      if (kind === 'subtitle') {
        const format = originalTextSubtitleFormat(filename), { streamIndex } = sidecar;
        if (row.MediaType !== 'Video' || read.kind !== 'native-subtitle-original' || !format
          || typeof streamIndex !== 'number' || !Number.isInteger(streamIndex) || streamIndex < 0) fail('unsupported sidecar scheme');
        if (!streams.some(value => {
          const stream = fields(value);
          return stream.StreamType === 2 && stream.IsExternal && stream.StreamIndex === streamIndex
            && typeof stream.Path === 'string' && stream.Path && pathKey(stream.Path) === pathKey(filename)
            && typeof stream.Codec === 'string' && originalTextSubtitleCodecs[format].has(stream.Codec.toLowerCase());
        })) fail('subtitle is not the saved external stream');
        sidecars.push({ kind, identityPath: filename, streamIndex, expected });
      } else {
        if (row.MediaType !== 'Video' || read.kind !== 'native-filesystem-sidecar'
          || (sidecar.stateAssetId != null && (typeof sidecar.stateAssetId !== 'string' || !stateAssetId.test(sidecar.stateAssetId)))
          || !nativeNfoPath(row, filename)) fail('unsupported sidecar scheme');
        sidecars.push({ kind, identityPath: filename, expected });
      }
    }
    references.push({ itemId, identityPath, sidecars: sidecars.length });
    items.push({ itemId, identityPath, identityRoot, expected, sidecars });
  }
  return { declaration: { declarationValid: true, accessVerified: false, scope: plan.scope, references }, items };
}

export async function validateMediaAccessPlan(plan: unknown, database: MediaAccessDatabase): Promise<MediaAccessDeclaration> {
  return (await inspectMediaAccessPlan(plan, database)).declaration;
}

async function readDigest(response: Response, expected: ByteExpectation, signal?: AbortSignal) {
  const hash = createHash('sha256'); let bytes = 0n;
  try {
    const body: AsyncIterable<Uint8Array> | readonly Uint8Array[] = response.body ?? [];
    for await (const chunk of body) {
      signal?.throwIfAborted(); bytes += BigInt(chunk.length);
      if (bytes > BigInt(expected.bytes)) throw new Error('Response exceeds the declared byte count');
      hash.update(chunk);
    }
    const sha256 = hash.digest('hex');
    return { bytes: bytes.toString(), sha256, matched: bytes === BigInt(expected.bytes) && sha256 === expected.sha256 };
  } finally { if (response.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
}

async function readNativeFile(filename: string, root: string, expected: ByteExpectation, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Native sidecar is not a regular file');
  const [resolvedRoot, resolvedBefore] = await Promise.all([realpath(root), realpath(filename)]);
  if (!contains(resolvedRoot, resolvedBefore)) throw new Error('Native sidecar resolves outside its declared root');
  let handle: FileHandle;
  try {
    handle = await open(filename, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (failureProperty(error, 'code') === 'ELOOP') throw new Error('Native sidecar is not a regular file', { cause: error });
    throw error;
  }
  try {
    const [opened, afterOpen, resolvedAfterOpen] = await Promise.all([handle.stat({ bigint: true }), lstat(filename, { bigint: true }), realpath(filename)]);
    if (!opened.isFile() || !afterOpen.isFile() || afterOpen.isSymbolicLink()) throw new Error('Native sidecar is not a regular file');
    if (!contains(resolvedRoot, resolvedAfterOpen) || pathKey(resolvedBefore) !== pathKey(resolvedAfterOpen)) throw new Error('Native sidecar path changed or resolves outside its declared root');
    if (before.dev != null && before.ino != null && opened.dev != null && opened.ino != null
      && (before.dev !== opened.dev || before.ino !== opened.ino || opened.dev !== afterOpen.dev || opened.ino !== afterOpen.ino)) {
      throw new Error('Native sidecar identity changed while it was opened');
    }
    const hash = createHash('sha256'); let bytes = 0n, position = 0;
    for (;;) {
      signal?.throwIfAborted();
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead; bytes += BigInt(bytesRead);
      if (bytes > BigInt(expected.bytes)) throw new Error('Native sidecar exceeds the declared byte count');
      hash.update(buffer.subarray(0, bytesRead));
    }
    const [afterRead, pathAfterRead, resolvedAfterRead] = await Promise.all([handle.stat({ bigint: true }), lstat(filename, { bigint: true }), realpath(filename)]);
    if (!pathAfterRead.isFile() || pathAfterRead.isSymbolicLink() || !contains(resolvedRoot, resolvedAfterRead)
      || pathKey(resolvedAfterOpen) !== pathKey(resolvedAfterRead)) throw new Error('Native sidecar path changed during verification');
    if (opened.dev != null && opened.ino != null && (opened.dev !== afterRead.dev || opened.ino !== afterRead.ino
      || opened.dev !== pathAfterRead.dev || opened.ino !== pathAfterRead.ino)) throw new Error('Native sidecar identity changed during verification');
    const sha256 = hash.digest('hex');
    return { access: 'native-filesystem' as const, regularFile: true as const, resolvedWithinRoot: true as const, bytes: bytes.toString(), sha256,
      matched: bytes === BigInt(expected.bytes) && sha256 === expected.sha256,
      verified: bytes === BigInt(expected.bytes) && sha256 === expected.sha256 };
  } finally { await handle.close(); }
}

async function requireFirstNativeNfoCandidate(filename: string, candidates: readonly string[], signal?: AbortSignal): Promise<void> {
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (pathKey(candidate) === pathKey(filename)) return;
    let metadata: BigIntStats;
    try { metadata = await lstat(candidate, { bigint: true }); }
    catch (error) { if (failureProperty(error, 'code') === 'ENOENT') continue; throw error; }
    // Jellyfin's DirectoryService.GetFile ignores directories. Other existing entries occupy the earlier candidate path.
    if (metadata.isDirectory()) continue;
    throw new Error(`Declared native NFO is shadowed by Jellyfin's earlier candidate: ${candidate}`);
  }
  throw new Error('Declared native NFO is not a Jellyfin NFO candidate');
}

/** Observe the supplied restored Jellyfin endpoint. Results apply only to the explicit paths at this time. */
export async function verifyNativeMediaAccess(plan: unknown, {
  database, baseUrl, accessToken, signal, timeoutMs = 30000
}: NativeMediaVerificationOptions) {
  const { declaration, items: declaredItems } = await inspectMediaAccessPlan(structuredClone(plan), database);
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new TypeError('An explicit Jellyfin HTTP origin is required');
  if (typeof accessToken !== 'string' || !accessToken || /[\r\n"]/u.test(accessToken)) throw new TypeError('A Jellyfin access token is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('A positive request timeout is required');
  const records: RequestRecord[] = [];
  const items: MediaItemResult[] = [];
  const call = async (route: string, headers: { Range?: string } = {}) => {
    signal?.throwIfAborted();
    const response = await fetch(new URL(route, base), { headers: { Authorization: `MediaBrowser Token="${accessToken}"`, ...headers, Connection: 'close' }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    records.push({ route, status: response.status, ...(headers.Range ? { range: headers.Range } : {}), contentType: response.headers.get('content-type'),
      contentLength: response.headers.get('content-length'), contentRange: response.headers.get('content-range') });
    return response;
  };
  const observe = async <Result extends { verified: boolean }>(work: () => Promise<Result>) => {
    try { return await work(); }
    catch (error) {
      signal?.throwIfAborted();
      return { verified: false as const, error: failureProperty(error, 'message') };
    }
  };
  const bytes = async (route: string, expected: ByteExpectation, range?: RangeExpectation) => observe(async () => {
    const response = await call(route, range ? { Range: `bytes=${range.start}-${range.end}` } : {});
    const status = range ? 206 : 200;
    if (response.status !== status) { await response.body?.cancel(); return { verified: false, status: response.status }; }
    const actual = await readDigest(response, range ? { bytes: (BigInt(range.end) - BigInt(range.start) + 1n).toString(), sha256: range.sha256 } : expected, signal);
    const rangeMatched = !range || response.headers.get('content-range') === `bytes ${range.start}-${range.end}/${expected.bytes}`;
    return { ...actual, status, verified: actual.matched && rangeMatched };
  });
  const server = await observe(async () => {
    const response = await call('/System/Info');
    if (!response.ok) { await response.body?.cancel(); throw new Error(`System/Info returned ${response.status}`); }
    const info = fields(await response.json());
    return { verified: true, Id: info.Id, Version: info.Version, ProductName: info.ProductName };
  });
  for (const item of declaredItems) {
    const id = item.itemId.replaceAll('-', '');
    const row = (await database.rows('BaseItems', { where: { Id: item.itemId } }))[0];
    const files = [item.identityPath, ...item.sidecars.map(sidecar => sidecar.identityPath)];
    const directories = new Map<string, DirectoryObservation>();
    for (const filename of files) {
      const api = pathApi(filename); let entry = filename, type: DirectoryRequirement['type'] = 'File';
      for (;;) {
        const directory = api.dirname(entry);
        const existing = directories.get(pathKey(directory)) ?? { directory, required: [] };
        existing.required.push({ path: entry, type }); directories.set(pathKey(directory), existing);
        if (pathKey(directory) === pathKey(item.identityRoot)) break;
        if (directory === entry) throw new Error(`Media access path ${filename} is not contained in ${item.identityRoot}`);
        entry = directory; type = 'Directory';
      }
    }
    const enumeration: DirectoryResult[] = [];
    for (const { directory, required } of directories.values()) enumeration.push(await observe(async () => {
      const response = await call(`/Environment/DirectoryContents?path=${encodeURIComponent(directory)}&includeFiles=true&includeDirectories=true`);
      if (!response.ok) { await response.body?.cancel(); return { directory, verified: false, status: response.status }; }
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new TypeError('Native directory observation must contain an array of entries');
      const entries = body.map((value: unknown) => {
        const entry = fields(value);
        return { Name: entry.Name, Path: entry.Path, Type: entry.Type };
      });
      return { directory, status: response.status, entries,
        verified: required.every(expected => entries.some(entry => entry.Type === expected.type
          && pathKey(observedText(entry.Path)) === pathKey(expected.path))) };
    }));
    const playbackInfo = await observe(async () => {
      const response = await call(`/Items/${id}/PlaybackInfo`);
      if (!response.ok) { await response.body?.cancel(); return { verified: false, status: response.status }; }
      const body: unknown = await response.json();
      const sources = fields(body).MediaSources;
      if (sources != null && !Array.isArray(sources)) throw new TypeError('Native playback observation must contain an array of media sources');
      const source: unknown = sources?.find((value: unknown) => observedText(fields(value).Id).toLowerCase() === id.toLowerCase());
      const selected = source === undefined ? undefined : fields(source);
      return { verified: Boolean(selected && selected.Path === item.identityPath && selected.Protocol === 'File'), status: response.status, body };
    });
    const original = await bytes(`/Items/${id}/File`, item.expected);
    const range = await bytes(`/Items/${id}/File`, item.expected, item.expected.range);
    const sidecars: SidecarResult[] = [];
    for (const sidecar of item.sidecars) {
      if (sidecar.kind === 'nfo') {
        sidecars.push({ kind: sidecar.kind, identityPath: sidecar.identityPath, format: 'nfo',
          ...await observe(async () => {
            await requireFirstNativeNfoCandidate(sidecar.identityPath, nativeNfoPaths(fields(row)), signal);
            const result = await readNativeFile(sidecar.identityPath, item.identityRoot, sidecar.expected, signal);
            await requireFirstNativeNfoCandidate(sidecar.identityPath, nativeNfoPaths(fields(row)), signal);
            return result;
          }) });
      } else {
        const format = originalTextSubtitleFormat(sidecar.identityPath);
        sidecars.push({ kind: sidecar.kind, identityPath: sidecar.identityPath, format,
          ...await bytes(`/Videos/${id}/${id}/Subtitles/${sidecar.streamIndex}/Stream.${format}`, sidecar.expected) });
      }
    }
    items.push({ itemId: item.itemId, identityPath: item.identityPath, enumeration, playbackInfo, original, range, sidecars,
      verified: enumeration.every(result => result.verified) && playbackInfo.verified && original.verified && range.verified && sidecars.every(result => result.verified) });
  }
  return { checkedAt: new Date().toISOString(), origin: base.origin, scope: declaration.scope, declaration, server, items, requests: records,
    declaredItemsVerified: declaredItems.length > 0 && server.verified && items.every(item => item.verified), completeLibraryVerified: false,
    limitations: ['Only explicitly declared items, original-byte ASS, SSA, SAMI .smi, SRT/SubRip or VTT/WebVTT text subtitle routes, and declared native NFO files were checked.',
      'Graphical subtitles and subtitle conversion were not checked.', 'Endpoint identity is self-reported; binary provenance must be checked separately.',
      'NFO byte access is a direct native filesystem observation; parsed metadata must be checked through a real Jellyfin refresh.',
      'DirectoryContents uses the native filesystem; this does not run the full library scanner.', 'No write, deletion, decoding or client playback verification.'] };
}
