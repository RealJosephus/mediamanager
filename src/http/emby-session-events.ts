import type { SessionAuthentication, SessionInfo } from '../sessions/session-contracts.js';
import type { SessionService } from '../sessions/service.js';
import { playerSession } from './session-queue-protocol.js';

type PlayerEvent = { EventName: string; SessionInfo?: SessionInfo; PositionTicks?: bigint | null };
type Subscription = {
  id: string;
  interval: number;
  initial?: NodeJS.Timeout;
  lastSent?: number;
  previous?: SessionInfo;
  ended?: boolean;
};

function itemId(item: unknown) {
  return item && typeof item === 'object' && 'Id' in item ? item.Id : undefined;
}

function itemDuration(item: unknown) {
  return item && typeof item === 'object' && 'RunTimeTicks' in item ? item.RunTimeTicks : undefined;
}

// Both player protocols can report a replacement queue without naming the
// edit. A move keeps the occurrence set, an add or removal keeps the relative
// order of every survivor. Ambiguous changes require a full refresh.
function queueEvent(before: SessionInfo['NowPlayingQueue'], after: SessionInfo['NowPlayingQueue']) {
  if (before.length === after.length && after.every((entry, index) => entry?.Id === before[index]?.Id &&
      entry?.PlaylistItemId === before[index]?.PlaylistItemId)) return;
  const [long, short] = before.length > after.length ? [before, after] : [after, before];
  const positions = new Map<string, number>();
  for (const [index, entry] of long.entries()) {
    const id = entry?.PlaylistItemId;
    if (typeof id !== 'string' || !id || positions.has(id)) return 'StateChange';
    positions.set(id, index);
  }
  let last = -1;
  for (const entry of short) {
    const id = entry?.PlaylistItemId;
    if (typeof id !== 'string') return 'StateChange';
    const index = positions.get(id);
    if (index == null || long[index]?.Id !== entry?.Id || (long.length !== short.length && index <= last)) return 'StateChange';
    positions.delete(id);
    last = index;
  }
  if (before.length === after.length) return 'PlaylistItemMove';
  return before.length > after.length ? 'PlaylistItemRemove' : 'PlaylistItemAdd';
}

// Emby Web's session player consumes a single selected target. A full
// SessionInfo replaces its player state, while TimeUpdate advances its clock.
function playerEvent(previous: SessionInfo | undefined, current: SessionInfo, progress: boolean): PlayerEvent {
  const full = (EventName: string) => ({ EventName, SessionInfo: playerSession(current, true) });
  if (!previous) return full('SessionStarted');
  if (!current.NowPlayingItem && previous.NowPlayingItem) return full('PlaybackStop');
  if (current.NowPlayingItem && (!previous.NowPlayingItem || itemId(previous.NowPlayingItem) !== itemId(current.NowPlayingItem)
      || previous.PlaylistItemId !== current.PlaylistItemId
      || previous.PlayState.MediaSourceId !== current.PlayState.MediaSourceId)) return full('PlaybackStart');
  if (!progress || itemDuration(previous.NowPlayingItem) !== itemDuration(current.NowPlayingItem)) return full('StateChange');
  const before = previous.PlayState, after = current.PlayState;
  const changed: string[] = [];
  if (before.IsPaused !== after.IsPaused) changed.push(after.IsPaused ? 'Pause' : 'Unpause');
  if (before.VolumeLevel !== after.VolumeLevel || before.IsMuted !== after.IsMuted) changed.push('VolumeChange');
  if (before.RepeatMode !== after.RepeatMode) changed.push('RepeatModeChange');
  if (before.PlaybackOrder !== after.PlaybackOrder) changed.push('ShuffleChange');
  if (before.AudioStreamIndex !== after.AudioStreamIndex) changed.push('AudioTrackChange');
  if (before.SubtitleStreamIndex !== after.SubtitleStreamIndex) changed.push('SubtitleTrackChange');
  if (before.CanSeek !== after.CanSeek || before.PlayMethod !== after.PlayMethod
      || before.LiveStreamId !== after.LiveStreamId) changed.push('StateChange');
  const edit = queueEvent(previous.NowPlayingQueue, current.NowPlayingQueue);
  if (edit && (edit !== 'PlaylistItemMove' || !changed.includes('ShuffleChange'))) changed.push(edit);
  if (changed.length) return full(changed.length === 1 ? changed[0] : 'StateChange');
  return { EventName: 'TimeUpdate', PositionTicks: after.PositionTicks };
}

interface PlayerConnection {
  auth(): SessionAuthentication;
  send(event: PlayerEvent): Promise<void>;
  report(error: unknown): void;
  clock(): number;
  pending: Set<Promise<void>>;
}

export function embySessionEvents(sessions: Pick<SessionService, 'getSessions'>, connection: PlayerConnection) {
  let selected: Subscription | undefined;
  let reading = false, requested: 'state' | 'progress' | undefined;

  function stop() {
    clearTimeout(selected?.initial);
    selected = undefined;
    requested = undefined;
  }

  async function publish() {
    while (selected && requested) {
      const target: Subscription = selected;
      const auth = connection.auth(), progress: boolean = requested === 'progress';
      requested = undefined;
      // Session events are raised with the administrative DTO. Always
      // re-read the authorized projection, including on changed permissions.
      const rows = !target.ended && auth.User?.Id ? await sessions.getSessions(auth, {
        sessionId: target.id, includeAllSessionsIfAdmin: false, controllableByUserId: auth.User.Id,
      }) : [];
      if (target !== selected) continue;
      if (connection.auth() !== auth) { requested = 'state'; continue; }
      const next = rows.length === 1 && rows[0].Id === target.id ? rows[0] : undefined;
      if (target.ended || !next?.SupportsRemoteControl) {
        stop();
        await connection.send({ EventName: target.ended && target.previous ? 'SessionEnded' : 'RemoteControlDisconnected' });
        continue;
      }
      const event = playerEvent(target.previous, next, progress);
      target.previous = next;
      target.lastSent = connection.clock();
      await connection.send(event);
    }
  }
  function refresh(id?: string, kind: 'state' | 'progress' | 'automatic' | 'ended' = 'state') {
    if (!selected || (id && selected.id !== id)) return;
    if (kind === 'ended') selected.ended = true;
    if (selected.initial) return;
    if (kind === 'automatic' && selected.lastSent !== undefined && connection.clock() - selected.lastSent < selected.interval) return;
    requested = requested === 'state' || kind === 'state' || kind === 'ended' ? 'state' : 'progress';
    if (reading) return;
    reading = true;
    const pending = publish().catch(connection.report).finally(() => {
      reading = false;
      connection.pending.delete(pending);
      if (requested) refresh();
    });
    connection.pending.add(pending);
  }
  function start(data: unknown) {
    stop();
    if (typeof data !== 'string') return;
    const parts = /^(\d{1,10}),(\d{1,10}),([0-9a-f]{32})$/iu.exec(data);
    if (!parts || Number(parts[1]) > 2147483647 || Number(parts[2]) > 2147483647) return;
    const target: Subscription = { id: parts[3].toLowerCase(), interval: Number(parts[2]) };
    selected = target;
    if (!Number(parts[1])) { refresh(); return; }
    target.initial = setTimeout(() => {
      target.initial = undefined;
      if (selected === target) refresh();
    }, Number(parts[1]));
    target.initial.unref();
  }
  return { start, stop, refresh };
}
