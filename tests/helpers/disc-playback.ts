
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../../tools/validation/inventory.ts';
import { runMediaTool, type MediaToolRun } from './media-tool.ts';

const playlistUris = (text: string) => text.split(/\r?\n/u).filter((line) => line && !line.startsWith('#'));

export async function captureDiscPlayback({ origin, token, itemId, detail, root, label, report, signal }: { origin: string | URL | undefined; token: string; itemId: string; detail: { MediaStreams: Array<{ Type: string ; Codec: string; Index: unknown; RealFrameRate: unknown; }>; VideoType: unknown }; root: string; label: string; report: Record<string, unknown>; signal: AbortSignal | undefined }) {
  const authorization = `MediaBrowser Client="Disc fixture", Device="Isolated", DeviceId="fixture-oracle", Version="1", Token="${token}"`;
  const request = async (uri: string | URL, options?: { method: string; headers: { 'Content-Type': string; }; body: string; } | { method: string;  headers?: never; }) => {
    const url = new URL(uri, origin);
    assert.equal(url.origin, origin);
    const response = await fetch(url, { ...options, redirect: 'error', signal, headers: { Authorization: authorization, ...options?.headers } });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, mime: response.headers.get('content-type')?.split(';')[0], bytes };
  };
  const sourceVideo = detail.MediaStreams.find((stream) => stream.Type === 'Video');
  const sourceAudio = detail.MediaStreams.find((stream) => stream.Type === 'Audio');
  assert.ok(sourceVideo);
  const result: Record<string, {
    frames: string[];
    codec: string;
    audio?: { stream: unknown; packets: unknown };
    requestedAudioCodec: string | null;
    variantAudioCodec?: string | null;
  }> = {};
  for (const protocol of ['http', 'hls']) {
    const videoCodec: string = protocol === 'hls' ? 'h264' : sourceVideo.Codec;
    const body = { MediaSourceId: itemId, SubtitleStreamIndex: -1, EnableDirectPlay: false, EnableDirectStream: false,
      AudioStreamIndex: sourceAudio?.Index ?? -1, DeviceProfile: { MaxStreamingBitrate: 120000000,
        TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Protocol: protocol, Container: 'ts',
          VideoCodec: videoCodec, AudioCodec: sourceAudio?.Codec ?? 'ac3' }] } };
    const response = await request(`/Items/${itemId}/PlaybackInfo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, response.bytes.toString());
    const playback = JSON.parse(response.bytes.toString('utf8'));
    const source = playback.MediaSources[0];
    assert.equal(source.VideoType, detail.VideoType);
    assert.equal(source.SupportsTranscoding, true);
    assert.ok(source.TranscodingUrl);
    const stream = new URL(source.TranscodingUrl, origin);
    assert.equal(stream.searchParams.get('VideoCodec'), videoCodec);
    const observed: {
      profile: typeof body.DeviceProfile; videoType: unknown; requestedAudioCodec: string | null; commands: MediaToolRun[];
      variantAudioCodec?: string | null; segmentCount?: number; mime?: string; bytes?: number; sha256?: string;
      transportPackets?: Record<string, number>; audioPacketCount?: number; audioPacketSha256?: string; audioStream?: unknown; stop?: number;
    } = report[protocol] = { profile: body.DeviceProfile, videoType: source.VideoType,
      requestedAudioCodec: stream.searchParams.get('AudioCodec'), commands: [] };
    try {
      const head = await request(stream, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.bytes.length, 0);
      let mediaUrl = stream;
      if (protocol === 'hls') {
        const master = await request(stream);
        assert.equal(master.status, 200, master.bytes.toString());
        const variant = new URL(playlistUris(master.bytes.toString())[0], stream);
        observed.variantAudioCodec = variant.searchParams.get('AudioCodec');
        const playlist = await request(variant);
        assert.equal(playlist.status, 200, playlist.bytes.toString());
        assert.match(playlist.bytes.toString(), /^#EXTM3U/u);
        mediaUrl = new URL(playlistUris(playlist.bytes.toString())[0], variant);
        observed.segmentCount = playlistUris(playlist.bytes.toString()).length;
      }
      const media = await request(mediaUrl);
      assert.equal(media.status, 200, media.bytes.subarray(0, 180).toString());
      assert.ok(media.bytes.length > 188);
      if (protocol === 'http') {
        const staticUrl = new URL(stream);
        staticUrl.searchParams.set('static', 'true');
        const disc = await request(staticUrl);
        assert.equal(disc.status, 200, disc.bytes.subarray(0, 180).toString());
        assert.ok(disc.bytes.length > 188);
        assert.equal(disc.bytes.length % 188, 0);
        assert.equal(disc.bytes[0], 0x47);
      }
      observed.mime = media.mime;
      observed.bytes = media.bytes.length;
      observed.sha256 = sha256(media.bytes);
      const transportPackets: Record<string, number> = {};
      assert.equal(media.bytes.length % 188, 0);
      for (let offset = 0; offset < media.bytes.length; offset += 188) {
        assert.equal(media.bytes[offset], 0x47);
        const pid = (media.bytes[offset + 1] & 0x1f) * 256 + media.bytes[offset + 2];
        transportPackets[pid] = (transportPackets[pid] ?? 0) + 1;
      }
      observed.transportPackets = transportPackets;
      const filename = path.join(root, `${label}-${protocol}.ts`);
      await writeFile(filename, media.bytes, { flag: 'wx', signal });
      const decoded = await runMediaTool('ffmpeg', ['-v', 'error', '-i', filename, '-map', '0:v:0', '-an', '-sn',
        '-fps_mode', 'passthrough', '-f', 'framemd5', '-'], observed.commands, signal);
      const frames = decoded.toString().split(/\r?\n/u).filter(line => /^0\s*,/u.test(line)).map(line => line.split(',').at(-1)!.trim());
      assert.ok(frames.length > 1, 'Playback yielded multiple decodable frames.');
      if (protocol === 'http') assert.ok(frames.length > ((sourceVideo.RealFrameRate ?? 30) as number) * 2,
        'Progressive playback decodes frames beyond a single compact disc clip.');
      let audio: { stream: unknown; packets: unknown } | undefined;
      if (sourceAudio) {
        const payload = await runMediaTool('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_streams', '-show_packets',
          '-show_data_hash', 'sha256', '-show_entries', 'stream=codec_name,channels,sample_rate:packet=pts,dts,duration,size,data_hash',
          '-of', 'json', filename], observed.commands, signal);
        const { streams, packets } = JSON.parse(payload.toString('utf8'));
        // Video HLS uses AAC when its case-sensitive profile filter removes the BDInfo codec.
        const sourceCodec = sourceAudio.Codec.toLowerCase();
        const expectedCodec = protocol === 'hls' && sourceAudio.Codec !== sourceCodec ? 'aac' : sourceCodec;
        assert.equal(streams[0]?.codec_name, expectedCodec);
        assert.ok(packets.length > 0 && packets.every((packet: { data_hash: unknown }) => packet.data_hash));
        audio = { stream: streams[0], packets };
        observed.audioPacketCount = packets.length;
        observed.audioPacketSha256 = sha256(JSON.stringify(audio));
        observed.audioStream = audio.stream;
      }
      result[protocol] = { frames, codec: videoCodec, audio,
        requestedAudioCodec: observed.requestedAudioCodec, variantAudioCodec: observed.variantAudioCodec };
    } finally {
      const stop = await request('/Videos/ActiveEncodings?' + new URLSearchParams({ deviceId: 'fixture-oracle', playSessionId: playback.PlaySessionId }),
        { method: 'DELETE' });
      assert.equal(stop.status, 204);
      observed.stop = stop.status;
    }
  }
  return result;
}
