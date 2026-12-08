import { captureMediaProcess, mediaHttpHeaderArguments } from '../media-execution/process.js';
import { LiveStreamReadBridge } from '../playback/live-stream-bridge.js';
import { StorageError } from './errors.js';
import { unsignedInteger } from './range.js';
import { readProperty } from './property.js';
import type { ExactInteger } from './range.js';
import type { ProbeLease, ProbeLeaseOptions } from './probe-bridge.js';
import type { OutboundFetchOptions } from '../metadata/outbound-fetch.js';

interface ProbeArgumentOptions {
  analyzeDurationMs?: ExactInteger;
  configuredAnalyzeDuration?: string;
  configuredProbeSize?: string;
  userAgent?: string;
  extractChapters?: boolean;
  threads?: ExactInteger;
  requiredHttpHeaders?: Readonly<Record<string, string>> | null;
}

interface ProbeProcessOptions {
  signal?: AbortSignal;
  environment?: NodeJS.ProcessEnv;
  onCleanupError?(error: unknown): void;
}

export interface ProbeExecutionOptions extends ProbeArgumentOptions, Omit<ProbeProcessOptions, 'onCleanupError'> {
  executable?: string | null;
  timeoutMs?: number;
  maxOutputBytes?: number;
  allowedPrivateOrigins?: readonly string[];
  lookup?: OutboundFetchOptions['lookup'];
  fetch?: OutboundFetchOptions['fetch'];
}

export interface ProbeReadOptions extends ProbeExecutionOptions {
  relatedPaths?: readonly string[];
  version?: string | null;
}

export interface ProbeBridgeReader {
  lease(path: string, options: ProbeLeaseOptions): Promise<Pick<ProbeLease, 'url' | 'release'> & Partial<Pick<ProbeLease, 'consistency'>>>;
}

interface ProbeRunOptions extends Omit<ProbeProcessOptions, 'onCleanupError'> {
  executable: string | null;
  timeoutMs: number;
  maxOutputBytes: number;
  sourceConsistency?: ProbeLease['consistency'];
}

export interface ProbeResult {
  raw: Readonly<Record<string, unknown>>;
  diagnostics: string;
  exitCode: number | null;
  sourceConsistency?: ProbeLease['consistency'];
}

const failure = (code: string, message: string, cause?: unknown) =>
  Object.assign(new StorageError(code, message), cause === undefined ? {} : { cause });
const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw failure('cancelled', 'Media probing was cancelled.', signal.reason);
};
const field = readProperty;
function operationFailure(errors: readonly unknown[]): unknown {
  if (errors.length === 1) return errors[0];
  const primary = errors[0];
  const message = field(primary, 'message') ?? 'Media process cleanup failed.';
  return Object.assign(new AggregateError(errors, `${message}`, { cause: primary }),
    Object.fromEntries(['code', 'status', 'statusCode'].filter(key => field(primary, key) !== undefined).map(key => [key, field(primary, key)])));
}

function requireExecutable(value: unknown): asserts value is string | null {
  if (typeof value !== 'string' && value !== null) throw new TypeError('An explicit media executable is required.');
}

/** Startup version discovery has one fixed command and no media input. */
export async function readEncoderVersionOutput(executable: string | null, { signal, environment, onCleanupError }: ProbeProcessOptions = {}) {
  requireExecutable(executable);
  return captureMediaProcess(executable, ['-version'], { signal, environment, timeoutMs: undefined, maxOutputBytes: Infinity, onCleanupError });
}

function numericOption(value: unknown, name: string) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?[kKmMgG]?$/u.test(value)) throw new TypeError(`Invalid ${name}.`);
  return value;
}

const remoteProtocolWhitelist: Readonly<Record<string, string | undefined>> = {
  'http:': 'http,tcp',
  'https:': 'https,tls,tcp',
  'rtsp:': 'rtsp,rtp,udp,tcp,http,https,tls',
  'rtp:': 'rtp,udp',
  'udp:': 'udp',
};

function isLinkLocalOrMetadataHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  if (/^169\.254\.\d+\.\d+$/u.test(host) || host === '100.100.100.200') return true;
  if (/^fe[89ab][0-9a-f]:/iu.test(host) || host === 'fd00:ec2::254') return true;
  return false;
}

// A VFS lease is always HTTP input,
// so the native inputProtocol == File first-video-frame branch does not apply here.
export function buildHttpProbeArguments(url: string | URL, options: ProbeArgumentOptions = {}): string[] {
  const input = new URL(url);
  if (input.protocol !== 'http:' || input.hostname !== '127.0.0.1' || !/^\/[a-f0-9]{64}(?:\.[A-Za-z0-9]{1,16}|\/[^/]+)?$/u.test(input.pathname)
    || input.username || input.password || input.search || input.hash) throw new TypeError('ffprobe requires a private bridge lease.');
  return probeArguments(input.href, options, false, 'http,tcp');
}

export function buildRemoteProbeArguments(url: string, options: ProbeArgumentOptions = {}): string[] {
  if (typeof url !== 'string' || /[\0\r\n]/u.test(url)) throw new TypeError('Remote probing requires a shortcut URL.');
  const input = new URL(url);
  if (!['http:', 'https:', 'rtsp:', 'rtp:'].includes(input.protocol)) throw new TypeError('Unsupported shortcut probe protocol.');
  return probeArguments(url, options, input.protocol === 'rtsp:', remoteProtocolWhitelist[input.protocol]);
}

function probeArguments(input: string, {
  analyzeDurationMs = 0, configuredAnalyzeDuration, configuredProbeSize, userAgent,
  extractChapters = false, threads = 0, requiredHttpHeaders,
}: ProbeArgumentOptions = {}, rtsp = false, protocols?: string): string[] {
  const duration = unsignedInteger(analyzeDurationMs, 'analyze duration');
  const args = [];
  if (duration > 0n) args.push('-analyzeduration', String(duration * 1000n));
  else if (configuredAnalyzeDuration) args.push('-analyzeduration', numericOption(configuredAnalyzeDuration, 'analyze duration'));
  if (configuredProbeSize) args.push('-probesize', numericOption(configuredProbeSize, 'probe size'));
  if (userAgent !== undefined) {
    if (typeof userAgent !== 'string' || /[\r\n\0]/u.test(userAgent)) throw new TypeError('Invalid probe user agent.');
    args.push('-user_agent', userAgent);
  }
  args.push(...mediaHttpHeaderArguments(requiredHttpHeaders ?? undefined));
  if (rtsp) args.push('-rtsp_transport', 'tcp+udp', '-rtsp_flags', 'prefer_tcp');
  if (protocols) args.push('-protocol_whitelist', protocols);
  args.push('-i', input, '-threads', String(unsignedInteger(threads, 'thread count')), '-v', 'warning', '-print_format', 'json', '-show_streams');
  if (extractChapters) args.push('-show_chapters');
  args.push('-show_format');
  return args;
}

// Returns raw probe data explicitly. Native normalization and persistence are separate required stages.
export async function probeRaw(bridge: ProbeBridgeReader, virtualPath: string, {
  executable, environment, signal, timeoutMs = 60000, maxOutputBytes = 32 * 1024 * 1024, relatedPaths = [], version, ...probeOptions
}: ProbeReadOptions = {}): Promise<ProbeResult | undefined> {
  requireExecutable(executable);
  checkAbort(signal);
  for (const limit of [timeoutMs, maxOutputBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Probe limits must be positive safe integers.');
  }
  const lease = await bridge.lease(virtualPath, { signal, expiresInMs: timeoutMs + 1000, relatedPaths, version });
  let result: ProbeResult | undefined;
  let primary: unknown;
  try {
    result = await runProbe(buildHttpProbeArguments(lease.url, probeOptions), lease.url,
      { executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency: lease.consistency });
  } catch (error) { primary = error; }
  const errors: unknown[] = primary === undefined ? [] : [primary];
  try { await lease.release(); } catch (error) { errors.push(error); }
  if (errors.length) throw operationFailure(errors);
  return result;
}

/** Explicit native shortcut targets are remote media, never filesystem identities. */
export async function probeRemoteRaw(url: string, {
  executable, environment, signal, timeoutMs = 60000, maxOutputBytes = 32 * 1024 * 1024, allowedPrivateOrigins = [], lookup, fetch, ...probeOptions
}: ProbeExecutionOptions = {}): Promise<ProbeResult> {
  requireExecutable(executable);
  checkAbort(signal);
  const directArgs = buildRemoteProbeArguments(url, probeOptions);
  const parsed = new URL(url);
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    // Untrusted shortcut/remote URLs never auto-exempt private or loopback origins;
    // only explicitly caller-authorized private origins (excluding link-local/metadata) are allowed.
    const bridge = new LiveStreamReadBridge();
    let lease: Awaited<ReturnType<LiveStreamReadBridge['leaseRemoteHttp']>> | undefined;
    let result: ProbeResult | undefined;
    let primary: unknown;
    try {
      const headers = new Headers(probeOptions.requiredHttpHeaders ?? undefined);
      if (probeOptions.userAgent) headers.set('User-Agent', probeOptions.userAgent);
      const origins = allowedPrivateOrigins.filter(origin => {
        try { return !isLinkLocalOrMetadataHost(new URL(origin).hostname); } catch { return false; }
      });
      lease = await bridge.leaseRemoteHttp(url, { signal, allowedPrivateOrigins: origins, headers, lookup, fetch });
      result = await runProbe(
        buildHttpProbeArguments(lease.url, { ...probeOptions, userAgent: undefined, requiredHttpHeaders: undefined }),
        lease.url,
        { executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency: 'unversioned' },
      );
    } catch (error) { primary = error; }
    const errors: unknown[] = primary === undefined ? [] : [primary];
    try { await lease?.release(); } catch (error) { errors.push(error); }
    try { await bridge.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw operationFailure(errors);
    return result!;
  }
  return runProbe(directArgs, url,
    { executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency: 'unversioned' });
}

/** An explicitly selected original tuner URL. UDP remains unavailable to the
 * generic shortcut entry point; no encoder, demux copy or recording is run. */
export async function probeLiveRaw(url: string | null | undefined, {
  executable, environment, signal, timeoutMs = 60000, maxOutputBytes = 32 * 1024 * 1024, allowedPrivateOrigins = [], lookup, fetch, ...options
}: ProbeExecutionOptions = {}): Promise<ProbeResult> {
  requireExecutable(executable);
  checkAbort(signal);
  if (typeof url !== 'string' || /[\0\r\n]/u.test(url)) throw new TypeError('A live probe requires an original tuner URL.');
  const input = new URL(url);
  if (!['http:', 'https:', 'rtsp:', 'rtp:', 'udp:'].includes(input.protocol)) throw new TypeError('Unsupported live probe protocol.');
  if ((input.protocol === 'http:' || input.protocol === 'https:') && !(input.hostname === '127.0.0.1' && /^\/[a-f0-9]{64}/u.test(input.pathname))) {
    const bridge = new LiveStreamReadBridge();
    let lease: Awaited<ReturnType<LiveStreamReadBridge['leaseRemoteHttp']>> | undefined;
    let result: ProbeResult | undefined;
    let primary: unknown;
    try {
      const headers = new Headers(options.requiredHttpHeaders ?? undefined);
      if (options.userAgent) headers.set('User-Agent', options.userAgent);
      const origins = allowedPrivateOrigins.filter(origin => {
        try { return !isLinkLocalOrMetadataHost(new URL(origin).hostname); } catch { return false; }
      });
      lease = await bridge.leaseRemoteHttp(url, { signal, allowedPrivateOrigins: origins, headers, lookup, fetch });
      result = await runProbe(
        buildHttpProbeArguments(lease.url, { ...options, userAgent: undefined, requiredHttpHeaders: undefined }),
        lease.url,
        { executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency: 'unversioned' },
      );
    } catch (error) { primary = error; }
    const errors: unknown[] = primary === undefined ? [] : [primary];
    try { await lease?.release(); } catch (error) { errors.push(error); }
    try { await bridge.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw operationFailure(errors);
    return result!;
  }
  return runProbe(probeArguments(url, options, input.protocol === 'rtsp:', remoteProtocolWhitelist[input.protocol]), url,
    { executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency: 'unversioned' });
}

function probeObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function runProbe(args: string[], source: string, {
  executable, environment, signal, timeoutMs, maxOutputBytes, sourceConsistency
}: ProbeRunOptions): Promise<ProbeResult> {
  for (const limit of [timeoutMs, maxOutputBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Probe limits must be positive safe integers.');
  }
  const result = await captureMediaProcess(executable, args, { signal, environment, timeoutMs, maxOutputBytes, onCleanupError: undefined });
  let raw: unknown;
  try { raw = JSON.parse(result.stdout.toString('utf8')); }
  catch (error) { throw failure('invalid-response', 'ffprobe did not return valid JSON.', error); }
  if (!probeObject(raw) || (raw.streams == null && raw.format == null)) throw failure('invalid-response', 'ffprobe returned neither streams nor format information.');
  // The baseline consumes valid output without requiring a zero exit code.
  if (Array.isArray(raw.streams)) {
    const streams: readonly unknown[] = raw.streams;
    for (const stream of streams) {
      if (stream == null) throw new TypeError(`Cannot read properties of ${stream} (reading 'display_aspect_ratio')`);
      if (!probeObject(stream)) continue;
      if (stream.display_aspect_ratio === '0:1') stream.display_aspect_ratio = '';
      if (stream.sample_aspect_ratio === '0:1') stream.sample_aspect_ratio = '';
    }
  }
  return { raw, diagnostics: result.stderr.toString('utf8').replaceAll(source, '[probe source]'), exitCode: result.exitCode, sourceConsistency };
}
