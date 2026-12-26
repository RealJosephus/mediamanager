import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { embyRegistrationPolicy, signInHostedServer, trackEmbyView } from './fixtures/emby-connection.mts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

type Device = { Id: string; Name: string; CustomName?: string; ReportedDeviceId: string };

async function dashboard(t: TestContext, { populated = false, hasTouch = true } = {}) {
  const fixture = await createWebServerFixture({ signal: t.signal, legacyAuthorization: false, populated });
  let web: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let handle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const progress = { phase: 'register second screen' };
  let inspect: (() => Promise<void>) | undefined;
  const actions: string[] = [];
  t.after(async () => {
    t.diagnostic(JSON.stringify({ phase: progress.phase, actions }));
    if (inspect && progress.phase !== 'check session and browser') {
      t.diagnostic(JSON.stringify({ pageErrors, failed: requests.filter(row => row.failure || Number(row.status) >= 400),
        consolePaths: consoleErrors.map(row => row.path) }));
      await inspect();
    }
    try { await handle?.close(); } finally {
      try { await web?.close(); } finally { await fixture.close(); }
    }
  });
  const { origin, userId, username, password, administratorRequest } = fixture;
  const operator = await administratorRequest('/Users/' + userId);
  assert.equal(operator.status, 200);
  assert.equal((await administratorRequest('/Users/' + userId + '/Policy', {
    method: 'POST', body: { ...(await operator.json()).Policy, IsAdministrator: true, EnableLiveTvAccess: false },
  })).status, 204);
  const reported = randomUUID(), screen = 'Loft screen';
  const declaration = 'MediaBrowser Client="Living room", Device="' + screen + '", DeviceId="' + reported + '", Version="1"';
  const login = await fetch(origin + '/Users/AuthenticateByName', {
    method: 'POST', headers: { Authorization: declaration, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: username, Pw: password }), signal: t.signal,
  });
  assert.equal(login.status, 200);
  const { AccessToken, SessionInfo } = await login.json();
  fixture.secrets.add(AccessToken);
  const receiverHeaders = { Authorization: declaration + ', Token="' + AccessToken + '"', 'Content-Type': 'application/json' };
  const client = web = await serveWebClient((await embyWebInputs()).runtime);
  const supply = await browserInputs();
  const browser = handle = await chromium.launch({ executablePath: supply.executable, headless: true });
  assert.equal(browser.version(), supply.browserVersion);
  const page = await browser.newPage({ locale: 'en-US', hasTouch, viewport: { width: 1280, height: 900 } });
  const subscriptions: string[] = [], updates: { name: string; id?: string }[] = [];
  page.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('SessionEventsStart')) return;
      const { MessageType, Data } = JSON.parse(payload);
      if (MessageType === 'SessionEventsStart') { subscriptions.push(Data); actions.push(MessageType); }
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('SessionEvents')) return;
      const { MessageType, Data } = JSON.parse(payload);
      if (MessageType === 'SessionEvents') {
        updates.push({ name: Data.EventName, id: Data.SessionInfo?.Id });
        actions.push(MessageType + ' ' + Data.EventName);
      }
    });
  });
  await page.context().grantPermissions(['notifications'], { origin: client.origin });
  page.setDefaultTimeout(40000);
  const requests: { method: string; origin: string; path: string; status?: number; failure?: string }[] = [];
  const pageErrors: string[] = [], consoleErrors: { text: string; origin: string; path: string }[] = [];
  const location = (value: string) => {
    const url = new URL(value);
    return { origin: url.origin, path: url.pathname };
  };
  page.on('pageerror', error => pageErrors.push(error.name));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    consoleErrors.push({ text: message.text(), ...(/^https?:\/\//u.test(url) ? location(url) : { origin: '', path: '' }) });
  });
  page.on('requestfailed', item => requests.push({ ...location(item.url()), method: item.method(), failure: item.failure()?.errorText }));
  page.on('response', item => {
    const entry = { ...location(item.url()), method: item.request().method(), status: item.status() };
    requests.push(entry);
    if (entry.origin === origin && /\/(?:Devices|Sessions)\b/iu.test(entry.path)) actions.push([entry.method, entry.path, entry.status].join(' '));
  });
  const settled = trackEmbyView(page, origin, /\/(?:Devices(?:\/Info|\/Options)?|Views|ThemeMedia)$/iu);
  const reply = (path: string, method = 'GET') => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === origin && item.request().method() === method && url.pathname.toLowerCase() === '/emby/devices' + path;
  });
  progress.phase = 'administrator login';
  await page.goto(client.origin + '/index.html');
  await signInHostedServer(page, origin + '/emby', username, password);
  async function check() {
    progress.phase = 'check session and browser';
    const who = await fetch(origin + '/Users/Me', { signal: t.signal, headers: receiverHeaders });
    assert.equal(who.status, 200);
    assert.equal((await who.json()).Id, userId);
    assertWebObservationsClean({ fixture, client, pageErrors, requests, ...embyRegistrationPolicy(requests, consoleErrors) });
  }
  return { fixture, origin, page, settled, progress, reply, reported, screen, administratorRequest, check,
    receiverHeaders, subscriptions, updates, session: String(SessionInfo.Id),
    inspectOnFailure(action: () => Promise<void>) { inspect = action; } };
}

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
    const [list] = await Promise.all([reply(''), navigate('?serverId=' + fixture.source.serverId)]);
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
    const [info, options] = await Promise.all([reply('/info'), reply('/options'), navigate('/device.html?id=' + row.Id)]);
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
    const [answer] = await Promise.all([reply('/options', 'POST'), form.locator('button[type="submit"]').click()]);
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
  async function receive(type: string) {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(25000)]);
    for (;;) {
      const [bytes] = await once(ws, 'message', { signal });
      const { MessageType, Data } = JSON.parse(bytes.toString());
      if (MessageType === type) return Data;
    }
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
    t.diagnostic(JSON.stringify({ controls }));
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
