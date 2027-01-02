import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface MediaSample {
  ms: number; created?: number; id: number; kind: string; event: string; time: number; ready: number;
  paused: boolean; seeking: boolean; buffer: number[][]; frames?: number; dropped?: number; error?: number;
}

// Match the exact controller in the verified, same-run Web distribution.
// The breakpoint belongs on the dispatch, after the controller clears its
// stalled state. A pause, a seek or a detached player is not a recovery.
export async function gapController() {
  const root = process.env.MEDIAMANAGER_JELLYFIN_WEB_ROOT;
  if (!root) return;
  const chunks = (await readdir(root)).filter(name => /^node_modules\.hls\.js\.[a-f0-9]+\.chunk\.js$/u.test(name));
  if (chunks.length !== 1) return;
  const source = await readFile(path.join(root, chunks[0]), 'utf8');
  if (!source.includes('hls.js version 1.6.16')) return;
  const recovery = /this\.hls\.trigger\(\w+\.STALL_RESOLVED,\{\}\)/u.exec(source);
  const report = source.indexOf('._reportStall=function(');
  const end = source.indexOf('._trySkipBufferHole=function(', report);
  if (!recovery || report < 0 || end <= report || !source.slice(report, end).includes('.BUFFER_STALLED_ERROR')) return;
  return { file: '/' + chunks[0], report, end, resolved: recovery.index };
}

export interface StartupReport {
  start: number; raised: number; length: number; resolved?: number;
}

function coversStartup(sample: MediaSample, length: number) {
  const [range] = sample.buffer;
  return sample.buffer.length === 1 && range[0] === 0 && Number.isFinite(range[1]) &&
    range[1] >= length && sample.time < range[1];
}

// The debugger can pause the renderer between creation and delivery of
// loadedmetadata. The audio clock keeps advancing. Require the original
// event to predate the report and the entire queued sequence to be ready,
// contiguous and consistent with time elapsed since metadata was created.
function queuedAudioStart(initial: readonly MediaSample[], report: StartupReport) {
  const [, , waiting, metadata, , , playing] = initial;
  const start = metadata.created;
  if (metadata.kind !== 'audio' || start === undefined || !Number.isFinite(start) ||
      start < waiting.ms || start > report.raised || metadata.ms < report.raised ||
      playing.ms - start > 100) return false;
  let created = start, position = 0;
  for (const sample of initial.slice(3, 7)) {
    if (sample.created === undefined || !Number.isFinite(sample.created) ||
        sample.created < created || sample.created > sample.ms || sample.ready !== 4 ||
        sample.time < position || sample.time * 1000 > sample.ms - start + 1 ||
        !coversStartup(sample, report.length)) return false;
    created = sample.created;
    position = sample.time;
  }
  return position > 0;
}

// GapController polls every 100 ms. Its first poll after metadata can
// still see the initial waiting event at time zero. Only that one poll
// may precede the very first playing event. Never infer recovery from
// buffer length or a successful HTTP request alone.
export function resolvedInitialWait(events: readonly MediaSample[], report: StartupReport) {
  const sequence = ['loadstart', 'play', 'waiting', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'timeupdate'];
  const initial = events.slice(0, sequence.length);
  if (events.length >= 48 || initial.length !== sequence.length || initial.some((sample, index) =>
    sample.event !== sequence[index] || sample.id !== initial[0].id || sample.kind !== initial[0].kind ||
    !Number.isFinite(sample.ms) || !Number.isFinite(sample.time) ||
    sample.seeking || sample.error || index > 0 && (sample.paused || sample.ms < initial[index - 1].ms))) return false;
  const [, , waiting, metadata, data, , playing, progress] = initial;
  if (![report.start, report.raised, report.resolved, report.length].every(Number.isFinite) ||
      waiting.time !== 0 || waiting.ready !== 0 || waiting.buffer.length ||
      Math.abs(report.start - waiting.ms) > 5 || report.raised > playing.ms ||
      playing.ms - report.raised > 100 || playing.ms - waiting.ms >= 1250 ||
      report.length <= 0 || report.resolved === undefined || report.resolved < playing.ms || report.resolved > progress.ms ||
      progress.time <= playing.time || progress.ms - playing.ms > 500) return false;
  const metadataAtRest = metadata.time === 0 && metadata.ready === 1 && metadata.ms <= report.raised;
  if (!metadataAtRest && !queuedAudioStart(initial, report)) return false;
  for (const sample of [data, playing, progress]) {
    if (sample.ready < 3 || !coversStartup(sample, report.length)) return false;
  }
  if (playing.kind !== 'audio' && playing.kind !== 'video') return false;
  if (playing.kind === 'video' && (playing.frames === undefined || progress.frames === undefined ||
      !(playing.frames > 0 && progress.frames > playing.frames) ||
      playing.dropped !== 0 || progress.dropped !== 0)) return false;
  return !events.slice(sequence.length).some(sample => sample.id !== playing.id || sample.error ||
    sample.event === 'stalled' || sample.event === 'waiting' && !sample.seeking);
}
