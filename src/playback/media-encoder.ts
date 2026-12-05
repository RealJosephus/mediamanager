import { availableParallelism } from 'node:os';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { decodeNativeText } from '../core/native-text.js';
import { operationFailure } from '../core/operation-failure.js';
import { readEncoderVersionOutput } from '../storage/ffprobe.js';
import { discoverDeviceCapabilities, discoverMediaCapabilities } from '../media-execution/capabilities.js';
import type { DeviceEncodingOptions } from '../media-execution/capabilities.js';

const minimumLibraries = new Map<string, readonly [major: number, minor: number]>([
  ['libavutil', [56, 70]], ['libavcodec', [58, 134]], ['libavformat', [58, 76]],
  ['libavdevice', [58, 13]], ['libavfilter', [7, 110]], ['libswscale', [5, 9]], ['libswresample', [3, 9]],
]);
const closed = () => Object.assign(new Error('The media encoder is closed.'), { code: 'closed' });
const audioEncoders: Readonly<Record<string, string | undefined>> = {
  mp3: 'libmp3lame', vorbis: 'libvorbis', opus: 'libopus', dts: 'dca',
};

export interface MediaEncodingOptions extends DeviceEncodingOptions {
  EncoderAppPath?: string | null;
  EncoderAppPathDisplay?: string | null;
  EncodingThreadCount: number;
}

interface MediaEncoderOptions<Encoding extends MediaEncodingOptions> {
  startupFFmpegPath?: string;
  skipValidation?: boolean;
  getEncodingOptions(): Encoding;
  saveEncodingOptions(options: Encoding): unknown;
  environment?: NodeJS.ProcessEnv;
  onError?(error: unknown): unknown;
}

export function deriveProbePath(value: string) {
  return value.replace(/[^/\\]+?(\.[^/\\\n.]+)?$/u, 'ffprobe$1');
}

export function getEncodingThreadCount(options: Pick<MediaEncodingOptions, 'EncodingThreadCount'>, cpuCoreLimit?: number | null) {
  const threads = cpuCoreLimit ?? options.EncodingThreadCount;
  return threads <= 0 ? 0 : Math.min(threads, availableParallelism());
}

export function mediaEncoderVersion(output: string) {
  const match = /^ffmpeg version n?((?:[0-9]+\.?)+)/u.exec(output);
  const version = match && parseConfigurationVersion(match[1]);
  if (version) return version;
  const libraries = new Map<string, readonly [major: number, minor: number]>();
  for (const match of output.matchAll(/((lib\w+)\s+([0-9]+)\.\s*([0-9]+))/gu)) {
    if (libraries.has(match[2])) throw new Error('The encoder returned duplicate library versions.');
    if (BigInt(match[3]) > 2147483647n || BigInt(match[4]) > 2147483647n) throw new RangeError('The encoder returned an invalid library version.');
    libraries.set(match[2], [Number(match[3]), Number(match[4])]);
  }
  return [...minimumLibraries].every(([name, minimum]) => {
    const found = libraries.get(name);
    return found && (found[0] > minimum[0] || found[0] === minimum[0] && found[1] >= minimum[1]);
  }) ? '4.4' : null;
}

export function encoderVersionAtLeast(version: string | null | undefined, major: number, minor = 0, patch = 0) {
  if (version == null) return false;
  const [actualMajor, actualMinor = 0, actualPatch = 0] = version.split(/[.-]/u).map(Number);
  return actualMajor > major || actualMajor === major
    && (actualMinor > minor || actualMinor === minor && actualPatch >= patch);
}

export { readMediaEncoderStartupOptions } from './encoder-startup.js';

/** Startup tool selection and capabilities shared by all media consumers. */
export class MediaEncoder<Encoding extends MediaEncodingOptions = MediaEncodingOptions> {
  #initialization: Promise<boolean> | undefined;
  #lifetime = new AbortController();
  #closing: Promise<void> | undefined;
  #closed = false;
  #encoderPath: string | null = '';
  #probePath: string | null = null;
  #probeThreads = 0;
  #version: string | null = null;
  #capabilities: Partial<Awaited<ReturnType<typeof discoverDeviceCapabilities>>> = Object.freeze({});
  #ready = false;
  #cleanupErrors: unknown[] = [];

  declare startupFFmpegPath: string;
  declare skipValidation: boolean;
  declare getEncodingOptions: MediaEncoderOptions<Encoding>['getEncodingOptions'];
  declare saveEncodingOptions: MediaEncoderOptions<Encoding>['saveEncodingOptions'];
  declare environment: NodeJS.ProcessEnv | undefined;
  declare onError: NonNullable<MediaEncoderOptions<Encoding>['onError']>;

  constructor({ startupFFmpegPath = '', skipValidation = false, getEncodingOptions, saveEncodingOptions, environment, onError = () => {} }:
    MediaEncoderOptions<Encoding>) {
    if (typeof startupFFmpegPath !== 'string' || typeof skipValidation !== 'boolean') throw new TypeError('Media encoder startup options are required.');
    if (typeof getEncodingOptions !== 'function' || typeof saveEncodingOptions !== 'function') throw new TypeError('The media encoder requires current encoding configuration and its save operation.');
    Object.assign(this, { startupFFmpegPath, skipValidation, getEncodingOptions, saveEncodingOptions, environment, onError });
  }
  get encoderPath() { return this.#encoderPath; }
  get probePath() { return this.#probePath; }
  get probeThreads() { return this.#probeThreads; }
  get version() { return this.#version; }
  get capabilities() { return this.#capabilities; }
  get ready() { return this.#ready; }
  supportsEncoder(name?: string | null) {
    return name != null && (this.#capabilities.encoders?.includes(name.toLowerCase()) ?? false);
  }
  canEncodeAudio(codec?: string | null) {
    const name = codec?.toLowerCase();
    if (!name) return false;
    if (name === 'aac') return ['aac_at', 'libfdk_aac', 'aac'].some(candidate => this.supportsEncoder(candidate));
    return this.supportsEncoder(audioEncoders[name] ?? name);
  }

  initialize() {
    if (this.#closed) return Promise.reject(closed());
    if (!this.#initialization) {
      const pending = this.#initialize();
      this.#initialization = pending;
      void pending.catch(() => { if (this.#initialization === pending) this.#initialization = undefined; });
    }
    return this.#initialization;
  }
  async #initialize() {
    if (this.skipValidation) { this.#ready = true; return true; }
    const selected = this.startupFFmpegPath || this.getEncodingOptions().EncoderAppPath || 'ffmpeg';
    let result;
    try { result = await this.#readVersion(selected); }
    catch (error) {
      if (this.#lifetime.signal.aborted) throw error;
      this.#encoderPath = null;
      try { await this.onError(error); }
      catch (reportError) { throw operationFailure([error, reportError], 'Media encoder initialization failed.'); }
      return false;
    }
    const output = decodeNativeText(result.stdout);
    const version = /Libav developers/iu.test(output) ? null : mediaEncoderVersion(output);
    if (!encoderVersionAtLeast(version, 4, 4)) { this.#encoderPath = null; return false; }
    this.#encoderPath = selected;
    const options = this.getEncodingOptions();
    options.EncoderAppPathDisplay = selected;
    // The actual value supplied to SaveConfiguration also supplies the startup
    // threads after its synchronous observers, even if an observer saves another value.
    await this.saveEncodingOptions(options);
    this.#probePath = deriveProbePath(selected);
    const discovery = {
      signal: this.#lifetime.signal, environment: this.environment, onError: this.onError,
      onCleanupError: (error: unknown) => this.#cleanupErrors.push(error),
    };
    const listings = await discoverMediaCapabilities(selected, discovery);
    let discovered;
    try { discovered = await this.#readVersion(selected); }
    catch (error) {
      if (this.#lifetime.signal.aborted) throw error;
      try { await this.onError(error); }
      catch (reportError) { throw operationFailure([error, reportError], 'Media encoder initialization failed.'); }
    }
    this.#version = discovered ? mediaEncoderVersion(decodeNativeText(discovered.stdout)) : null;
    this.#capabilities = await discoverDeviceCapabilities(selected, listings, options, discovery);
    this.#probeThreads = getEncodingThreadCount(options);
    this.#ready = true;
    return true;
  }
  #readVersion(selected: string) {
    return readEncoderVersionOutput(selected, { signal: this.#lifetime.signal, environment: this.environment,
      onCleanupError: error => this.#cleanupErrors.push(error) });
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const completion = Promise.withResolvers<void>(); this.#closing = completion.promise;
    this.#lifetime.abort(closed());
    // Cancelling version discovery must drain its process. A configuration save
    // already handed to the manager finishes before its owner can close.
    (async () => {
      await Promise.allSettled([this.#initialization]);
      if (this.#cleanupErrors.length) completion.reject(operationFailure(this.#cleanupErrors, 'Media encoder initialization failed.'));
      else completion.resolve();
    })();
    return this.#closing;
  }
}
