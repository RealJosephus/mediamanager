import { withNativeFloats } from '../core/json.js';
import { reasons, transcodeReasonMask, transcodeReasonNames } from './transcode-reasons.js';

export interface TranscodeSession {
  DeviceId?: string | null;
  PlaySessionId?: string | null;
  PlaybackUserId?: string | null;
}

export interface TranscodeStopOwnership {
  userId?: string | null;
  isAdmin?: boolean;
}

export interface TranscodeJob {
  options: TranscodeSession;
  controller?: AbortController;
  active?: boolean;
  sequence?: number;
}

export interface TranscodeProgress {
  Bitrate?: number | null;
  Framerate?: number | null;
  CompletionPercentage?: number | null;
}

interface TranscodeOutput {
  container?: string;
  videoOutput?: { codec?: string; encoder?: string; width?: number | null; height?: number | null } | null;
  audioOutput?: { codec?: string; encoder?: string; bitrate?: number | null; channels?: number | null; copyRefusedByCodec?: boolean } | null;
}

interface TranscodeJobActions {
  describe(): ReturnType<typeof transcodingInfo>;
  stop(): unknown;
  ping?(isPaused?: boolean | null): unknown;
}

const lower = (value?: string | null) => value?.toLowerCase();
const ownerKey = (id?: string | null) => id?.replaceAll('-', '').toLowerCase() ?? '';

function canControl(job: Pick<TranscodeJob, 'options'>, ownership?: TranscodeStopOwnership) {
  return !ownership || ownership.isAdmin || ownerKey(job.options.PlaybackUserId) === ownerKey(ownership.userId);
}

export function matchesTranscodeJob(job: Pick<TranscodeJob, 'options'>, deviceId?: string | null, playSessionId?: string | null,
  ownership?: TranscodeStopOwnership) {
  if (!canControl(job, ownership)) return false;
  return playSessionId?.trim() ? lower(job.options.PlaySessionId) === lower(playSessionId)
    : Boolean(deviceId?.trim()) && lower(job.options.DeviceId) === lower(deviceId);
}

export function transcodingInfo(plan: TranscodeOutput, options: { TranscodeReasons?: string | null }, progress?: TranscodeProgress | null,
  hardwareAccelerationType?: string | null, fallbackBitrate?: number | null) {
  const video = plan.videoOutput;
  const audio = plan.audioOutput;
  let mask = transcodeReasonMask(options.TranscodeReasons);
  if (audio?.copyRefusedByCodec && video) mask |= reasons.AudioCodecNotSupported;
  return withNativeFloats({
    AudioCodec: audio?.codec, VideoCodec: video?.codec, Container: plan.container,
    IsVideoDirect: video?.encoder === 'copy', IsAudioDirect: audio?.encoder === 'copy',
    Bitrate: progress?.Bitrate ?? fallbackBitrate ?? audio?.bitrate ?? 0,
    ...(progress?.Framerate != null ? { Framerate: progress.Framerate } : {}),
    ...(progress?.CompletionPercentage != null ? { CompletionPercentage: progress.CompletionPercentage } : {}),
    Width: video?.width, Height: video?.height, AudioChannels: audio?.channels,
    HardwareAccelerationType: hardwareAccelerationType ?? 'none', TranscodeReasons: transcodeReasonNames(mask),
  }, ['Framerate']);
}

export class TranscodeJobs {
  #sequence = 0;
  #entries = new Map<TranscodeJob, TranscodeJobActions>();

  register(job: TranscodeJob, { describe, stop, ping }: TranscodeJobActions) {
    this.#entries.set(job, { describe, stop, ping });
  }

  activate(job: TranscodeJob) { job.sequence = ++this.#sequence; }

  unregister(job: TranscodeJob) { this.#entries.delete(job); }

  hasJob(playSessionId?: string | null, ownership?: TranscodeStopOwnership) {
    if (!playSessionId?.trim()) return false;
    return [...this.#entries.keys()].some(job => this.#active(job) && matchesTranscodeJob(job, undefined, playSessionId, ownership));
  }

  getTranscodingInfo(deviceId?: string | null, ownership?: TranscodeStopOwnership, playSessionId?: string | null) {
    if (!deviceId?.trim()) return;
    let newest: TranscodeJob | undefined;
    for (const job of this.#entries.keys()) {
      // Unlike an explicit stop, diagnostics always belong to this device.
      // A newer job may be preloading the next item on the same screen.
      if (!this.#active(job) || !matchesTranscodeJob(job, deviceId, undefined, ownership)) continue;
      if (playSessionId?.trim() && lower(job.options.PlaySessionId) !== lower(playSessionId)) continue;
      if (!newest || Number(job.sequence) > Number(newest.sequence)) newest = job;
    }
    if (newest) return this.#entries.get(newest)?.describe();
  }

  #active(job: TranscodeJob) { return job.active && !job.controller?.signal.aborted; }

  ping(playSessionId?: string | null, isPaused?: boolean | null, ownership?: TranscodeStopOwnership) {
    if (!playSessionId?.trim()) return;
    for (const [job, entry] of this.#entries) {
      if (matchesTranscodeJob(job, undefined, playSessionId, ownership)) entry.ping?.(isPaused);
    }
  }

  async stop(deviceId?: string | null, playSessionId?: string | null, ownership?: TranscodeStopOwnership) {
    const matched = [...this.#entries].filter(([job]) => matchesTranscodeJob(job, deviceId, playSessionId));
    const entries = matched.filter(([job]) => canControl(job, ownership));
    if (matched.length > 0 && entries.length === 0) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const results = await Promise.allSettled(entries.map(async ([, entry]) => entry.stop()));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Transcoding jobs could not be stopped.');
  }
}
