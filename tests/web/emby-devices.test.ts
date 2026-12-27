import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { embyDashboard as dashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

type Device = { Id: string; Name: string; CustomName?: string; ReportedDeviceId: string };

test('Emby Web loads an existing device, saves its name and clears it across both dashboard protocols', {
  timeout: 240000,
}, async t => {
  const { fixture, page, settled, progress, reply, reported, screen, administratorRequest, check } = await dashboard(t);
  const navigate = async (target: string) => {
    const url = new URL(page.url());
    url.hash = '!/devices' + target;
    await page.goto(url.href);
  };
  const form = page.locator('.deviceForm:visible');
  // Use the visible name field independently of the bundled input's DOM id.
  const input = form.getByRole('textbox');
  let registration: string | undefined;
  const open = async (custom: string) => {
    progress.phase = 'registered devices';
    await settled();
    const [list] = await Promise.all([reply('/devices'), navigate('?serverId=' + fixture.source.serverId)]);
    assert.equal(list.status(), 200);
    const items: Device[] = (await list.json()).Items;
    const matches = items.filter(row => row.ReportedDeviceId === reported);
    assert.equal(matches.length, 1);
    const [row] = matches;
    assert.ok(!('Revision' in row));
    registration ??= row.Id;
    assert.equal(row.Id, registration);
    assert.equal(row.Name, custom || screen);
    assert.match(row.Id, /^\d+$/u);
    await page.getByText(custom || screen, { exact: true }).filter({ visible: true }).first().waitFor();
    await settled();
    progress.phase = 'read device and options by list id';
    const [info, options] = await Promise.all([reply('/devices/info'), reply('/devices/options'), navigate('/device.html?id=' + row.Id)]);
    assert.deepEqual([info.status(), options.status()], [200, 200]);
    const details = await info.json();
    assert.equal(details.ReportedDeviceId, reported);
    assert.equal(details.Id, registration);
    assert.equal((await options.json()).CustomName ?? '', custom);
    await form.locator('.reportedName').filter({ hasText: details.Name }).waitFor();
    await settled();
    assert.equal(await input.count(), 1);
    assert.equal(await input.inputValue(), custom);
  };
  async function save(value: string) {
    progress.phase = value ? 'assign name' : 'clear name';
    await input.fill(value);
    const [answer] = await Promise.all([reply('/devices/options', 'POST'), form.locator('button[type="submit"]').click()]);
    assert.equal(answer.status(), 204);
    assert.equal(new URL(answer.url()).searchParams.get('Id'), registration);
    assert.deepEqual(answer.request().postDataJSON(), { CustomName: value });
    assert.equal(await answer.finished(), null);
    const readback = await administratorRequest('/Devices/Info?id=' + reported);
    assert.equal(readback.status, 200);
    const device = await readback.json();
    assert.equal(device.Id, reported);
    assert.equal(device.Name, screen);
    assert.equal(device.CustomName ?? '', value);
  }
  const alias = 'Reading room & cinema';
  await open('');
  await save(alias);
  await open(alias);
  await save('');
  await open('');
  await check();
});

test('hosted Emby Web controls transport and edits duplicate receiver entries over SessionEvents', {
  timeout: 240000,
}, async t => {
  const { fixture, origin, page, settled, progress, screen, session, receiverHeaders, subscriptions, updates, check, inspectOnFailure }
    = await dashboard(t, { populated: true, hasTouch: false });
  assert.ok(fixture.media?.item);
  const movie = fixture.media.item;
  const ws = new WebSocket(origin.replace(/^http/u, 'ws') + '/socket', { headers: receiverHeaders });
  t.after(() => ws.terminate());
  const receiverMessages = new EventEmitter();
  const commands: string[] = [];
  // Dispatch synchronously. An unrelated session update and a command may
  // arrive in one WebSocket read before another once() listener can attach.
  ws.on('message', bytes => {
    const { MessageType, Data } = JSON.parse(bytes.toString());
    if (MessageType === 'ForceKeepAlive') ws.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    if (MessageType === 'GeneralCommand' || MessageType === 'Playstate') {
      commands.push(Data.Name ?? Data.Command);
    }
    receiverMessages.emit(MessageType, Data);
  });
  async function receive(type: string) {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(25000)]);
    const [data] = await once(receiverMessages, type, { signal });
    return data;
  }
  const report = async (path: string, body: object) => {
    const response = await fetch(origin + '/Sessions/' + path, { method: 'POST', headers: receiverHeaders,
      body: JSON.stringify(body), signal: t.signal });
    assert.equal(response.status, 204, path);
  };
  await receive('ForceKeepAlive');
  await report('Capabilities/Full', { SupportsMediaControl: true, PlayableMediaTypes: ['Video'],
    SupportedCommands: ['SetVolume', 'SetRepeatMode', 'SetShuffleQueue'] });
  const state = { ItemId: movie.Id, MediaSourceId: movie.Id, PlaySessionId: randomUUID().replaceAll('-', ''),
    PlaybackOrder: 'Default', PlaylistItemId: 'first',
    NowPlayingQueue: ['first', 'second'].map(PlaylistItemId => ({ Id: movie.Id, PlaylistItemId })),
    PositionTicks: 15000000, CanSeek: true, IsPaused: false, VolumeLevel: 63, PlayMethod: 'DirectPlay' };
  await report('Playing', state);
  await settled();
  progress.phase = 'select the receiver from the cast menu';
  const [discovery] = await Promise.all([
    page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.origin === origin && item.request().method() === 'GET' && /\/Sessions$/iu.test(url.pathname)
        && [...url.searchParams].some(([name, value]) => name.toLowerCase() === 'controllablebyuserid' && value === fixture.userId);
    }),
    page.locator('.headerCastButton:visible').click(),
  ]);
  assert.equal(discovery.status(), 200);
  const receiver = (await discovery.json()).find((row: { Id: string }) => row.Id === session);
  assert.equal(receiver?.DeviceName, screen);
  assert.equal(receiver.Client, 'Living room');
  assert.ok(receiver.SupportedCommands.includes('SetShuffle'));
  assert.equal(receiver.PlayState.Shuffle, false);
  // The hosted action sheet renders Name and NameSubtitle in separate fields.
  await page.locator('.listItem-content:visible').filter({ hasText: screen }).filter({ hasText: receiver.Client }).click();
  progress.phase = 'observe the selected screen and its playback bar';
  // The home tab strip leaves the flexible device label no space on some
  // widths. Check the active cast glyph here and the visible name on desktop.
  await page.locator('.headerCastButton:visible').filter({ hasText: '\ue308' }).waitFor();
  await page.setViewportSize({ width: 2560, height: 1080 });
  await page.locator('.headerSelectedPlayer').filter({ hasText: screen }).waitFor();
  const bar = page.locator('.nowPlayingBar:visible');
  const toggle = bar.locator('.playPauseButton:visible').first();
  // The current hosted player puts the material icon glyph on the button.
  const icon = (value: 'pause' | 'play_arrow') => toggle.filter({ hasText: value === 'pause' ? '\ue034' : '\ue037' }).waitFor();
  await bar.locator('.nowPlayingBarText').filter({ hasText: movie.Name }).waitFor();
  await icon('pause');
  assert.deepEqual(subscriptions, ['100,800,' + session]);
  assert.deepEqual(updates[0], { name: 'SessionStarted', id: session });
  for (const enabled of [true, false]) {
    progress.phase = enabled ? 'shuffle the receiver queue' : 'restore the receiver queue';
    const [frame, reply] = await Promise.all([
      receive('GeneralCommand'),
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && item.request().method() === 'POST'
          && url.pathname.toLowerCase() === ('/emby/Sessions/' + session + '/Command').toLowerCase();
      }),
      bar.locator('.toggleShuffleButton:visible').click(),
    ]);
    assert.equal(reply.status(), 204);
    assert.deepEqual(reply.request().postDataJSON(), { Name: 'SetShuffle', Arguments: { Shuffle: enabled } });
    assert.deepEqual(frame, { Name: 'SetShuffleQueue', ControllingUserId: fixture.userId,
      Arguments: { ShuffleMode: enabled ? 'Shuffle' : 'Sorted' } });
    state.PlaybackOrder = enabled ? 'Shuffle' : 'Default';
    state.NowPlayingQueue.reverse();
    await report('Playing/Progress', state);
    await bar.locator(enabled ? '.toggleShuffleButton.toggleButton-active:visible'
      : '.toggleShuffleButton:not(.toggleButton-active):visible').waitFor();
    assert.deepEqual(updates.findLast(event => event.name !== 'TimeUpdate'), { name: 'ShuffleChange', id: session });
  }
  async function command(name: 'PlayPause' | 'Stop') {
    const [frame, reply] = await Promise.all([
      receive('Playstate'),
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && item.request().method() === 'POST'
          && url.pathname.toLowerCase() === ('/emby/Sessions/' + session + '/Playing/' + name).toLowerCase();
      }),
      (name === 'PlayPause' ? toggle : bar.locator('.stopButton:visible').first()).click(),
    ]);
    assert.equal(reply.status(), 204);
    assert.equal(frame.ControllingUserId, fixture.userId);
    assert.equal(frame.Command, name);
  }
  for (const paused of [true, false]) {
    progress.phase = paused ? 'pause on the receiver' : 'resume on the receiver';
    await command('PlayPause');
    state.IsPaused = paused;
    state.PositionTicks += 5000000;
    await report('Playing/Progress', state);
    await icon(paused ? 'play_arrow' : 'pause');
    assert.deepEqual(updates.findLast(event => event.name !== 'TimeUpdate'), { name: paused ? 'Pause' : 'Unpause', id: session });
  }
  // The hosted Web client only offers the reorderable drawer on fine pointers.
  const drawer = bar.locator('.remoteControlButton:visible');
  const queue = page.locator('.playQueueSidedrawerScroller:visible');
  const rows = queue.locator('.ordered-drop-target-y:visible');
  inspectOnFailure(async () => {
    if (page.isClosed()) return;
    const controls = await page.locator('.remoteControlButton, .playQueueSidedrawerScroller, .playQueueSidedrawerScroller .listItem, .playQueueSidedrawerScroller [data-action]')
      .evaluateAll(elements => elements.slice(0, 24).map(el => [el.className, el.getAttribute('data-action'),
        el.getBoundingClientRect().width, el.getBoundingClientRect().height])).catch(() => []);
    t.diagnostic(JSON.stringify({ controls, commands, receiverState: ws.readyState }));
  });
  async function refreshed(action: () => Promise<unknown>) {
    const [response] = await Promise.all([page.waitForResponse(item => {
      const url = new URL(item.url());
      return url.origin === origin && item.request().method() === 'GET'
        && url.pathname.toLowerCase() === '/emby/sessions/playqueue' && url.searchParams.get('Id') === session;
    }), action()]);
    assert.equal(response.status(), 200);
    const data = await response.json();
    assert.equal(data.TotalRecordCount, state.NowPlayingQueue.length);
    assert.deepEqual(data.Items.map(({ Id, PlaylistItemId }: { Id: string; PlaylistItemId: string }) =>
      ({ Id, PlaylistItemId })), state.NowPlayingQueue);
    assert.ok(data.Items.every((item: { Path?: string }) => !item.Path));
    await rows.nth(state.NowPlayingQueue.length - 1).waitFor();
    await rows.nth(state.NowPlayingQueue.length).waitFor({ state: 'hidden' });
    assert.equal(await rows.count(), state.NowPlayingQueue.length);
    // Both copies have the same title and the video drawer has no current
    // track glyph. Let the virtual list paint the reply before clicking it.
    await queue.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  async function edit(Name: string, args: Record<string, string>, action: () => Promise<void>) {
    const [frame, reply] = await Promise.all([
      receive('GeneralCommand'),
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && item.request().method() === 'POST'
          && url.pathname.toLowerCase() === ('/emby/Sessions/' + session + '/Command').toLowerCase();
      }),
      action(),
    ]);
    assert.equal(reply.status(), 204);
    assert.equal(reply.request().postDataJSON().Name, Name);
    assert.deepEqual(frame, { Name, ControllingUserId: fixture.userId, Arguments: args });
  }
  progress.phase = 'read the remote queue in the desktop side drawer';
  await refreshed(() => drawer.click());
  progress.phase = 'select the second occurrence of the same movie';
  await edit('SetCurrentPlaylistItem', { PlaylistItemId: 'second' }, () => rows.nth(1).locator('.listItemBody').click());
  state.PlaylistItemId = 'second';
  state.PositionTicks = 0;
  await refreshed(() => report('Playing', state));
  assert.deepEqual(updates.findLast(event => event.name !== 'TimeUpdate'), { name: 'PlaybackStart', id: session });
  progress.phase = 'drag the current occurrence before the first copy';
  await edit('MovePlaylistItem', { PlaylistItemId: 'second', NewIndex: '0' }, () =>
    rows.nth(1).locator('.dragHandle:visible').dragTo(rows.first(), { targetPosition: { x: 25, y: 5 } }));
  state.NowPlayingQueue.reverse();
  await refreshed(() => report('Playing/Progress', state));
  assert.deepEqual(updates.findLast(event => event.name !== 'TimeUpdate'), { name: 'PlaylistItemMove', id: session });
  progress.phase = 'remove the other copy without stopping playback';
  await edit('RemoveFromPlaylist', { PlaylistItemIds: 'first' }, () =>
    rows.nth(1).locator('[data-action="removefromplayqueue"]').click());
  state.NowPlayingQueue.pop();
  await refreshed(() => report('Playing/Progress', state));
  assert.deepEqual(updates.findLast(event => event.name !== 'TimeUpdate'), { name: 'PlaylistItemRemove', id: session });
  await drawer.click();
  await queue.waitFor({ state: 'hidden' });
  await icon('pause');
  progress.phase = 'close remote playback';
  await command('Stop');
  await report('Playing/Stopped', state);
  await bar.waitFor({ state: 'hidden' });
  assert.deepEqual(updates.at(-1), { name: 'PlaybackStop', id: session });
  assert.ok(updates.every(row => row.name === 'TimeUpdate' || row.id === session));
  await check();
});
