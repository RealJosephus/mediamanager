import test from 'node:test';
import assert from 'node:assert/strict';
import samples from './fixtures/probe-oracle.json' with { type: 'json' };
import { normalizeProbe } from '../../src/storage/probe-normalizer.js';

function roundFrameRates(stream: Record<string, unknown>) {
  const values = { ...stream };
  for (const key of ['AverageFrameRate', 'RealFrameRate']) {
    const rate = values[key];
    if (rate == null) continue;
    assert.ok(typeof rate === 'number', key);
    values[key] = Math.fround(rate);
  }
  return values;
}

test('technical probe fields match the pinned Jellyfin DLL for every recorded stream column', () => {
  for (const sample of samples) {
    const info = normalizeProbe(sample.raw, { path: '/fixture.mkv', isAudio: sample.isAudio });
    const fields: Record<string, unknown> = { ...info };
    const actual = {
      ...Object.fromEntries(Object.keys(sample.expected).map(key => [key, fields[key]])),
      Size: info.Size == null ? null : String(info.Size),
      RunTimeTicks: info.RunTimeTicks == null ? null : String(info.RunTimeTicks),
      MediaStreams: info.MediaStreams.map((stream, index) => {
        const columns: Record<string, unknown> = { ...stream };
        return roundFrameRates(Object.fromEntries(Object.keys(sample.expected.MediaStreams[index]).map(key => [key, columns[key] ?? null])));
      }),
      Chapters: info.Chapters.map(chapter => ({ ...chapter, StartPositionTicks: String(chapter.StartPositionTicks) })),
    };
    assert.deepEqual(actual, { ...sample.expected, MediaStreams: sample.expected.MediaStreams.map(roundFrameRates) }, sample.name);
  }
});

test('normalization rejects malformed durations and oversized native integers', () => {
  assert.throws(() => normalizeProbe({ format: { duration: 'N/A' } }), { code: 'invalid-response' });
  assert.throws(() => normalizeProbe({ format: { size: '9223372036854775808' } }), { code: 'invalid-response' });
});

test('unset sample aspect ratio infers pixel shape from display and frame dimensions', () => {
  for (const sample of ['', '0:1', 'N/A', undefined]) {
    const input = { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080,
      sample_aspect_ratio: sample, display_aspect_ratio: '16:9' };
    assert.equal(normalizeProbe({ streams: [input] }).MediaStreams[0].IsAnamorphic, false);
    input.width = 1440;
    assert.equal(normalizeProbe({ streams: [input] }).MediaStreams[0].IsAnamorphic, true);
  }
});

test('ffprobe codec tags survive stream and attachment projection', () => {
  const info = normalizeProbe({ streams: [
    { index: 0, codec_type: 'video', codec_name: 'mpeg2video', codec_tag_string: '[2][0][0][0]' },
    { index: 1, codec_type: 'audio', codec_name: 'ac3', codec_tag_string: 'AC-3' },
    { index: 2, codec_type: 'attachment', codec_name: 'ttf', codec_tag_string: 'font' },
  ] });
  assert.deepEqual(info.MediaStreams.map(stream => stream.CodecTag), [null, 'AC-3']);
  assert.equal(info.MediaAttachments[0].CodecTag, 'font');
});
