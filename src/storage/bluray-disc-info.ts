// Playlist and clip information derived from BDInfo 0.8.0.
// See resources/bluray-disc-info-notice.txt for source and license.
import path from 'node:path';
import { withCleanup } from '../core/operation-failure.js';
import { StorageError, checkAbort } from './errors.js';
import { normalizePath } from './paths.js';
import { normalizeProbeFileDate } from './probe-lifecycle.js';
import { readProperty } from './property.js';
import type { StorageDirectoryEntry, StorageRequest, StorageStat, StorageTimestamp } from './contracts.js';
import type { ExactInteger } from './range.js';
import type { ProbeMediaStream } from './probe-contracts.js';
import type { VirtualFileSystem } from './vfs.js';

type BlurayStorage = Pick<VirtualFileSystem, 'stat' | 'openRead' | 'list'>;
type BlurayMediaStream = Partial<Omit<ProbeMediaStream, 'Type'>> & { Type: 'Video' | 'Audio' | 'Subtitle' };

interface ClipStream {
  pid: number;
  streamType: number;
  mediaStream: BlurayMediaStream;
}

interface PlaylistStream extends ClipStream {
  angleIndex: number;
}

interface PlaylistClip {
  name: string;
  virtualPath: string | null;
  timeIn: number;
  timeOut: number;
  relativeTimeIn: number;
  length: number;
  angleIndex: number;
  relativeLength: number;
  streams: ClipStream[];
}

interface Playlist {
  playlistName: string;
  total: number;
  hasLoops: boolean;
  chapters: number[];
  mainClips: PlaylistClip[];
  reference?: PlaylistClip;
  angleCount: number;
  streams: PlaylistStream[];
}

interface SourceSnapshot {
  virtualPath: string;
  size: ExactInteger;
  modified?: StorageTimestamp | null;
  version?: string | null;
}

interface DiscEvidence {
  sources: Map<string, SourceSnapshot>;
  directories: { path: string; extension: string; names: string[] }[];
  ssif?: { directory: string; filename: string; path: string | null };
}

export interface BlurayMediaFile extends SourceSnapshot {
  timeIn: number;
  timeOut: number;
  relativeTimeIn: number;
}

export interface BlurayDiscInfo {
  playlistName: string;
  runTimeTicks: bigint;
  chapters: number[];
  files: BlurayMediaFile[];
  referenceFile: BlurayMediaFile;
  referenceSsif: string | null;
  angleCount: number;
  streams: PlaylistStream[];
}

const metadataLimit = 16 * 1024 * 1024;
const evidence = new WeakMap<BlurayDiscInfo, DiscEvidence>();
const invalid = (message: string) => new StorageError('invalid-response', `Invalid Blu-ray structure: ${message}`);
const changed = () => new StorageError('version-changed', 'Blu-ray source files changed during reading.');
const modified = (value: StorageTimestamp | null | undefined) => value == null ? null : normalizeProbeFileDate(value);
const errorCode = (error: unknown): unknown => readProperty(error, 'code');
const videoTypes = new Set([1, 2, 0x1b, 0x24, 0xea]);
const audioTypes = new Set([3, 4, 0xf, 0x11, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0xa1, 0xa2]);
const codecs = new Map([[1, 'mpeg1video'], [2, 'mpeg2video'], [0x1b, 'AVC'], [0x24, 'HEVC'], [0xea, 'vc1'],
  [3, 'MP1'], [4, 'MP2'], [0xf, 'MPEG-2 AAC'], [0x11, 'MPEG-4 AAC'], [0x80, 'LPCM'], [0x81, 'AC3'],
  [0x82, 'dts'], [0x83, 'TrueHD'], [0x84, 'eac3'], [0x85, 'dts'], [0x86, 'dts'], [0xa1, 'eac3'], [0xa2, 'dts'],
  [0x90, 'pgssub'], [0x91, 'IGS'], [0x92, 'SUB']]);

const frameRates: Readonly<Record<number, readonly [number, number] | undefined>> = {
  1: [24000, 1001], 2: [24000, 1000], 3: [25000, 1000], 4: [30000, 1001], 6: [50000, 1000], 7: [60000, 1001]
};
const sampleRates: Readonly<Record<number, number | undefined>> = { 1: 48000, 4: 96000, 5: 192000, 12: 192000, 14: 96000 };

function range(bytes: Buffer, offset: number, length: number): Buffer {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
    || offset + length > bytes.length) throw invalid('A metadata record exceeds its containing file.');
  return bytes.subarray(offset, offset + length);
}
const u16 = (bytes: Buffer, offset: number) => range(bytes, offset, 2).readUInt16BE();
const u32 = (bytes: Buffer, offset: number) => range(bytes, offset, 4).readUInt32BE();
const signature = (bytes: Buffer, type: 'HDMV' | 'MPLS') => {
  if (![type + '0100', type + '0200', type + '0300'].includes(range(bytes, 0, 8).toString('ascii'))) {
    throw invalid(`The ${type} file version is not recognized.`);
  }
};

function clipStreams(bytes: Buffer): ClipStream[] {
  signature(bytes, 'HDMV');
  const start = u32(bytes, 12), block = range(bytes, start + 4, u32(bytes, start));
  range(block, 0, 10);
  const result: ClipStream[] = [], pids = new Set<number>();
  let offset = 10;
  for (let index = 0; index < block[8]; index++) {
    const pid = u16(block, offset), size = range(block, offset + 2, 1)[0];
    const entry = range(block, offset + 3, size), streamType = range(entry, 0, 1)[0];
    offset += size + 3;
    let mediaStream: BlurayMediaStream | undefined;
    if (videoTypes.has(streamType)) {
      range(entry, 0, 3);
      const format = entry[1] >> 4, rate = entry[1] & 15;
      const height = [0, 480, 576, 480, 1080, 720, 1080, 576, 2160][format] ?? 0;
      const fraction = frameRates[rate];
      mediaStream = { Type: 'Video', Codec: codecs.get(streamType), Height: height, IsInterlaced: format === 1 || format === 2 || format === 4,
        ...(fraction ? { AverageFrameRate: Math.fround(fraction[0] / fraction[1]), RealFrameRate: Math.fround(fraction[0] / fraction[1]) } : {}) };
    } else if (audioTypes.has(streamType)) {
      range(entry, 0, 5);
      mediaStream = { Type: 'Audio', Codec: codecs.get(streamType), Language: entry.toString('ascii', 2, 5),
        SampleRate: sampleRates[entry[1] & 15] ?? 0 };
    } else if ([0x90, 0x91, 0x92].includes(streamType)) {
      const language = streamType === 0x92 ? 2 : 1;
      mediaStream = { Type: 'Subtitle', Codec: codecs.get(streamType), Language: range(entry, language, 3).toString('ascii') };
    }
    // BDInfo ignores MVC in CLPI; its optional MVC stream comes from M2TS.
    if (mediaStream) {
      if (pids.has(pid)) throw invalid('A clip contains duplicate stream identifiers.');
      pids.add(pid); result.push({ pid, streamType, mediaStream });
    }
  }
  return result;
}

function playlist(bytes: Buffer, filename: string, clips: ReadonlyMap<string, ClipStream[]>, media: ReadonlyMap<string, string>): Playlist {
  signature(bytes, 'MPLS');
  const offset = u32(bytes, 8), marks = u32(bytes, 12);
  const block = range(bytes, offset + 4, u32(bytes, offset));
  range(block, 0, 6);
  let position = 6, total = 0, angleCount = 0;
  const allClips: PlaylistClip[] = [], mainClips: PlaylistClip[] = [], seen = new Set<string>();
  let hasLoops = false;
  const makeClip = (name: string, timeIn: number, timeOut: number, relativeTimeIn: number, angleIndex: number,
    relativeLength: number): PlaylistClip => {
    if (name.length !== 5 || /[/\\\0]/u.test(name)) throw invalid('A playlist clip identifier is invalid.');
    const key = name.toUpperCase(), streams = clips.get(key + '.CLPI');
    if (!streams) throw invalid(`The playlist references missing clip information ${name}.`);
    const file = media.get(key + '.M2TS');
    if (angleIndex && !file) throw invalid(`The playlist references a missing angle ${name}.`);
    return { name: key + '.M2TS', virtualPath: file ?? null, timeIn, timeOut, relativeTimeIn,
      length: timeOut - timeIn, angleIndex, relativeLength, streams };
  };
  for (let index = 0; index < u16(block, 2); index++) {
    const size = u16(block, position), item = range(block, position + 2, size);
    range(item, 0, 32); position += size + 2;
    const name = item.toString('ascii', 0, 5);
    // In/out values are 45 kHz timestamps. Preserve the reference's high-bit mask.
    const timeIn = (u32(item, 12) & 0x7fffffff) / 45000;
    const timeOut = (u32(item, 16) & 0x7fffffff) / 45000;
    const clip = makeClip(name, timeIn, timeOut, total, 0, 0);
    const loopKey = `${clip.name}:${timeIn}`;
    if (seen.has(loopKey)) hasLoops = true;
    seen.add(loopKey); allClips.push(clip); mainClips.push(clip); total += clip.length;
    if (item[10] & 16) {
      const count = range(item, 32, 2)[0];
      angleCount = Math.max(angleCount, count - 1);
      for (let angle = 1; angle < count; angle++) {
        const alternate = range(item, 34 + (angle - 1) * 10, 10).toString('ascii', 0, 5);
        allClips.push(makeClip(alternate, timeIn, timeOut, clip.relativeTimeIn, angle, 0));
      }
    }
  }
  for (const clip of mainClips) clip.relativeLength = total > 0 ? clip.length / total : 0;
  const chapterBlock = range(bytes, marks + 4, u32(bytes, marks));
  const chapters = [];
  for (let index = 0; index < u16(chapterBlock, 0); index++) {
    const mark = range(chapterBlock, 2 + index * 14, 14);
    if (mark[1] !== 1) continue;
    const clip = mainClips[u16(mark, 2)];
    if (!clip) throw invalid('A chapter references an absent play item.');
    const seconds = u32(mark, 4) / 45000 - clip.timeIn + clip.relativeTimeIn;
    if (total - seconds > 1) chapters.push(seconds);
  }
  let reference = allClips[0];
  for (const clip of allClips) {
    if (!reference.virtualPath && clip.virtualPath) reference = clip;
    if (clip.streams.length > reference.streams.length && clip.relativeLength > 0.01) reference = clip;
    else if (clip.length > reference.length && clip.virtualPath) reference = clip;
  }
  const streams: PlaylistStream[] = [];
  // KeepStreamOrder is enabled: CLPI order within video/audio/graphics/text.
  for (const group of ['Video', 'Audio', 'Graphics', 'Text']) for (const stream of reference?.streams ?? []) {
    const kind = stream.mediaStream.Type === 'Subtitle' ? stream.streamType === 0x92 ? 'Text' : 'Graphics' : stream.mediaStream.Type;
    if (kind !== group) continue;
    for (let angleIndex = 0; angleIndex <= (group === 'Video' ? angleCount : 0); angleIndex++) {
      streams.push({ ...stream, angleIndex, mediaStream: { ...stream.mediaStream } });
    }
  }
  return { playlistName: path.posix.basename(filename).toUpperCase(), total, hasLoops, chapters, mainClips, reference, angleCount, streams };
}

function snapshot(virtualPath: string, stat: StorageStat): SourceSnapshot {
  if (stat.kind !== 'file' || stat.size == null) throw invalid('A metadata or media source is not a finite file.');
  return { virtualPath, size: stat.size, modified: stat.modified, version: stat.version };
}
function sameFile(before: SourceSnapshot, after: StorageStat): boolean {
  return after.kind === 'file' && after.size != null && BigInt(after.size) === BigInt(before.size)
    && modified(after.modified) === modified(before.modified) && (before.version == null || after.version === before.version);
}
async function list(vfs: BlurayStorage, directory: string, extension: string | null, signal?: AbortSignal): Promise<StorageDirectoryEntry[]> {
  const result = await vfs.list(directory, { signal });
  checkAbort(signal);
  if (result.complete !== true) throw new StorageError('incomplete-listing', 'Blu-ray directory enumeration is incomplete.');
  return result.entries.filter(entry => !entry.name.startsWith('.') && (extension
    ? entry.kind === 'file' && path.posix.extname(entry.name).toLowerCase() === extension : entry.kind === 'directory'));
}
async function referenceSsif(vfs: BlurayStorage, directory: string, filename: string, signal?: AbortSignal): Promise<string | null> {
  let entries: StorageDirectoryEntry[];
  try { entries = await list(vfs, directory, '.ssif', signal); }
  catch (error) {
    checkAbort(signal);
    const code = errorCode(error);
    if (code === 'not-found' || code === 'not-directory') return null;
    throw error;
  }
  const matches = entries.filter(entry => entry.name.toUpperCase() === filename);
  if (matches.length > 1) throw invalid('SSIF filenames collide when compared without case.');
  return matches.length ? path.posix.join(directory, matches[0].name) : null;
}
async function verify(vfs: BlurayStorage, state: DiscEvidence, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  try {
    for (const before of state.sources.values()) {
      if (!sameFile(before, await vfs.stat(before.virtualPath, { signal }))) throw changed();
    }
    for (const before of state.directories) {
      const current = (await list(vfs, before.path, before.extension, signal)).map(entry => entry.name).sort();
      if (current.length !== before.names.length || current.some((name, index) => name !== before.names[index])) throw changed();
    }
    if (state.ssif && await referenceSsif(vfs, state.ssif.directory, state.ssif.filename, signal) !== state.ssif.path) throw changed();
  } catch (error) {
    checkAbort(signal);
    const code = errorCode(error);
    if (code === 'not-found' || code === 'not-directory' || code === 'is-directory') throw changed();
    throw error;
  }
  checkAbort(signal);
}
async function readMetadata(vfs: BlurayStorage, filename: string, state: DiscEvidence, signal?: AbortSignal): Promise<Buffer> {
  const before = snapshot(filename, await vfs.stat(filename, { signal })); state.sources.set(filename, before);
  if (BigInt(before.size) > BigInt(metadataLimit)) throw new StorageError('not-supported', 'Blu-ray metadata exceeds the bounded read size.');
  const strongVersion = typeof before.version === 'string' && !/^W\//u.test(before.version) ? before.version : undefined;
  const handle = await vfs.openRead(filename, { signal, ifMatch: strongVersion });
  return withCleanup(async () => {
    try {
      checkAbort(signal);
      if (before.version != null && handle.version !== before.version) throw changed();
      if (handle.totalSize != null && BigInt(handle.totalSize) !== BigInt(before.size)) throw changed();
      if (handle.modified != null && modified(handle.modified) !== modified(before.modified)) throw changed();
      const bytes = Buffer.alloc(Number(before.size)); let written = 0;
      for await (const value of handle.stream) {
        checkAbort(signal);
        if (!(value instanceof Uint8Array) || written + value.length > bytes.length) throw invalid('A metadata read returned an invalid body.');
        bytes.set(value, written); written += value.length;
      }
      if (written !== bytes.length) throw invalid('A metadata read ended early.');
      checkAbort(signal); return bytes;
    } catch (error) { checkAbort(signal); throw error; }
  }, [() => handle.close()], 'Blu-ray metadata read and close failed.');
}

/** Read the retained playlist plan. Times in clips/chapters are seconds; runtime
 * is TimeSpan ticks (100 ns). Stream fields are CLPI baselines: channels, bitrate
 * and codec-header extensions still require probing referenceFile. Bind SSIF
 * existence for the reference's optional MVC stream without reading its body.
 * No media bytes are read, and
 * a directory version is never a media cache key. */
export async function readBlurayDiscInfo(vfs: BlurayStorage, virtualPath: string, { signal }: StorageRequest = {}): Promise<BlurayDiscInfo | null> {
  virtualPath = normalizePath(virtualPath);
  const state: DiscEvidence = { sources: new Map(), directories: [] };
  try {
    checkAbort(signal);
    let bdmv: string | undefined;
    for (let current = virtualPath; current !== '/'; current = path.posix.dirname(current)) {
      if (path.posix.basename(current) === 'BDMV') { bdmv = current; break; }
    }
    if (!bdmv) {
      const children = await list(vfs, virtualPath, null, signal);
      if (!children.some(entry => entry.name === 'BDMV')) throw invalid('No BDMV directory was found.');
      bdmv = path.posix.join(virtualPath, 'BDMV');
    }
    const directories = await list(vfs, bdmv, null, signal);
    if (!['CLIPINF', 'PLAYLIST'].every(name => directories.some(entry => entry.name === name))) throw invalid('Clip information or playlists are absent.');
    const discRoot = bdmv;
    const members = async (name: string, extension: string) => {
      const directory = path.posix.join(discRoot, name), entries = await list(vfs, directory, extension, signal);
      state.directories.push({ path: directory, extension, names: entries.map(entry => entry.name).sort() });
      const result = new Map<string, string>();
      for (const entry of entries) {
        const key = entry.name.toUpperCase();
        if (result.has(key)) throw invalid('Disc filenames collide when compared without case.');
        result.set(key, path.posix.join(directory, entry.name));
      }
      return result;
    };
    const clips = new Map<string, ClipStream[]>();
    for (const [name, filename] of await members('CLIPINF', '.clpi')) clips.set(name, clipStreams(await readMetadata(vfs, filename, state, signal)));
    const media = directories.some(entry => entry.name === 'STREAM') ? await members('STREAM', '.m2ts') : new Map<string, string>();
    let selected: Playlist | undefined;
    for (const filename of (await members('PLAYLIST', '.mpls')).values()) {
      const current = playlist(await readMetadata(vfs, filename, state, signal), filename, clips, media);
      if (!current.hasLoops && (!selected || current.total > selected.total)) selected = current;
    }
    if (!selected) { await verify(vfs, state, signal); return null; }
    const { mainClips, reference } = selected;
    if (!mainClips.length || !mainClips.every((clip): clip is PlaylistClip & { virtualPath: string } => Boolean(clip.virtualPath))
      || !reference?.virtualPath) {
      throw invalid('The selected playlist has no complete set of media files.');
    }
    const describe = async (clip: Pick<PlaylistClip, 'timeIn' | 'timeOut' | 'relativeTimeIn'>, filename: string): Promise<BlurayMediaFile> => {
      let before = state.sources.get(filename);
      if (!before) {
        before = snapshot(filename, await vfs.stat(filename, { signal }));
        state.sources.set(filename, before);
      }
      return { ...before, timeIn: clip.timeIn, timeOut: clip.timeOut, relativeTimeIn: clip.relativeTimeIn };
    };
    const files: BlurayMediaFile[] = [];
    for (const clip of mainClips) files.push(await describe(clip, clip.virtualPath));
    const referenceFile = await describe(reference, reference.virtualPath);
    const ssifDirectory = path.posix.join(bdmv, 'STREAM', 'SSIF');
    const ssifFilename = path.posix.basename(referenceFile.virtualPath, path.posix.extname(referenceFile.virtualPath)).toUpperCase() + '.SSIF';
    const ssifPath = await referenceSsif(vfs, ssifDirectory, ssifFilename, signal);
    state.ssif = { directory: ssifDirectory, filename: ssifFilename, path: ssifPath };
    const result: BlurayDiscInfo = { playlistName: selected.playlistName, runTimeTicks: BigInt(Math.trunc(selected.total * 10000000)),
      chapters: selected.chapters, files, referenceFile, referenceSsif: ssifPath, angleCount: selected.angleCount, streams: selected.streams };
    await verify(vfs, state, signal); evidence.set(result, state); return result;
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    checkAbort(signal); await verify(vfs, state, signal); throw error;
  }
}

/** Recheck the exact plan inputs after the caller has probed the media files. */
export async function verifyBlurayDiscInfo(vfs: BlurayStorage, info: BlurayDiscInfo, { signal }: StorageRequest = {}): Promise<void> {
  const state = evidence.get(info);
  if (!state) throw new TypeError('Expected a Blu-ray plan produced by readBlurayDiscInfo.');
  await verify(vfs, state, signal);
}
