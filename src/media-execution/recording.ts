import { once } from 'node:events';
import { encoderVersionAtLeast, getEncodingThreadCount } from '../playback/media-encoder.js';
import { StorageError } from '../storage/errors.js';
import { mediaHttpHeaderArguments, startMediaProcess } from './process.js';
import { httpMediaProtocols, httpMediaUrl, udpMediaUrl } from './input.js';
import type { MediaEncoder } from '../playback/media-encoder.js';

interface RecordingSource {
  Protocol?: string | null;
  IgnoreDts?: boolean;
  IgnoreIndex?: boolean;
  GenPtsInput?: boolean;
  ReadAtNativeFramerate?: boolean;
  RequiresLooping?: boolean;
}

interface RecordingOptions {
  signal?: AbortSignal;
  requestHeaders?: object | null;
  mappedHls?: boolean;
}

type CaptureEncoder = Pick<MediaEncoder, 'ready' | 'version' | 'getEncodingOptions' | 'encoderPath' | 'environment'>;
type ProcessExit = { exitCode: number | null; terminationSignal: NodeJS.Signals | null };

export async function recordTransportStream(mediaEncoder: CaptureEncoder, source: RecordingSource, url: string,
  write: (bytes: Buffer) => unknown, onStarted: (args: unknown[]) => unknown,
  { signal, requestHeaders, mappedHls = false }: RecordingOptions = {}) {
  signal?.throwIfAborted();
  if (!mediaEncoder.ready) throw new StorageError('unavailable', 'The recording encoder is unavailable.');
  const udp = !mappedHls && source.Protocol === 'Udp' ? udpMediaUrl(url) : undefined;
  const input = udp ?? httpMediaUrl(url);
  if (!input) throw new StorageError('not-supported', 'The recording input protocol is unsupported.');
  const protocols = udp ? 'udp' : mappedHls ? 'http,tcp,crypto' : httpMediaProtocols;
  const args = ['-hide_banner', '-loglevel', 'error', '-async', '1', '-protocol_whitelist', protocols];
  const flags = [source.IgnoreDts && '+igndts', source.IgnoreIndex && '+ignidx', source.GenPtsInput && '+genpts'].filter(Boolean);
  if (flags.length) args.push('-fflags', flags.join(''));
  if (source.ReadAtNativeFramerate) {
    args.push('-re');
    if (encoderVersionAtLeast(mediaEncoder.version, 8)) args.push('-readrate_catchup', '100');
  }
  if (!udp) {
    if (source.RequiresLooping) args.push('-stream_loop', '-1', '-reconnect_at_eof', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2');
    args.push(...mediaHttpHeaderArguments(requestHeaders));
  }
  if (mappedHls) args.push('-f', 'hls');
  args.push('-analyzeduration', '5000000', '-i', input, '-codec:v:0', 'copy', '-fflags', '+genpts', '-map_metadata', '-1',
    '-threads', String(getEncodingThreadCount(mediaEncoder.getEncodingOptions())), '-codec:a:0', 'copy', '-sn', '-f', 'mpegts', 'pipe:1');
  const child = startMediaProcess(mediaEncoder.encoderPath, args, { input: 'pipe', environment: mediaEncoder.environment });
  const closed = new Promise<{ code: number | null; terminationSignal: NodeJS.Signals | null }>(resolve =>
    child.once('close', (code, terminationSignal) => resolve({ code, terminationSignal })));
  let stopTimer: NodeJS.Timeout | undefined, processError: Error | undefined;
  child.on('error', error => { processError ??= error; });
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null || stopTimer) return;
    child.stdin?.end('q\n');
    stopTimer = setTimeout(() => {
      try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* Already exited. */ }
    }, 2000);
    stopTimer.unref();
  };
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const started = once(child, 'spawn').then(onStarted);
  // Read immediately so a short-lived encoder cannot drain its stdout on
  // exit while recording state is still being saved.
  const media = (async () => {
    const stream: AsyncIterable<Buffer> = child.stdout;
    for await (const bytes of stream) {
      await started;
      await write(bytes);
    }
  })();
  try {
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    await Promise.all([started, media]);
    const { code, terminationSignal } = await closed;
    if (processError) throw processError;
    if (code !== 0 && !signal?.aborted) throw new StorageError('invalid-response',
      `FFmpeg recording stopped (${code ?? terminationSignal}).`);
  } finally {
    stop();
    await Promise.allSettled([closed, started, media]);
    signal?.removeEventListener('abort', stop);
    clearTimeout(stopTimer);
  }
}

// ProcessStartInfo.Arguments accepts double quotes and escaping by runs of backslashes.
function processArguments(line: string) {
  const args: string[] = [];
  let argument = '', active = false, quoted = false;
  for (let i = 0; i < line.length; i++) {
    let character = line[i];
    if (/\s/u.test(character) && !quoted) {
      if (active) { args.push(argument); argument = ''; active = false; }
      continue;
    }
    active = true;
    if (character === '\\') {
      const start = i;
      while (line[i + 1] === '\\') i++;
      const count = i - start + 1;
      if (line[i + 1] !== '"') { argument += '\\'.repeat(count); continue; }
      argument += '\\'.repeat(Math.floor(count / 2));
      character = line[++i];
      if (count % 2) { argument += character; continue; }
    }
    if (character === '"') {
      if (quoted && line[i + 1] === '"') { argument += character; i++; }
      else quoted = !quoted;
    } else argument += character;
  }
  if (active) args.push(argument);
  return args;
}

const postProcessorEnvironmentKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR']);

export async function postProcessRecording(
  configuration: { RecordingPostProcessor?: string | null; RecordingPostProcessorArguments?: string | null }, filename: string,
  { signal, timeoutMs = 3600000 }: { signal?: AbortSignal; timeoutMs?: number } = {}
) {
  const executable = configuration.RecordingPostProcessor;
  if (!executable?.trim() || signal?.aborted) return;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new RangeError('Invalid recording post-processor timeout.');
  const template = configuration.RecordingPostProcessorArguments ?? '"{path}"';
  const args = processArguments(template).map(argument => argument.replace(/\{path\}/giu, () => filename));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => postProcessorEnvironmentKeys.has(key.toUpperCase())));
  const child = startMediaProcess(executable, args, { environment, output: 'ignore' });
  let startupError: Error | undefined, killTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  child.on('error', error => { startupError ??= error; });
  child.stderr.resume();
  const stop = () => {
    child.stderr.destroy();
    if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    killTimer = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
  };
  const done = new Promise<ProcessExit>(resolve =>
    child.once('close', (exitCode, terminationSignal) => resolve({ exitCode, terminationSignal })));
  const timeout = setTimeout(() => { timedOut = true; stop(); }, timeoutMs).unref();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const result = await done;
    if (startupError && !signal?.aborted) throw startupError;
    if (timedOut) throw new StorageError('timeout', 'The recording post-processor timed out.');
    return result;
  } finally { signal?.removeEventListener('abort', stop); clearTimeout(timeout); clearTimeout(killTimer); }
}
