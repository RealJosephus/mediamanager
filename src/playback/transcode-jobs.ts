import { withNativeFloats } from '../core/json.js';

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

export function matchesTranscodeJob(job: Pick<TranscodeJob, 'options'>, deviceId?: string | null, playSessionId?: string | null) {
  return playSessionId?.trim() ? lower(job.options.PlaySessionId) === lower(playSessionId)
    : Boolean(deviceId?.trim()) && lower(job.options.DeviceId) === lower(deviceId);
}

export function transcodingInfo(plan: TranscodeOutput, options: { TranscodeReasons?: string | null }, progress?: TranscodeProgress | null,
  hardwareAccelerationType?: string | null, fallbackBitrate?: number | null) {
  const video = plan.videoOutput;
  const audio = plan.audioOutput;
  const reasons = new Set(options.TranscodeReasons?.split(',').filter(Boolean) ?? []);
  if (audio?.copyRefusedByCodec && video) reasons.add('AudioCodecNotSupported');
  return withNativeFloats({
    AudioCodec: audio?.codec, VideoCodec: video?.codec, Container: plan.container,
    IsVideoDirect: video?.encoder === 'copy', IsAudioDirect: audio?.encoder === 'copy',
    Bitrate: progress?.Bitrate ?? fallbackBitrate ?? audio?.bitrate ?? 0,
    ...(progress?.Framerate != null ? { Framerate: progress.Framerate } : {}),
    ...(progress?.CompletionPercentage != null ? { CompletionPercentage: progress.CompletionPercentage } : {}),
    Width: video?.width, Height: video?.height, AudioChannels: audio?.channels,
    HardwareAccelerationType: hardwareAccelerationType ?? 'none', TranscodeReasons: [...reasons],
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

  hasJob(playSessionId?: string | null) {
    if (!playSessionId?.trim()) return false;
    return [...this.#entries.keys()].some(job => this.#active(job) && matchesTranscodeJob(job, undefined, playSessionId));
  }

  getTranscodingInfo(deviceId?: string | null) {
    if (!deviceId?.trim()) return;
    let newest: TranscodeJob | undefined;
    for (const job of this.#entries.keys()) {
      if (this.#active(job) && matchesTranscodeJob(job, deviceId) && (!newest || Number(job.sequence) > Number(newest.sequence))) newest = job;
    }
    if (newest) return this.#entries.get(newest)?.describe();
  }

  #active(job: TranscodeJob) { return job.active && !job.controller?.signal.aborted; }

  ping(playSessionId?: string | null, isPaused?: boolean | null) {
    if (!playSessionId?.trim()) return;
    for (const [job, entry] of this.#entries) {
      if (matchesTranscodeJob(job, undefined, playSessionId)) entry.ping?.(isPaused);
    }
  }

  async stop(deviceId?: string | null, playSessionId?: string | null, ownership?: TranscodeStopOwnership) {
    const matched = [...this.#entries].filter(([job]) => matchesTranscodeJob(job, deviceId, playSessionId));
    const callerKey = ownership && !ownership.isAdmin && ownership.userId
      ? ownership.userId.replaceAll('-', '').toLowerCase() : null;
    const entries = callerKey
      ? matched.filter(([job]) => !job.options.PlaybackUserId
        || job.options.PlaybackUserId.replaceAll('-', '').toLowerCase() === callerKey)
      : matched;
    if (callerKey && matched.length > 0 && entries.length === 0) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const results = await Promise.allSettled(entries.map(async ([, entry]) => entry.stop()));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Transcoding jobs could not be stopped.');
  }
}
