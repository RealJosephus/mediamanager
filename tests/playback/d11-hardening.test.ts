import { EventEmitter } from 'node:events';
import type { LiveProbeSource } from '../../src/playback/live-stream-probe.js';

import { observationVariants } from '../helpers/observation-variants.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { audioArguments, audioStreamPlan } from '../../src/media-execution/audio.js';
import { remuxArguments, remuxPlan } from '../../src/media-execution/streaming.js';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { finalVideoSurface, outputVideoBitrate, videoArguments, videoStreamPlan } from '../../src/media-execution/video.js';
import { HlsService } from '../../src/playback/hls.js';
import { hasLegacyHlsPlaylist, isLegacyHlsSegmentForPlaylist } from '../../src/playback/legacy-hls-cache.js';
import { registerLegacyHlsCacheRoutes } from '../../src/http/legacy-hls-cache-routes.js';
import { HttpResult } from '../../src/http/binding.js';
import { LiveStreamBuffer } from '../../src/playback/live-stream-buffer.js';
import { LiveStreamsService } from '../../src/playback/live-streams.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { trickplayPlaylist } from '../../src/playback/trickplay.js';
import { md5Guid } from '../../src/core/identity.js';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { runMediaTool } from '../helpers/media-tool.ts';
import { startHttpSource } from '../storage/helpers/http-source.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { extractionFixture } from './extraction-fixture.ts';
import hlsReference from './fixtures/hls-reference.json' with { type: 'json' };

const hdr10Video = {
  Type: 'Video', Index: 0, Codec: 'hevc', Profile: 'Main 10', BitDepth: 10,
  PixelFormat: 'yuv420p10le', Width: 1920, Height: 1080, AverageFrameRate: 24,
  ColorPrimaries: 'bt2020', ColorSpace: 'bt2020nc', ColorTransfer: 'smpte2084',
};

const sdrInterlacedVideo = {
  Type: 'Video', Index: 0, Codec: 'h264', Profile: 'Main', BitDepth: 8,
  PixelFormat: 'yuv420p', Width: 1920, Height: 1080, IsInterlaced: true, AverageFrameRate: 50,
};

const textSubtitle = {
  Type: 'Subtitle', Index: 2, Codec: 'subrip', IsTextSubtitleStream: true,
};

const baseCapabilities = {
  encoders: ['libx264', 'libx265', 'h264_nvenc', 'h264_amf', 'h264_vaapi', 'h264_videotoolbox', 'aac'],
  decoders: [],
  filters: ['scale', 'format', 'subtitles', 'overlay', 'alphasrc', 'tonemap_cuda', 'overlay_cuda', 'hwupload_cuda',
    'scale_cuda', 'yadif_cuda', 'tonemap_opencl', 'overlay_opencl', 'scale_opencl',
    'scale_vaapi', 'deinterlace_vaapi', 'tonemap_vaapi', 'procamp_vaapi', 'transpose_vaapi', 'hwupload_vaapi', 'overlay_vaapi',
    'scale_vulkan', 'libplacebo', 'transpose_vulkan', 'flip_vulkan',
    'yadif_videotoolbox', 'overlay_videotoolbox', 'tonemap_videotoolbox', 'scale_vt'],
  hwaccels: ['cuda', 'd3d11va', 'opencl', 'vaapi', 'vulkan', 'videotoolbox'],
  filterOptions: { ScaleCudaFormat: true, TonemapCudaName: true, TonemapOpenclBt2390: true, OverlayOpenclFrameSync: true, OverlayVaapiFrameSync: true },
  vaapiDriver: 'iHD',
  vaapiVulkanInterop: true,
  vaapiVulkanModifier: true,
  version: '8.1.3',
};

const subtitleBurn = { supports: () => true };

test('D11-01 & D11-08: LiveStreamBuffer writes at explicit absolute offsets under concurrent reads and enforces maxBufferBytes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d11-buffer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const totalChunks = 250;
  const expectedChunks = Array.from({ length: totalChunks }, (_, index) => {
    const buf = Buffer.alloc(1024);
    buf.writeUInt32BE(index, 0);
    buf.fill((index * 31 + 7) & 0xff, 4);
    return buf;
  });
  const expected = Buffer.concat(expectedChunks);
  const errors: unknown[] = [];
  const buffer = new LiveStreamBuffer(dir, async () => ({
    stream: (async function* () {
      for (const chunk of expectedChunks) {
        yield chunk;
        await delay(0);
      }
    })(),
    close: async () => {},
  }), error => errors.push(error));
  t.after(() => buffer.close());

  const readAll = async () => {
    const reader = await buffer.openRead();
    const parts: Array<Buffer<ArrayBuffer>> = [];
    try {
      for await (const chunk of reader.stream) parts.push(chunk);
    } finally { await reader.close(); }
    return Buffer.concat(parts);
  };
  const results = await Promise.all([readAll(), readAll(), readAll(), readAll()]);
  assert.deepEqual(errors, []);
  for (const received of results) {
    assert.equal(received.length, expected.length);
    assert.deepEqual(received, expected);
  }

  const limitErrors: unknown[] = [], boundedDir = path.join(dir, 'bounded');
  const chunks = [1, 2, 3, 4].map(byte => Buffer.alloc(600, byte));
  const gates = chunks.map(() => Promise.withResolvers());
  const bounded = new LiveStreamBuffer(boundedDir, async () => ({
    stream: (async function* () {
      for (const [index, chunk] of chunks.entries()) {
        yield chunk;
        await gates[index].promise;
      }
    })(),
    close: async () => {},
  }), error => limitErrors.push(error), { maxBufferBytes: 1024 });
  t.after(async () => { for (const gate of gates) gate.resolve(undefined); await bounded.close(); });
  const recording = await bounded.openRead(), paused = await bounded.openRead();
  for (const [index, expectedChunk] of chunks.entries()) {
    const parts: Buffer[] = [];
    for (let size = 0; size < expectedChunk.length;) {
      const next = await recording.stream.next();
      assert.ok(!next.done, 'The recording stream must supply the complete chunk.');
      parts.push(next.value); size += next.value.length;
    }
    assert.deepEqual(Buffer.concat(parts), expectedChunk);
    gates[index].resolve(undefined);
  }
  assert.equal((await recording.stream.next()).done, true);
  await assert.rejects(paused.stream.next(), { code: 'range-not-satisfiable' });
  const late = await bounded.openRead(), suffix: Array<Buffer<ArrayBuffer>> = [];
  for await (const bytes of late.stream) suffix.push(bytes);
  assert.deepEqual(Buffer.concat(suffix), Buffer.concat(chunks).subarray(-1024));
  const [filename] = await readdir(boundedDir);
  assert.equal((await stat(path.join(boundedDir, filename))).size, 1024);
  assert.deepEqual(limitErrors, []);
});

test('D11-02: subtitle burn-in tracks final GPU surface across soft-decode+hard-encode and fps ordering', () => {
  const mkSource = <Value>(video: Value) => ({ Id: 'src1', VideoType: 'VideoFile', Protocol: 'File', Container: 'mkv', MediaStreams: [video, textSubtitle] });
  const baseOptions = {
    Container: 'mkv', VideoCodec: 'h264', MaxWidth: 1280, VideoBitRate: 8_000_000,
    AllowVideoStreamCopy: false, SubtitleStreamIndex: 2, SubtitleMethod: 'Encode',
  };

  // 1. Soft-decode + NVENC HDR tonemap (non-macOS) -> outputSurface is 'cuda' -> uses overlay_cuda; fails closed when hardwareSize unavailable (no CPU subtitles on CUDA frames!).
  if (process.platform !== 'darwin') {
    const nvencConfig = { ...defaultConfiguration('encoding'), HardwareAccelerationType: 'nvenc', HardwareDecodingCodecs: [], EnableTonemapping: true };
    const nvencPlan = remuxPlan(mkSource(hdr10Video), baseOptions, { configuration: nvencConfig, capabilities: baseCapabilities, version: '8.1.3', subtitleBurn });
    assert.equal(nvencPlan.videoOutput!.outputSurface, 'cuda');
    assert.equal(nvencPlan.subtitleHardware?.filter, 'overlay_cuda');
    const unknownSizeHdr = { ...hdr10Video, Width: undefined, Height: undefined };
    assert.throws(() => remuxPlan(mkSource(unknownSizeHdr), { ...baseOptions, MaxWidth: undefined }, {
      configuration: nvencConfig,
      capabilities: baseCapabilities,
      version: '8.1.3', subtitleBurn,
    }), error => failureProperty(error, 'code') === 'not-supported');
  }

  // 2. Soft-decode + AMF HDR tonemap (on win32) -> outputSurface is 'd3d11' -> uses overlay_opencl before d3d11va reverse map; fails closed when overlay_opencl unavailable.
  if (process.platform === 'win32') {
    const amfConfig = { ...defaultConfiguration('encoding'), HardwareAccelerationType: 'amf', HardwareDecodingCodecs: [], EnableTonemapping: true };
    const amfPlan = remuxPlan(mkSource(hdr10Video), baseOptions, { configuration: amfConfig, capabilities: baseCapabilities, version: '8.1.3', subtitleBurn });
    assert.equal(amfPlan.videoOutput!.outputSurface, 'd3d11');
    assert.equal(amfPlan.subtitleHardware?.filter, 'overlay_opencl');
    assert.throws(() => remuxPlan(mkSource(hdr10Video), baseOptions, {
      configuration: amfConfig,
      capabilities: { ...baseCapabilities, filters: baseCapabilities.filters.filter(f => f !== 'overlay_opencl') },
      version: '8.1.3', subtitleBurn,
    }), error => failureProperty(error, 'code') === 'not-supported');
  }

  // 3. VAAPI soft-decode + DeInterlace + Framerate: fps= must precede hwupload_vaapi, and CPU subtitles splice before hwupload_vaapi.
  const vaapiConfig = { ...defaultConfiguration('encoding'), HardwareAccelerationType: 'vaapi', HardwareDecodingCodecs: [] };
  const vaapiCaps = { ...baseCapabilities, vaapiDriver: 'amd', vaapiVulkanInterop: false };
  const vaapiPlan = remuxPlan(mkSource(sdrInterlacedVideo), {
    ...baseOptions, DeInterlace: true, Framerate: 25,
  }, { configuration: vaapiConfig, capabilities: vaapiCaps, version: '8.1.3', subtitleBurn });
  if (vaapiPlan.videoOutput!.encoder.endsWith('_vaapi')) {
    const uploadIdx = vaapiPlan.videoOutput!.filters!.findIndex(f => /^hwupload/.test(f));
    const fpsIdx = vaapiPlan.videoOutput!.filters!.findIndex(f => f.startsWith('fps='));
    assert.ok(uploadIdx > 0 && fpsIdx >= 0 && fpsIdx < uploadIdx, `fps= must precede VAAPI upload: ${JSON.stringify(vaapiPlan.videoOutput!.filters)}`);
    const args = remuxArguments('http://127.0.0.1:1/' + 'a'.repeat(64), vaapiPlan, 1, '8.1.3', { filter: "subtitles='sub.ass'" });
    const vf = args[args.indexOf('-vf') + 1];
    assert.ok(vf.indexOf("subtitles='sub.ass'") < vf.indexOf('hwupload'), `subtitles must precede VAAPI upload: ${vf}`);
  }

  // 4. finalVideoSurface tracks Vulkan->VAAPI and VideoToolbox upload transitions accurately.
  assert.equal(finalVideoSurface(null, ['hwupload=derive_device=vulkan', 'format=vulkan', 'libplacebo=tonemapping=bt.2390', 'hwmap=derive_device=vaapi', 'format=vaapi', 'scale_vaapi=format=nv12'], 'h264_vaapi'), 'vaapi');
  assert.equal(finalVideoSurface(null, ['format=nv12|p010le|videotoolbox_vld', 'hwupload', 'scale_vt=w=1280:h=720'], 'h264_videotoolbox'), 'videotoolbox_vld');
  assert.equal(finalVideoSurface(null, ['format=nv12|p010le|videotoolbox_vld', 'hwupload', 'scale_vt=w=1280:h=720', 'hwdownload', 'format=nv12'], 'libx264'), null);
});

test('a nonzero hardware subtitle source offset is accepted by FFmpeg without a GPU', async t => {
  const mac = process.platform === 'darwin';
  const configuration = { ...defaultConfiguration('encoding'), HardwareAccelerationType: mac ? 'videotoolbox' : 'nvenc',
    HardwareDecodingCodecs: mac ? ['hevc'] : [], EnableTonemapping: true };
  const plan = remuxPlan({ Id: 'text', VideoType: 'VideoFile', Protocol: 'File', Container: 'mkv', MediaStreams: [hdr10Video, textSubtitle] },
    { Container: 'mkv', VideoCodec: 'h264', MaxWidth: 1280, VideoBitRate: 8_000_000, StartTimeTicks: 123000000n,
      AllowVideoStreamCopy: false, SubtitleStreamIndex: 2, SubtitleMethod: 'Encode' },
    { configuration, capabilities: baseCapabilities, version: '8.1.3', subtitleBurn });
  const args = remuxArguments('http://127.0.0.1:1/' + 'a'.repeat(64), plan, 1, '8.1.3', { filter: "subtitles='sub.ass'" });
  const graph = args[args.indexOf('-filter_complex') + 1];
  const [alpha, format] = graph.split(',', 2);
  assert.match(alpha, /^alphasrc=.*:start=12\.300000$/u);
  assert.match(graph, /,setpts=PTS-12\.300000\/TB,/u);
  const executable = validationExecutable('ffmpeg');
  const options = { signal: t.signal, timeoutMs: 10000, maxOutputBytes: 1024 * 1024 };
  const filters = await captureMediaProcess(executable, ['-hide_banner', '-filters'], options);
  assert.equal(filters.exitCode, 0);
  if (!/\balphasrc\b/u.test(filters.stdout.toString())) return t.skip('This FFmpeg build does not provide alphasrc.');
  const frame = await captureMediaProcess(executable, ['-nostdin', '-hide_banner', '-copyts', '-f', 'lavfi', '-i', `${alpha},${format}`,
    '-frames:v', '1', '-vf', 'showinfo', '-f', 'null', '-'], options);
  assert.equal(frame.exitCode, 0, frame.stderr.toString());
  assert.match(frame.stderr.toString(), /pts_time:12\.3\b/u);
});

test('progressive text subtitles stay aligned with audio and video after a fractional seek', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-subtitle-seek-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const encoder = await createTestMediaEncoder(t);
  const commands: import('../helpers/media-tool.ts').MediaToolRun[] = [];
  const ffmpeg = <Entry extends string>(args: Iterable<Entry>) => runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', ...args], commands, t.signal, { cwd: directory });
  const width = 320, height = 180, frameRate = 20;
  const input = await ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${frameRate}:d=8`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
    '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-f', 'matroska', 'pipe:1']);
  const server = await startHttpSource({ bytes: input });
  t.after(() => server.close());
  await writeFile(path.join(directory, 'subtitle.srt'), '1\n00:00:02,800 --> 00:00:03,250\nSubtitle after seek\n\n');

  const source = { VideoType: 'VideoFile', Protocol: 'File', Container: 'mkv', RunTimeTicks: 80_000_000n, DefaultAudioStreamIndex: 1,
    MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264', Width: width, Height: height, AverageFrameRate: frameRate },
      { Type: 'Audio', Index: 1, Codec: 'pcm_s16le', Channels: 1, SampleRate: 48000 }, textSubtitle] };
  const options = { Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', AllowVideoStreamCopy: false, AllowAudioStreamCopy: false,
    StartTimeTicks: 25_330_009n, SubtitleStreamIndex: 2, SubtitleMethod: 'Encode' };
  const planOptions = { configuration: defaultConfiguration('encoding'), capabilities: encoder.capabilities,
    version: encoder.version, subtitleBurn };
  const url = `${server.origin}/${'a'.repeat(64)}`;
  const subtitles = { filter: 'subtitles=f=subtitle.srt' };
  const argumentsFor = (copyTimestamps: boolean) => remuxArguments(url, remuxPlan(source, { ...options, CopyTimestamps: copyTimestamps }, planOptions),
    1, encoder.version, subtitles);
  const output = await runMediaTool('ffmpeg', argumentsFor(false), commands, t.signal, { cwd: directory });
  const outputPath = path.join(directory, 'seek.mp4');
  await writeFile(outputPath, output);

  const probe = await runMediaTool('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'json', outputPath], commands, t.signal);
  const starts = Object.fromEntries(JSON.parse(probe.toString('utf8')).streams.map((stream: { codec_type: unknown; start_time: unknown }) => [stream.codec_type, Number(stream.start_time)] as const));
  assert.ok(Math.abs(starts.video) < 0.12 && Math.abs(starts.audio) < 0.12, JSON.stringify(starts));
  assert.ok(Math.abs(starts.video - starts.audio) < 0.12, JSON.stringify(starts));
  const brightPixelsAt = async (time: string) => {
    const bytes = await ffmpeg(['-ss', time, '-i', outputPath, '-an', '-frames:v', '1', '-pix_fmt', 'gray',
      '-threads', '1', '-f', 'rawvideo', 'pipe:1']);
    assert.equal(bytes.length, width * height, `frame at ${time}s`);
    return bytes.reduce((count, brightness) => count + (brightness > 100 ? 1 : 0), 0);
  };
  assert.equal(await brightPixelsAt('0.10'), 0);
  assert.ok(await brightPixelsAt('0.50') > 10, 'subtitle is visible during the shifted cue');
  assert.equal(await brightPixelsAt('0.95'), 0);

  const preserved = argumentsFor(true);
  assert.ok(preserved.includes('-copyts'));
  assert.ok(preserved[preserved.indexOf('-vf') + 1].endsWith(subtitles.filter));
  assert.ok(!preserved[preserved.indexOf('-vf') + 1].includes('setpts='));
});

test('D11-03: LiveStreamsService automatically reaps orphaned unconsumed public leases after idle timeout', async t => {
  const providerId = md5Guid('Jellyfin.LiveTv.LiveTvMediaSourceProvider');
  const channelId = '11111111-1111-1111-1111-111111111111';
  let closed = 0;
  const closedStreams: string[] = [];
  const service = new LiveStreamsService(testDouble<NonNullable<ConstructorParameters<typeof LiveStreamsService>[0]>>({
    idleLeaseTimeoutMs: 60,
    onStreamClosed: id => closedStreams.push(id),
    getLocalApiUrl: () => 'http://127.0.0.1:8096',
    library: {
      itemCreation: {
        getItemById: async () => ({ Id: channelId, Type: 'LiveTvChannel', ServiceName: 'Default', ExternalId: 'ch1', ChannelType: 'TV' }),
      },
    },
    probe: { async addMediaInfo<Source extends LiveProbeSource>(source: Source) { return source; } },
    tuners: {
      name: 'Default',
      getChannelStreamMediaSources: async () => [{ mode: 'native', mediaSource: { Id: 'src1', Path: 'http://tuner/1', Protocol: 'Http', MediaStreams: [] } }],
      getChannelStream: async () => ({
        mode: 'native' as const, tunerHostId: 't1', mediaSource: { Id: 'src1', Path: 'http://tuner/1', Protocol: 'Http', MediaStreams: [] },
        close: async () => { closed++; },
      }),
    },
  }));
  t.after(() => service.close());

  const openToken = `${providerId}_svc_${channelId.replaceAll('-', '')}_src1`;
  const opened = await service.open({ OpenToken: openToken });
  assert.equal(service.snapshot().length, 1);
  assert.ok(service.getLiveStream(opened.MediaSource.LiveStreamId));
  await delay(140);
  assert.equal(service.snapshot().length, 0);
  assert.equal(closed, 1);
  assert.deepEqual(closedStreams, [opened.MediaSource.LiveStreamId]);
});

test('D11-04 & D11-09: hlsStream enforces visibility/policy/liveId ownership and VTT time map strips UTF-8 BOM', async () => {
  const visibleItem = { Id: '22222222-2222-2222-2222-222222222222', Type: 'Movie', Path: '/media/movie.mkv' };
  const otherChannelId = '33333333-3333-3333-3333-333333333333';
  const playback = createTestPlaybackService(testDouble<NonNullable<Parameters<typeof createTestPlaybackService>[0]>>({
    library: {
      getItemRecord: async (id, { user } = {}) => {
        if (user?.Id === 'hidden-user') throw Object.assign(new Error('Not found'), { status: 404 });
        return { ...visibleItem, Id: id };
      },
      getMediaSources: async () => [{ Id: visibleItem.Id.replaceAll('-', ''), Path: visibleItem.Path, Protocol: 'File', MediaStreams: [] }],
    },
    getLiveStreams: () => ({
      getLiveStream: (liveId, itemId) => liveId === 'live-1' && itemId === otherChannelId ? { Id: 'live-src', IsInfiniteStream: true, MediaStreams: [] } : null,
    }),
    hls: testDouble<HlsService>({ initialize: async () => true, getEncodingOptions: () => defaultConfiguration('encoding') }),
  }));

  // Hidden user -> 404
  await assert.rejects(
    playback.hlsStream(visibleItem.Id, 'main', { user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'hidden-user', Policy: testDouble<import('../../src/users/native.js').UserPolicy>({ EnableMediaPlayback: true, EnablePlaybackRemuxing: true }) }) }),
    error => failureProperty(error, 'status') === 404,
  );
  // Disabled playback policy -> 403
  await assert.rejects(
    playback.hlsStream(visibleItem.Id, 'main', { user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1', Policy: testDouble<import('../../src/users/native.js').UserPolicy>({ EnableMediaPlayback: false, EnablePlaybackRemuxing: true }) }) }),
    error => failureProperty(error, 'status') === 403,
  );
  // Disabled remuxing & transcoding -> 403
  await assert.rejects(
    playback.hlsStream(visibleItem.Id, 'main', { user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1', Policy: testDouble<import('../../src/users/native.js').UserPolicy>({ EnableMediaPlayback: true, EnablePlaybackRemuxing: false, EnableAudioPlaybackTranscoding: false, EnableVideoPlaybackTranscoding: false }) }) }),
    error => failureProperty(error, 'status') === 403,
  );
  // Disabled Live TV access with LiveStreamId -> 403
  await assert.rejects(
    playback.hlsStream(otherChannelId, 'event', { LiveStreamId: 'live-1', user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1', Policy: testDouble<import('../../src/users/native.js').UserPolicy>({ EnableMediaPlayback: true, EnablePlaybackRemuxing: true, EnableLiveTvAccess: false }) }) }),
    error => failureProperty(error, 'status') === 403,
  );
  // Mismatched itemId for LiveStreamId -> 404
  await assert.rejects(
    playback.hlsStream(visibleItem.Id, 'event', { LiveStreamId: 'live-1', user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1', Policy: testDouble<import('../../src/users/native.js').UserPolicy>({ EnableMediaPlayback: true, EnablePlaybackRemuxing: true, EnableLiveTvAccess: true }) }) }),
    error => failureProperty(error, 'status') === 404,
  );

  // D11-09: UTF-8 BOM-prefixed external WebVTT receives X-TIMESTAMP-MAP.
  const bomVtt = Buffer.from('\uFEFFWEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n', 'utf8');
  const subtitleService = createTestPlaybackService({
    library: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>['library']>>({
      getItemRecord: async () => ({ Id: visibleItem.Id, Path: '/media/movie.mkv' }),
      getMediaSources: async () => [{
        Id: visibleItem.Id.replaceAll('-', ''),
        Path: '/media/movie.mkv',
        MediaStreams: [{ Type: 'Subtitle', Index: 1, Codec: 'vtt', Path: '/media/movie.vtt', IsExternal: true, IsTextSubtitleStream: true }],
      }],
    }),
    vfs: testDouble<NonNullable<NonNullable<Parameters<typeof createTestPlaybackService>[0]>["vfs"]>>({
      openRead: async () => ({ stream: [bomVtt], close: async () => {} }),
    }),
    identityMap: { resolve: ({ identityPath }) => identityPath! },
  });
  const result = await subtitleService.subtitle(visibleItem.Id, visibleItem.Id.replaceAll('-', ''), 1, 'vtt', { addVttTimeMap: true });
  const chunks: Buffer<ArrayBuffer>[] = [];
  const fakeReq = Object.assign(new EventEmitter(), { method: 'GET', headers: {}, aborted: false });
  const fakeRes = Object.assign(new EventEmitter(), {
    writableFinished: false, destroyed: false, statusCode: 200, headers: new Map(),
    setHeader(k: string, v: string | number | readonly string[]) { this.headers.set(k.toLowerCase(), v); return this; },
    write(body: ArrayLike<number> | { valueOf(): ArrayLike<number>; }) { if (body) chunks.push(Buffer.from(body)); return true; },
    end(body?: ArrayLike<number> | { valueOf(): ArrayLike<number>; }) { if (body) chunks.push(Buffer.from(body)); this.writableFinished = true; return this; },
  });
  await result.send(testDouble<NonNullable<import('../../src/http/binary-result.js').BinaryRequest>>(fakeReq), testDouble<NonNullable<Parameters<typeof result.send>[1]>>(fakeRes));
  const rendered = Buffer.concat(chunks).toString('utf8');
  assert.ok(rendered.startsWith('WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000'), `Unexpected VTT output: ${JSON.stringify(rendered)}`);
});

test('D11-06: audioStreamPlan omits -ac only when stereo downmix pan filter is actually emitted', () => {
  const configuration = { DownMixStereoAlgorithm: 'Dave750', DownMixAudioBoost: 1 };
  // Progressive 7.1 -> 6ch AC3: no pan=stereo -> MUST include -ac 6.
  const surround = audioStreamPlan({ Codec: 'dts', Channels: 8, ChannelLayout: '7.1' }, {
    MediaType: 'Video', AudioCodec: 'ac3', MaxAudioChannels: 6, AudioBitRate: 640000,
  }, ['ac3'], {}, { hls: false, configuration });
  assert.equal(surround!.omitChannelArgument, false);
  assert.ok(audioArguments(surround).includes('-ac'));

  // Progressive 5.1 -> 1ch mono: no pan=stereo -> MUST include -ac 1.
  const mono = audioStreamPlan({ Codec: 'dts', Channels: 6, ChannelLayout: '5.1' }, {
    MediaType: 'Video', AudioCodec: 'aac', MaxAudioChannels: 1, AudioBitRate: 128000,
  }, ['aac'], {}, { hls: false, configuration });
  assert.equal(mono!.omitChannelArgument, false);
  assert.ok(audioArguments(mono).includes('-ac'));

  // HLS missing Channels with ChannelLayout '5.1' -> downmix is false -> MUST include -ac 2.
  const unknownCh = audioStreamPlan({ Codec: 'dts', ChannelLayout: '5.1' }, {
    MediaType: 'Video', AudioCodec: 'aac', MaxAudioChannels: 2, AudioBitRate: 192000,
  }, ['aac'], {}, { hls: true, configuration });
  assert.equal(unknownCh!.omitChannelArgument, false);
  assert.ok(audioArguments(unknownCh).includes('-ac'));

  // 5.1 -> stereo downmix: emits pan=stereo -> MUST omit -ac.
  const stereo = audioStreamPlan({ Codec: 'dts', Channels: 6, ChannelLayout: '5.1' }, {
    MediaType: 'Video', AudioCodec: 'aac', MaxAudioChannels: 2, AudioBitRate: 192000,
  }, ['aac'], {}, { hls: true, configuration });
  assert.equal(stereo!.omitChannelArgument, true);
  assert.ok(!audioArguments(stereo).includes('-ac'));
});

test('D11-10: trickplayPlaylist enforces user visibility via library.getItemRecord', async () => {
  const itemId = '44444444-4444-4444-4444-444444444444';
  let dbQueried = false;
  const response = observationVariants(await trickplayPlaylist({
    library: testDouble<import('../../src/playback/trickplay.js').TrickplayLibrary>({
      getItemRecord: async () => { throw Object.assign(new Error('Not found'), { status: 404 }); },
    }),
    store: testDouble<NonNullable<NonNullable<Parameters<typeof trickplayPlaylist>[0]>["store"]>>({
      run: async () => { dbQueried = true; return []; },
    }),
  }, itemId, 320, { user: testDouble<NonNullable<import('../../src/users/user-contracts.js').UserSnapshot>>({ Id: 'u1' }), token: 'tok' }));
  assert.equal(response.status, 404);
  assert.equal(dbQueried, false);
});

test('live Web video respects encoder preferences, available encoders and the SVT-AV1 rate ceiling', () => {
  const video = { Codec: 'h264', Width: 320, Height: 180, AverageFrameRate: 24 };
  const request = { VideoCodec: 'av1,h264,vp9', VideoBitRate: 1_608_769_573, AllowVideoStreamCopy: false };
  const allowed = ['av1', 'h264', 'vp9', 'hevc'];
  const plan = (options = request, configuration = defaultConfiguration('encoding'), encoders = ['libsvtav1', 'libx264', 'libx265']) =>
    videoStreamPlan(video, { VideoType: 'VideoFile' }, options, allowed, { configuration, capabilities: { ...baseCapabilities, encoders } });
  assert.equal(plan()?.encoder, 'libx264');
  const both = { ...request, VideoCodec: 'hevc,av1,h264' };
  assert.equal(plan(both)?.encoder, 'libx264');
  assert.equal(plan(both, { ...defaultConfiguration('encoding'), AllowHevcEncoding: true })?.encoder, 'libx265');
  const enabled = { ...defaultConfiguration('encoding'), AllowAv1Encoding: true };
  assert.equal(plan(request, enabled, ['libx264'])?.encoder, 'libx264');
  assert.equal(plan({ ...request, VideoCodec: 'av1' })?.encoder, 'libsvtav1');
  assert.equal(plan({ ...request, VideoCodec: 'av1,hevc' })?.encoder, 'libsvtav1');
  const av1 = plan(request, enabled);
  assert.ok(av1);
  assert.equal(av1.encoder, 'libsvtav1');
  assert.equal(av1.bitrate, 100_000_000);
  const args = videoArguments(av1, { hls: true, event: true });
  assert.equal(args[args.indexOf('-b:v') + 1], '100000000');
  assert.equal(args[args.indexOf('-bufsize') + 1], '200000000');
  assert.equal(plan({ ...request, VideoBitRate: 1_500_000 }, enabled)?.bitrate, 1_500_000);
  assert.equal(videoStreamPlan({ ...video, Codec: 'av1', BitRate: 2_500_000 }, { VideoType: 'VideoFile' },
    { ...request, AllowVideoStreamCopy: true }, allowed)?.encoder, 'copy');
});

test('D11-11: videoStreamPlan computes bitrate and resolution from selected fallback codec', () => {
  const video = { Type: 'Video', Index: 0, Codec: 'hevc', Width: 1920, Height: 1080, BitRate: 4_000_000, BitDepth: 8, AverageFrameRate: 24 };
  const request = { VideoCodec: 'av1,h264', VideoBitRate: 8_000_000, AllowVideoStreamCopy: false };
  // ts container does not allow av1 -> falls back to h264!
  const plan = videoStreamPlan(video, { VideoType: 'VideoFile' }, request, ['h264', 'hevc'], { configuration: defaultConfiguration('encoding'), capabilities: baseCapabilities });
  assert.equal(plan!.codec, 'h264');
  assert.equal(plan!.bitrate, outputVideoBitrate(video, request, 'h264'));
  assert.notEqual(plan!.bitrate, outputVideoBitrate(video, request, 'av1'));
});

test('D11-05: HlsService removes replaced session caches immediately, expires completed caches by TTL, and recovers from externally pruned directories', async t => {
  const encoding = defaultConfiguration('encoding');
  const mediaEncoder = await createTestMediaEncoder(t, { configuration: encoding });
  const bytes = Buffer.from(hlsReference.media, 'base64');
  const fixture = await extractionFixture({ '/source.mkv': bytes });
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d11-05-'));
  const exited: Array<string> = [];
  const hls = new HlsService({
    vfs: fixture.vfs,
    mediaEncoder,
    getCacheDirectory: async () => cacheDir,
    getEncodingOptions: () => encoding,
    idleTimeoutMs: 5000,
    completedCacheTtlMs: 300,
    onProgress: ({ phase }) => { if (phase === 'exit') exited.push(phase); },
  });
  const server = http.createServer(async (request, response) => {
    const params = new URL(request.url!, 'http://localhost').searchParams;
    try {
      await hls.segment(hlsReference.source, '/source.mkv', {
        SegmentContainer: 'ts',
        SegmentLength: Number(params.get('length') ?? 6),
        DeviceId: 'dev1',
        PlaySessionId: params.get('session') ?? 'sess1',
        CurrentRuntimeTicks: 0n,
      }, 0, request, response);
    } catch (error) {
      if (!response.headersSent) { response.statusCode = 500; response.end(String(failureProperty(error, 'message') ?? error)); }
      else response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  t.after(async () => {
    await hls.close();
    server.closeAllConnections();
    await new Promise<Error | undefined>(resolve => server.close(resolve));
    await fixture.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  // 1. Start first job and wait for exit.
  const first = await fetch(origin + '/?length=6');
  assert.equal(first.status, 200);
  await first.arrayBuffer();
  for (let i = 0; i < 100 && exited.length < 1; i++) await delay(20);
  const dirsAfterFirst = await readdir(cacheDir);
  assert.equal(dirsAfterFirst.length, 1);

  // 2. Replace with different segment length under same session -> replacement starts cleanly while cached output stays readable until TTL expiry.
  const replaced = await fetch(origin + '/?length=3');
  assert.equal(replaced.status, 200);
  await replaced.arrayBuffer();
  for (let i = 0; i < 100 && exited.length < 2; i++) await delay(20);
  const dirsAfterReplace = await readdir(cacheDir);
  assert.equal(dirsAfterReplace.length, 2);
  const replacementDir = dirsAfterReplace.find(name => name !== dirsAfterFirst[0]);
  assert.ok(replacementDir);

  // 3. Simulate 24h cleanup deleting the completed job's directory on disk -> next request recovers cleanly!
  await rm(path.join(cacheDir, replacementDir), { recursive: true, force: true });
  const recovered = await fetch(origin + '/?length=3');
  assert.equal(recovered.status, 200);
  await recovered.arrayBuffer();
  for (let i = 0; i < 100 && exited.length < 3; i++) await delay(20);

  // 4. After completedCacheTtlMs (300ms), both replaced and replacement VOD jobs are automatically reaped from #jobs and disk!
  for (let i = 0; i < 80 && (hls.hasJob('sess1') || (await readdir(cacheDir)).length > 0); i++) await delay(25);
  assert.equal(hls.hasJob('sess1'), false);
  assert.deepEqual(await readdir(cacheDir), []);
});

test('A03: legacy HLS cache routes enforce active event item/user ownership and prevent substring/cross-job segment access', async t => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-a03-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const playlistId = '66cde21f6ff0b1bfe878596649ca51a6';
  await writeFile(path.join(cacheDir, `${playlistId}.m3u8`), '#EXTM3U\n#EXT-X-TARGETDURATION:3\n');
  await writeFile(path.join(cacheDir, `${playlistId}0.ts`), Buffer.from('valid-segment'));
  await writeFile(path.join(cacheDir, `${playlistId}-1.mp4`), Buffer.from('valid-init'));
  await writeFile(path.join(cacheDir, 'unrelated.ts'), Buffer.from('other-job-segment'));

  assert.equal(isLegacyHlsSegmentForPlaylist(playlistId, `${playlistId}0`), true);
  assert.equal(isLegacyHlsSegmentForPlaylist(playlistId, `${playlistId}-1`), true);
  assert.equal(isLegacyHlsSegmentForPlaylist(playlistId, 'unrelated'), false);
  assert.equal(isLegacyHlsSegmentForPlaylist('0', `${playlistId}0`), false);

  assert.equal(await hasLegacyHlsPlaylist(cacheDir, playlistId, '.ts'), true);
  assert.equal(await hasLegacyHlsPlaylist(cacheDir, playlistId, '.mp4'), true);
  assert.equal(await hasLegacyHlsPlaylist(cacheDir, '0', '.ts'), false);
  assert.equal(await hasLegacyHlsPlaylist(cacheDir, '66cde21f', '.ts'), false);

  type Handler = (context: {
    params: Record<string, string>;
    request: { url: string; headers: Record<string, string> };
    auth?: { User?: { Id: string }; IsApiKey?: boolean };
    signal?: AbortSignal;
  }) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const activePlaylistId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ownerItemId = '11111111-1111-1111-1111-111111111111';
  const otherItemId = '22222222-2222-2222-2222-222222222222';
  const ownerUserId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const otherUserId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  await writeFile(path.join(cacheDir, `${activePlaylistId}.m3u8`), '#EXTM3U\n#DISK-FALLBACK\n');
  await writeFile(path.join(cacheDir, `${activePlaylistId}0.ts`), Buffer.from('disk-fallback-segment'));

  const liveMarker = { kind: 'live-artifact' };
  registerLegacyHlsCacheRoutes(
    ((_method: string, route: string | readonly string[], handler: Handler) => {
      for (const pattern of Array.isArray(route) ? route : [route]) handlers.set(pattern, handler);
    }) as Parameters<typeof registerLegacyHlsCacheRoutes>[0],
    {
      encodingPaths: { getTranscodePath: async () => cacheDir },
      playback: {
        hasEventHlsPlaylist: id => id.toLowerCase() === activePlaylistId,
        eventHlsArtifact: (id, filename, isPlaylist, access) => {
          if (id.toLowerCase() !== activePlaylistId) return null;
          if (access?.itemId?.replaceAll('-', '').toLowerCase() !== ownerItemId.replaceAll('-', '').toLowerCase()) return null;
          if (isPlaylist && access?.userId && !access.isApiKey && access.userId.replaceAll('-', '').toLowerCase() !== ownerUserId.replaceAll('-', '').toLowerCase()) return null;
          if (!isPlaylist && filename !== `${activePlaylistId}0.ts`) return null;
          return liveMarker;
        },
      },
    },
  );

  const playlistHandler = handlers.get('/Videos/{itemId}/hls/{playlistId}/stream.m3u8')!;
  const segmentHandler = handlers.get('/Videos/{itemId}/hls/{playlistId}/{segmentId}.{segmentContainer}')!;

  // Active event playlist requires matching itemId and userId (never falling through to disk).
  assert.equal(await playlistHandler({
    params: { itemId: ownerItemId, playlistId: activePlaylistId },
    request: { url: `/Videos/${ownerItemId}/hls/${activePlaylistId}/stream.m3u8`, headers: {} },
    auth: { User: { Id: ownerUserId } },
  }), liveMarker);
  const wrongItemPlaylist = await playlistHandler({
    params: { itemId: otherItemId, playlistId: activePlaylistId },
    request: { url: `/Videos/${otherItemId}/hls/${activePlaylistId}/stream.m3u8`, headers: {} },
    auth: { User: { Id: ownerUserId } },
  });
  assert.ok(wrongItemPlaylist instanceof HttpResult && wrongItemPlaylist.status === 404);
  const wrongUserPlaylist = await playlistHandler({
    params: { itemId: ownerItemId, playlistId: activePlaylistId },
    request: { url: `/Videos/${ownerItemId}/hls/${activePlaylistId}/stream.m3u8`, headers: {} },
    auth: { User: { Id: otherUserId } },
  });
  assert.ok(wrongUserPlaylist instanceof HttpResult && wrongUserPlaylist.status === 404);

  // Active event segment rejects wrong itemId and unrelated segment name without falling back to disk.
  assert.equal(await segmentHandler({
    params: { itemId: ownerItemId, playlistId: activePlaylistId, segmentId: `${activePlaylistId}0`, segmentContainer: 'ts' },
    request: { url: `/Videos/${ownerItemId}/hls/${activePlaylistId}/${activePlaylistId}0.ts`, headers: {} },
  }), liveMarker);
  const wrongItemSegment = await segmentHandler({
    params: { itemId: otherItemId, playlistId: activePlaylistId, segmentId: `${activePlaylistId}0`, segmentContainer: 'ts' },
    request: { url: `/Videos/${otherItemId}/hls/${activePlaylistId}/${activePlaylistId}0.ts`, headers: {} },
  });
  assert.ok(wrongItemSegment instanceof HttpResult && wrongItemSegment.status === 404);
  const wrongFileActiveSegment = await segmentHandler({
    params: { itemId: ownerItemId, playlistId: activePlaylistId, segmentId: 'unrelated', segmentContainer: 'ts' },
    request: { url: `/Videos/${ownerItemId}/hls/${activePlaylistId}/unrelated.ts`, headers: {} },
  });
  assert.ok(wrongFileActiveSegment instanceof HttpResult && wrongFileActiveSegment.status === 404);

  // Disk fallback blocks cross-job segment access and single-char substring bypass, while keeping valid legacy segments working.
  const crossJobDisk = await segmentHandler({
    params: { itemId: 'compat-item', playlistId, segmentId: 'unrelated', segmentContainer: 'ts' },
    request: { url: `/Videos/compat-item/hls/${playlistId}/unrelated.ts`, headers: {} },
  });
  assert.ok(crossJobDisk instanceof HttpResult && crossJobDisk.status === 404);
  const substringBypass = await segmentHandler({
    params: { itemId: 'compat-item', playlistId: '0', segmentId: `${playlistId}0`, segmentContainer: 'ts' },
    request: { url: `/Videos/compat-item/hls/0/${playlistId}0.ts`, headers: {} },
  });
  assert.ok(substringBypass instanceof HttpResult && substringBypass.status === 404);
  const validLegacy = await segmentHandler({
    params: { itemId: 'compat-item', playlistId, segmentId: `${playlistId}0`, segmentContainer: 'ts' },
    request: { url: `/Videos/compat-item/hls/${playlistId}/${playlistId}0.ts`, headers: {} },
  });
  assert.ok(!(validLegacy instanceof HttpResult), 'Valid legacy segment must resolve to stream result.');
});
