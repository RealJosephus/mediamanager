import { BindingError, member } from './binding.js';
import type { SessionInfo } from '../sessions/session-contracts.js';

// Keep one playback order in the session. Hosted Emby Web reports a boolean,
// while Jellyfin reports PlaybackOrder and uses ShuffleMode for commands.
export function embyPlaybackReport(body: object) {
  const shuffle = member(body, 'Shuffle');
  if (shuffle == null) return body;
  if (typeof shuffle !== 'boolean') throw new BindingError('Shuffle', 'The Shuffle field must be a boolean.');
  return { ...body, PlaybackOrder: shuffle ? 'Shuffle' : 'Default' };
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
