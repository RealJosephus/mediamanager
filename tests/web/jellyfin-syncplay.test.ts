import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

type Event = { type: string; group: string; entry?: string; position?: number; item?: string; state?: string; reason?: string };
type Activity = { frames: Event[]; responses: string[]; ready: Array<{ position: number; playing: boolean }> };
const key = (id: string) => typeof id === 'string' ? id.replaceAll('-', '').toLowerCase() : '';

function observe(page: Page, activity: Activity) {
  page.on('request', request => {
    if (request.method() !== 'POST' || !/^\/SyncPlay\/Ready$/iu.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON();
    activity.ready.push({ position: Number(body.PositionTicks), playing: body.IsPlaying });
  });
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (/^\/(?:SyncPlay\/|GetUtcTime$|Sessions\/Playing|Videos\/|Items\/[^/]+\/PlaybackInfo)/iu.test(path)) {
      activity.responses.push(path + ' ' + response.status());
    }
  });
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    let frame;
    try { frame = JSON.parse(payload.toString()); } catch { return; }
    const message = frame?.Data;
    if (!message || typeof message.GroupId !== 'string') return;
    if (frame.MessageType === 'SyncPlayCommand') {
      activity.frames.push({ type: message.Command, group: key(message.GroupId), entry: key(message.PlaylistItemId),
        position: Number(message.PositionTicks) });
    } else if (frame.MessageType === 'SyncPlayGroupUpdate') {
      const current = message.Type === 'PlayQueue' ? message.Data.Playlist[message.Data.PlayingItemIndex] : undefined;
      activity.frames.push({ type: message.Type, group: key(message.GroupId),
        ...(message.Type === 'StateUpdate' && { state: message.Data.State, reason: message.Data.Reason }),
        ...(current && { entry: key(current.PlaylistItemId), item: key(current.ItemId) }) });
    }
  }));
}

async function picture(page: Page, paused: boolean, after: number) {
  await page.waitForFunction(({ paused, after }) => {
    const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
    return video && !video.error && !video.ended && !video.seeking && video.paused === paused
      && video.readyState >= 2 && video.videoWidth > 0 && video.currentTime >= after;
  }, { paused, after });
  return page.locator('video.htmlvideoplayer').evaluate((video: HTMLVideoElement) => ({
    time: video.currentTime, width: video.videoWidth, height: video.videoHeight,
  }));
}

async function menu(page: Page) {
  await page.getByRole('button', { name: 'SyncPlay', exact: true }).click();
  const panel = page.locator('#app-sync-play-menu');
  await panel.waitFor();
  return panel;
}

async function control(page: Page, button: 'btnPause' | 'btnFastForward') {
  await page.mouse.move(400, 330);
  await page.mouse.move(480, 360, { steps: 4 });
  await page.locator('#videoOsdPage:visible .' + button).click();
}

test('two Jellyfin Web users create, join and control a SyncPlay movie through the production server', {
  timeout: 300000,
}, async t => {
  const traces = new Map<string, Activity>();
  let step = 'sign in';
  const { fixture, page: owner, signIn, check } = await administrator(t, undefined, true, (page, id) => {
    const activity: Activity = { frames: [], responses: [], ready: [] };
    traces.set(id, activity);
    observe(page, activity);
    page.on('pageerror', () => t.diagnostic(JSON.stringify({ step, ready: activity.ready.slice(-6), frames: activity.frames.slice(-4),
      responses: activity.responses.slice(-6) })));
  });
  const media = fixture.media;
  assert.ok(media?.item);
  const movie = media.item.Id;
  const password = randomUUID();
  fixture.secrets.add(password);
  const account = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Guest', Password: password } });
  assert.equal(account.status, 200);
  const guest = await account.json();
  assert.equal(guest.Policy.IsAdministrator, false);
  assert.equal((await fixture.administratorRequest('/Users/' + guest.Id + '/Policy', {
    method: 'POST', body: { ...guest.Policy, SyncPlayAccess: 'JoinGroups' },
  })).status, 204);
  const { page: member } = await signIn(guest.Name, password, guest.Id);
  const participants = [owner, member];
  const leader = traces.get(fixture.userId)!, follower = traces.get(guest.Id)!;
  step = 'create';
  t.after(() => t.diagnostic(JSON.stringify({ step, leader, follower })));

  const response = (page: Page, path: string, method = 'POST') => page.waitForResponse(r => {
    const url = new URL(r.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === path.toLowerCase() && r.request().method() === method;
  });
  async function submit(page: Page, action: string, click: () => Promise<void>, expected = 204) {
    const [result] = await Promise.all([response(page, '/SyncPlay/' + action), click()]);
    assert.equal(result.status(), expected, action);
    return result;
  }

  const create = await menu(owner);
  const created = await submit(owner, 'New', () => create.getByText('Create a new group', { exact: true }).click(), 200);
  const group = await created.json();
  assert.equal(group.State, 'Idle');
  assert.deepEqual(group.Participants, [fixture.username]);
  const id = key(group.GroupId);
  assert.match(id, /^[\da-f]{32}$/u);
  const frame = async (side: Activity, type: string, from = 0, matchFrame: (event: Event) => boolean = () => true) => {
    const deadline = Date.now() + 12000;
    do {
      const match = side.frames.slice(from).find(event => event.group === id && event.type === type && matchFrame(event));
      if (match) return match;
      await delay(50, undefined, { signal: t.signal });
    } while (Date.now() < deadline);
    throw new Error('Missing SyncPlay ' + type + ' during ' + step);
  };
  await frame(leader, 'GroupJoined');
  step = 'join';
  const join = await menu(member);
  await join.getByText(group.GroupName, { exact: true }).waitFor();
  assert.equal(await join.getByText('Create a new group', { exact: true }).count(), 0);
  const joined = await submit(member, 'Join', () => join.getByRole('button', { name: 'Join group' }).click());
  assert.equal(key(joined.request().postDataJSON().GroupId), id);
  await Promise.all([frame(leader, 'UserJoined'), frame(follower, 'GroupJoined')]);
  const info = async () => {
    const read = await fixture.administratorRequest('/SyncPlay/' + group.GroupId);
    assert.equal(read.status, 200);
    return read.json();
  };
  assert.deepEqual((await info()).Participants.sort(), [fixture.username, guest.Name].sort());

  step = 'decode';
  await owner.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
  await owner.locator('.page:not(.hide) .card[data-id="' + movie + '"] .cardText a[title="' + media.name + '"]').first().click();
  const [startOwner, startGuest, queue] = await Promise.all([
    response(owner, '/Sessions/Playing'), response(member, '/Sessions/Playing'),
    submit(owner, 'SetNewQueue', () => owner.locator('#itemDetailPage:visible .btnPlay').click()),
  ]);
  assert.deepEqual(queue.request().postDataJSON().PlayingQueue, [movie]);
  for (const started of [startOwner, startGuest]) {
    assert.equal(started.status(), 204);
    const report = started.request().postDataJSON();
    assert.equal(report.ItemId, movie);
    assert.equal(report.PlayMethod, 'DirectPlay');
  }
  const both = (paused: boolean, after: number) => Promise.all(participants.map(page => picture(page, paused, after)));
  // Jellyfin Web's schedulePause may seek again after the 500 ms player
  // event deadline. Do not send another command while that seek or a Ready
  // acknowledgement from either player can still refer to the old position.
  const settledPause = async (target: number) => {
    const deadline = Date.now() + 12000;
    let unchangedSince = 0, last = '';
    do {
      const videos = await Promise.all(participants.map(page => page.locator('video.htmlvideoplayer')
        .evaluate((video: HTMLVideoElement) => ({ time: video.currentTime, paused: video.paused,
          ready: video.readyState, seeking: video.seeking, failed: !!video.error }))));
      const sides = [leader, follower];
      const stable = videos.every(v => v.paused && !v.seeking && !v.failed && v.ready >= 3 && Math.abs(v.time - target) < 0.5)
        && sides.every(side => side.ready.length === side.responses.filter(r => /^\/SyncPlay\/Ready 204$/iu.test(r)).length);
      const snapshot = JSON.stringify([videos, sides.map(side => [side.frames.length, side.ready.length])]);
      if (!stable || snapshot !== last) unchangedSince = Date.now();
      else if (Date.now() - unchangedSince > 500) return;
      last = snapshot;
      await delay(50, undefined, { signal: t.signal });
    } while (Date.now() < deadline);
    throw new Error('Unsettled SyncPlay pause during ' + step + ' at ' + target + ': ' + last);
  };
  const decoded = await both(false, 3);
  assert.equal(decoded[0].width, decoded[1].width);
  assert.equal(decoded[0].height, decoded[1].height);
  const entries = await Promise.all([frame(leader, 'PlayQueue'), frame(follower, 'PlayQueue')]);
  assert.ok(entries[0].entry && entries[0].entry === entries[1].entry);
  assert.ok(entries.every(item => item.item === key(movie)));
  for (const side of [leader, follower]) {
    assert.equal((await frame(side, 'Unpause')).entry, entries[0].entry);
    assert.ok(side.responses.some(value => /^\/SyncPlay\/Ready 204$/iu.test(value)));
    assert.ok(side.responses.some(value => /^\/Videos\/[^/]+\/stream(?:\.\w+)? 20[06]$/iu.test(value)));
  }

  step = 'pause from guest';
  let marks = [leader.frames.length, follower.frames.length];
  await submit(member, 'Pause', () => control(member, 'btnPause'));
  const pauses = await Promise.all([frame(leader, 'Pause', marks[0]), frame(follower, 'Pause', marks[1])]);
  assert.equal(pauses[0].position, pauses[1].position);
  await settledPause(Number(pauses[0].position) / 10000000);
  const paused = await both(true, 1);
  assert.ok(Math.abs(paused[0].time - paused[1].time) < 1, JSON.stringify(paused));
  await Promise.all([leader, follower].map((side, i) => frame(side, 'StateUpdate', marks[i],
    event => event.state === 'Paused' && event.reason === 'Pause')));
  step = 'seek while paused';
  marks = [leader.frames.length, follower.frames.length];
  const seek = await submit(owner, 'Seek', () => control(owner, 'btnFastForward'));
  const position = Number(seek.request().postDataJSON().PositionTicks);
  assert.ok(position > (paused[0].time + 2) * 10000000);
  const seekFrames = await Promise.all([frame(leader, 'Seek', marks[0]), frame(follower, 'Seek', marks[1])]);
  assert.ok(seekFrames.every(event => event.position === position && event.entry === entries[0].entry));
  // Web temporarily plays and pauses during a seek. A paused element can
  // precede the group's acknowledgement that both clients reached the cue.
  await Promise.all([leader, follower].map(async (side, i) => {
    await frame(side, 'StateUpdate', marks[i], event => event.state === 'Waiting' && event.reason === 'Seek');
    await frame(side, 'Pause', marks[i], event => event.entry === entries[0].entry && event.position === position);
    await frame(side, 'StateUpdate', marks[i], event => event.state === 'Paused' && event.reason === 'Ready');
  }));
  assert.equal((await info()).State, 'Paused');
  await settledPause(position / 10000000);
  const sought = await both(true, position / 10000000 - 0.5);
  assert.ok(sought.every(video => Math.abs(video.time - position / 10000000) < 1), JSON.stringify(sought));
  step = 'resume together';
  marks = [leader.frames.length, follower.frames.length];
  await submit(owner, 'Unpause', () => control(owner, 'btnPause'));
  await Promise.all([frame(leader, 'Unpause', marks[0]), frame(follower, 'Unpause', marks[1])]);
  const resumed = await both(false, position / 10000000 + 2);
  assert.equal((await info()).State, 'Playing');

  step = 'leave';
  for (const page of [member, owner]) {
    const [stop] = await Promise.all([response(page, '/Sessions/Playing/Stopped'), page.goBack()]);
    assert.equal(stop.status(), 204);
    assert.equal(stop.request().postDataJSON().ItemId, movie);
    const leave = await menu(page);
    await submit(page, 'Leave', () => leave.getByRole('button', { name: 'Leave group' }).click());
    await frame(page === member ? follower : leader, 'GroupLeft');
    if (page === member) {
      await frame(leader, 'UserLeft');
      assert.deepEqual((await info()).Participants, [fixture.username]);
    }
  }
  const final = await fixture.administratorRequest('/SyncPlay/List');
  assert.equal(final.status, 200);
  assert.deepEqual(await final.json(), []);
  step = 'verified';
  check({ group: id, movie, decoded, paused, sought, resumed });
});
