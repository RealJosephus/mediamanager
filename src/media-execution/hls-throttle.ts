import { setTimeout as delay } from 'node:timers/promises';
import { encoderVersionAtLeast } from '../playback/media-encoder.js';
import type { ChildProcess } from 'node:child_process';
import type { ExactInteger } from '../storage/range.js';
import type { PlaybackStream, RemuxPlaybackSource } from './streaming.js';

const ticksPerSecond = 10000000n;

type HlsThrottleSource = Pick<RemuxPlaybackSource, 'Protocol' | 'VideoType'>;

interface HlsThrottlePlan {
  live?: boolean;
  video?: boolean | PlaybackStream | null;
  discInput?: unknown;
  runtime: bigint;
}

interface HlsThrottleOptions {
  EnableThrottling?: boolean;
  ThrottleDelaySeconds?: number | null;
}

type Transcoder = Pick<ChildProcess, 'stdin' | 'exitCode' | 'signalCode' | 'kill'>;

export function canThrottleHls(source: HlsThrottleSource, plan: HlsThrottlePlan) {
  return !plan.live && plan.video && !plan.discInput && source.Protocol === 'File'
    && (source.VideoType ?? 'VideoFile') === 'VideoFile' && plan.runtime >= 300n * ticksPerSecond;
}

export class HlsThrottle {
  #process: Transcoder | undefined;
  #paused = false;
  #mode: 'legacy' | 'input' | 'keys' | 'signal';
  #timer: NodeJS.Timeout | undefined;
  #encoded = 0n;
  #requested = 0n;
  #closed = false;
  #checkedKeys = false;

  declare readonly getOptions: () => HlsThrottleOptions;
  declare readonly interactive: boolean;

  constructor(getOptions: () => HlsThrottleOptions, version?: string | null, platform = process.platform) {
    this.getOptions = getOptions;
    this.interactive = platform === 'win32';
    const legacy = version && (!encoderVersionAtLeast(version, 6, 1) || /^6\.1(?:\.0)*$/u.test(version));
    this.#mode = this.interactive ? legacy ? 'legacy' : 'input' : 'signal';
  }

  attach(child: Transcoder) {
    this.#process = child;
    if (this.interactive) {
      if (!child.stdin) throw new TypeError('Interactive transcoding requires encoder stdin.');
      child.stdin.on('error', () => { this.#mode = 'input'; });
    }
    this.#update();
    this.#timer = setInterval(() => this.#update(), 1000).unref();
  }

  inspectKeys(text: string) {
    if (this.interactive && !this.#paused && text.includes('p      pause transcoding')) this.#mode = 'keys';
  }

  encoded(position?: ExactInteger | null) {
    if (position != null) this.#encoded = BigInt(position);
    this.#update();
  }

  requested(position: bigint) {
    if (position > this.#requested) this.#requested = position;
    this.#update();
  }

  #update() {
    if (this.#closed || !this.#process || this.#process.exitCode !== null || this.#process.signalCode !== null) return;
    const options = this.getOptions();
    if (this.interactive && options.EnableThrottling && !this.#checkedKeys) {
      this.#checkedKeys = true;
      this.#process.stdin?.write('?');
    }
    const threshold = BigInt(Math.max(60, options.ThrottleDelaySeconds ?? 180)) * ticksPerSecond;
    this.#setPaused(Boolean(options.EnableThrottling && this.#requested > 0n && this.#encoded - this.#requested >= threshold));
  }

  #setPaused(paused: boolean) {
    const child = this.#process;
    if (!child || paused === this.#paused) return;
    this.#paused = paused;
    if (this.#mode === 'signal') {
      try { if (!child.kill(paused ? 'SIGSTOP' : 'SIGCONT')) this.#mode = 'input'; }
      catch { this.#mode = 'input'; }
    }
    else if (this.#mode === 'keys') child.stdin?.write(paused ? 'p' : 'u');
    else if (this.#mode === 'legacy') child.stdin?.write(paused ? 'c' : '\n');
  }

  // A Windows encoder without either pause key is paced by its private input.
  async beforeRead(signal?: AbortSignal) {
    while (this.#mode === 'input' && this.#paused) await delay(100, undefined, { signal });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    if (this.#process?.exitCode === null && this.#process.signalCode === null) this.#setPaused(false);
    this.#paused = false;
  }
}
