import { SyncPlayQueue, newGuid, emptyGuid, guidKey } from './queue.js';
import type { SyncPlayQueueOptions } from './queue.js';
import { utcTicks, formatUtcTicks, maxTicks, absoluteTicks, addTicks, addTimeSpanTicks } from './time.js';
import type {
  SyncPlayCommand, SyncPlayGroupInfo, SyncPlayItem, SyncPlayMessages, SyncPlayQueueReason, SyncPlayRequest,
  SyncPlaySelectionRequest, SyncPlaySend, SyncPlaySession, SyncPlaySessionIdentity, SyncPlayState,
  SyncPlayStateReason, SyncPlayUpdateData, TickInput
} from './contracts.js';

const milliseconds = (value: number | bigint) => BigInt(value) * 10000n;
const dashed = (id: string) => id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');

type Audience = 'current' | 'others' | 'ready' | 'all';
type GroupRequest<Request extends SyncPlayRequest = SyncPlayRequest> =
  [...Request, session: SyncPlaySessionIdentity, previous?: SyncPlayState];
type Access = (userId: string, ids: readonly string[]) => boolean | PromiseLike<boolean>;
type ItemLookup = (id: string) => SyncPlayItem | null | undefined | PromiseLike<SyncPlayItem | null | undefined>;

interface GroupState {
  type: SyncPlayState;
  resumePlaying?: boolean;
  initialState?: SyncPlayState | null;
  positionJumped?: boolean;
  ignoreBuffering?: boolean;
}

interface Member {
  session: SyncPlaySessionIdentity;
  userId: string;
  userName: SyncPlaySessionIdentity['UserName'];
  ping: bigint;
  buffering: boolean;
  ignoreWait: boolean;
}

export interface SyncPlayGroupOptions {
  name: string;
  access: Access;
  item: ItemLookup;
  send: SyncPlaySend;
  clock?: () => bigint;
  monotonic?: () => number;
  waitTimeout?: number;
  queueOptions?: SyncPlayQueueOptions;
}

export class SyncPlayGroup {
  name: string;
  access: Access;
  item: ItemLookup;
  send: SyncPlaySend;
  clock: () => bigint;
  monotonic: () => number;
  waitTimeout: number;
  id: string;
  members: Map<string, Member>;
  queue: SyncPlayQueue;
  runtime: bigint;
  state: GroupState;
  deadline: number | null;
  position: bigint;
  activity: bigint;

  constructor({ name, access, item, send, clock = utcTicks, monotonic = () => performance.now(), waitTimeout = 30000,
    queueOptions }: SyncPlayGroupOptions) {
    this.name = name;
    this.access = access;
    this.item = item;
    this.send = send;
    this.clock = clock;
    this.monotonic = monotonic;
    this.waitTimeout = waitTimeout;
    this.id = newGuid();
    this.members = new Map();
    this.queue = new SyncPlayQueue({ clock, ...queueOptions });
    this.runtime = 0n;
    this.state = { type: 'Idle' };
    this.deadline = null;
    this.position = 0n;
    this.activity = this.clock();
  }
  info(): SyncPlayGroupInfo { return { GroupId: this.id, GroupName: this.name, State: this.state.type, Participants: [...new Set([...this.members.values()].map(member => member.userName))], LastUpdatedAt: formatUtcTicks(this.clock()) }; }
  restart() { this.position = 0n; this.activity = this.clock(); }
  setState(type: SyncPlayState, properties: Omit<Partial<GroupState>, 'type'> = {}) {
    this.state = { type, resumePlaying: false, initialState: null, positionJumped: false, ...properties };
    if (type !== 'Waiting') this.deadline = null;
  }
  addSession(session: SyncPlaySessionIdentity) {
    const key = session.Id.toLowerCase();
    const member = this.members.get(key);
    if (member) member.session = session;
    else this.members.set(key, { session, userId: session.UserId, userName: session.UserName, ping: 500n, buffering: false, ignoreWait: false });
  }
  emit<Type extends keyof SyncPlayMessages>(session: SyncPlaySessionIdentity, filter: Audience, type: Type, data: SyncPlayMessages[Type]) {
    const ids = filter === 'current' ? [session.Id] : [...this.members.values()]
      .filter(member => filter !== 'others' || member.session.Id.toLowerCase() !== session.Id.toLowerCase())
      .filter(member => filter !== 'ready' || !member.buffering).map(member => member.session.Id);
    for (const id of ids) this.send(id, type, data);
  }
  update<Type extends keyof SyncPlayUpdateData>(session: SyncPlaySessionIdentity, type: Type, data: SyncPlayUpdateData[Type], filter: Audience = 'all') {
    this.emit(session, filter, 'SyncPlayGroupUpdate', { GroupId: this.id, Data: data, Type: type });
  }
  command(session: SyncPlaySessionIdentity, command: SyncPlayCommand, filter: Audience = 'all', when = this.activity) {
    this.emit(session, filter, 'SyncPlayCommand', { GroupId: this.id, PlaylistItemId: this.queue.currentId, When: formatUtcTicks(when), PositionTicks: this.position, Command: command, EmittedAt: formatUtcTicks(this.clock()) });
  }
  stateUpdate(session: SyncPlaySessionIdentity, reason: SyncPlayStateReason) { this.update(session, 'StateUpdate', { State: this.state.type, Reason: reason }); }
  queueUpdate(session: SyncPlaySessionIdentity, reason: SyncPlayQueueReason, filter: Audience = 'all') {
    const playing = this.state.type === 'Playing';
    this.update(session, 'PlayQueue', { Reason: reason, LastUpdate: this.queue.lastChange, Playlist: this.queue.playlist,
      PlayingItemIndex: this.queue.index, StartPositionTicks: playing ? addTicks(this.position, maxTicks(this.clock() - this.activity, 0n)) : this.position,
      IsPlaying: playing, ShuffleMode: this.queue.shuffleMode, RepeatMode: this.queue.repeatMode }, filter);
  }
  get buffering() { return [...this.members.values()].some(member => member.buffering && !member.ignoreWait); }
  get ping() { return [...this.members.values()].reduce((highest, member) => maxTicks(highest, member.ping), this.members.size ? 0n : 500n); }
  updateDeadline(restart = false) {
    if (this.state.type !== 'Waiting' || !this.buffering) this.deadline = null;
    else if (this.deadline == null || restart) this.deadline = this.monotonic() + this.waitTimeout;
  }
  setBuffer(session: SyncPlaySessionIdentity, value: boolean) { const member = this.members.get(session.Id.toLowerCase()); if (member) member.buffering = value; this.updateDeadline(); }
  setAllBuffer(value: boolean) { for (const member of this.members.values()) member.buffering = value; this.updateDeadline(value); }
  async hasAccess(user: string, ids: readonly string[] = this.queue.playlist.map(entry => entry.ItemId)) { return this.access(user, ids); }
  async allHaveAccess(ids: readonly string[]) {
    for (const member of this.members.values()) if (!await this.hasAccess(member.userId, ids)) return false;
    return true;
  }
  async updateRuntime(allowEmpty = false) {
    if (allowEmpty && this.queue.itemId === emptyGuid) { this.runtime = 0n; return; }
    const record = await this.item(this.queue.itemId);
    this.runtime = BigInt(record?.RunTimeTicks ?? 0);
  }
  sanitize(value: TickInput | null | undefined) {
    if (this.runtime < 0n) throw new RangeError('The runtime is less than zero.');
    const position = BigInt(value ?? 0);
    return position < 0n ? 0n : position > this.runtime ? this.runtime : position;
  }
  async #selectPlaylistItem(...[action, request, session]: GroupRequest<SyncPlaySelectionRequest>) {
    let id: string;
    let position = 0n;
    let updateQueue: () => void;
    if (action === 'Play') {
      const ids = request.PlayingQueue, index = request.PlayingItemPosition;
      if (!Array.isArray(ids) || !Number.isSafeInteger(index) || index < 0 || index >= ids.length
        || !await this.allHaveAccess(ids)) return;
      id = ids[index];
      position = BigInt(request.StartPositionTicks ?? 0);
      updateQueue = () => { this.queue.reset(); this.queue.setPlaylist(ids); this.queue.setIndex(index); };
    } else {
      const currentItem = this.queue.playlist.find(item => item.PlaylistItemId === guidKey(request.PlaylistItemId));
      if (!currentItem) return;
      id = currentItem.ItemId;
      updateQueue = () => { this.queue.setItem(request.PlaylistItemId); };
    }
    const item = await this.item(id);
    const runtime = maxTicks(0n, BigInt(item?.RunTimeTicks ?? 0));
    updateQueue();
    this.runtime = runtime;
    this.position = this.sanitize(position);
    this.activity = this.clock();
    this.setState('Waiting', { initialState: this.state.initialState ?? this.state.type, resumePlaying: true, positionJumped: true });
    this.queueUpdate(session, action === 'Play' ? 'NewPlaylist' : 'SetCurrentItem');
    this.setAllBuffer(true);
  }
  async create(session: SyncPlaySession, fullItem?: SyncPlayItem | null) {
    this.addSession(session);
    this.restart();
    if (fullItem) {
      const candidateIds = (session.NowPlayingQueue ?? [])
        .filter((entry): entry is { Id: string } => entry?.Id != null)
        .map(entry => entry.Id);
      const accessibleIds: string[] = [];
      for (const candidateId of candidateIds) {
        if (await this.hasAccess(session.UserId, [candidateId])) accessibleIds.push(candidateId);
      }
      if (!accessibleIds.length && await this.hasAccess(session.UserId, [fullItem.Id])) accessibleIds.push(fullItem.Id);
      this.queue.reset();
      if (accessibleIds.length) {
        this.queue.setPlaylist(accessibleIds);
        this.queue.setItem(fullItem.Id, 'ItemId');
        this.runtime = BigInt(fullItem.RunTimeTicks ?? 0);
        this.position = BigInt(session.PlayState.PositionTicks ?? 0);
        this.setState('Waiting', { resumePlaying: !session.PlayState.IsPaused });
      }
    }
    this.update(session, 'GroupJoined', this.info(), 'current');
    await this.handle('SessionJoined', {}, session);
  }
  async join(session: SyncPlaySessionIdentity) {
    this.addSession(session);
    this.update(session, 'GroupJoined', this.info(), 'current'); this.update(session, 'UserJoined', session.UserName, 'others');
    await this.handle('SessionJoined', {}, session);
  }
  async leave(session: SyncPlaySessionIdentity) {
    this.members.delete(session.Id.toLowerCase());
    this.updateDeadline();
    await this.handle('SessionLeaving', {}, session);
    this.update(session, 'GroupLeft', dashed(this.id), 'current'); this.update(session, 'UserLeft', session.UserName, 'others');
  }
  async timeout() {
    if (this.deadline == null || this.deadline > this.monotonic()) return;
    this.deadline = null;
    if (this.state.type !== 'Waiting') return;
    const member = [...this.members.values()].find(entry => entry.buffering && !entry.ignoreWait);
    if (!member) return;
    if (this.state.resumePlaying) await this.handle('Unpause', {}, member.session);
    else {
      this.setAllBuffer(false); this.setState('Paused'); this.command(member.session, 'Pause'); this.stateUpdate(member.session, 'Pause');
    }
  }
  async transition(type: SyncPlayState, ...input: GroupRequest): Promise<void> {
    input[3] = this.state.type;
    this.setState(type);
    await this.handle(...input);
  }
  async handle(...input: GroupRequest): Promise<void> {
    const [action, request, session, previous = this.state.type] = input;
    const state = this.state;
    // Actions shared by all four native states.
    if (input[0] === 'Play' || input[0] === 'SetPlaylistItem') return this.#selectPlaylistItem(...input);
    if (action === 'RemoveFromPlaylist') {
      let removed;
      if (request.ClearPlaylist) {
        this.queue.clear(request.ClearPlayingItem); removed = request.ClearPlayingItem;
        if (removed) this.restart();
      } else {
        removed = this.queue.remove(request.PlaylistItemIds);
        if (removed) { await this.updateRuntime(true); this.restart(); }
      }
      this.queueUpdate(session, 'RemoveItems');
      if (removed && !this.queue.isPlaying) await this.transition('Idle', 'Stop', {}, session);
      return;
    }
    if (action === 'MovePlaylistItem') { if (this.queue.move(request.PlaylistItemId, request.NewIndex)) this.queueUpdate(session, 'MoveItem'); return; }
    if (action === 'Queue') {
      if (request.ItemIds.length && await this.allHaveAccess(request.ItemIds)) {
        this.queue.append(request.ItemIds, request.Mode === 'QueueNext'); this.queueUpdate(session, request.Mode === 'QueueNext' ? 'QueueNext' : 'Queue');
      }
      return;
    }
    if (action === 'SetRepeatMode') {
      this.queue.setRepeat(request.Mode); this.queueUpdate(session, 'RepeatMode'); return;
    }
    if (action === 'SetShuffleMode') {
      this.queue.setShuffle(request.Mode); this.queueUpdate(session, 'ShuffleMode'); return;
    }
    if (action === 'Ping') {
      const member = this.members.get(session.Id.toLowerCase());
      if (member) member.ping = request.Ping < 0n ? 0n : request.Ping > 10000n ? 10000n : request.Ping;
      return;
    }
    if (action === 'IgnoreWait') {
      const member = this.members.get(session.Id.toLowerCase()); if (member) member.ignoreWait = request.IgnoreWait;
      this.updateDeadline();
      if (state.type === 'Waiting' && !this.buffering) {
        if (state.resumePlaying) await this.transition('Playing', 'Unpause', {}, session);
        else {
          this.setState('Paused');
          if (this.members.size) { this.command(session, 'Pause'); this.stateUpdate(session, 'Pause'); }
        }
      }
      return;
    }
    if (state.type === 'Waiting') {
      input[3] = previous;
      return this.waiting(...input);
    }
    if (action === 'SessionLeaving') return;
    if (action === 'SessionJoined') {
      if (state.type === 'Idle') this.command(session, 'Stop', 'current');
      else await this.transition('Waiting', ...input);
      return;
    }
    if (action === 'NextItem' || action === 'PreviousItem') return this.transition('Waiting', ...input);
    if (state.type === 'Idle') {
      if (action === 'Unpause') return this.transition('Waiting', ...input);
      this.command(session, 'Stop', previous === 'Idle' ? 'current' : 'all'); return;
    }
    if (action === 'Stop') return this.transition('Idle', ...input);
    if (action === 'Seek') return this.transition('Waiting', ...input);
    if (action === 'Buffer') {
      if (state.type !== 'Playing' || !state.ignoreBuffering) return this.transition('Waiting', ...input);
      return;
    }
    if (action === 'Unpause') {
      if (state.type === 'Paused') return this.transition('Playing', ...input);
      if (previous !== 'Playing') {
        this.activity = this.clock() + milliseconds(maxTicks(this.ping * 2n, 500n));
        this.command(session, 'Unpause'); this.stateUpdate(session, 'Unpause');
      } else this.command(session, 'Unpause', 'current');
    } else if (action === 'Pause') {
      if (state.type === 'Playing') return this.transition('Paused', ...input);
      if (previous !== 'Paused') {
        const now = this.clock(); this.position = addTicks(this.position, maxTicks(now - this.activity, 0n)); this.activity = now;
        this.command(session, 'Pause'); this.stateUpdate(session, 'Pause');
      } else this.command(session, 'Pause', 'current');
    } else if (action === 'Ready') {
      if (previous === state.type) this.command(session, state.type === 'Playing' ? 'Unpause' : 'Pause', 'current');
      else if (previous === 'Waiting') {
        if (state.type === 'Paused') this.command(session, 'Pause');
        this.stateUpdate(session, 'Ready');
      }
    }
  }
  async waiting(...input: GroupRequest): Promise<void> {
    const [action, request, session, previous] = input;
    const state = this.state;
    state.initialState ??= previous;
    if (action === 'SessionJoined') {
      if (previous === 'Playing') { state.resumePlaying = true; const now = this.clock(); this.position = addTicks(this.position, maxTicks(now - this.activity, 0n)); this.activity = now; }
      this.queueUpdate(session, 'NewPlaylist', 'current'); this.setBuffer(session, true); this.command(session, 'Pause', 'ready'); return;
    }
    if (action === 'SessionLeaving') {
      this.setBuffer(session, false);
      if (!this.buffering) {
        if (!this.members.size) this.setState(state.resumePlaying ? 'Playing' : 'Paused');
        else if (state.resumePlaying) await this.transition('Playing', 'Unpause', {}, session);
        else { this.setState('Paused'); this.command(session, 'Pause'); this.stateUpdate(session, 'Pause'); }
      }
      return;
    }
    if (action === 'Stop') return this.transition('Idle', ...input);
    if (action === 'NextItem' || action === 'PreviousItem') {
      if (guidKey(request.PlaylistItemId) !== this.queue.currentId || !this.queue.advance(action === 'NextItem' ? 1 : -1)) {
        this.setState(previous === 'Playing' || previous === 'Paused' ? previous : 'Idle');
        return;
      }
      state.resumePlaying = true;
      await this.updateRuntime(); this.restart();
      state.positionJumped = true;
      this.queueUpdate(session, action); this.setAllBuffer(true);
      return;
    }
    if (action === 'Unpause') {
      if (previous === 'Idle') {
        this.restart(); state.positionJumped = true; state.resumePlaying = true; this.queueUpdate(session, 'NewPlaylist'); this.setAllBuffer(true);
      } else if (state.resumePlaying) {
        this.setAllBuffer(false); this.setState('Playing', { ignoreBuffering: true }); await this.handle('Unpause', {}, session, 'Waiting');
      } else { state.resumePlaying = true; this.stateUpdate(session, 'Unpause'); }
      return;
    }
    if (action === 'Pause') { state.resumePlaying = false; this.stateUpdate(session, 'Pause'); return; }
    if (action === 'Seek') {
      if (previous === 'Playing') state.resumePlaying = true; else if (previous === 'Paused') state.resumePlaying = false;
      this.position = this.sanitize(request.PositionTicks); this.activity = this.clock(); state.positionJumped = true;
      this.command(session, 'Seek'); this.setAllBuffer(true); this.stateUpdate(session, 'Seek'); return;
    }
    if (action !== 'Buffer' && action !== 'Ready') return;
    if (guidKey(request.PlaylistItemId) !== this.queue.currentId) {
      this.queueUpdate(session, 'SetCurrentItem', 'current'); this.setBuffer(session, true); return;
    }
    if (action === 'Buffer') {
      if (previous === 'Playing') {
        state.resumePlaying = true; this.setBuffer(session, true);
        const now = this.clock(); this.position = addTicks(this.position, maxTicks(now - this.activity, 0n)); this.activity = now;
        this.command(session, 'Pause', 'ready');
      } else {
        if (previous === 'Paused') state.resumePlaying = false;
        this.setBuffer(session, true); if (!state.resumePlaying) this.command(session, 'Pause', 'current');
      }
      this.stateUpdate(session, 'Buffer'); return;
    }
    const now = this.clock();
    let elapsed = now - request.When.ticks;
    if (absoluteTicks(elapsed) > milliseconds(2000) || !request.IsPlaying) elapsed = 0n;
    const requested = this.sanitize(request.PositionTicks);
    const delay = BigInt.asIntN(64, this.position - addTimeSpanTicks(requested, elapsed));
    if (state.resumePlaying) {
      const tolerance = request.IsPlaying && !state.positionJumped ? milliseconds(60000) : milliseconds(500);
      if (absoluteTicks(delay) > tolerance) { this.setBuffer(session, true); this.command(session, 'Seek', 'current'); this.stateUpdate(session, 'Ready'); return; }
      this.setBuffer(session, false);
      if (this.buffering) this.command(session, 'Pause', 'current', now + delay);
      else {
        if (delay > milliseconds(this.ping * 2n)) {
          this.activity = now + delay; this.command(session, 'Unpause', request.IsPlaying ? 'others' : 'all');
        } else { this.activity = now + milliseconds(maxTicks(this.ping * 2n, 500n)); this.command(session, 'Unpause'); }
        this.setState('Playing'); await this.handle('Ready', request, session, 'Waiting');
      }
    } else {
      if (absoluteTicks(BigInt.asIntN(64, this.position - requested)) > milliseconds(500)) { this.setBuffer(session, true); this.command(session, 'Seek', 'current'); this.stateUpdate(session, 'Ready'); return; }
      this.setBuffer(session, false);
      if (!this.buffering) {
        this.setState('Paused');
        if (state.initialState === 'Playing') await this.handle('Pause', {}, session, 'Waiting');
        else if (state.initialState === 'Paused') await this.handle('Ready', request, session, 'Waiting');
      }
    }
  }
}
