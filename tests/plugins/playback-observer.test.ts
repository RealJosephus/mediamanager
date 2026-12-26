import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { PluginExtensionMap, PluginPlaybackEvent } from '@mediamanager/plugin-sdk/plugin-context';
import { observePlayback } from '../../src/plugins/playback-observer.js';
import type { SessionEvents, SessionPlaybackEvent } from '../../src/sessions/session-contracts.js';
import { testDouble } from '../helpers/test-double.ts';
import { fixturePackage, pluginFixture } from './fixture.ts';

function report() {
  return testDouble<SessionPlaybackEvent>({
    Session: { Id: 'session', PlayState: { IsPaused: true }, RemoteEndPoint: 'private' },
    Users: [{ Id: '12345678-ABCD-EF01-2345-6789ABCDEF01', Username: 'private' }, { Id: '2'.repeat(32) }],
    Item: { Id: 'ABCDE123-4567-89AB-CDEF-1234567890AB', Type: 'Movie', RunTimeTicks: 9123456789012345678n },
    MediaInfo: { Id: 'spoof', Path: 'private' }, DeviceName: 'private',
    PlaybackPositionTicks: 9007199254740993n,
  });
}

async function observerPackage(root: string, id: string) {
  const directory = await fixturePackage(root, { id });
  await writeFile(path.join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  await context.register("playbackObserver", context.options.observer);',
    '  if (context.options.ready) context.onReady(context.options.ready);',
    '}',
  ].join('\n'));
  return directory;
}

test('playback observers receive ordered immutable reports outside the reporting transaction after admission', { timeout: 30000 }, async t => {
  const request = new AsyncLocalStorage<string>();
  const preparing = Promise.withResolvers<void>(), admit = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<void>();
  const first: PluginPlaybackEvent[] = [], second: PluginPlaybackEvent[] = [], diagnostics: unknown[] = [];
  const contexts: (string | undefined)[] = [];
  const observer: PluginExtensionMap['playbackObserver'] = {
    async onPlayback(event) {
      first.push(event);
      contexts.push(request.getStore());
      if (event.phase === 'start') await slow.promise;
      if (event.phase === 'progress') throw new Error('Rejected notification');
    },
  };
  const { host, root } = await pluginFixture(t, {
    options: {
      first: { observer, ready() { preparing.resolve(); return admit.promise; } },
      second: { observer: { onPlayback(event: PluginPlaybackEvent) { second.push(event); } } },
    },
    onError(error) { diagnostics.push(error); throw new Error('Diagnostic sink failed'); },
  });
  await host.connect({});
  const sessions = new EventEmitter<SessionEvents>();
  const close = observePlayback(sessions, () => host.entries('playbackObserver'), error => diagnostics.push(error));
  t.after(close);
  const installation = host.install(await observerPackage(root, 'first'));
  try {
    await preparing.promise;
    sessions.emit('PlaybackStart', report());
  } finally { admit.resolve(); }
  assert.equal((await installation).status, 'active');
  assert.equal((await host.install(await observerPackage(root, 'second'))).status, 'active');
  observer.onPlayback = () => { throw new Error('Replaced callback'); };
  const event = report();
  try {
    request.run('request', () => {
      sessions.emit('PlaybackStart', event);
      sessions.emit('PlaybackProgress', { ...event, IsPaused: false, IsAutomated: true });
      sessions.emit('PlaybackStopped', { ...event, PlayedToCompletion: true });
    });
    event.Users.length = 0;
    event.Item!.Id = 'changed';
    event.Session.Id = 'changed';
    assert.equal(first.length, 0);
    await setImmediate();
    assert.equal(first.length, 1);
    assert.deepEqual(second.map(item => item.phase), ['start', 'progress', 'stop']);
    const start = first[0]!;
    assert.ok(Object.isFrozen(start) && Object.isFrozen(start.userIds));
    assert.deepEqual(start, {
      phase: 'start', timestamp: new Date(start.timestamp).toISOString(), sessionId: 'session',
      userIds: ['12345678abcdef0123456789abcdef01', '2'.repeat(32)], itemId: 'abcde123456789abcdef1234567890ab', itemType: 'Movie',
      positionTicks: 9007199254740993n, runTimeTicks: 9123456789012345678n,
      paused: true, automated: false, completed: null,
    });
    assert.equal(second[1]!.paused, false);
    assert.equal(second[1]!.automated, true);
    assert.equal(second[2]!.completed, true);
  } finally { slow.resolve(); }
  await setImmediate();
  assert.deepEqual(first, second);
  assert.deepEqual(contexts, [undefined, undefined, undefined]);
  assert.equal(diagnostics.length, 1);
  assert.match(String(diagnostics[0]), /Rejected notification/);
  close();
  for (const phase of ['PlaybackStart', 'PlaybackProgress', 'PlaybackStopped'] as const) {
    assert.equal(sessions.listenerCount(phase), 0);
  }
});

test('queued playback work is discarded on retirement and a retained publisher cannot reach a new activation', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const delivered: PluginPlaybackEvent[] = [];
  const observer: PluginExtensionMap['playbackObserver'] = {
    async onPlayback(event, { signal }) {
      delivered.push(event);
      if (delivered.length > 1) return;
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      entered.resolve();
      await finish.promise;
    },
  };
  const { host, root } = await pluginFixture(t, { options: { first: { observer }, broken: { observer: {} } } });
  await host.connect({});
  await assert.rejects(host.install(await observerPackage(root, 'broken')), /onPlayback/);
  assert.equal((await host.install(await observerPackage(root, 'first'))).status, 'active');
  const stale = host.entries('playbackObserver')[0]!;
  const sessions = new EventEmitter<SessionEvents>();
  const unexpected: unknown[] = [];
  t.after(observePlayback(sessions, () => host.entries('playbackObserver'), error => unexpected.push(error)));
  sessions.emit('PlaybackStart', report());
  sessions.emit('PlaybackProgress', report());
  await entered.promise;
  let retired = false;
  const retiring = host.setEnabled('first', false).then(() => { retired = true; });
  try {
    await cancelled.promise;
    await setImmediate();
    assert.equal(retired, false);
  } finally { finish.resolve(); }
  await retiring;
  assert.equal(host.entries('playbackObserver').length, 0);
  await host.setEnabled('first', true);
  stale.publish(delivered[0]!);
  sessions.emit('PlaybackStopped', { ...report(), Item: null, PlaybackPositionTicks: null });
  await setImmediate();
  assert.deepEqual(delivered.map(item => item.phase), ['start', 'stop']);
  assert.equal(delivered[1]!.itemId, null);
  assert.equal(delivered[1]!.runTimeTicks, null);
  assert.equal(delivered[1]!.positionTicks, null);
  assert.deepEqual(unexpected, []);
});

test('a slow observer retains recent positions and playback boundaries in a bounded queue', { timeout: 30000 }, async t => {
  const notifications: PluginPlaybackEvent[] = [], errors: unknown[] = [];
  const observer = { onPlayback(event: PluginPlaybackEvent) { notifications.push(event); } };
  const { host, root } = await pluginFixture(t, {
    options: { first: { observer } },
    onError(error) { errors.push(error); },
  });
  await host.connect({});
  await host.install(await observerPackage(root, 'first'));
  const sessions = new EventEmitter<SessionEvents>();
  t.after(observePlayback(sessions, () => host.entries('playbackObserver'), error => errors.push(error)));
  sessions.emit('PlaybackStart', report());
  for (let position = 1n; position <= 512n; position++) {
    sessions.emit('PlaybackProgress', { ...report(), PlaybackPositionTicks: position });
  }
  sessions.emit('PlaybackStopped', report());
  await setImmediate();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /queue exhausted/);
  assert.equal(notifications.length, 256);
  assert.equal(notifications[0]!.phase, 'start');
  assert.equal(notifications.at(-2)!.positionTicks, 512n);
  assert.equal(notifications.at(-1)!.phase, 'stop');
});
