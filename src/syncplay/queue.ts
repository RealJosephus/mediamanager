import { randomUUID, randomInt } from 'node:crypto';
import { utcTicks, formatUtcTicks } from './time.js';

export const emptyGuid = '00000000000000000000000000000000';
export const newGuid = () => randomUUID().replaceAll('-', '');
export const guidKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();

export interface SyncPlayQueueEntry {
  ItemId: string;
  PlaylistItemId: string;
}

export type SyncPlayRepeatMode = 'RepeatNone' | 'RepeatOne' | 'RepeatAll' | number;
export type SyncPlayShuffleMode = 'Sorted' | 'Shuffle';

export interface SyncPlayQueueOptions {
  clock?: () => bigint;
  createId?: () => string;
  choose?: (maximum: number) => number;
}

export class SyncPlayQueue {
  clock: () => bigint;
  createId: () => string;
  choose: (maximum: number) => number;
  sorted: SyncPlayQueueEntry[] = [];
  shuffled: SyncPlayQueueEntry[] = [];
  index = -1;
  shuffleMode: SyncPlayShuffleMode = 'Sorted';
  repeatMode: SyncPlayRepeatMode = 'RepeatNone';
  lastChange: string;

  constructor({ clock = utcTicks, createId = newGuid, choose = randomInt }: SyncPlayQueueOptions = {}) {
    this.clock = clock;
    this.createId = createId;
    this.choose = choose;
    this.lastChange = formatUtcTicks(this.clock());
  }
  get playlist() { return this.shuffleMode === 'Shuffle' ? this.shuffled : this.sorted; }
  get current() { return this.playlist[this.index] ?? null; }
  get currentId() { return this.current?.PlaylistItemId ?? emptyGuid; }
  get itemId() { return this.current?.ItemId ?? emptyGuid; }
  get isPlaying() { return this.index !== -1; }
  changed() { this.lastChange = formatUtcTicks(this.clock()); }
  reset() {
    this.sorted = [];
    this.shuffled = [];
    this.index = -1;
    this.shuffleMode = 'Sorted';
    this.repeatMode = 'RepeatNone';
    this.changed();
  }
  createItems(ids: readonly string[]): SyncPlayQueueEntry[] {
    return ids.map(id => ({ ItemId: guidKey(id), PlaylistItemId: this.createId() }));
  }
  shuffle(items: SyncPlayQueueEntry[]) {
    for (let remaining = items.length; remaining > 1; remaining--) {
      const index = this.choose(remaining);
      [items[index], items[remaining - 1]] = [items[remaining - 1], items[index]];
    }
  }
  setPlaylist(ids: readonly string[]) {
    this.sorted = this.createItems(ids);
    this.shuffled = [];
    if (this.shuffleMode === 'Shuffle') { this.shuffled = [...this.sorted]; this.shuffle(this.shuffled); }
    this.index = -1;
    this.changed();
  }
  setIndex(index: number) {
    this.index = index >= 0 && index < this.playlist.length ? index : -1;
    this.changed();
  }
  setItem(id: string, field: keyof SyncPlayQueueEntry = 'PlaylistItemId') {
    const key = guidKey(id), index = this.playlist.findIndex(item => item[field] === key);
    if (index === -1) return false;
    this.index = index;
    this.changed();
    return true;
  }
  append(ids: readonly string[], next = false) {
    const items = this.createItems(ids);
    if (next) {
      const current = this.current;
      const sortedIndex = this.shuffleMode === 'Shuffle' ? (current ? this.sorted.indexOf(current) : -1) : this.index;
      this.sorted = this.sorted.slice(0, sortedIndex + 1).concat(items, this.sorted.slice(sortedIndex + 1));
      if (this.shuffleMode === 'Shuffle') {
        this.shuffled = this.shuffled.slice(0, this.index + 1).concat(items, this.shuffled.slice(this.index + 1));
      }
    } else {
      this.sorted = this.sorted.concat(items);
      if (this.shuffleMode === 'Shuffle') this.shuffled = this.shuffled.concat(items);
    }
    this.changed();
  }
  clear(clearPlayingItem: boolean) {
    const current = this.current;
    this.sorted = [];
    this.shuffled = [];
    if (!clearPlayingItem && current) {
      this.sorted.push(current);
      if (this.shuffleMode === 'Shuffle') this.shuffled.push(current);
      this.index = 0;
    } else this.index = -1;
    this.changed();
  }
  remove(ids: readonly string[]) {
    const keys = new Set(ids.map(guidKey));
    const current = this.current;
    const preceding = current ? this.playlist.slice(0, this.index).filter(item => keys.has(item.PlaylistItemId)).length : 0;
    this.sorted = this.sorted.filter(item => !keys.has(item.PlaylistItemId));
    this.shuffled = this.shuffled.filter(item => !keys.has(item.PlaylistItemId));
    this.changed();
    if (!current) return false;
    if (keys.has(current.PlaylistItemId)) {
      this.index -= preceding + 1;
      if (this.index < 0) this.index = this.playlist.length ? 0 : -1;
      return true;
    }
    this.setItem(current.PlaylistItemId);
    return false;
  }
  move(id: string, index: number) {
    const playlist = this.playlist;
    const oldIndex = playlist.findIndex(item => item.PlaylistItemId === guidKey(id));
    if (oldIndex < 0) return false;
    const current = this.current;
    const [item] = playlist.splice(oldIndex, 1);
    playlist.splice(Math.max(0, Math.min(index, playlist.length)), 0, item);
    this.index = current ? playlist.indexOf(current) : -1;
    this.changed();
    return true;
  }
  setRepeat(mode: SyncPlayRepeatMode) { this.repeatMode = mode; this.changed(); }
  setShuffle(mode: SyncPlayShuffleMode | number) {
    if (mode === 'Shuffle') {
      const current = this.current;
      this.shuffled = this.isPlaying && this.shuffleMode === 'Shuffle' ? [...this.shuffled] : [...this.sorted];
      if (current) this.shuffled.splice(this.shuffled.indexOf(current), 1);
      this.shuffle(this.shuffled);
      if (current) { this.shuffled.unshift(current); this.index = 0; }
      this.shuffleMode = 'Shuffle';
    } else {
      if (this.isPlaying && this.shuffled.length) this.index = this.sorted.indexOf(this.shuffled[this.index]);
      this.shuffled = [];
      this.shuffleMode = 'Sorted';
    }
    this.changed();
  }
  advance(direction: number) {
    if (!this.playlist.length) return false;
    if (this.repeatMode === 'RepeatOne') { this.changed(); return true; }
    this.index += direction;
    if (this.index < 0 || this.index >= this.sorted.length) {
      if (this.repeatMode === 'RepeatAll') this.index = this.index < 0 ? this.sorted.length - 1 : 0;
      else { this.index = direction < 0 ? 0 : this.sorted.length - 1; return false; }
    }
    this.changed();
    return true;
  }
}
