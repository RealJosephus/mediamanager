import type { ParsedLyrics } from './parser.js';

interface LyricWindow {
  startPositionTicks?: bigint;
  endPositionTicks?: bigint;
  copyTimestamps?: boolean;
}

/** Repeated LRC timestamps share the same end. Untimed text has no synthetic clock. */
export function embyLyricEvents(document: ParsedLyrics, duration: bigint | number | null | undefined,
  { startPositionTicks: start = 0n, endPositionTicks: end = 0n, copyTimestamps }: LyricWindow = {}) {
  const events: Array<{ Id: string; Text: string; StartPositionTicks?: bigint; EndPositionTicks?: bigint }> = [];
  const relative = (value: bigint) => copyTimestamps ? value : value < start ? 0n : value - start;
  let next = duration == null ? null : BigInt(duration), previous: bigint | null = null;
  for (let index = document.Lyrics.length - 1; index >= 0; index--) {
    const { Text: line, Start } = document.Lyrics[index];
    // The hosted View Lyrics dialog appends each event to an HTML fragment.
    // The native lyric document and the downloadable file stay verbatim.
    const Text = line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const Id = String(index + 1);
    if (Start == null || document.Metadata?.IsSynced === false) {
      events.push({ Id, Text });
      continue;
    }
    if (previous != null && previous > Start) next = previous;
    previous = Start;
    if (end > 0n && Start > end || next != null && next > Start && next < start) continue;
    events.push({ Id, Text, StartPositionTicks: relative(Start),
      ...(next != null && next > Start && { EndPositionTicks: relative(next) }) });
  }
  return { TrackEvents: events.reverse() };
}
