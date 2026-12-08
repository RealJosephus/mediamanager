// LRC decoding follows LrcParser 2025.623.0, source commit
// ae8e5a182e7841a8150e852bb8cd6a9e01be3548, and Jellyfin's LrcLyricParser.
// Adapted portions: Copyright (c) karaoke.dev <contact@karaoke.dev>.
// MIT permission and warranty notice: ./LrcParser.LICENSE.
import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import { nativeFileName } from '../library/native-path.js';
import type { LyricMetadata } from './contract.js';

interface LyricCue {
  Position: number;
  EndPosition: number;
  Start: bigint;
  End: bigint | null;
}
export interface ParsedLyrics {
  Metadata: LyricMetadata | null;
  Lyrics: { Text: string; Start: bigint | null; Cues: LyricCue[] | null }[];
}
interface WordTag { index: number; end: boolean; time: number }
export const maximumLyricBytes = 16 * 1024 * 1024;
const maximumLyricEntries = 65536;

function* lyricLines(content: string) {
  let start = 0;
  for (const separator of content.matchAll(/\r\n|\r|\n/gu)) {
    yield content.slice(start, separator.index);
    start = separator.index + separator[0].length;
  }
  yield content.slice(start);
}

const blank = new RegExp(`^[${clrWhitespace}]*$`, 'u');
const white = new RegExp(`[${clrWhitespace}]`, 'u');
// CLR Regex classifies UTF-16 characters; astral Nd characters are not \d.
const lineTag = /\[((?:(?=[\u0000-\uffff])\p{Nd})+):((?:(?=[\u0000-\uffff])\p{Nd}){2})\.((?:(?=[\u0000-\uffff])\p{Nd}){2,3})\]/gu;
const wordTag = /<((?:(?=[\u0000-\uffff])\p{Nd})+):((?:(?=[\u0000-\uffff])\p{Nd}){2})\.((?:(?=[\u0000-\uffff])\p{Nd}){2,3})>/gu;
const ticks = (milliseconds: number) => BigInt(milliseconds) * 10000n;

function time(match: RegExpExecArray) {
  const number = (value: string) => {
    // Regex \d accepts Unicode decimal digits; Int32.Parse does not.
    if (!/^[0-9]+$/u.test(value)) throw new Error('Invalid LRC time.');
    const result = Number(value);
    if (result > 2147483647) throw new Error('LRC time exceeds Int32.');
    return result;
  };
  const minutes = number(match[1]), seconds = number(match[2]), fraction = number(match[3]);
  // LrcParser's arithmetic is unchecked Int32, including overflow.
  return (Math.imul((Math.imul(minutes, 60) + seconds) | 0, 1000) + fraction * (match[3].length === 2 ? 10 : 1)) | 0;
}

function timedText(raw: string, start: number) {
  const matches = raw.matchAll(wordTag);
  let text = '', lastTime = start, segmentStart = 0, insertSpace = false, lastWasStart = false;
  const entries = new Map<string, WordTag>(), add = (index: number, end: boolean, value: number) => {
    const key = index + ':' + Number(end);
    if (!entries.has(key)) entries.set(key, { index, end, time: value });
  };
  for (const match of matches) {
    if (entries.size >= maximumLyricEntries) throw new RangeError('Too many timed lyric cues.');
    const segment = raw.slice(segmentStart, match.index);
    segmentStart = match.index + match[0].length;
    if (blank.test(segment)) {
      if (lastWasStart && text.length > 0) { add(text.length - 1, true, lastTime); lastWasStart = false; }
      lastTime = time(match);
      if (segment.length) insertSpace = true;
      continue;
    }
    if ((white.test(segment[0]) || insertSpace) && text.length) text += ' ';
    add(text.length, false, lastTime); lastWasStart = true;
    text += clrTrim(segment); lastTime = time(match);
    insertSpace = white.test(segment[segment.length - 1]);
  }
  if (!segmentStart) return { text: raw, tags: [] };
  const remaining = raw.slice(segmentStart);
  if (!blank.test(remaining)) {
    if ((white.test(remaining[0]) || insertSpace) && text.length) text += ' ';
    add(text.length, false, lastTime); text += clrTrim(remaining);
  } else if (text.length > 0) add(text.length - 1, true, lastTime);
  return { text, tags: [...entries.values()].sort((a, b) => a.index - b.index || Number(a.end) - Number(b.end)) };
}

function lrc(content: string): ParsedLyrics | null {
  const lines: { start: number; text: string; tags: WordTag[] }[] = [];
  let textBytes = 0, entries = 0;
  try {
    for (const line of lyricLines(content)) {
      if (blank.test(line)) continue;
      const starts: number[] = [];
      for (const match of line.matchAll(lineTag)) {
        if (++entries > maximumLyricEntries) return null;
        starts.push(time(match));
      }
      if (!starts.length) continue;
      const raw = clrTrim(line.replace(lineTag, ''));
      const value = starts.length === 1 ? timedText(raw, starts[0]) : { text: raw, tags: [] };
      entries += value.tags.length;
      textBytes += starts.length * Buffer.byteLength(value.text);
      if (entries > maximumLyricEntries || textBytes > maximumLyricBytes) return null;
      for (const start of starts) lines.push({ start, ...value });
    }
  } catch { return null; }
  if (!lines.length) return null;
  lines.sort((a, b) => a.start - b.start);
  return { Metadata: {}, Lyrics: lines.map((line, index) => {
    const Cues: LyricCue[] = [];
    for (const [tagIndex, tag] of line.tags.entries()) {
      const next = line.tags[tagIndex + 1], Position = tag.index + Number(tag.end),
        EndPosition = next ? next.index + Number(next.end) : line.text.length;
      if (clrTrim(line.text.slice(Position, EndPosition)).length) Cues.push({ Position, EndPosition, Start: ticks(tag.time),
        End: next ? ticks(next.time) : index + 1 < lines.length ? ticks(lines[index + 1].start) : null });
    }
    return { Text: line.text, Start: ticks(line.start), Cues };
  }) };
}

/** Native always tries LRC before TXT. A recognized malformed/empty LRC still
 * produces a plain-text DTO; only unsupported extensions yield null. */
export function parseLyrics(filename: string | null | undefined, content: string): ParsedLyrics | null {
  // LyricFile.Name is a basename. A leading dot is an extension in Native,
  // including a file named .lrc; path.extname deliberately treats it otherwise.
  filename = nativeFileName(filename, { windows: process.platform === 'win32' });
  if (filename == null) throw new TypeError(`Cannot read properties of ${filename} (reading 'lastIndexOf')`);
  const dot = filename.lastIndexOf('.'), extension = dot < 0 || dot === filename.length - 1 ? '' : filename.slice(dot).toLowerCase();
  if (!['.lrc', '.elrc', '.txt'].includes(extension)) return null;
  if (extension !== '.txt') { const parsed = lrc(content); if (parsed !== null) return parsed; }
  const lyrics: ParsedLyrics['Lyrics'] = [];
  for (const line of lyricLines(content)) {
    if (lyrics.length >= maximumLyricEntries) throw Object.assign(new RangeError('Too many lyric lines.'), { status: 413 });
    lyrics.push({ Text: clrTrim(line), Start: null, Cues: null });
  }
  return { Metadata: {}, Lyrics: lyrics };
}
