import test from 'node:test';
import assert from 'node:assert/strict';
import { conditionSatisfied } from '../../src/playback/profile.js';
import { readSamiCues } from '../../src/playback/subtitle-sami.js';
import { convertSubtitle } from '../../src/playback/subtitles.js';
import { writeTtmlSubtitle } from '../../src/playback/subtitle-ttml.js';
import { masterPlaylist } from '../../src/playback/hls.js';
import { parseLyrics, maximumLyricBytes } from '../../src/lyrics/parser.js';
import { readRemoteLyrics } from '../../src/lyrics/providers.js';
import { deleteLyricFiles } from '../../src/lyrics/mutations.js';

test('§5.6: conditionSatisfied does not treat HDR10Plus as matching NotEquals HDR10Plus', () => {
  assert.equal(conditionSatisfied({ Property: 'VideoRangeType', Condition: 'NotEquals', Value: 'HDR10Plus', IsRequired: true }, 'HDR10Plus'), false);
  assert.equal(conditionSatisfied({ Property: 'VideoRangeType', Condition: 'Equals', Value: 'HDR10', IsRequired: true }, 'HDR10Plus'), true);
  assert.equal(conditionSatisfied({ Property: 'VideoRangeType', Condition: 'EqualsAny', Value: 'SDR|HDR10', IsRequired: true }, 'HDR10Plus'), true);
});

test('§5.6: SAMI rejects overflowing 19-digit millisecond timestamps, subtitles clamp negative ticks, and TTML avoids dangling body style="s0"', () => {
  // 999999999999999999 ms * 10000 overflows Int64 max (9223372036854775807)
  const cues = readSamiCues('<SAMI><BODY><SYNC Start="999999999999999999"><P>Overflow</P><SYNC Start="1000"><P>Valid</P></BODY></SAMI>');
  assert.equal(cues.length, 1);
  assert.equal(cues[0].Text, 'Valid');
  assert.equal(cues[0].StartPositionTicks, 10_000_000n);

  const srt = convertSubtitle('1\n00:00:01,000 --> 00:00:02,000\nHello', 'srt', 'vtt', { startPositionTicks: 50_000_000n, copyTimestamps: false });
  assert.ok(typeof srt === 'string');
  assert.doesNotMatch(srt, /-\d/u);

  const ttmlCustom = writeTtmlSubtitle(
    [{ Id: '1', Text: 'Hi', StartPositionTicks: 0n, EndPositionTicks: 10_000_000n }],
    [{ name: 'CustomStyle', font: 'Arial', fontsize: '24' }],
  );
  assert.doesNotMatch(ttmlCustom, /<body[^>]*style="s0"/u, 'body must not reference undefined style s0 when custom styles exist');

  const ttmlDefault = writeTtmlSubtitle([{ Id: '1', Text: 'Hi', StartPositionTicks: 0n, EndPositionTicks: 10_000_000n }], []);
  assert.match(ttmlDefault, /<body style="s0">/u);
  const ttmlNamed = writeTtmlSubtitle([{ Id: '1', Text: 'Hi', StartPositionTicks: 0n, EndPositionTicks: 10_000_000n }],
    [{ name: 'CustomStyle' }, { name: 's0', fontname: 'Arial' }]);
  assert.match(ttmlNamed, /<style xml:id="s0" tts:fontFamily="Arial"/u);
  assert.match(ttmlNamed, /<body style="s0">/u);
});

test('§5.6: HLS masterPlaylist omits negative-bitrate adaptive variants for low-bitrate streams', () => {
  const m3u8 = masterPlaylist(
    {
      Id: '11111111-1111-1111-1111-111111111111',
      Path: '/media/low.mp4',
      Container: 'mp4',
      Protocol: 'File',
      RunTimeTicks: 600_000_000n,
      MediaStreams: [
        { Type: 'Video', Index: 0, Codec: 'mpeg4', Width: 640, Height: 360, BitRate: 120000 },
        { Type: 'Audio', Index: 1, Codec: 'mp3', Channels: 2, SampleRate: 44100, BitRate: 64000 },
      ],
    },
    {
      EnableAdaptiveBitrateStreaming: true,
      RemoteClient: true,
      Container: 'ts',
      SegmentLength: 6,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      VideoBitRate: 40000,
      AudioBitRate: 32000,
      PermitVideoEncoding: true,
      PermitAudioEncoding: true,
      AllowVideoStreamCopy: false,
      AllowAudioStreamCopy: false,
      MediaSourceId: '11111111111111111111111111111111',
    } as never,
    {
      capabilities: { encoders: new Set(['libx264', 'aac']), decoders: new Set(), filters: new Set(), hwaccels: new Set(), options: new Set() },
      parameters: [['VideoBitrate', '40000']],
    } as never,
  );
  assert.doesNotMatch(m3u8, /BANDWIDTH=-/u);
  assert.doesNotMatch(m3u8, /VideoBitrate=-/u);
});

test('§5.6: Lyrics enforce maximumLyricBytes on provider responses, guard empty word tags, and release cursor before VFS delete', async () => {
  const parsed = parseLyrics('track.lrc', '[00:01.00]<00:01.50>');
  assert.ok(parsed);
  for (const line of parsed.Lyrics) {
    for (const cue of line.Cues ?? []) {
      assert.ok(cue.Position >= 0, 'cue Position must never be negative');
      assert.ok(cue.EndPosition >= 0, 'cue EndPosition must never be negative');
    }
  }

  const { lyricProviderId } = await import('../../src/lyrics/providers.js');
  const providerId = lyricProviderId('BigProvider');
  await assert.rejects(
    readRemoteLyrics({
      providers: () => [{
        name: 'BigProvider',
        order: 0,
        search: async () => [],
        getLyrics: async () => ({ format: 'lrc', bytes: Buffer.alloc(maximumLyricBytes + 1) }),
      }],
    } as never, `${providerId}_1`),
    { status: 413 },
  );

  // Verify deleteLyricFiles closes streamPaths BEFORE calling vfs.stat/delete
  const order: string[] = [];
  await deleteLyricFiles({
    streamPaths: async <Result>(_id: string, consume: (pages: AsyncIterable<readonly unknown[]>) => Result | PromiseLike<Result>) => {
      order.push('cursor-open');
      const result = await consume((async function* () { yield ['/media/song.lrc']; })());
      order.push('cursor-closed');
      return result;
    },
    withStorageGeneration: <Result>(op: () => Result) => op(),
    identityMap: { resolve: () => '/media/song.lrc' } as never,
    vfs: {
      stat: async () => { order.push('vfs-stat'); return { kind: 'file' }; },
      delete: async () => { order.push('vfs-delete'); },
    } as never,
    metadata: { refreshLiveItem: async () => { order.push('refresh'); } } as never,
  }, { Id: '11111111-1111-1111-1111-111111111111', Path: '/media/song.mp3' });
  assert.deepEqual(order, ['cursor-open', 'cursor-closed', 'vfs-stat', 'vfs-delete', 'refresh']);
});
