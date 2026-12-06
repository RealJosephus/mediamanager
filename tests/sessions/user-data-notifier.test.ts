import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import type { UserDataId } from '../../src/sessions/user-data-notifier.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { UserDataChangeNotifier, userDataChangeDelayMs, userDataChangeMaxBatchSize } from '../../src/sessions/user-data-notifier.js';
import { guidN } from '../../src/sessions/user-data.js';

const ids = {
  firstUser: '10000000-0000-0000-0000-000000000001', secondUser: '10000000-0000-0000-0000-000000000002',
  item: '20000000-0000-0000-0000-000000000001', other: '20000000-0000-0000-0000-000000000002',
  third: '20000000-0000-0000-0000-000000000003', fourth: '20000000-0000-0000-0000-000000000004',
  parent: '30000000-0000-0000-0000-000000000001', missingOwner: '30000000-0000-0000-0000-000000000002'
};

interface ScheduledNotification {
  callback(): Promise<void>;
  delay: number;
  cancelled: boolean;
  ran: boolean;
  unrefed?: boolean;
  unref(): NodeJS.Timeout;
}

class FakeScheduler {
  readonly tasks: ScheduledNotification[] = [];

  schedule = (callback: () => Promise<void>, delay: number): NodeJS.Timeout => {
    const task: ScheduledNotification = {
      callback, delay, cancelled: false, ran: false,
      unref() {
        this.unrefed = true;
        return testDouble<NodeJS.Timeout>(this);
      }
    };
    this.tasks.push(task);
    return testDouble<NodeJS.Timeout>(task);
  };

  cancel = (timer: NodeJS.Timeout) => {
    const task = this.tasks.find(candidate => Object.is(candidate, timer));
    assert.ok(task, 'Expected a timer owned by this scheduler.');
    task.cancelled = true;
  };

  pending() { return this.tasks.filter(task => !task.cancelled && !task.ran); }

  async runNext() {
    const task = this.pending()[0];
    assert.ok(task, 'expected a pending timer');
    task.ran = true;
    await task.callback();
  }
}

function fixture({ maxBatchSize, afterMessage }: { maxBatchSize?: number; afterMessage?: (arg: { userIds: unknown; messageType: unknown; data: unknown }) => unknown } = {}) {
  const userData = new EventEmitter();
  const reads: Array<string[]> = [];
  (userData as typeof userData & { get: (userId: unknown, itemId: unknown) => Promise<{ ItemId: string; Key: string; IsFavorite: boolean; PlaybackPositionTicks: bigint; }> }).get = async (userId: unknown, itemId: unknown) => {
    reads.push([guidN(userId), guidN(itemId)]);
    if (guidN(itemId) === guidN(ids.missingOwner)) throw Object.assign(new Error('missing owner'), { status: 404 });
    return { ItemId: guidN(itemId), Key: guidN(itemId), IsFavorite: false, PlaybackPositionTicks: 0n };
  };
  const messages: unknown[] = [];
  const sessions = { async sendMessageToUserSessions<Result>(userIds: unknown, messageType: unknown, data: () => Result) {
    const message = { userIds, messageType, data: typeof data === 'function' ? await data() : data };
    messages.push(message);
    await afterMessage?.(message);
  } };
  const scheduler = new FakeScheduler();
  const errors: unknown[] = [];
  const notifier = new UserDataChangeNotifier(testDouble<NonNullable<ConstructorParameters<typeof UserDataChangeNotifier>[0]>>({ userData, sessions, delayMs: 500,
    ...(maxBatchSize === undefined ? {} : { maxBatchSize }),
    schedule: scheduler.schedule, cancel: scheduler.cancel, onError: error => errors.push(error) }));
  notifier.start();
  return { userData, reads, messages, sessions, scheduler, errors, notifier };
}

test('user data notifier uses a fixed window, batches per user, includes one owner or parent level and ignores playback progress', async () => {
  assert.equal(userDataChangeDelayMs, 500);
  assert.equal(userDataChangeMaxBatchSize, 2000);
  const state = fixture();
  try {
    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'PlaybackProgress', Item: { Id: ids.item, ParentId: ids.parent } });
    assert.equal(state.scheduler.pending().length, 0);

    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'UpdateUserRating',
      Item: { Id: ids.item, OwnerId: ids.missingOwner, ParentId: ids.parent } });
    const firstWindow = state.scheduler.pending()[0];
    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'PlaybackStart', Item: { Id: ids.other, ParentId: ids.parent } });
    state.userData.emit('UserDataSaved', { UserId: ids.secondUser, SaveReason: 'TogglePlayed', Item: { Id: ids.third } });

    assert.equal(state.scheduler.tasks.length, 1, 'later changes neither cancel nor replace the first timer');
    assert.equal(state.scheduler.pending()[0], firstWindow);
    assert.deepEqual(state.scheduler.pending().map(task => task.delay), [500], 'later changes do not extend the first-change window');
    await state.scheduler.runNext();
    await state.notifier.drain();

    assert.deepEqual(state.messages.map(message => (message as Record<string, unknown>).userIds), [[guidN(ids.firstUser)], [guidN(ids.secondUser)]]);
    assert.deepEqual(state.messages.map(message => (message as Record<string, unknown>).messageType), ['UserDataChanged', 'UserDataChanged']);
    assert.equal((fixtureValue(state.messages[0], "data") as Record<string, unknown>).UserId, guidN(ids.firstUser));
    assert.deepEqual((fixtureValue(state.messages[0], "data", "UserDataList") as Array<Record<string, unknown>>).map((dto) => dto.ItemId).toSorted(), [ids.item, ids.parent, ids.other].map(guidN).toSorted());
    assert.deepEqual((fixtureValue(state.messages[1], "data", "UserDataList") as Array<Record<string, unknown>>).map((dto) => dto.ItemId), [guidN(ids.third)]);
    assert.ok(state.reads.some(([, itemId]) => itemId === guidN(ids.missingOwner)), 'owner is resolved before the parent fallback');
    assert.deepEqual(state.errors, []);
  } finally { await state.notifier.close(); }
  assert.equal(state.userData.listenerCount('UserDataSaved'), 0);
});

test('user data notifier advances a full batch immediately and cancels pending work on close', async () => {
  const state = fixture({ maxBatchSize: 3 });
  for (const itemId of [ids.item, ids.other]) state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: itemId } });
  state.userData.emit('UserDataSaved', { UserId: ids.secondUser, SaveReason: 'TogglePlayed', Item: { Id: ids.third } });
  assert.deepEqual(state.scheduler.tasks.map(task => [task.delay, task.cancelled]), [[500, true]]);
  assert.equal(state.scheduler.pending().length, 0, 'a full batch rotates synchronously instead of repeatedly postponing a zero-delay timer');
  await state.notifier.drain();
  assert.deepEqual(state.messages.map(message => (fixtureValue(message, "data", "UserDataList") as Array<Record<string, unknown>>).map((dto) => dto.ItemId)),
    [[ids.item, ids.other].map(guidN), [guidN(ids.third)]]);

  state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: ids.fourth } });
  assert.deepEqual(state.scheduler.pending().map(task => task.delay), [500]);
  await state.notifier.close();
  assert.equal(state.scheduler.pending().length, 0);
  assert.equal(state.messages.length, 2);
});

test('user data notifier uses the default global 2000-item threshold without counting duplicate ids', async () => {
  const state = fixture();
  const generatedId = (index: number) => {
    const value = (index + 1).toString(16).padStart(32, '0');
    return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
  };
  try {
    for (let index = 0; index < 1999; index++) {
      state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: generatedId(index) } });
    }
    const window = state.scheduler.pending()[0];
    assert.equal(state.scheduler.tasks.length, 1);
    assert.equal(window.delay, 500);

    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: generatedId(0) } });
    assert.equal(state.scheduler.tasks.length, 1, 'a duplicate item does not advance the threshold');
    assert.equal(window.cancelled, false);

    state.userData.emit('UserDataSaved', { UserId: ids.secondUser, SaveReason: 'TogglePlayed', Item: { Id: generatedId(1999) } });
    assert.equal(window.cancelled, true);
    assert.equal(state.scheduler.pending().length, 0);
    await state.notifier.drain();

    assert.deepEqual((state.messages as Array<{ data: { UserId: unknown; UserDataList: { length: unknown } } }>).map((message: { data: { UserId: unknown; UserDataList: { length: unknown } } }) => [message.data.UserId, message.data.UserDataList.length]),
      [[guidN(ids.firstUser), 1999], [guidN(ids.secondUser), 1]]);
    assert.equal(state.scheduler.pending().length, 0, 'the cancelled 500ms timer cannot send the batch twice');
  } finally { await state.notifier.close(); }
});

test('synchronous streams rotate every full batch instead of growing behind a deferred immediate timer', async () => {
  const state = fixture({ maxBatchSize: 3 });
  try {
    for (let index = 0; index < 10; index++) {
      const value = (index + 1).toString(16).padStart(32, '0');
      state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: value } });
    }
    await state.notifier.drain();
    assert.deepEqual((state.messages as Array<{ data: { UserDataList: { length: unknown } } }>).map((message: { data: { UserDataList: { length: unknown } } }) => message.data.UserDataList.length), [3, 3, 3]);
    assert.deepEqual(state.scheduler.pending().map(task => task.delay), [500]);
    await state.scheduler.runNext();
    assert.deepEqual((state.messages as Array<{ data: { UserDataList: { length: unknown } } }>).map((message: { data: { UserDataList: { length: unknown } } }) => message.data.UserDataList.length), [3, 3, 3, 1]);
  } finally { await state.notifier.close(); }
});

test('a later full batch can send while an earlier batch is still in flight', async () => {
  const deferred = () => {
    let resolve: ((value?: unknown) => void) | undefined;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const gates = [deferred(), deferred()];
  const started: unknown[] = [];
  const completed: number[] = [];
  const state = fixture({ maxBatchSize: 1, afterMessage: async (message) => {
    const index = started.length;
    started.push((fixtureValue(message, "data", "UserDataList", "0", "ItemId") as unknown[]));
    await gates[index].promise;
    completed.push(index);
  } });
  try {
    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: ids.item } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [guidN(ids.item)]);

    state.userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: ids.other } });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [guidN(ids.item), guidN(ids.other)], 'the second batch is not serialized behind the first send');
    assert.deepEqual(completed, []);

    gates[1].resolve!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(completed, [1], 'the later batch may complete before the earlier batch');
    gates[0].resolve!();
    await state.notifier.drain();
    assert.deepEqual(completed, [1, 0]);
  } finally {
    gates[0].resolve!();
    gates[1].resolve!();
    await state.notifier.close();
  }
});

test('user data notifier retains the item and related-item snapshots selected when the event is raised', async () => {
  const userData = new EventEmitter();
  const scheduler = new FakeScheduler();
  const item = { Id: ids.item, OwnerId: ids.missingOwner, ParentId: ids.parent };
  const parent = { Id: ids.parent, Name: 'Event-time parent' };
  const captured = [{ id: item.Id, item }, { id: parent.Id, item: parent }];
  let projected;
  (userData as typeof userData & { getChangeReferences: unknown }).getChangeReferences = (value: unknown) => {
    assert.equal(value, item);
    return captured;
  };
  (userData as typeof userData & { getMany: (_userId: unknown, references: unknown) => Promise<{ ItemId: string; Key: string; }[]> }).getMany = async (_userId: unknown, references: unknown) => {
    projected = [...(references as Iterable<unknown>)];
    return projected.map(reference => ({ ItemId: guidN(fixtureValue(reference, "item", "Id")), Key: guidN(fixtureValue(reference, "item", "Id")) }));
  };
  const messages: Array<{ UserId: string; UserDataList: readonly UserDataId []; }> = [] as { UserId: string; UserDataList: readonly UserDataId[]; }[];
  const notifier = new UserDataChangeNotifier(testDouble<NonNullable<ConstructorParameters<typeof UserDataChangeNotifier>[0]>>({ userData, sessions: {
    async sendMessageToUserSessions(_userIds, _messageType, data) { messages.push(await data()); }
  }, schedule: scheduler.schedule, cancel: scheduler.cancel }));
  notifier.start();
  try {
    userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'UpdateUserRating', Item: item });
    assert.equal(projected, undefined, 'DTO values remain lazy until the fixed window is flushed');
    item.OwnerId = ids.other;
    await scheduler.runNext();
    await notifier.drain();
    assert.deepEqual(projected, captured, 'later hierarchy changes cannot replace the event-time parent selection');
    assert.deepEqual(messages[0].UserDataList.map(dto => dto.ItemId), [guidN(ids.item), guidN(ids.parent)]);
  } finally { await notifier.close(); }
});

test('closing cancels pending work but waits for a batch that already started sending', async () => {
  const userData = new EventEmitter();
  const scheduler = new FakeScheduler();
  let release;
  let startedResolve: (value?: unknown) => void;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  (userData as typeof userData & { getMany: unknown }).getMany = async () => { startedResolve(); await blocked; return []; };
  const notifier = new UserDataChangeNotifier(testDouble<NonNullable<ConstructorParameters<typeof UserDataChangeNotifier>[0]>>({ userData, sessions: {
    async sendMessageToUserSessions(_userIds, _messageType, data) { await data(); }
  }, schedule: scheduler.schedule, cancel: scheduler.cancel }));
  notifier.start();
  userData.emit('UserDataSaved', { UserId: ids.firstUser, SaveReason: 'TogglePlayed', Item: { Id: ids.item } });
  const task = scheduler.pending()[0];
  task.ran = true;
  const sending = task.callback();
  await started;
  let closed = false;
  const closing = notifier.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  release!();
  await Promise.all([sending, closing]);
  assert.equal(closed, true);
  assert.equal(userData.listenerCount('UserDataSaved'), 0);
});
