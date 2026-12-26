import { AsyncResource } from 'node:async_hooks';
import type { EventEmitter } from 'node:events';
import type { SessionEvents, SessionPlaybackEvent, PlaybackPhase } from '../sessions/session-contracts.js';
import { wireGuid } from '../users/native.js';

export interface PluginPlaybackEvent {
  readonly phase: PlaybackPhase;
  readonly timestamp: string;
  readonly sessionId: string;
  /** User and library item IDs have the same compact spelling as in the HTTP API. */
  readonly userIds: readonly string[];
  readonly itemId: string | null;
  readonly itemType: string | null;
  readonly positionTicks: bigint | null;
  readonly runTimeTicks: bigint | null;
  readonly paused: boolean;
  readonly automated: boolean;
  readonly completed: boolean | null;
}

export interface PluginPlaybackObserver {
  onPlayback(event: PluginPlaybackEvent, options: { readonly signal: AbortSignal }): void | PromiseLike<void>;
}

export interface HostedPlaybackObserver {
  publish(event: PluginPlaybackEvent): void;
}

type Report = (error: unknown, detail?: unknown) => unknown;
const maxPending = 256;

function diagnostic(report: Report, error: unknown, plugin?: string) {
  try { void Promise.resolve(report(error, { plugin, extension: 'playbackObserver' })).catch(() => {}); }
  catch { /* Playback reports must also survive diagnostic failures. */ }
}

/** Each registration owns an ordered, bounded queue. No plugin work is
 * awaited on the session's playback, activity or user data write path. */
export function hostedPlaybackObserver(plugin: string, value: object, signal: AbortSignal, admitted: () => boolean,
  track: (operation: Promise<void>) => Promise<void>, report: Report): HostedPlaybackObserver {
  const { onPlayback } = value as PluginPlaybackObserver;
  if (typeof onPlayback !== 'function') throw new TypeError('A playback observer requires onPlayback.');
  const options = Object.freeze({ signal });
  const pending: PluginPlaybackEvent[] = [];
  let running = false, overloaded = false;
  async function drain() {
    try {
      while (pending.length && !signal.aborted && admitted()) {
        const event = pending.shift()!;
        try { await onPlayback.call(value, event, options); }
        catch (error) { if (!signal.aborted) diagnostic(report, error, plugin); }
      }
    } finally {
      running = overloaded = false;
      pending.length = 0;
    }
  }
  return Object.freeze({
    publish(event: PluginPlaybackEvent) {
      if (signal.aborted || !admitted()) return;
      if (pending.length >= maxPending) {
        // Prefer the newest position for this session. Preserve start and
        // stop boundaries before retaining an older progress notification.
        if (!overloaded) {
          overloaded = true;
          diagnostic(report, new Error('Playback observer queue exhausted; notifications were dropped.'), plugin);
        }
        let replace = pending.findIndex(item => item.phase === 'progress' && item.sessionId === event.sessionId);
        if (replace < 0 && event.phase !== 'progress') replace = pending.findIndex(item => item.phase === 'progress');
        if (replace < 0) return;
        pending.splice(replace, 1);
      }
      pending.push(event);
      if (!running) {
        running = true;
        void track(Promise.resolve().then(drain));
      }
    },
  });
}

function snapshot(phase: PlaybackPhase, event: SessionPlaybackEvent): PluginPlaybackEvent {
  const runtime = event.Item?.RunTimeTicks;
  return Object.freeze({
    phase, timestamp: new Date().toISOString(), sessionId: event.Session.Id,
    userIds: Object.freeze(event.Users.map(user => wireGuid(user.Id))),
    itemId: event.Item?.Id == null ? null : wireGuid(event.Item.Id), itemType: event.Item?.Type ?? null,
    positionTicks: event.PlaybackPositionTicks ?? null,
    runTimeTicks: typeof runtime === 'bigint' ? runtime :
      typeof runtime === 'number' && Number.isSafeInteger(runtime) ? BigInt(runtime) : null,
    paused: event.IsPaused ?? event.Session.PlayState.IsPaused === true,
    automated: event.IsAutomated === true,
    completed: phase === 'stop' ? event.PlayedToCompletion === true : null,
  });
}

/** Detach callbacks from the emitting request's transaction and async context.
 * Never pass a session object, user profile or client-supplied media DTO. */
export function observePlayback(sessions: Pick<EventEmitter<SessionEvents>, 'on' | 'off'>,
  extensions: () => readonly HostedPlaybackObserver[], report: Report) {
  const scope = new AsyncResource('MediaManagerPlaybackObservers');
  let closed = false;
  function observe(phase: PlaybackPhase) {
    return (event: SessionPlaybackEvent) => {
      if (closed) return;
      try {
        const observers = extensions();
        if (!observers.length) return;
        const message = snapshot(phase, event);
        scope.runInAsyncScope(() => {
          for (const observer of observers) {
            try { observer.publish(message); }
            catch (error) { diagnostic(report, error); }
          }
        });
      } catch (error) { diagnostic(report, error); }
    };
  }
  const start = observe('start'), progress = observe('progress'), stop = observe('stop');
  sessions.on('PlaybackStart', start);
  sessions.on('PlaybackProgress', progress);
  sessions.on('PlaybackStopped', stop);
  return () => {
    if (closed) return;
    closed = true;
    sessions.off('PlaybackStart', start);
    sessions.off('PlaybackProgress', progress);
    sessions.off('PlaybackStopped', stop);
    scope.emitDestroy();
  };
}
