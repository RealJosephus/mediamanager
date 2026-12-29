import { BindingError, member } from './binding.js';
import type { SessionInfo } from '../sessions/session-contracts.js';
import type { SessionService } from '../sessions/service.js';
import type { RouteAuthentication } from './route-contracts.js';

// Keep one playback order in the session. Hosted Emby Web reports a boolean,
// while Jellyfin reports PlaybackOrder and uses ShuffleMode for commands.
export function embyPlaybackReport(body: object) {
  const shuffle = member(body, 'Shuffle');
  if (shuffle == null) return body;
  if (typeof shuffle !== 'boolean') throw new BindingError('Shuffle', 'The Shuffle field must be a boolean.');
  return { ...body, PlaybackOrder: shuffle ? 'Shuffle' : 'Default' };
}

export function embyPlaybackDuration(body: object): bigint | null {
  const raw = member(body, 'RunTimeTicks');
  if (typeof raw !== 'bigint' && !(typeof raw === 'number' && Number.isSafeInteger(raw))
      && !(typeof raw === 'string' && /^\d{1,19}$/.test(raw))) return null;
  const ticks = BigInt(raw);
  return ticks > 0n && ticks <= 9223372036854775807n ? ticks : null;
}

// Hosted Web sends the occurrence index on every progress report, but only
// transmits the list at start and when it changes. Resolve against the list
// inside the session write queue, never against an earlier HTTP snapshot.
export function embyQueuePosition(body: object) {
  const index = member(body, 'PlaylistIndex'), length = member(body, 'PlaylistLength');
  if (typeof index !== 'number' || typeof length !== 'number' || !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(length) || index < 0 || index >= length) return;
  return { index, length };
}

export async function readPlayerQueue(sessions: Pick<SessionService, 'getSessions'>, auth: RouteAuthentication,
  sessionId: string | undefined) {
  if (!sessionId?.trim() || !auth.User?.Id) return;
  const [target] = await sessions.getSessions(auth, {
    sessionId, controllableByUserId: auth.User.Id, includeAllSessionsIfAdmin: false,
  });
  if (!target?.SupportsRemoteControl || !target.IsActive || target.Id !== sessionId) return;
  const seen = new Set<string>();
  const entries = [];
  for (const entry of target.NowPlayingQueue) {
    if (!entry || typeof entry.PlaylistItemId !== 'string' || !entry.PlaylistItemId ||
        seen.has(entry.PlaylistItemId) || !/^[0-9a-f]{32}$/u.test(entry.Id)) return;
    seen.add(entry.PlaylistItemId);
    entries.push({ id: entry.Id, occurrence: entry.PlaylistItemId });
  }
  return { user: target.UserId, device: target.DeviceId, entries };
}

function supported(commands: SessionInfo['SupportedCommands'], emby: boolean) {
  const from = emby ? 'SetShuffleQueue' : 'SetShuffle';
  const to = emby ? 'SetShuffle' : 'SetShuffleQueue';
  if (!commands?.includes(from)) return commands;
  return commands.includes(to) ? commands.filter(name => name !== from) : commands.map(name => name === from ? to : name);
}

function playlistPosition(session: SessionInfo) {
  const { NowPlayingItem: item, PlaylistItemId: id, NowPlayingQueue: queue } = session;
  if (!item || typeof item !== 'object' || !('Id' in item) || id == null || !queue?.length) return;
  const index = queue.findIndex(entry => entry?.PlaylistItemId === id);
  if (index < 0 || queue[index]?.Id !== item.Id || queue.some((entry, i) => i !== index && entry?.PlaylistItemId === id)) return;
  return { PlaylistIndex: index, PlaylistLength: queue.length };
}

/** Project only already authorized, redacted session snapshots. */
export function playerSession(session: SessionInfo, emby: boolean): SessionInfo {
  const commands = supported(session.SupportedCommands, emby);
  if (!emby && commands === session.SupportedCommands) return session;
  const capabilities = { ...session.Capabilities, SupportedCommands: commands };
  const projected = { ...session, SupportedCommands: commands, Capabilities: capabilities };
  if (!emby) return projected;
  const order = session.PlayState.PlaybackOrder;
  const state = { ...session.PlayState, ...(order === 'Default' || order === 'Shuffle') && { Shuffle: order === 'Shuffle' } };
  return { ...projected, ...playlistPosition(session), PlayState: state };
}

/** Adapt at delivery so the same session can reconnect with another protocol. */
export function playerCommand(data: unknown, emby: boolean) {
  if (!data || typeof data !== 'object' || !('Name' in data) || !('Arguments' in data) || !(data.Arguments instanceof Map)) return data;
  if (emby && data.Name === 'SetShuffleQueue') {
    const mode: unknown = data.Arguments.get('ShuffleMode');
    if (mode === 'Sorted' || mode === 'Shuffle') {
      return { ...data, Name: 'SetShuffle', Arguments: new Map([['Shuffle', String(mode === 'Shuffle')]]) };
    }
  }
  if (!emby && data.Name === 'SetShuffle') {
    const value: unknown = data.Arguments.get('Shuffle');
    if (typeof value === 'string' && /^(?:true|false)$/iu.test(value)) {
      return { ...data, Name: 'SetShuffleQueue', Arguments: new Map([['ShuffleMode', value.toLowerCase() === 'true' ? 'Shuffle' : 'Sorted']]) };
    }
  }
  return data;
}
