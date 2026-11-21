import type { SegmentInterval } from './detection.js';

export interface CreditFrames {
  pixels: Uint8Array;
  width: number;
  height: number;
  fps: number;
}

interface TextFrame {
  mask: Uint32Array;
  counts: Uint16Array;
}

// Keep the lit pixels only when they form several separate, text-like rows on
// a dark field. A fade, a static title card or a single line of subtitles is
// insufficient to identify credits.
function textFrame(pixels: Uint8Array, width: number, height: number): TextFrame | null {
  const words = Math.ceil(width / 32);
  const mask = new Uint32Array(words * height);
  const counts = new Uint16Array(height);
  let lit = 0,
    dark = 0,
    bands = 0,
    inBand = false;
  for (let y = 0; y < height; y++) {
    let length = 0,
      strokes = 0;
    for (let x = 0; x < width; x++) {
      const luma = pixels[y * width + x];
      if (luma < 64) dark++;
      if (luma >= 140) {
        length++;
        mask[y * words + (x >>> 5)] |= 1 << (x & 31);
        counts[y]++;
      } else {
        if (length > 0 && length <= 12) strokes++;
        length = 0;
      }
    }
    lit += counts[y];
    const text = strokes >= 3 && counts[y] >= 6;
    if (text && !inBand) bands++;
    inBand = text || (inBand && counts[y] >= 3);
  }
  const area = width * height;
  return dark >= area * 0.76 && lit >= area * 0.009 && lit <= area * 0.22 && bands >= 4
    ? { mask, counts }
    : null;
}

function bitCount(word: number): number {
  word -= (word >>> 1) & 0x55555555;
  word = (word & 0x33333333) + ((word >>> 2) & 0x33333333);
  return (((word + (word >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

// Compare shifts in both directions and at rest over the same part of the
// frame. Requiring an upward shift to beat both alternatives rejects still
// text and cuts between successive captions.
function upwardShift(before: TextFrame | null | undefined, after: TextFrame | null, words: number, height: number): number {
  if (!before || !after) return 0;
  const reach = Math.floor(height / 8);
  let upward = 0,
    alternative = 0,
    best = 0;
  for (let dy = -reach; dy <= reach; dy++) {
    let common = 0,
      total = 0;
    for (let y = reach; y < height - reach; y++) {
      total += before.counts[y + dy] + after.counts[y];
      for (let x = 0; x < words; x++)
        common += bitCount(before.mask[(y + dy) * words + x] & after.mask[y * words + x]);
    }
    const score = (2 * common) / Math.max(1, total);
    if (dy <= 0) alternative = Math.max(alternative, score);
    else if (score > upward) {
      upward = score;
      best = dy;
    }
  }
  return upward >= 0.58 && upward - alternative >= 0.1 ? best : 0;
}

export function rollingCredits({ pixels, width, height, fps }: CreditFrames, windowStart: number, runtime: bigint): SegmentInterval[] {
  const size = width * height,
    words = Math.ceil(width / 32),
    count = size > 0 ? Math.floor(pixels.length / size) : 0;
  const ranges: SegmentInterval[] = [],
    history: (TextFrame | null)[] = [];
  let first = -1,
    last = -1,
    speeds: number[] = [];
  function finish() {
    if (first < 0) return;
    const duration = (last - first) / fps;
    if (duration >= 20 && speeds.length >= (last - first - fps + 1) * 0.85) {
      const sorted = speeds.sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      if (sorted.filter((speed) => Math.abs(speed - median) <= 2).length >= sorted.length * 0.85) {
        const ticks = (index: number) => BigInt(Math.round((windowStart + index / fps) * 1e7));
        // The last decoded sample covers the fractional final frame. A scene
        // following the roll keeps its own playback time, including at EOF.
        const reachesEnd = last === count - 1 && ticks(count) >= runtime;
        const startTicks = ticks(first) < 0n ? 0n : ticks(first);
        const rawEnd = ticks(last);
        const endTicks = reachesEnd || rawEnd > runtime ? runtime : rawEnd;
        if (endTicks > startTicks) ranges.push({ Type: 4, StartTicks: startTicks, EndTicks: endTicks });
      }
    }
    first = -1;
    speeds = [];
  }
  for (let i = 0; i < count; i++) {
    const frame = textFrame(pixels.subarray(i * size, (i + 1) * size), width, height);
    const shift = upwardShift(history[i % fps], frame, words, height);
    history[i % fps] = frame;
    if (shift) {
      if (first < 0) first = i - fps;
      last = i;
      speeds.push(shift);
    } else if (first >= 0 && i - last >= fps) finish();
  }
  finish();
  return ranges;
}
