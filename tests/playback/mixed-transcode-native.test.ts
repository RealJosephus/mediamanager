import { fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { writeConfigurationFile } from '../../src/core/configuration-file.js';
import { readConfigurationDocument } from '../../src/core/configuration-xml.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { probeStreamRow } from '../../src/library/probe-service.js';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { normalizeProbe } from '../../src/storage/probe-normalizer.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { nativeGuid } from '../../src/users/native.js';
import { keyframeExtractionTaskId } from '../../src/tasks/keyframe-extraction-task.js';
import { currentNativeReference } from '../../tools/compat/current-native-reference.ts';
import { createPrivateFilterOutput } from '../../tools/compat/filter-reference-output.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { readFrozenAv } from '../helpers/frozen-av.ts';
import { startOwnedMediaProxy } from '../helpers/library-exchange-media-proxy.ts';
import type { RawProbeData, RawProbeStream } from '../../src/storage/probe-contracts.js';
import { runMediaTool, type MediaToolRun } from '../helpers/media-tool.ts';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { projectHlsRequestIdentities } from '../helpers/playback-transport-projection.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { extractionFixture } from './extraction-fixture.ts';
import { bitmapCue } from './bitmap-cue.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const enabled = Boolean(process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES);
const nativeCase = declareNativeHttpTestFile({ enabled });
const mediaLease = declareFileTestResource('native-media-5244', { enabled });
const deviceId = 'fixture-oracle';
const itemId = '92500000000000000000000000000001';
const bitmapItemId = '92500000000000000000000000000003';
const hdrItemId = '92500000000000000000000000000004';
const doviItemId = '92500000000000000000000000000005';
const invalidDoviItemId = '92500000000000000000000000000006';
const rotatedItemId = '92500000000000000000000000000007';
const hevcLevelItemId = '92500000000000000000000000000008';
const vp9ItemId = '92500000000000000000000000000009';
const av1ItemId = '9250000000000000000000000000000a';
const opusItemId = '9250000000000000000000000000000b';
const timedTextItemId = '9250000000000000000000000000000c';
const prerollItemId = '9250000000000000000000000000000d';
const copiedAudioItemId = '9250000000000000000000000000000e';
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const linesWithUris = (text: string) => text.split(/\r?\n/u).filter((line) => line && !line.startsWith('#'));

interface Packet { stream_index: number; size: string; data_hash: string; pts_time?: string; dts_time?: string; duration_time?: string }
interface PacketProbe extends RawProbeData {
  format: { duration: string };
  streams: Array<RawProbeStream & { index: number; codec_type: string; codec_name: string; r_frame_rate: string }>;
  packets: Packet[];
}
interface MediaSourceFixture {
  id: string; name: string; filename: string; bytes: Buffer; media: ReturnType<typeof normalizeProbe>;
}
interface CodecObservation {
  sourceRange: string; requestedRange: string | null; codecDeclarations: string[]; bandwidth?: number; videoPackets?: string;
}
interface CaptureResults {
  [scenario: string]: unknown;
  fmp4Codecs?: Record<string, CodecObservation>;
  hdrVariants?: Array<{ bandwidth: number; range: string; codecs: string; video?: Array<string | null | undefined>; videoFrames?: string; audioPackets?: string }>;
  dolbyVision?: Array<{ range: string; requestedRanges?: string[]; supplemental?: string; video?: Array<string | null | undefined>; rpu?: boolean; videoPackets?: string; audioPackets?: string; decoded?: string }>;
  opus?: { audioPackets: string; videoPackets: string };
  preroll?: { runtimeTicks: string; audioStart: string; videoStart: string; audioPackets: string; videoPackets: string };
  copiedAudio?: { runtimeTicks: string; audioStart: string; videoStart: string; audioPackets: string; videoTimeline: string };
  timedText?: Record<string, { codec: unknown; method: unknown; directPlay: unknown }>;
}
interface MediaCommands { commands: MediaToolRun[] }
interface SeedEvidence extends MediaCommands {
  privateRoot: string;
  scenarioErrors: Array<{ label: string; scenario: string; error: unknown }>;
  timedTextSource?: { bytes: number; sha256: string; streamIndex: number; codec: string | null };
}
type CaptureLabel = 'node' | 'native';
type CaptureEvidence = MediaCommands & Record<CaptureLabel, CaptureResults>;
interface PlaybackObservation {
  probe?: PacketProbe; decoded?: string; subtitleText?: string; error?: string; videoRangeRequest?: string | null;
  playbackInfo?: unknown; sessions?: unknown; transcodingInfo?: { IsAudioDirect: boolean; IsVideoDirect: boolean };
  head?: { status: number; mime: string | null; length: number }; master?: string; playlist?: string;
  adaptive?: Array<{ bandwidth: number; videoBitrate: number }>;
  stream?: { mime: string | null; size: number; sha256: string }; reused?: PlaybackObservation['stream']; stop?: number;
}
async function probe(filename: string, evidence: MediaCommands, signal: AbortSignal | undefined): Promise<PacketProbe> {
  return JSON.parse((await runMediaTool('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_packets',
    '-show_data_hash', 'sha256', '-of', 'json', filename], evidence.commands, signal)).toString('utf8'));
}

function packets(result: Pick<PacketProbe, 'streams' | 'packets'>, type: string, ordinal = 0) {
  const stream = result.streams.filter(value => value.codec_type === type)[ordinal];
  assert.ok(stream, type);
  return result.packets.filter(packet => packet.stream_index === stream.index).map(packet => ({
    hash: packet.data_hash, pts: packet.pts_time, dts: packet.dts_time, duration: packet.duration_time,
  }));
}

// One synthetic CMv2.9 Profile 8.1 RPU generated by dovi_tool 2.3.4.
// L6 uses max/min mastering 1000/1 and MaxCLL/MaxFALL 1000/300.
const generatedRpu = Buffer.from('AAAAARkICQhAYTZQbwA/+AH/wA//0AAACAAABoAAAEAAADQAAAMCAAADAaJWYAADXqJWb5/OscJWZEygA'
  + 'AAQAAADAIAAAAMAgAAAAwHDYiQwGGCl4wjgUUAAABpj5a//8AAAAwAAAwAAAwAGAgD4DhUwEAoAAAMAAAMAAAMAJBgPoAAED6AEsIqPYPWA', 'base64');
const rpuNal = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x7c, 1]), generatedRpu.subarray(4)]);

async function seedDovi(hdrFilename: string, frameRate: string, evidence: MediaCommands, signal: AbortSignal | undefined) {
  const directory = path.dirname(hdrFilename);
  const video = await runMediaTool('ffmpeg', ['-v', 'error', '-i', hdrFilename, '-map', '0:v:0', '-frames:v', '24',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast',
    '-color_trc', 'smpte2084', '-color_primaries', 'bt2020', '-colorspace', 'bt2020nc',
    '-x265-params', 'pools=1:frame-threads=1:log-level=error:bframes=0:aud=1:hdr10=1:repeat-headers=1', '-f', 'hevc', '-'],
  evidence.commands, signal);
  const accessUnitDelimiter = Buffer.from([0, 0, 1, 0x46, 1]);
  const parts: Array<Buffer<ArrayBuffer>> = [];
  let start = 0, units = 0;
  for (let offset = video.indexOf(accessUnitDelimiter); offset !== -1; offset = video.indexOf(accessUnitDelimiter, offset + accessUnitDelimiter.length)) {
    const boundary = offset > 0 && video[offset - 1] === 0 ? offset - 1 : offset;
    if (units++) {
      parts.push(video.subarray(start, boundary), rpuNal);
      start = boundary;
    }
  }
  assert.equal(units, 24);
  parts.push(video.subarray(start), rpuNal);
  const elementary = path.join(directory, 'dovi.hevc');
  await writeFile(elementary, Buffer.concat(parts), { signal });
  const videoOnly = path.join(directory, 'dovi-video.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-fflags', '+genpts', '-framerate', frameRate, '-f', 'hevc', '-i', elementary,
    '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'dovi_rpu=compression=none', '-tag:v:0', 'dvh1', '-strict', '-2', videoOnly],
  evidence.commands, signal);
  const filename = path.join(directory, 'dovi.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-i', videoOnly,
    '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000:duration=0.64',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'ac3', '-ac', '2', '-b:a', '192000',
    '-tag:v:0', 'dvh1', '-strict', '-2', filename], evidence.commands, signal);
  const bytes = await readFile(filename);
  const configurationBox = Math.max(bytes.indexOf('dvcC'), bytes.indexOf('dvvC'));
  assert.ok(configurationBox >= 4 && bytes.readUInt32BE(configurationBox - 4) >= 13);
  const compatibilityOffset = configurationBox + 8;
  assert.equal(bytes[compatibilityOffset] >> 4, 1);
  const invalidBytes = Buffer.from(bytes);
  invalidBytes[compatibilityOffset] &= 0x0f;
  const invalid = path.join(directory, 'invalid-dovi.mp4');
  await writeFile(invalid, invalidBytes, { signal });
  const sources: MediaSourceFixture[] = [];
  for (const [id, name, file, data, compatibility] of [
    [doviItemId, 'Dolby Vision fixture', filename, bytes, 1],
    [invalidDoviItemId, 'Invalid Dolby Vision configuration fixture', invalid, invalidBytes, 0],
  ] as const) {
    const raw = await probe(file, evidence, signal);
    const media = normalizeProbe(raw, { path: file, protocol: 'File' });
    const stream = media.MediaStreams.find(value => value.Type === 'Video');
    assert.deepEqual([stream!.Codec, stream!.ColorTransfer, stream!.DvProfile, stream!.DvBlSignalCompatibilityId], ['hevc', 'smpte2084', 8, compatibility]);
    const audio = media.MediaStreams.find(value => value.Type === 'Audio');
    assert.deepEqual([audio?.Index, audio?.Codec, audio?.Channels], [1, 'ac3', 2]);
    sources.push({ id, name, filename: file, bytes: data, media });
  }
  return sources;
}

async function seedRotated(filename: string, evidence: MediaCommands, signal: AbortSignal | undefined) {
  const output = path.join(path.dirname(filename), 'rotated.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-display_rotation:v:0', '90', '-i', filename,
    '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', output], evidence.commands, signal);
  const media = normalizeProbe(await probe(output, evidence, signal), { path: output, protocol: 'File' });
  const stream = media.MediaStreams.find(value => value.Type === 'Video');
  assert.equal(Math.abs(stream!.Rotation!), 90);
  assert.ok(stream!.Width! > stream!.Height!);
  return { id: rotatedItemId, name: 'Rotated AVC fixture', filename: output, bytes: await readFile(output), media };
}

const fmp4CodecFixtures = [
  { codec: 'hevc', id: hevcLevelItemId, profile: 'Main', pixelFormat: 'yuv420p', bitDepth: 8, source: 'size=3840x2160:rate=60',
    requestedRange: 'HDR10',
    encoder: ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params',
      'pools=2:frame-threads=2:log-level=error:bframes=0:colorprim=bt709:transfer=bt709:colormatrix=bt709'] },
  { codec: 'vp9', id: vp9ItemId, profile: 'Profile 2', pixelFormat: 'yuv420p10le', bitDepth: 10, source: 'size=640x360:rate=30',
    encoder: ['-c:v', 'libvpx-vp9', '-profile:v', '2', '-cpu-used', '6', '-row-mt', '1', '-deadline', 'realtime'] },
  { codec: 'av1', id: av1ItemId, profile: 'Main', pixelFormat: 'yuv420p10le', bitDepth: 10, source: 'size=640x360:rate=30',
    encoder: ['-c:v', 'libsvtav1', '-preset', '11', '-svtav1-params', 'lp=2'] },
];

async function seedFmp4Codec(directory: string, { codec, id, profile, pixelFormat, bitDepth, source, encoder }: { codec: string; id: string; profile: string; pixelFormat: string; bitDepth: number; source: string; encoder: string[] }, evidence: MediaCommands, signal: AbortSignal | undefined) {
  const filename = path.join(directory, `${codec}-copy.mp4`);
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=${source}`,
    '-frames:v', '12', '-an', ...encoder, '-threads', '2', '-pix_fmt', pixelFormat,
    '-color_trc', 'bt709', '-color_primaries', 'bt709', '-colorspace', 'bt709', filename], evidence.commands, signal);
  const media = normalizeProbe(await probe(filename, evidence, signal), { path: filename, protocol: 'File' });
  const video = media.MediaStreams.find(stream => stream.Type === 'Video');
  assert.deepEqual([video!.Codec, video!.Profile, video!.PixelFormat, video!.BitDepth], [codec, profile, pixelFormat, bitDepth]);
  assert.ok(Number.isInteger(video!.Level));
  if (codec === 'hevc') assert.deepEqual([video!.Level, video!.ColorTransfer], [153, 'bt709']);
  return { id, name: `${codec.toUpperCase()} fMP4 fixture`, filename, bytes: await readFile(filename), media };
}

async function seedOpus(filename: string, evidence: MediaCommands, signal: AbortSignal | undefined) {
  const output = path.join(path.dirname(filename), 'opus.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'libopus', '-ac', '2', '-b:a', '64000', '-strict', '-2', output],
  evidence.commands, signal);
  const media = normalizeProbe(await probe(output, evidence, signal), { path: output, protocol: 'File' });
  const audio = media.MediaStreams.find(stream => stream.Type === 'Audio');
  assert.deepEqual([audio?.Index, audio?.Codec, audio?.SampleRate, audio?.Channels], [1, 'opus', 48000, 2]);
  return { id: opusItemId, name: 'Opus fMP4 fixture', filename: output, bytes: await readFile(output), media };
}

async function seedPreroll(directory: string, evidence: SeedEvidence, signal: AbortSignal, copyAudio = false) {
  const filename = path.join(directory, copyAudio ? 'copied-audio.mkv' : 'audio-preroll.mkv');
  // Whole-second keyframes expose the half-second copied-video seek offset.
  // For copied audio, put the next keyframe beyond the requested segment.
  const keyint = copyAudio ? '125' : '25';
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=620:sample_rate=48000', '-map', '0:v:0', '-map', '1:a:0', '-t', '24',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', keyint, '-keyint_min', keyint, '-sc_threshold', '0', '-bf', '0',
    '-threads:v', '1', '-c:a', copyAudio ? 'aac' : 'pcm_s16le', '-ac', '2', filename], evidence.commands, signal);
  const input = await probe(filename, evidence, signal);
  const media = normalizeProbe(input, { path: filename, protocol: 'File' });
  const video = media.MediaStreams.find(stream => stream.Type === 'Video');
  assert.ok(video && video.Codec === 'h264');
  video.BitRate ??= Math.round(input.packets.filter(packet => packet.stream_index === video.Index)
    .reduce((bytes, packet) => bytes + Number(packet.size), 0) * 8 / Number(input.format.duration));
  assert.equal(media.MediaStreams.find(stream => stream.Type === 'Audio')?.Index, 1);
  return { id: copyAudio ? copiedAudioItemId : prerollItemId, name: copyAudio ? 'HLS copied audio' : 'HLS audio preroll',
    filename, bytes: await readFile(filename), media };
}

async function seedTimedText(filename: string, subtitle: string, evidence: SeedEvidence, signal: AbortSignal | undefined) {
  const output = path.join(path.dirname(filename), 'timed-text.mp4');
  await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-i', subtitle, '-map', '0:v:0', '-map', '0:a:0', '-map', '1:s:0',
    '-c:v', 'copy', '-c:a', 'aac', '-c:s', 'mov_text', output], evidence.commands, signal);
  const media = normalizeProbe(await probe(output, evidence, signal), { path: output, protocol: 'File' });
  const stream = media.MediaStreams.find(stream => stream.Type === 'Subtitle');
  assert.deepEqual([stream?.Index, stream?.Codec], [2, 'mov_text']);
  const bytes = await readFile(output);
  evidence.timedTextSource = { bytes: bytes.length, sha256: sha256(bytes), streamIndex: stream!.Index, codec: stream!.Codec };
  return { id: timedTextItemId, name: 'Embedded timed text fixture', filename: output, bytes, media };
}

async function seed(referenceRoot: string, evidence: SeedEvidence, signal: AbortSignal, { extended }: { extended: boolean }) {
  const { dataPath, serverId } = await readInstanceConfiguration(referenceRoot);
  const asset = await readFrozenAv('dual-avc.m2ts', { signal });
  const mediaFolder = path.join(referenceRoot, 'transcode-fixture');
  const filename = path.join(mediaFolder, 'dual-avc.m2ts');
  const subtitle = path.join(mediaFolder, 'dual-avc.en.srt');
  const subtitleBytes = Buffer.from('1\n00:00:00,350 --> 00:00:01,300\nTimed subtitle\n');
  await mkdir(mediaFolder);
  await writeFile(filename, asset.bytes);
  await writeFile(subtitle, subtitleBytes);
  const externalAudio = path.join(mediaFolder, 'dual-avc.audio.mka');
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=940:sample_rate=48000:duration=2', '-map', '0:a:0', '-map', '1:a:0',
    '-c:a', 'ac3', '-ac', '2', externalAudio], evidence.commands, signal);
  const externalAudioRaw = await probe(externalAudio, evidence, signal);
  const externalAudioStreams = normalizeProbe(externalAudioRaw, { path: externalAudio, isAudio: true }).MediaStreams;
  assert.equal(externalAudioStreams.length, 2);
  const externalAudioBytes = await readFile(externalAudio);
  const raw = await probe(filename, evidence, signal);
  assert.equal(raw.streams.filter((stream: { codec_type: string }) => stream.codec_type === 'video').length, 2);
  const media = normalizeProbe(raw, { path: filename, protocol: 'File' });
  const bitmapFilename = path.join(mediaFolder, 'bitmap.mkv'), sup = path.join(evidence.privateRoot, 'cue.sup');
  await writeFile(sup, bitmapCue());
  await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-f', 'sup', '-i', sup, '-map', '0:v', '-map', '0:a:0',
    '-map', '1:s', '-c', 'copy', bitmapFilename], evidence.commands, signal);
  const bitmapRaw = await probe(bitmapFilename, evidence, signal);
  const bitmapMedia = normalizeProbe(bitmapRaw, { path: bitmapFilename, protocol: 'File' });
  const embeddedBitmap = bitmapMedia.MediaStreams.find(value => value.Type === 'Subtitle');
  assert.ok(embeddedBitmap && !Reflect.get(embeddedBitmap, 'IsTextSubtitleStream') && embeddedBitmap.Index === 3);
  const bitmapBytes = await readFile(bitmapFilename);
  const sidecar = path.join(mediaFolder, 'dual-avc.pgs.mks'), secondCue = path.join(evidence.privateRoot, 'cue-second.sup');
  await writeFile(secondCue, bitmapCue(160));
  await runMediaTool('ffmpeg', ['-v', 'error', '-f', 'sup', '-i', sup, '-f', 'sup', '-i', secondCue, '-map', '0:s:0', '-map', '1:s:0',
    '-c', 'copy', '-f', 'matroska', sidecar], evidence.commands, signal);
  const sidecarRaw = await probe(sidecar, evidence, signal);
  const sidecarBytes = await readFile(sidecar);
  const hdrFilename = path.join(mediaFolder, 'hdr.mkv');
  await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0', '-map', '0:a:0', '-c:a', 'copy', '-c:v', 'libx265',
    '-preset', 'fast', '-x265-params', 'pools=1:frame-threads=1:log-level=error:hdr10=1:repeat-headers=1',
    '-vf', 'zscale=transferin=709:matrixin=709:primariesin=709:transfer=smpte2084:primaries=2020:matrix=2020_ncl:npl=1000,format=yuv420p10le',
    hdrFilename], evidence.commands, signal);
  const hdrRaw = await probe(hdrFilename, evidence, signal);
  const inputHdr = hdrRaw.streams.find(stream => stream.codec_type === 'video')!;
  assert.deepEqual([inputHdr.codec_name, inputHdr.pix_fmt, inputHdr.color_transfer, inputHdr.color_primaries], ['hevc', 'yuv420p10le', 'smpte2084', 'bt2020']);
  const hdrMedia = normalizeProbe(hdrRaw, { path: hdrFilename, protocol: 'File' });
  const hdrVideo = hdrMedia.MediaStreams.find(stream => stream.Type === 'Video');
  hdrVideo!.BitRate ??= Math.round(hdrRaw.packets.filter((packet: { stream_index: unknown }) => packet.stream_index === inputHdr.index)
    .reduce((bytes: number, packet: { size: unknown }) => bytes + Number(packet.size), 0) * 8 / Number(hdrRaw.format.duration));
  const hdrBytes = await readFile(hdrFilename);
  const extraSources: MediaSourceFixture[] = [];
  if (extended) for (const [scenario, prepare] of [
    ['rotation', async () => [await seedRotated(filename, evidence, signal)]],
    ['dolbyVision', () => seedDovi(hdrFilename, inputHdr.r_frame_rate, evidence, signal)],
    ...fmp4CodecFixtures.map(fixture => [fixture.codec, async () => [await seedFmp4Codec(mediaFolder, fixture, evidence, signal)]] as const),
    ['opus', async () => [await seedOpus(filename, evidence, signal)]],
    ['preroll', async () => [await seedPreroll(mediaFolder, evidence, signal)]],
    ['copiedAudio', async () => [await seedPreroll(mediaFolder, evidence, signal, true)]],
    ['timedText', async () => [await seedTimedText(filename, subtitle, evidence, signal)]],
  ] as const) {
    try { extraSources.push(...await prepare()); }
    catch (error) {
      signal.throwIfAborted();
      evidence.scenarioErrors.push({ label: 'fixture', scenario, error: failureProperty(error, 'message') });
    }
  }
  const databasePath = path.join(dataPath, 'jellyfin.db');
  const database = new SqliteDatabase(databasePath, { requireMigrationHistory: true });
  try {
    const folder = nativeGuid('92500000000000000000000000000002');
    const item = nativeGuid(itemId);
    const aggregate = database.rows('BaseItems', { where: { Type: 'MediaBrowser.Controller.Entities.AggregateFolder' } })[0];
    assert.ok(aggregate);
    const date = '2026-10-01 00:00:00';
    const addItem = <Value extends object>(entry: Value) => database.insert('BaseItems', postgresTestRow('BaseItems', {
      DateCreated: date, DateModified: date, DateLastSaved: date, MediaType: 'Unknown',
      ChannelId: nativeGuid('00000000000000000000000000000000'), Data: '{}', ...entry,
    }));
    database.transaction(() => {
      addItem({ Id: folder, ParentId: aggregate.Id, TopParentId: folder, Type: 'MediaBrowser.Controller.Entities.Folder',
        IsFolder: true, Name: 'Transcode Fixture', Path: mediaFolder });
      addItem({ Id: item, ParentId: folder, TopParentId: folder, Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
        IsMovie: true, MediaType: 'Video', Name: 'Dual AVC', Path: filename, Size: media.Size, TotalBitrate: media.Bitrate,
        RunTimeTicks: media.RunTimeTicks, Data: JSON.stringify({ VideoType: 'VideoFile', Container: media.Container, DefaultVideoStreamIndex: 0 }) });
      for (const [ItemId, ParentItemId] of [[folder, aggregate.Id], [item, aggregate.Id], [item, folder]] satisfies [unknown, unknown][]) {
        database.insert('AncestorIds', { ItemId, ParentItemId });
      }
      for (const stream of media.MediaStreams) {
        // The transport stream has no signalled per-video rate. Populate the
        // usual persisted field from the payload measured on each track.
        if (stream.Type === 'Video' && stream.BitRate == null) {
          const bytes = raw.packets.filter((packet: { stream_index: number }) => packet.stream_index === stream.Index).reduce((sum: number, packet: { size: unknown }) => sum + Number(packet.size), 0);
          stream.BitRate = Math.ceil(bytes * 8 / Number(raw.format.duration));
        }
        database.insert('MediaStreamInfos', probeStreamRow(item, stream));
      }
      database.insert('MediaStreamInfos', probeStreamRow(item, {
        Type: 'Subtitle', Codec: 'subrip', Index: 3, Language: 'eng', IsExternal: true, Path: subtitle,
      }));
      for (const [index, stream] of externalAudioStreams.entries()) {
        database.insert('MediaStreamInfos', probeStreamRow(item, { ...stream, Index: 4 + index, IsExternal: true, Path: externalAudio }));
      }
      for (const [id, name, filename, media] of [[bitmapItemId, 'Bitmap subtitle fixture', bitmapFilename, bitmapMedia],
        [hdrItemId, 'HDR10 fixture', hdrFilename, hdrMedia], ...extraSources.map(source => [source.id, source.name, source.filename, source.media] as const)] as const) {
        const Id = nativeGuid(id);
        addItem({ Id, ParentId: folder, TopParentId: folder, Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
          IsMovie: true, MediaType: 'Video', Name: name, Path: filename, Size: media.Size,
          TotalBitrate: media.Bitrate, RunTimeTicks: media.RunTimeTicks,
          Data: JSON.stringify({ VideoType: 'VideoFile', Container: media.Container, DefaultVideoStreamIndex: 0 }) });
        for (const ParentItemId of [aggregate.Id, folder]) database.insert('AncestorIds', { ItemId: Id, ParentItemId });
        for (const stream of media.MediaStreams) database.insert('MediaStreamInfos', probeStreamRow(Id, stream));
        if (id === bitmapItemId) for (const [Index, Language] of [[4, 'eng'], [5, 'jpn']] as const) {
          database.insert('MediaStreamInfos', probeStreamRow(Id, { ...embeddedBitmap, Index, Language, IsExternal: true, Path: sidecar }));
        }
      }
    });
  } finally { database.close(); }
  return { filename, subtitle, subtitleBytes, databasePath, serverId, asset: asset.source, raw, bitmapFilename, bitmapBytes,
    sidecar, sidecarBytes, sidecarRaw, hdrFilename, hdrBytes, extraSources, externalAudio, externalAudioBytes, externalAudioRaw };
}

function portAvailable(port: number) {
  const server = createServer();
  return new Promise<boolean>(resolve => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(error => resolve(!error)));
  });
}

async function playback(origin: string | URL | undefined, authorization: string, protocol: string, scenario: string, report: PlaybackObservation, signal: AbortSignal) {
  const request = async (uri: string | URL, init: { method?: string; headers?: unknown; body?: string } = {} as { headers?: unknown ; method?: string; }) => {
    const headers = { Authorization: authorization, ...(init.headers as object) };
    const response = await fetch(new URL(uri, origin), { ...init, headers, signal });
    return { status: response.status, mime: response.headers.get('content-type'), bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const direct = scenario === 'direct';
  const event = scenario === 'event';
  const adaptive = scenario === 'adaptive';
  const externalBitmap = scenario === 'bitmapExternal';
  const embedPgs = scenario === 'embedPgs';
  const embedSrt = scenario === 'embedSrt';
  const embed = embedPgs || embedSrt;
  const bitmap = scenario === 'bitmap' || scenario === 'bitmapScale' || externalBitmap;
  const hdr = scenario === 'hdr';
  const externalAudio = scenario.startsWith('externalAudio') || embedSrt;
  const target = bitmap || embedPgs ? bitmapItemId : hdr ? hdrItemId : itemId;
  const audioIndex = externalAudio ? 5 : hdr ? 1 : 2;
  const burned = scenario === 'burn' || scenario === 'bitmap' || externalBitmap;
  const subtitleIndex = burned || embed ? externalBitmap || embedPgs ? 5 : 3 : -1;
  const scaled = scenario === 'scale' || adaptive || bitmap || burned || hdr;
  const codec = !adaptive && (direct || scaled || externalAudio || embed) ? 'ac3' : 'aac';
  const initialProfile = {
    MaxStreamingBitrate: 8000000,
    DirectPlayProfiles: [{ Type: 'Video', Container: 'ts', VideoCodec: 'h264', AudioCodec: codec }],
    TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: protocol, Container: embed ? 'mkv' : 'ts', VideoCodec: 'h264', AudioCodec: codec }],
  };
  const profile: typeof initialProfile & {
    CodecProfiles?: Array<{ Type: string; Codec: string; Conditions: { Property: string; Condition: string; Value: string; }[]; }>;
    SubtitleProfiles?: Array<{ Format: string; Method: string; Container?: string }>;
  } = initialProfile;
  if (scaled) profile.CodecProfiles = [{ Type: 'Video', Codec: 'h264',
    Conditions: [{ Property: 'Width', Condition: 'LessThanEqual', Value: '360' }] }];
  if (burned) profile.SubtitleProfiles = [{ Format: bitmap ? 'pgssub' : 'srt', Method: 'Encode' }];
  if (embed) profile.SubtitleProfiles = [{ Format: embedPgs ? 'pgssub' : 'srt', Method: 'Embed', Container: 'mkv' }];
  if (direct) {
    const capabilities = await request('/Sessions/Capabilities?PlayableMediaTypes=Video', { method: 'POST' });
    assert.equal(capabilities.status, 204, capabilities.bytes.toString());
  }
  const response = await request(`/Items/${target}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: target, AudioStreamIndex: audioIndex, SubtitleStreamIndex: subtitleIndex, DeviceProfile: profile }) });
  assert.equal(response.status, 200, response.bytes.toString());
  const info = JSON.parse(response.bytes.toString('utf8'));
  report.playbackInfo = info;
  assert.equal(info.MediaSources.length, 1);
  const [source] = info.MediaSources;
  assert.equal(source.DefaultAudioStreamIndex, audioIndex);
  assert.equal(source.SupportsTranscoding, true);
  assert.equal(source.SupportsDirectPlay, direct);
  if (direct) {
    assert.equal(source.TranscodingUrl, undefined);
    return;
  }
  const url = new URL(source.TranscodingUrl, origin);
  assert.equal(url.searchParams.get('VideoCodec'), 'h264');
  assert.equal(url.searchParams.get('AudioCodec'), codec);
  if (!adaptive && !bitmap && !hdr && !externalAudio && !embed) assert.equal(url.searchParams.get('TranscodeReasons'), burned ? 'SubtitleCodecNotSupported,VideoResolutionNotSupported'
    : scaled ? 'VideoResolutionNotSupported' : 'AudioCodecNotSupported');
  if (burned || embed) {
    assert.equal(url.searchParams.get('SubtitleStreamIndex'), String(subtitleIndex));
    assert.equal(url.searchParams.get('SubtitleMethod'), embed ? 'Embed' : 'Encode');
  }
  if (embed) assert.equal(url.searchParams.get('SubtitleCodec'), profile.SubtitleProfiles![0].Format);
  if (scaled) assert.equal(url.searchParams.get('MaxWidth'), '360');
  if (hdr) url.searchParams.set('Level', '60');
  if (scenario === 'http') {
    assert.equal(source.MediaStreams.find((stream: { Type: string }) => stream.Type === 'Video').VideoRangeType, 'SDR');
    url.searchParams.set('h264-rangetype', 'HDR10');
    report.videoRangeRequest = url.searchParams.get('h264-rangetype');
  }
  const remote = adaptive ? { headers: { 'X-Forwarded-For': '203.0.113.42' } } : undefined;
  if (adaptive) {
    const endpoint = await request('/System/Endpoint', remote);
    assert.equal(endpoint.status, 200);
    assert.equal(JSON.parse(endpoint.bytes.toString('utf8')).IsInNetwork, false);
    const disabled = await request(url, remote);
    assert.equal(disabled.status, 200);
    assert.equal(linesWithUris(disabled.bytes.toString()).length, 1);
    url.searchParams.set('EnableAdaptiveBitrateStreaming', 'true');
    url.searchParams.set('sTaRtTimeTicks', '10000000');
    const local = await request(url);
    assert.equal(local.status, 200);
    assert.equal(linesWithUris(local.bytes.toString()).length, 1);
  }
  const head = await request(url, { method: 'HEAD' });
  report.head = { status: head.status, mime: head.mime, length: head.bytes.length };
  assert.equal(head.status, 200); assert.equal(head.bytes.length, 0);
  let mediaUrl = url;
  if (protocol === 'hls') {
    const master = await request(url, remote);
    assert.equal(master.status, 200, master.bytes.toString()); report.master = master.bytes.toString();
    if (hdr) assert.match((report.master as string), /CODECS="avc1\.424033,ac-3"/u);
    if (scaled) {
      assert.match((report.master as string), /RESOLUTION=360x240/u);
      assert.match((report.master as string), adaptive ? /CODECS="avc1\.[^,"]+,mp4a\.40\.2"/u : /CODECS="avc1\.[^,"]+,ac-3"/u);
    } else if (externalAudio) assert.match((report.master as string), /CODECS="avc1\.[^,"]+,ac-3"/u);
    else assert.match((report.master as string), /CODECS="avc1\.[^,"]+,mp4a\.40\.2"/u);
    const variants = linesWithUris((report.master as string)).map((uri) => new URL(uri, url));
    if (adaptive) {
      assert.equal(variants.length, 3);
      for (const uri of variants) assert.ok(![...uri.searchParams.keys()].some(name => name.toLowerCase() === 'starttimeticks'));
      const rates = [...report.master.matchAll(/^#EXT-X-STREAM-INF:BANDWIDTH=(\d+),AVERAGE-BANDWIDTH=\1,/gmu)].map(match => Number(match[1]));
      assert.equal(rates.length, variants.length);
      report.adaptive = variants.map((uri, index) => ({ bandwidth: rates[index], videoBitrate: Number(uri.searchParams.get('VideoBitrate')) }));
      assert.ok(rates[0] > rates[1] && rates[1] > rates[2]);
      assert.equal(rates[0] - rates[1], rates[1] - rates[2]);
      assert.equal(report.adaptive[0].videoBitrate - report.adaptive[2].videoBitrate, rates[0] - rates[2]);
    }
    const variant = adaptive ? variants.at(-1) : variants[0];
    if (event) {
      variant!.pathname = variant!.pathname.replace(/\/main\.m3u8$/u, '/live.m3u8');
      variant!.searchParams.set('MinSegments', '1');
    }
    const playlist = await request(variant!, remote);
    assert.equal(playlist.status, 200, playlist.bytes.toString()); report.playlist = playlist.bytes.toString();
    if (event) assert.match((report.playlist as string), /#EXT-X-PLAYLIST-TYPE:EVENT/u);
    mediaUrl = new URL(linesWithUris((report.playlist as string))[0], variant);
    // Keep the original negotiated manifests. Exercise the encoder's enum
    // parsing on the segment request that actually creates the job.
    if (scenario === 'scale') mediaUrl.searchParams.set('TranscodeReasons', String((1 << 28) | (1 << 8) | 2));
    if (scenario === 'burn') mediaUrl.searchParams.set('TranscodeReasons', 'SubtitleCodecNotSupported,Unknown');
    if (scenario === 'hls') mediaUrl.searchParams.set('TranscodeReasons', 'AudioCodecNotSupported, ContainerNotSupported,AudioCodecNotSupported');
  }
  const media = await request(mediaUrl, remote);
  assert.equal(media.status, 200, media.bytes.subarray(0, 150).toString());
  report.stream = { mime: media.mime, size: media.bytes.length, sha256: sha256(media.bytes) };
  if (scenario === 'http') {
    const repeat = new URL(mediaUrl);
    repeat.searchParams.set('AudioCodec', 'ac3');
    repeat.searchParams.set('StartTimeTicks', '10000000');
    const reused = await request(repeat);
    assert.equal(reused.status, 200);
    report.reused = { mime: reused.mime, size: reused.bytes.length, sha256: sha256(reused.bytes) };
    assert.deepEqual(fixtureValue(report, "reused"), fixtureValue(report, "stream"), 'The same session reads existing output after changing encode and seek options.');
  }
  if (protocol === 'hls') {
    const session = await request('/Sessions?DeviceId=' + deviceId);
    assert.equal(session.status, 200);
    const sessions = JSON.parse(session.bytes.toString('utf8'));
    report.sessions = sessions;
    report.transcodingInfo = sessions.find((value: { DeviceId: string }) => value.DeviceId === deviceId)?.TranscodingInfo;
    assert.ok(fixtureValue(report, "transcodingInfo"));
    assert.equal(fixtureValue(report, "transcodingInfo", "IsAudioDirect"), !adaptive && (scaled || externalAudio));
    assert.equal(fixtureValue(report, "transcodingInfo", "IsVideoDirect"), !scaled);
    if (scenario === 'scale') assert.deepEqual(fixtureValue(report, 'transcodingInfo', 'TranscodeReasons'), ['VideoCodecNotSupported', 'VideoResolutionNotSupported']);
    if (scenario === 'burn') assert.deepEqual(fixtureValue(report, 'transcodingInfo', 'TranscodeReasons'), []);
    if (scenario === 'hls') assert.deepEqual(fixtureValue(report, 'transcodingInfo', 'TranscodeReasons'), ['ContainerNotSupported', 'AudioCodecNotSupported']);
  }
  const stop = '/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: info.PlaySessionId });
  report.stop = (await request(stop, { method: 'DELETE' })).status;
  assert.equal(fixtureValue(report, "stop"), 204);
  return media.bytes;
}

const requestFrom = (origin: string | URL | undefined, authorization: string, signal?: AbortSignal) => (route: string | URL, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) => fetch(new URL(route, origin), {
  ...options, headers: { Authorization: authorization, ...options.headers }, signal,
});

async function captureHdrVariants(origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const results: NonNullable<CaptureResults['hdrVariants']> = evidence[label].hdrVariants = [];
  // Native can reuse the first HLS segment within a playback session.
  // Open a fresh session to verify the actual output of each advertised URI.
  for (const [index, codec] of ['hevc', 'hevc', 'h264'].entries()) {
    const info = await request(`/Items/${hdrItemId}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ MediaSourceId: hdrItemId, AudioStreamIndex: 1, SubtitleStreamIndex: -1, EnableDirectPlay: false, EnableDirectStream: false,
        DeviceProfile: { MaxStreamingBitrate: 8000000, TranscodingProfiles: [
          { Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts', VideoCodec: 'hevc', AudioCodec: 'ac3' },
        ] } }) });
    assert.equal(info.status, 200);
    const { MediaSources: [source], PlaySessionId } = await info.json();
    const master = new URL(source.TranscodingUrl, origin);
    const response = await request(master);
    assert.equal(response.status, 200);
    const manifest = await response.text();
    (evidence[label] as { hdrVariantManifest: string }).hdrVariantManifest ??= manifest;
    const variants = [...manifest.matchAll(/^#EXT-X-STREAM-INF:BANDWIDTH=(\d+),AVERAGE-BANDWIDTH=\1,VIDEO-RANGE=(PQ|SDR),CODECS="([^"]+)"[^\r\n]*\r?\n([^\r\n]+)/gmu)];
    assert.equal(variants.length, 3);
    assert.deepEqual(variants.map(variant => variant[2]), ['PQ', 'SDR', 'SDR']);
    assert.ok(variants.every(variant => variant[1] === variants[0][1]));
    const [, bandwidth, range, codecs, uri] = variants[index];
    const variant = new URL(uri, master);
    assert.equal(variant.origin, origin);
    assert.equal(variant.searchParams.get('VideoCodec'), codec);
    if (index > 0) assert.equal(variant.searchParams.get('AllowVideoStreamCopy')?.toLowerCase(), 'false');
    if (index === 1) assert.equal(variant.searchParams.get('hevc-profile'), 'main');
    const initialResult = { bandwidth: Number(bandwidth), range, codecs };
    const result: typeof initialResult & { video?: Array<string | null | undefined>; videoFrames?: ReturnType<typeof sha256>; audioPackets?: ReturnType<typeof sha256> } = initialResult;
    results.push(result);
    try {
      const playlist = await request(variant);
      assert.equal(playlist.status, 200);
      const segment = new URL(linesWithUris(await playlist.text())[0], variant);
      assert.equal(segment.origin, origin);
      assert.equal(segment.searchParams.get('PlaySessionId'), PlaySessionId);
      if (index > 0) assert.equal(segment.searchParams.get('AllowVideoStreamCopy')?.toLowerCase(), 'false');
      const media = await request(segment);
      assert.equal(media.status, 200);
      const bytes = Buffer.from(await media.arrayBuffer());
      const filename = path.join(root, `${label}-hdr-variant-${index}.ts`);
      await writeFile(filename, bytes, { signal });
      const probed = await probe(filename, evidence, signal);
      const video = probed.streams.find(stream => stream.codec_type === 'video')!;
      result.video = [video.codec_name, video.pix_fmt, video.color_transfer, video.color_primaries];
      assert.deepEqual(result.video, [codec, ...(index ? ['yuv420p', 'bt709', 'bt709'] : ['yuv420p10le', 'smpte2084', 'bt2020'])]);
      result.videoFrames = sha256(await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0',
        '-f', 'framemd5', '-'], evidence.commands, signal));
      result.audioPackets = sha256(JSON.stringify(packets(probed, 'audio')));
    } finally {
      const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
      assert.equal(stop.status, 204);
    }
  }
}

async function readHlsFragment(request: (url: URL) => Promise<Response>, variant: URL) {
  const response = await request(variant);
  assert.equal(response.status, 200);
  const playlist = await response.text();
  const initialization = /^#EXT-X-MAP:URI="([^"]+)"/mu.exec(playlist)?.[1];
  const firstUri = linesWithUris(playlist)[0];
  assert.ok(firstUri);
  const files = [];
  for (const uri of initialization ? [initialization, firstUri] : [firstUri]) {
    const url = new URL(uri, variant);
    assert.equal(url.origin, variant.origin);
    const media = await request(url);
    assert.equal(media.status, 200);
    files.push(Buffer.from(await media.arrayBuffer()));
  }
  return { initialization, bytes: Buffer.concat(files) };
}

async function captureDolbyVision(origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const cases = [
    { id: doviItemId, range: 'DOVIWithHDR10', requested: 'HDR10', tag: 'hvc1', retained: true },
    { id: doviItemId, range: 'DOVIWithHDR10', requested: 'DOVI|DOVIWithHDR10', tag: 'hvc1', retained: true },
    { id: invalidDoviItemId, range: 'DOVIInvalid', requested: 'DOVI|DOVIInvalid', tag: 'hvc1', retained: false },
  ];
  const observations: NonNullable<CaptureResults['dolbyVision']> = evidence[label].dolbyVision = [];
  for (const [index, { id, range, requested, tag, retained }] of cases.entries()) {
    const info = await request(`/Items/${id}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ MediaSourceId: id, AudioStreamIndex: 1, SubtitleStreamIndex: -1, EnableDirectPlay: false, EnableDirectStream: false,
        DeviceProfile: { MaxStreamingBitrate: 8000000,
          TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4', VideoCodec: 'hevc', AudioCodec: 'ac3' }],
          CodecProfiles: [{ Type: 'Video', Codec: 'hevc', Conditions: [{ Property: 'VideoRangeType', Condition: 'EqualsAny', Value: requested }] }],
        } }) });
    assert.equal(info.status, 200);
    const { MediaSources: [source], PlaySessionId } = await info.json();
    const master = new URL(source.TranscodingUrl, origin);
    const requestedRanges = master.searchParams.get('hevc-rangetype')?.split(/[|,]/u);
    const initialObserved = { range: source.MediaStreams.find((stream: { Type: string }) => stream.Type === 'Video').VideoRangeType, requestedRanges };
    const observed: typeof initialObserved & {
      supplemental?: undefined | string;
      video?: Array<string | null | undefined>;
      rpu?: boolean;
      videoPackets?: ReturnType<typeof sha256>;
      audioPackets?: ReturnType<typeof sha256>;
      decoded?: ReturnType<typeof sha256>;
    } = initialObserved;
    observations.push(observed);
    assert.equal(observed.range, range);
    assert.deepEqual(requestedRanges, requested.split('|'));
    try {
      const response = await request(master);
      assert.equal(response.status, 200);
      const manifest = await response.text();
      const supplemental = /^#EXT-X-STREAM-INF:[^\r\n]*,SUPPLEMENTAL-CODECS="([^"]+)"/mu.exec(manifest)?.[1];
      observed.supplemental = supplemental;
      if (retained) assert.match(supplemental!, /^dvh1\.08\.\d{2}\/db1p$/u);
      else assert.equal(supplemental, undefined);
      const variant = new URL(linesWithUris(manifest)[0], master);
      assert.equal(variant.origin, origin);
      const fragment = await readHlsFragment(request, variant);
      assert.ok(fragment.initialization);
      const filename = path.join(root, `${label}-dolby-vision-${index}.mp4`);
      await writeFile(filename, fragment.bytes, { signal });
      const output = await probe(filename, evidence, signal);
      const stream = output.streams.find(stream => stream.codec_type === 'video')!;
      observed.video = [stream.codec_name, stream.codec_tag_string, stream.pix_fmt, stream.color_transfer, stream.color_primaries];
      assert.deepEqual(observed.video, ['hevc', tag, 'yuv420p10le', 'smpte2084', 'bt2020']);
      const payload = await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0', '-c', 'copy',
        '-bsf:v', 'hevc_mp4toannexb', '-f', 'hevc', '-'], evidence.commands, signal);
      observed.rpu = payload.includes(Buffer.from([0, 0, 1, 0x7c, 1, 0x19]));
      assert.equal(observed.rpu, retained);
      observed.videoPackets = sha256(JSON.stringify(packets(output, 'video')));
      observed.audioPackets = sha256(JSON.stringify(packets(output, 'audio')));
      observed.decoded = sha256(await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0',
        '-f', 'framemd5', '-'], evidence.commands, signal));
    } finally {
      const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
      assert.equal(stop.status, 204);
    }
  }
}

async function captureRotation(origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const observations = (evidence[label] as { rotation: unknown }).rotation = {} as {
    [key: string]: { width: unknown; height: unknown; rotation: unknown; copy: boolean; audioPackets: ReturnType<typeof sha256>; decoded: ReturnType<typeof sha256> };
  };
  for (const container of ['ts', 'mp4']) {
    const info = await request(`/Items/${rotatedItemId}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ MediaSourceId: rotatedItemId, AudioStreamIndex: 1, SubtitleStreamIndex: -1,
        EnableDirectPlay: false, EnableDirectStream: false, DeviceProfile: { MaxStreamingBitrate: 8000000,
          TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: container, VideoCodec: 'h264', AudioCodec: 'ac3' }],
        } }) });
    assert.equal(info.status, 200);
    const { MediaSources: [source], PlaySessionId } = await info.json();
    const input = source.MediaStreams.find((value: { Type: string }) => value.Type === 'Video');
    assert.equal(Math.abs(input.Rotation), 90);
    const master = new URL(source.TranscodingUrl, origin);
    try {
      const response = await request(master);
      assert.equal(response.status, 200);
      const variant = new URL(linesWithUris(await response.text())[0], master);
      assert.equal(variant.origin, origin);
      const copy = variant.searchParams.get('AllowVideoStreamCopy')?.toLowerCase() !== 'false';
      assert.equal(copy, container === 'mp4');
      const fragment = await readHlsFragment(request, variant);
      assert.equal(Boolean(fragment.initialization), copy);
      const filename = path.join(root, `${label}-rotated.${container}`);
      await writeFile(filename, fragment.bytes, { signal });
      const output = await probe(filename, evidence, signal);
      const video = output.streams.find(stream => stream.codec_type === 'video')!;
      const rotation = video.side_data_list?.find(value => value.side_data_type === 'Display Matrix')?.rotation ?? 0;
      assert.equal(Math.abs(rotation), copy ? 90 : 0);
      if (copy) assert.deepEqual([video.width, video.height], [input.Width, input.Height]);
      else assert.ok(video.height! > video.width!, 'The TS encodes the rotated display orientation.');
      observations[container] = { width: video.width, height: video.height, rotation, copy,
        audioPackets: sha256(JSON.stringify(packets(output, 'audio'))),
        decoded: sha256(await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0',
          '-f', 'framemd5', '-'], evidence.commands, signal)) };
    } finally {
      const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
      assert.equal(stop.status, 204);
    }
  }
}

async function captureFmp4Codec({ codec, id, requestedRange }: { codec: string; id: string; requestedRange?: string | undefined }, origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const evidenceByCodec: Record<string, CodecObservation> = evidence[label].fmp4Codecs ??= {};
  const info = await request(`/Items/${id}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: id, SubtitleStreamIndex: -1, EnableDirectPlay: false, EnableDirectStream: false,
      DeviceProfile: { MaxStreamingBitrate: 120000000,
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4', VideoCodec: codec, AudioCodec: 'aac' }],
        CodecProfiles: requestedRange ? [{ Type: 'Video', Codec: codec,
          Conditions: [{ Property: 'VideoRangeType', Condition: 'EqualsAny', Value: requestedRange }] }] : [],
      } }) });
  assert.equal(info.status, 200);
  const { MediaSources: [source], PlaySessionId } = await info.json();
  const input = source.MediaStreams.find((stream: { Type: string }) => stream.Type === 'Video');
  const expected = {
    hevc: ['hvc1.1.4.L153.B0', 'hvc1.1.4.L150.B0'],
    vp9: ['vp09.02.21.10'],
    av1: [`av01.0.${String(input.Level).padStart(2, '0')}M.10`],
  }[codec];
  const master = new URL(source.TranscodingUrl, origin);
  const observedRange = master.searchParams.get(`${codec}-rangetype`);
  if (requestedRange) {
    assert.equal(input.VideoRangeType, 'SDR');
    assert.equal(observedRange, requestedRange);
  }
  try {
    const response = await request(master);
    assert.equal(response.status, 200);
    const manifest = await response.text();
    const renditions = [...manifest.matchAll(/^#EXT-X-STREAM-INF:BANDWIDTH=(\d+),[^\r\n]*,VIDEO-RANGE=SDR,CODECS="([^"]+)"/gmu)];
    const observed: CodecObservation = evidenceByCodec[codec] = { sourceRange: input.VideoRangeType,
      requestedRange: observedRange, codecDeclarations: renditions.map(entry => entry[2]) };
    assert.deepEqual(observed.codecDeclarations, expected);
    const uris = linesWithUris(manifest);
    assert.equal(uris.length, expected!.length);
    assert.ok(uris.every((uri) => uri === uris[0]));
    assert.ok(renditions.every(entry => entry[1] === renditions[0][1]));
    const variant = new URL(uris.at(-1)!, master);
    assert.equal(variant.origin, origin);
    const fragment = await readHlsFragment(request, variant);
    assert.ok(fragment.initialization);
    const filename = path.join(root, `${label}-${codec}-copy.mp4`);
    await writeFile(filename, fragment.bytes, { signal });
    const output = await probe(filename, evidence, signal);
    const video = output.streams.find(stream => stream.codec_type === 'video')!;
    assert.deepEqual([video.codec_name, video.level, video.width, video.height, video.pix_fmt],
      [codec, input.Level, input.Width, input.Height, input.PixelFormat]);
    observed.bandwidth = Number(renditions[0][1]);
    observed.videoPackets = sha256(JSON.stringify(packets(output, 'video')));
  } finally {
    const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
    assert.equal(stop.status, 204);
  }
}

async function captureAv1Encoding(origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const info = await request(`/Items/${itemId}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: itemId, AudioStreamIndex: 2, SubtitleStreamIndex: -1,
      EnableDirectPlay: false, EnableDirectStream: false, DeviceProfile: { MaxStreamingBitrate: 8000000,
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4', VideoCodec: 'av1', AudioCodec: 'ac3' }],
        CodecProfiles: [{ Type: 'Video', Codec: 'av1', Conditions: [
          { Property: 'Width', Condition: 'LessThanEqual', Value: '360' },
          { Property: 'VideoLevel', Condition: 'LessThanEqual', Value: '19' },
        ] }],
      } }) });
  assert.equal(info.status, 200);
  const { MediaSources: [source], PlaySessionId } = await info.json();
  const master = new URL(source.TranscodingUrl, origin);
  assert.equal(master.searchParams.get('VideoCodec'), 'av1');
  assert.equal(master.searchParams.get('av1-level'), '19');
  try {
    const response = await request(master);
    assert.equal(response.status, 200);
    const manifest = await response.text();
    assert.match(manifest, /CODECS="av01\.0\.15M\.08,ac-3"/u);
    const variant = new URL(linesWithUris(manifest)[0], master);
    assert.equal(variant.origin, origin);
    const fragment = await readHlsFragment(request, variant);
    assert.ok(fragment.initialization);
    const filename = path.join(root, `${label}-av1-encoded.mp4`);
    await writeFile(filename, fragment.bytes, { signal });
    const output = await probe(filename, evidence, signal);
    const video = output.streams.find(stream => stream.codec_type === 'video')!;
    assert.deepEqual([video.codec_name, video.width, video.height, video.pix_fmt], ['av1', 360, 240, 'yuv420p']);
    assert.ok(packets(output, 'video').length > 1);
    const decoded = await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0', '-f', 'framemd5', '-'], evidence.commands, signal);
    (evidence[label] as { av1Encoded: unknown }).av1Encoded = { profile: video.profile, level: video.level,
      decoded: sha256(decoded), audioPackets: sha256(JSON.stringify(packets(output, 'audio'))) };
  } finally {
    const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
    assert.equal(stop.status, 204);
  }
}

async function capturePreroll(copyAudio: boolean, origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const target = copyAudio ? copiedAudioItemId : prerollItemId;
  const info = await request(`/Items/${target}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: target, AudioStreamIndex: 1, SubtitleStreamIndex: -1,
      EnableDirectPlay: false, EnableDirectStream: false, DeviceProfile: { MaxStreamingBitrate: 8000000,
        ...(copyAudio && { CodecProfiles: [{ Type: 'Video', Codec: 'h264',
          Conditions: [{ Property: 'Width', Condition: 'LessThanEqual', Value: '160' }] }] }),
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac' }],
      } }) });
  assert.equal(info.status, 200);
  const { MediaSources: [source], PlaySessionId } = await info.json();
  const master = new URL(source.TranscodingUrl, origin);
  try {
    const response = await request(master);
    assert.equal(response.status, 200);
    const variant = new URL(linesWithUris(await response.text())[0], master);
    assert.equal(variant.origin, origin);
    const playlist = await request(variant);
    assert.equal(playlist.status, 200);
    // Request a later fragment first. Reading segment zero would start a
    // continuous encode and never exercise FFmpeg's input seek.
    const segment = new URL(linesWithUris(await playlist.text())[1], variant);
    assert.equal(segment.origin, origin);
    const runtimeTicks = segment.searchParams.get('runtimeTicks');
    assert.ok(runtimeTicks && BigInt(runtimeTicks) > 0n);
    const media = await request(segment);
    assert.equal(media.status, 200);
    const filename = path.join(root, `${label}-${copyAudio ? 'copied-audio' : 'audio-preroll'}.ts`);
    await writeFile(filename, new Uint8Array(await media.arrayBuffer()), { signal });
    const output = await probe(filename, evidence, signal);
    assert.equal(output.streams.find(stream => stream.codec_type === 'audio')?.codec_name, 'aac');
    assert.equal(output.streams.find(stream => stream.codec_type === 'video')?.codec_name, 'h264');
    const audio = packets(output, 'audio'), video = packets(output, 'video');
    const audioStart = audio[0]?.pts, videoStart = video[0]?.pts;
    assert.ok(audioStart && videoStart && Math.abs(Number(audioStart) - Number(videoStart)) < 0.1,
      `Expected aligned audio and video after seek, got ${audioStart}s and ${videoStart}s`);
    const timing = { runtimeTicks, audioStart, videoStart, audioPackets: sha256(JSON.stringify(audio)) };
    if (copyAudio) {
      assert.equal(output.streams.find(stream => stream.codec_type === 'video')?.width, 160);
      // The first complete AAC packet and the first decoded 25 fps frame
      // can land on different sample boundaries after an accurate seek.
      assert.ok(Math.abs(Number(audioStart) - Number(videoStart)) <= 1 / 25);
      evidence[label].copiedAudio = { ...timing, videoTimeline: sha256(JSON.stringify(video.map(({ pts, duration }) => [pts, duration]))) };
    } else evidence[label].preroll = { ...timing, videoPackets: sha256(JSON.stringify(video)) };
  } finally {
    const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
    assert.equal(stop.status, 204);
  }
}

async function captureOpus(origin: string | URL | undefined, authorization: string, root: string, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const request = requestFrom(origin, authorization, signal);
  const info = await request(`/Items/${opusItemId}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ MediaSourceId: opusItemId, AudioStreamIndex: 1, SubtitleStreamIndex: -1,
      EnableDirectPlay: false, EnableDirectStream: false, DeviceProfile: { MaxStreamingBitrate: 8000000,
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'opus' }],
      } }) });
  assert.equal(info.status, 200);
  const { MediaSources: [source], PlaySessionId } = await info.json();
  const master = new URL(source.TranscodingUrl, origin);
  try {
    const response = await request(master);
    assert.equal(response.status, 200);
    const manifest = await response.text();
    assert.match(manifest, /CODECS="avc1\.[^,"]+,Opus"/u);
    const variant = new URL(linesWithUris(manifest)[0], master);
    assert.equal(variant.origin, origin);
    const fragment = await readHlsFragment(request, variant);
    assert.ok(fragment.initialization);
    const filename = path.join(root, `${label}-opus-copy.mp4`);
    await writeFile(filename, fragment.bytes, { signal });
    const output = await probe(filename, evidence, signal);
    const audio = output.streams.find(stream => stream.codec_type === 'audio')!;
    assert.deepEqual([audio?.codec_name, audio?.sample_rate, audio?.channels], ['opus', '48000', 2]);
    assert.ok(packets(output, 'audio').length > 1);
    evidence[label].opus = { audioPackets: sha256(JSON.stringify(packets(output, 'audio'))),
      videoPackets: sha256(JSON.stringify(packets(output, 'video'))) };
  } finally {
    const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId, playSessionId: PlaySessionId }), { method: 'DELETE' });
    assert.equal(stop.status, 204);
  }
}

async function captureTimedText(origin: string | URL | undefined, authorization: string, _root: unknown, label: CaptureLabel, evidence: CaptureEvidence, signal: AbortSignal | undefined) {
  const results = evidence[label].timedText = {} as { [key: string]: { codec: unknown; method: unknown; directPlay: unknown } };
  const headers = { Authorization: authorization, 'Content-Type': 'application/json' };
  for (const format of ['srt', 'vtt']) {
    const response = await fetch(new URL(`/Items/${timedTextItemId}/PlaybackInfo`, origin), {
      method: 'POST', headers, signal, body: JSON.stringify({
        MediaSourceId: timedTextItemId, SubtitleStreamIndex: 2,
        DeviceProfile: {
          Name: 'Embedded timed text fixture', MaxStreamingBitrate: 30000000,
          DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }],
          SubtitleProfiles: [{ Format: format, Method: 'External' }],
        },
      }),
    });
    assert.equal(response.status, 200);
    const [source] = (await response.json()).MediaSources;
    const stream = source.MediaStreams.find((stream: { Type: string; Index: number }) => stream.Type === 'Subtitle' && stream.Index === 2);
    const result = results[format] = { codec: stream?.Codec, method: stream?.DeliveryMethod, directPlay: source.SupportsDirectPlay };
    assert.equal(stream?.Codec, 'mov_text');
    assert.equal(stream.IsTextSubtitleStream, true);
    assert.equal(stream.SupportsExternalStream, true);
    assert.equal(source.SupportsDirectPlay, true);
    assert.equal(stream.DeliveryMethod, 'External');
    const delivery = new URL(stream.DeliveryUrl, origin);
    assert.equal(delivery.origin, origin);
    assert.ok(delivery.pathname.endsWith('/Stream.' + format));
    (result as typeof result & { path: string }).path = delivery.pathname;
    const subtitle = await fetch(delivery, { headers, signal });
    const bytes = Buffer.from(await subtitle.arrayBuffer());
    Object.assign(result, { status: subtitle.status, contentType: subtitle.headers.get('content-type')?.split(';')[0],
      sha256: sha256(bytes), bytes: bytes.length, text: bytes.toString('utf8') });
    assert.equal(fixtureValue(result, "status"), 200);
    assert.match((fixtureValue(result, "text") as string), /Timed subtitle/u);
    if (format === 'vtt') assert.match((fixtureValue(result, "text") as string), /^WEBVTT/u);
  }
}

async function extractKeyframes(origin: string, authorization: string, signal: AbortSignal) {
  const headers = { Authorization: authorization };
  const task = '/ScheduledTasks/' + keyframeExtractionTaskId;
  const start = await fetch(origin + '/ScheduledTasks/Running/' + keyframeExtractionTaskId, { method: 'POST', headers, signal });
  assert.equal(start.status, 204, await start.text());
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await fetch(origin + task, { headers, signal });
    assert.equal(response.status, 200);
    const info = await response.json();
    if (info.State === 'Idle' && info.LastExecutionResult) {
      assert.equal(info.Key, 'KeyframeExtraction');
      assert.equal(info.LastExecutionResult.Status, 'Completed', JSON.stringify(info.LastExecutionResult));
      return info;
    }
    await delay(50, undefined, { signal });
  }
  assert.fail('The keyframe extraction task did not complete.');
}

const initialBackendChecks = {
  videotoolbox: { device: 'videotoolbox=vt', decoder: 'videotoolbox', scaler: 'scale_vt', overlay: 'overlay_videotoolbox', check: ['-allow_sw', '0'] },
  nvenc: { device: 'cuda=cu:0', decoder: 'cuda', scaler: 'scale_cuda', overlay: 'overlay_cuda', check: [] },
  amf: { device: 'd3d11va=dx11:,vendor=0x1002', decoder: 'd3d11va', scaler: 'scale_opencl', overlay: 'overlay_opencl', check: [] },
};
const backendChecks: Record<string, (typeof initialBackendChecks)[keyof typeof initialBackendChecks]> = initialBackendChecks;
const backends = ['software', ...(process.platform === 'darwin' ? ['videotoolbox'] : ['nvenc']), ...(process.platform === 'win32' ? ['amf'] : [])];
for (const backend of backends) test(backend === 'software'
  ? 'real mixed playback, HLS scaling and subtitles, and scheduled keyframes match the designated server'
  : `${backend} checks physical availability and compares HTTP playback when it can encode`, {
  skip: !enabled, timeout: 300000,
}, nativeCase((t, port) => mediaLease.run(async () => {
  const output = await createPrivateFilterOutput(path.join(validationOutputRoot(), 'mixed-transcode-' + randomUUID()));
  const root = output.root;
  const referenceRoot = path.join(root, 'reference');
  const nativeOrigin = 'http://127.0.0.1:' + port;
  const initialEvidence = { commands: [] as MediaToolRun[], native: {} as {
    keyframeTask?: Awaited<ReturnType<typeof extractKeyframes>>;
    keyframes?: unknown;
    burn?: unknown;
    hdrVariants?: CaptureResults['hdrVariants'];
    dolbyVision?: CaptureResults['dolbyVision'];
    rotation?: unknown;
    fmp4Codecs?: CaptureResults['fmp4Codecs'];
    av1Encoded?: unknown;
    opus?: CaptureResults['opus'];
    preroll?: CaptureResults['preroll'];
    copiedAudio?: CaptureResults['copiedAudio'];
    timedText?: CaptureResults['timedText'];
    [key: string]: unknown;
  }, node: {} as {
    keyframeTask?: Awaited<ReturnType<typeof extractKeyframes>>;
    keyframes?: import('../../src/database/postgres-contracts.js').PostgresRow;
    hdrVariants?: CaptureResults['hdrVariants'];
    dolbyVision?: CaptureResults['dolbyVision'];
    rotation?: unknown;
    fmp4Codecs?: CaptureResults['fmp4Codecs'];
    av1Encoded?: unknown;
    opus?: CaptureResults['opus'];
    preroll?: CaptureResults['preroll'];
    copiedAudio?: CaptureResults['copiedAudio'];
    timedText?: CaptureResults['timedText'];
    [key: string]: unknown;
  }, nodeProcesses: [] as Array<{ pid: number | undefined; args: string[]; }>, diagnostics: [] as Array<{ message: ReturnType<typeof failureProperty>; details: unknown }>, scenarioErrors: [] as SeedEvidence['scenarioErrors'] };
  const evidence: typeof initialEvidence & {
    nativeShutdown?: { cleanShutdown: boolean; pidGone: boolean };
    deviceProbe?: { backend: string; exitCode: null | number; signal: null | string; bytes: number ; playback?: string; };
    reference?: unknown;
    sourceBindings?: Array<{ path: string; sha256: string; }>;
    timedTextSourceBindings?: Array<{ path: string; sha256: string; }>;
    timedTextSource?: SeedEvidence['timedTextSource'];
    source?: typeof import('../fixtures/frozen-av/input.json')["files"][number];
    transfer?: Awaited<ReturnType<typeof transferDatabase>>;
    nativeFfmpeg?: unknown;
    nodeSubtitleProcesses?: Array<{ args: readonly string[] }>;
    error?: string;
    [key: string]: unknown;
  } = initialEvidence;
  const hardware = backend !== 'software';
  const burns = [['hls', 'burn'], ['hls', 'bitmapScale'], ['hls', 'bitmap'], ['hls', 'bitmapExternal']];
  const scenarios = hardware ? [['hls', 'direct'], ['hls', 'hls'], ['hls', 'scale'], ...burns]
    : [['hls', 'direct'], ['hls', 'hls'], ['http', 'http'], ['hls', 'scale'], ['hls', 'adaptive'], ['hls', 'event'], ...burns, ['hls', 'hdr'],
      ['http', 'externalAudioHttp'], ['hls', 'externalAudioHls'], ['http', 'embedSrt'], ['http', 'embedPgs']];
  if (backend === 'nvenc' || backend === 'videotoolbox') scenarios.push(['hls', 'hdr']);
  let current: Awaited<ReturnType<typeof currentNativeReference>>, native: ReturnType<typeof current.start> | undefined, proxy: Awaited<ReturnType<typeof startOwnedMediaProxy>>, nodeMedia: Awaited<ReturnType<typeof extractionFixture>>, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, authorization: string, failure: ReturnType<typeof output.publicError> | undefined;
  async function stopNative() {
    if (!native) return;
    const instance = native;
    native = undefined;
    evidence.nativeShutdown = await instance.stop(async () => {
      const response = await fetch(nativeOrigin + '/System/Shutdown', { method: 'POST', headers: { Authorization: authorization, Connection: 'close' },
        signal: AbortSignal.timeout(15000) });
      await response.arrayBuffer();
      return response.status;
    }, () => portAvailable(port));
    assert.equal(evidence.nativeShutdown.cleanShutdown, true);
    assert.equal(evidence.nativeShutdown.pidGone, true);
  }
  async function capture(origin: string, label: CaptureLabel) {
    const results = evidence[label];
    for (const [protocol, scenario] of scenarios) {
      const result: PlaybackObservation = results[scenario] = {};
      try {
        const bytes = await playback(origin, authorization, protocol, scenario, result, t.signal);
        if (!bytes) continue;
        const embedded = scenario.startsWith('embed');
        const filename = path.join(root, label + '-' + scenario + (embedded ? '.mkv' : '.ts'));
        await writeFile(filename, bytes);
        result.probe = await probe(filename, evidence, t.signal);
        const audio = result.probe.streams.find(stream => stream.codec_type === 'audio')!;
        const scaled = ['scale', 'adaptive', 'burn', 'bitmapScale', 'bitmap', 'bitmapExternal', 'hdr'].includes(scenario);
        assert.equal(audio.codec_name, scenario !== 'adaptive' && (scaled || embedded || scenario.startsWith('externalAudio')) ? 'ac3' : 'aac');
        assert.equal(audio.channels, 2);
        assert.equal(audio.sample_rate, '48000');
        if (scaled) {
          const video = result.probe.streams.find(stream => stream.codec_type === 'video')!;
          assert.deepEqual([video.codec_name, video.width, video.height, video.pix_fmt], ['h264', 360, 240, 'yuv420p']);
          if (scenario === 'hdr') assert.deepEqual([video.color_space, video.color_transfer, video.color_primaries], ['bt709', 'bt709', 'bt709']);
          result.decoded = (await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0',
            '-f', 'framemd5', '-'], evidence.commands, t.signal)).toString('utf8');
        }
        if (embedded) {
          const [subtitle] = result.probe.streams.filter((stream: { codec_type: string }) => stream.codec_type === 'subtitle');
          assert.equal(subtitle.codec_name, scenario === 'embedPgs' ? 'hdmv_pgs_subtitle' : 'subrip');
          assert.equal(subtitle.disposition!.default, 1);
          if (scenario === 'embedSrt') {
            result.subtitleText = (await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:s:0', '-f', 'srt', '-'], evidence.commands, t.signal)).toString('utf8');
            assert.match(result.subtitleText, /Timed subtitle/u);
          }
        }
        await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v', '-map', '0:a', '-f', 'null', '-'], evidence.commands, t.signal);
      } catch (error) {
        t.signal.throwIfAborted();
        result.error = output.publicError(error).message;
        evidence.scenarioErrors.push({ label, scenario, error: result.error });
      }
    }
    if (!hardware) for (const [scenario, capture] of [
      ['dolbyVision', captureDolbyVision], ['hdrVariants', captureHdrVariants], ['rotation', captureRotation],
      ...fmp4CodecFixtures.map(fixture => [fixture.codec, (...args: Parameters<typeof captureFmp4Codec> extends [unknown, ...infer Rest] ? Rest : never) => captureFmp4Codec(fixture, ...args)] as const),
      ['copiedAudio', capturePreroll.bind(null, true)], ['preroll', capturePreroll.bind(null, false)],
      ['av1Encoding', captureAv1Encoding], ['opus', captureOpus],
      ['timedText', captureTimedText],
    ] as const) {
      if (evidence.scenarioErrors.some(error => error.label === 'fixture' && error.scenario === scenario)) continue;
      try { await capture(origin, authorization, root, label, evidence, t.signal); }
      catch (error) {
        t.signal.throwIfAborted();
        evidence.scenarioErrors.push({ label, scenario, error: output.publicError(error).message });
      }
    }
  }
  try {
    await mkdir(root);
    if (hardware) {
      const { device, check } = backendChecks[backend];
      const { stdout, exitCode, signal } = await captureMediaProcess(validationExecutable('ffmpeg'),
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-init_hw_device', device,
          '-f', 'lavfi', '-i', 'testsrc2=size=360x240:rate=24', '-frames:v', '2', '-c:v', `h264_${backend}`, ...check,
          '-f', 'h264', 'pipe:1'], { timeoutMs: 15000, maxOutputBytes: 1024 * 1024, signal: t.signal });
      evidence.deviceProbe = { backend, exitCode, signal, bytes: stdout.length };
      if (exitCode !== 0) {
        assert.equal(stdout.length, 0, 'An unavailable device must not produce encoded output.');
        evidence.deviceProbe.playback = 'device-unavailable';
        t.diagnostic(`The ${backend} device remains pending after the actual encode probe failed.`);
        return;
      }
      assert.ok(stdout.length > 4 && stdout.readUInt32BE() === 1);
      evidence.deviceProbe.playback = 'encoding-available';
    }
    current = await currentNativeReference();
    output.addSecret(root);
    output.addSecret(current.accessToken);
    output.addSecret(process.env.MEDIAMANAGER_TEST_POSTGRES);
    authorization = `MediaBrowser Client="Mixed transcode fixture", Device="Isolated", DeviceId="${deviceId}", Version="1", Token="${current.accessToken}"`;
    evidence.reference = current.preparation;
    evidence.sourceBindings = await current.sourceBindings(['Jellyfin.Api/Helpers/MediaInfoHelper.cs',
      'Jellyfin.Api/Helpers/StreamingHelpers.cs', 'Jellyfin.Api/Helpers/DynamicHlsHelper.cs', 'Jellyfin.Api/Helpers/HlsCodecStringHelpers.cs',
      'Jellyfin.Api/Controllers/DynamicHlsController.cs',
      'Jellyfin.Api/Helpers/FileStreamResponseHelpers.cs', 'MediaBrowser.Controller/MediaEncoding/EncodingHelper.cs']);
    if (!hardware) evidence.timedTextSourceBindings = await current.sourceBindings(['Jellyfin.Api/Controllers/SubtitleController.cs',
      'MediaBrowser.MediaEncoding/Subtitles/SubtitleEncoder.cs', 'MediaBrowser.Model/Entities/MediaStream.cs', 'MediaBrowser.Model/Dlna/StreamBuilder.cs']);
    await cp(current.sourceRoot, referenceRoot, { recursive: true });
    await current.prepareClone(referenceRoot, port);
    const remoteFixture = hardware ? {} : { KnownProxies: ['127.0.0.1'], EnableRemoteAccess: true };
    if (!hardware) {
      const filename = path.join(referenceRoot, 'config', 'network.xml');
      const { value, node } = readConfigurationDocument(await readFile(filename), 'network');
      await writeConfigurationFile(filename, 'network', { ...value, ...remoteFixture }, { source: node });
      const encodingPath = path.join(referenceRoot, 'config', 'encoding.xml');
      const encoding = readConfigurationDocument(await readFile(encodingPath), 'encoding');
      await writeConfigurationFile(encodingPath, 'encoding', { ...encoding.value, AllowHevcEncoding: true, AllowAv1Encoding: true }, { source: encoding.node });
    }
    if (hardware) {
      const filename = path.join(referenceRoot, 'config', 'encoding.xml');
      const { value, node } = readConfigurationDocument(await readFile(filename), 'encoding');
      await writeConfigurationFile(filename, 'encoding', { ...value, HardwareAccelerationType: backend,
        EnableHardwareEncoding: true, HardwareDecodingCodecs: ['h264', 'hevc'],
        EnableTonemapping: backend === 'nvenc', EnableVideoToolboxTonemapping: backend === 'videotoolbox' }, { source: node });
    }
    const initialSeedEvidence = { ...evidence, privateRoot: root };
    const seedEvidence: typeof initialSeedEvidence & Pick<SeedEvidence, 'timedTextSource'> = initialSeedEvidence;
    const fixture = await seed(referenceRoot, seedEvidence, t.signal, { extended: !hardware });
    if (seedEvidence.timedTextSource) evidence.timedTextSource = seedEvidence.timedTextSource;
    evidence.source = fixture.asset;
    proxy = await startOwnedMediaProxy([
      { filename: fixture.filename, contentType: 'video/mp2t', expected: fixture.asset },
      { filename: fixture.subtitle, contentType: 'application/x-subrip',
        expected: { bytes: fixture.subtitleBytes.length, sha256: sha256(fixture.subtitleBytes) } },
      { filename: fixture.bitmapFilename, contentType: 'video/x-matroska',
        expected: { bytes: fixture.bitmapBytes.length, sha256: sha256(fixture.bitmapBytes) } },
      { filename: fixture.sidecar, contentType: 'video/x-matroska',
        expected: { bytes: fixture.sidecarBytes.length, sha256: sha256(fixture.sidecarBytes) } },
      { filename: fixture.hdrFilename, contentType: 'video/x-matroska',
        expected: { bytes: fixture.hdrBytes.length, sha256: sha256(fixture.hdrBytes) } },
      { filename: fixture.externalAudio, contentType: 'audio/x-matroska',
        expected: { bytes: fixture.externalAudioBytes.length, sha256: sha256(fixture.externalAudioBytes) } },
      ...fixture.extraSources.map(({ filename, bytes }) => ({ filename, contentType: path.extname(filename) === '.mkv' ? 'video/x-matroska' : 'video/mp4',
        expected: { bytes: bytes.length, sha256: sha256(bytes) } })),
    ]);
    database = await createPostgresTestDatabase(null, 'mixed_transcode');
    const snapshot = new SqliteDatabase(fixture.databasePath, { readOnly: true, requireMigrationHistory: true });
    try {
      evidence.transfer = await transferDatabase(snapshot, database, { instanceBinding: { serverId: fixture.serverId,
        originIdentityDigest: sha256(await readFile(fixture.databasePath)) } });
    } finally { snapshot.close(); }
    native = current.start({ referenceRoot, outputRoot: root, label: 'native', origin: nativeOrigin });
    await native.ready();
    await capture(nativeOrigin, 'native');
    if (!hardware) evidence.native.keyframeTask = await extractKeyframes(nativeOrigin, authorization, t.signal);
    await stopNative();
    const itemKey = nativeGuid(itemId);
    if (!hardware) {
      const persisted = new SqliteDatabase(fixture.databasePath, { readOnly: true, requireMigrationHistory: true });
      try { evidence.native.keyframes = persisted.rows('KeyframeData', { where: { ItemId: itemKey } })[0]; }
      finally { persisted.close(); }
      assert.ok(evidence.native.keyframes, 'Native stored keyframes from the scheduled transport-stream scan.');
    }
    for (const entry of await readdir(path.join(referenceRoot, 'log'))) {
      if (entry.startsWith('FFmpeg.') || entry.startsWith('FFmpeg-')) {
        ((evidence.nativeFfmpeg ??= []) as unknown[]).push({ filename: entry, text: await readFile(path.join(referenceRoot, 'log', entry), 'utf8') });
      }
    }
    await writeFile(path.join(referenceRoot, 'config/network.xml'),
      '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>');
    nodeMedia = await extractionFixture({ '/dual-avc.m2ts': await readFile(fixture.filename), '/dual-avc.en.srt': fixture.subtitleBytes,
      '/bitmap.mkv': fixture.bitmapBytes, '/dual-avc.pgs.mks': fixture.sidecarBytes, '/hdr.mkv': fixture.hdrBytes,
      '/dual-avc.audio.mka': fixture.externalAudioBytes,
      ...Object.fromEntries(fixture.extraSources.map(({ filename, bytes }) => ['/' + path.basename((filename as string)), bytes] as const)) });
    const identityMap = new IdentityAccessMap();
    identityMap.addPrefix({ identityRoot: path.dirname(fixture.filename), accessRoot: '/',
      style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Isolated transcode media.' });
    identityMap.bind(itemId, '/dual-avc.m2ts');
    identityMap.bind(bitmapItemId, '/bitmap.mkv');
    identityMap.bind(hdrItemId, '/hdr.mkv');
    for (const { id, filename } of fixture.extraSources) identityMap.bind((id as string), '/' + path.basename((filename as string)));
    const nodeConfiguration = await readInstanceConfiguration(referenceRoot);
    runtime = await createTestRuntime({ ...nodeConfiguration, database,
      networkConfiguration: { ...nodeConfiguration.networkConfiguration, ...remoteFixture },
      vfs: nodeMedia.vfs, identityMap,
      hlsOptions: { onProcess: entry => evidence.nodeProcesses.push(entry) },
      remuxOptions: { onProcess: entry => evidence.nodeProcesses.push(entry) },
      extractionOptions: { onProcess: (entry) => (evidence.nodeSubtitleProcesses ??= []).push(entry) },
      onError: error => evidence.diagnostics.push({ message: failureProperty(error, 'message'), details: failureProperty(error, 'details') }),
    });
    const nodeOrigin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
    await capture(nodeOrigin, 'node');
    if (!hardware) {
      evidence.node.keyframeTask = await extractKeyframes(nodeOrigin, authorization, t.signal);
      evidence.node.keyframes = (await database.rows('KeyframeData', { where: { ItemId: itemKey } }))[0];
      assert.deepEqual(evidence.node.keyframes, evidence.native.keyframes);
    }
    if (evidence.native.burn && !evidence.scenarioErrors.length) {
      const pixels = (scenario: string) => linesWithUris((fixtureValue(evidence, "native", scenario, "decoded") as string)).map((line) => line.split(',').at(-1)!.trim());
      assert.notDeepEqual(pixels('burn'), pixels('scale'), 'The timed cue changed decoded video frames.');
      assert.notDeepEqual(pixels('bitmap'), pixels('bitmapScale'), 'The bitmap cue changed decoded pixels.');
      assert.notDeepEqual(pixels('bitmapExternal'), pixels('bitmapScale'), 'The second external bitmap cue changed decoded pixels.');
      assert.ok(evidence.nodeProcesses.some(value => value.args.some((arg) => arg.includes('[1:1]scale,scale='))));
    }
    assert.deepEqual(evidence.scenarioErrors, []);
    if (!hardware) {
      assert.deepEqual(evidence.node.hdrVariants, evidence.native.hdrVariants);
      assert.deepEqual(evidence.node.dolbyVision, evidence.native.dolbyVision);
      assert.deepEqual(evidence.node.rotation, evidence.native.rotation);
      assert.deepEqual(evidence.node.fmp4Codecs, evidence.native.fmp4Codecs);
      assert.deepEqual(evidence.node.av1Encoded, evidence.native.av1Encoded);
      assert.deepEqual(evidence.node.opus, evidence.native.opus);
      assert.deepEqual(evidence.node.preroll, evidence.native.preroll);
      assert.ok(evidence.native.copiedAudio);
      assert.deepEqual(evidence.node.copiedAudio, evidence.native.copiedAudio);
      assert.deepEqual(evidence.node.timedText, evidence.native.timedText);
      assert.ok(evidence.nodeSubtitleProcesses?.some(({ args }) =>
        args[args.indexOf('-map') + 1] === '0:2' && args[args.indexOf('-c:s') + 1] === 'srt'),
      'The embedded timed text was converted to SRT from its actual input index.');
    }
    for (const [, protocol] of scenarios) {
      const expected = evidence.native[protocol] as { playbackInfo: unknown; adaptive: unknown; head: unknown; master: string; playlist: string; decoded: unknown; probe: PacketProbe; subtitleText: unknown }, actual = evidence.node[protocol] as { playbackInfo: unknown; adaptive: unknown; head: unknown; master: string; playlist: string; decoded: unknown; probe: PacketProbe; subtitleText: unknown };
      const normalize = (info: unknown) => {
        const copy = (structuredClone(info) as { PlaySessionId: string; MediaSources: Array<{ TranscodingUrl?: string }> });
        const identities = { token: current.accessToken, playSessionId: copy.PlaySessionId };
        copy.PlaySessionId = '<session>';
        for (const source of copy.MediaSources) if (source.TranscodingUrl) source.TranscodingUrl = projectHlsRequestIdentities(source.TranscodingUrl, identities);
        return copy;
      };
      assert.deepEqual(normalize(actual.playbackInfo), normalize(expected.playbackInfo), protocol);
      if (protocol === 'adaptive') assert.deepEqual(actual.adaptive, expected.adaptive, 'The remote master advertises the same bandwidths and video bitrate requests.');
      if (protocol === 'direct') continue;
      assert.deepEqual(actual.head, expected.head, protocol);
      if (expected.master) {
        const codecs = (manifest: string) => Array.from(manifest.matchAll(/,CODECS="([^"]+)"/gu), match => match[1]);
        assert.deepEqual(codecs(actual.master), codecs(expected.master), protocol + ' master codec declarations');
      }
      if (protocol === 'event') {
        const project = (value: string) => value.replace(/hls\/([a-f0-9]{32})\/\1/g, 'hls/<playlist>/<playlist>');
        assert.equal(project(actual.playlist), project(expected.playlist));
      }
      if (['scale', 'adaptive', 'burn', 'bitmapScale', 'bitmap', 'bitmapExternal', 'hdr'].includes(protocol)) {
        assert.equal(actual.decoded, expected.decoded, protocol + ' video frames and decoded timestamps');
        assert.deepEqual(packets(actual.probe, 'audio'), packets(expected.probe, 'audio'), protocol + ' audio payload and timeline');
        continue;
      }
      assert.deepEqual(packets(actual.probe, 'video'), packets(expected.probe, 'video'), protocol + ' video payload and timeline');
      assert.deepEqual(packets(actual.probe, 'audio'), packets(expected.probe, 'audio'), protocol + ' audio payload and timeline');
      if (protocol.startsWith('externalAudio') || protocol === 'embedSrt') {
        const firstTrack = new Set(packets(fixture.externalAudioRaw, 'audio').map((packet) => packet.hash));
        const secondTrack = new Set(packets(fixture.externalAudioRaw, 'audio', 1).map((packet) => packet.hash));
        const hashes = packets(actual.probe, 'audio').map((packet) => packet.hash);
        assert.ok(hashes.length > 10 && hashes.every((hash) => secondTrack.has(hash)) && hashes.some((hash) => !firstTrack.has(hash)),
          'The output copied packets from the selected second sidecar track.');
      }
      if (protocol.startsWith('embed')) {
        assert.deepEqual(packets(actual.probe, 'subtitle'), packets(expected.probe, 'subtitle'), protocol + ' subtitle packets');
        if (protocol === 'embedSrt') assert.equal(actual.subtitleText, expected.subtitleText);
        else {
          const hashes = packets(actual.probe, 'subtitle').map((packet) => packet.hash);
          assert.deepEqual(hashes, packets(fixture.sidecarRaw, 'subtitle', 1).map((packet) => packet.hash));
          assert.notDeepEqual(hashes, packets(fixture.sidecarRaw, 'subtitle', 0).map((packet) => packet.hash));
        }
        continue;
      }
      assert.deepEqual(packets(actual.probe, 'video').map((packet) => packet.hash), packets(fixture.raw, 'video').map((packet) => packet.hash),
        protocol + ' original video payloads');
    }
    if (hardware) {
      const { decoder, scaler, overlay } = backendChecks[backend];
      assert.equal(evidence.nodeProcesses.length, scenarios.length - 1);
      const [copy, scale] = evidence.nodeProcesses.map(value => value.args);
      assert.equal(copy[copy.indexOf('-codec:v:0') + 1], 'copy');
      assert.ok(!copy.includes('-hwaccel') && !copy.includes('-init_hw_device'));
      assert.equal(scale[scale.indexOf('-codec:v:0') + 1], 'h264_' + backend);
      assert.equal(scale[scale.indexOf('-hwaccel') + 1], decoder);
      assert.ok(scale[scale.indexOf('-vf') + 1].includes(scaler));
      const logs = ((evidence.nativeFfmpeg ?? []) as Array<Record<string, unknown>>).map((value) => value.text).join('\n');
      assert.ok(logs.includes('-hwaccel ' + decoder) && logs.includes(scaler + '=') && logs.includes('h264_' + backend));
      const graphs = evidence.nodeProcesses.filter(value => value.args.includes('-filter_complex'))
        .map(value => value.args[value.args.indexOf('-filter_complex') + 1]);
      assert.ok(graphs.some(value => value.includes('alphasrc=') && value.includes(overlay + '=')));
      assert.ok(graphs.some(value => value.includes('scale,scale=') && value.includes(overlay + '=')));
      assert.ok(logs.includes('alphasrc=') && logs.includes(overlay + '='));
      if (backend === 'nvenc') {
        assert.ok(evidence.nodeProcesses.some(value => value.args.some((arg) => arg.includes('tonemap_cuda='))));
        assert.ok(logs.includes('tonemap_cuda='));
      }
      if (backend === 'videotoolbox') {
        const colors = 'color_matrix=bt709:color_primaries=bt709:color_transfer=bt709';
        assert.ok(evidence.nodeProcesses.some(value => value.args.some((arg) => arg.includes(colors))));
        assert.ok(logs.includes(colors));
      }
      return;
    }
    const regularJobs = scenarios.length - 1;
    const variantEncoders = ['copy', 'copy', 'copy', 'copy', 'libx265', 'libx264', 'libx264', 'copy',
      ...fmp4CodecFixtures.map(() => 'copy'), 'libx264', 'copy', 'libsvtav1', 'copy'];
    assert.equal(evidence.nodeProcesses.length, regularJobs + variantEncoders.length);
    assert.deepEqual(evidence.nodeProcesses.slice(regularJobs).map(({ args }) => args[args.indexOf('-codec:v:0') + 1]), variantEncoders);
    const { args: seekArgs } = evidence.nodeProcesses.at(-3)!;
    assert.equal(seekArgs[seekArgs.indexOf('-ss') + 2], '-noaccurate_seek');
    const nativeLogs = ((evidence.nativeFfmpeg ?? []) as Array<{ text: string }>).map(value => value.text);
    const { args: trimArgs } = evidence.nodeProcesses.at(-4)!;
    assert.equal(trimArgs[trimArgs.indexOf('-codec:a:0') + 1], 'copy');
    const trimFilter = trimArgs[trimArgs.indexOf('-bsf:a') + 1];
    assert.ok(trimFilter.startsWith('noise=drop='));
    assert.ok(nativeLogs.some(log => log.includes('copied-audio.mkv') && log.includes(trimFilter)));
    const preroll = nativeLogs.find(log => log.includes('audio-preroll.mkv') && log.includes('-noaccurate_seek'));
    assert.ok(preroll);
    // The designated server prefers AudioToolbox, then FDK, then FFmpeg's
    // built-in AAC encoder. Compare the implementation on the same runner.
    const nativeAac = /-codec:a:0\s+(aac_at|libfdk_aac|aac)(?=\s)/u.exec(preroll)?.[1];
    assert.ok(nativeAac);
    assert.ok(seekArgs.includes('-codec:a:0'));
    assert.equal(seekArgs[seekArgs.indexOf('-codec:a:0') + 1], nativeAac);
    const { args: av1Args } = evidence.nodeProcesses.at(-2)!;
    assert.equal(av1Args[av1Args.indexOf('-level') + 1], '53');
    const { args: opusArgs } = evidence.nodeProcesses.at(-1)!;
    assert.equal(opusArgs[opusArgs.indexOf('-codec:a:0') + 1], 'copy');
    assert.ok(nativeLogs.some(log => log.includes('-codec:v:0 libsvtav1') && log.includes('-level 53')));
    assert.ok(nativeLogs.some(log => log.includes('/opus.mp4') && log.includes('-codec:a:0 copy')));
    assert.ok(evidence.nodeProcesses.some(({ args }) => args[args.indexOf('-level') + 1] === '51'
      && args.some((arg) => arg.includes('tonemapx='))));
    assert.ok((nativeLogs as ReadonlyArray<{ includes: (arg: string) => unknown }>).some((log: { includes: (arg: string) => unknown }) => log.includes('tonemapx=') && log.includes('-level 51')));
    for (const { args } of evidence.nodeProcesses.slice(0, regularJobs)) {
      assert.ok(!args.includes('-hwaccel') && !args.includes('-init_hw_device'));
      if (args.includes('-vf') || args.includes('-filter_complex')) assert.equal(args[args.indexOf('-codec:v:0') + 1], 'libx264');
      else if (!args.includes('1:1') && !args.includes('-codec:s:0')) assert.notEqual(args[args.indexOf('-codec:a:0') + 1], 'copy');
    }
  } catch (error) { failure = output.publicError(error); evidence.error = failure.message; }
  finally {
    const errors = failure ? [failure] : [];
    for (const cleanup of [stopNative, () => runtime?.close(), () => proxy?.close(), () => nodeMedia?.close(), () => dropPostgresTestDatabase(database)]) {
      try { await cleanup(); } catch (error) { errors.push(output.publicError(error)); }
    }
    try { await writeFile(path.join(root, 'capture.json'), JSON.stringify(evidence, (_key, value) => typeof value === 'bigint' ? value.toString() : value)); }
    finally { await output.publishAndClose(); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Mixed transcode validation failed.');
  }
}, { signal: t.signal })));
