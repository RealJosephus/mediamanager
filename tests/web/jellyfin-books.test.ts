import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web seeks a scanned audio book and resumes the same recording after signing in again', {
  timeout: 240000,
}, async t => {
  const actions: Array<[string, number]> = [];
  let step = 'sign in';
  t.after(() => t.diagnostic(JSON.stringify({ step, actions })));
  const { fixture, page, signIn, check } = await administrator(t, undefined, 'spoken', tab => tab.on('response', response => {
    const url = new URL(response.url());
    if (/^\/(?:Items|UserItems|Users\/[^/]+\/Items|Audio|Sessions\/Playing)(?:\/|$)/iu.test(url.pathname)) {
      actions.push([url.pathname, response.status()]);
    }
  }));
  const media = fixture.media;
  assert.ok(media?.item && typeof media.item.ParentId === 'string');
  const track = media.item.Id, folder = media.item.ParentId;
  const delivery = '/audio/' + track.toLowerCase() + '/universal';
  const route = (tab: Page, suffix: string, method = 'GET') => tab.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === suffix.toLowerCase() && response.request().method() === method;
  });
  const clock = (tab: Page, minimum: number) => tab.waitForFunction(({ delivery, minimum }) => {
    const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
    return audio && audio.currentSrc && !audio.error && !audio.paused && audio.readyState >= 2 &&
      new URL(audio.currentSrc).pathname.toLowerCase() === delivery && Math.abs(audio.duration - 1200) < 0.1 &&
      audio.currentTime > minimum && audio.currentTime < minimum + 15;
  }, { delivery, minimum });
  async function play(tab: Page, saved: number) {
    // The original desktop bar hides Stop at and below its 80em breakpoint.
    await tab.setViewportSize({ width: 1440, height: 900 });
    step = 'open spoken shelf at ' + saved;
    await tab.locator('#indexPage a[aria-label="Spoken Shelf"]').click();
    const card = (id: string) => tab.locator('.page:not(.hide) .card[data-id="' + id + '"] .cardText a:visible').first();
    step = 'open native folder';
    await card(folder).click();
    step = 'open original recording';
    const [response] = await Promise.all([route(tab, '/Items/' + track), card(track).click()]);
    assert.equal(response.status(), 200);
    const details = await response.json();
    assert.equal(details.Type, 'AudioBook');
    assert.equal(details.MediaType, 'Audio');
    assert.equal(details.UserData.PlaybackPositionTicks, saved);
    assert.equal(details.UserData.Played, false);
    assert.equal(details.SupportsResume, undefined);
    const button = tab.locator('#itemDetailPage:visible .btnPlay:visible').first();
    await button.waitFor();
    assert.equal(await button.getAttribute('title'), saved ? 'Resume' : 'Play');
    step = 'decode original recording at ' + saved;
    const [stream, started] = await Promise.all([route(tab, delivery), route(tab, '/Sessions/Playing', 'POST'),
      clock(tab, saved / 10000000), button.click()]);
    assert.ok([200, 206].includes(stream.status()));
    assert.match(stream.headers()['content-type']!, /^audio\/flac\b/iu);
    assert.equal(started.status(), 204);
    assert.equal(started.request().postDataJSON().ItemId, track);
    const original = await fetch(stream.url(), { headers: { Range: 'bytes=0-' }, redirect: 'error', signal: t.signal });
    assert.equal(original.status, 206);
    assert.equal(createHash('sha256').update(Buffer.from(await original.arrayBuffer())).digest('hex'),
      media!.files['01 - Timberline.flac']!.sha256);
  }
  async function stop(tab: Page) {
    step = 'stop and verify stored playback time';
    const [end] = await Promise.all([route(tab, '/Sessions/Playing/Stopped', 'POST'), tab.locator('.stopButton:visible').first().click()]);
    assert.equal(end.status(), 204);
    const report = end.request().postDataJSON();
    assert.equal(report.ItemId, track);
    const rows = await fixture.savedUserData(track);
    assert.ok(rows.length && rows.every(row => !row.Played && row.PlaybackPositionTicks === BigInt(report.PositionTicks)));
    return Number(report.PositionTicks);
  }
  await play(page, 0);
  step = 'seek past the minimum book resume threshold';
  const slider = page.locator('.nowPlayingBarPositionSlider:visible');
  const bounds = await slider.boundingBox();
  assert.ok(bounds && bounds.width > 100);
  await slider.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
  await clock(page, 595);
  const saved = await stop(page);
  assert.ok(saved > 5950000000 && saved < 6100000000);
  step = 'fresh profile';
  const restored = await signIn(fixture.username, fixture.password, fixture.userId, true);
  await play(restored.page, saved);
  await clock(restored.page, saved / 10000000 + 1);
  assert.ok(await stop(restored.page) > saved);
  step = 'complete';
  check({ track, folder, saved });
});

test('Jellyfin Web turns the pages of a scanned PDF and resumes the same reader after a fresh login', {
  timeout: 240000,
}, async t => {
  let step = 'sign in';
  const actions: Array<[string, number]> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, actions })));
  const { fixture, page, signIn, check } = await administrator(t, async source => {
    const user = await (await source.administratorRequest('/Users/' + source.userId)).json();
    assert.equal((await source.administratorRequest('/Users/' + source.userId + '/Policy', {
      method: 'POST', body: { ...user.Policy, EnableContentDownloading: true },
    })).status, 204);
  }, 'books', tab => tab.on('response', response => {
    const url = new URL(response.url());
    if (/^\/(?:Items|Sessions\/Playing)(?:\/|$)/iu.test(url.pathname)) actions.push([url.pathname, response.status()]);
  }));
  const media = fixture.media;
  assert.ok(media?.item);
  const item = media.item.Id, path = '/Items/' + item;
  const file = media.files[media.name + '.pdf']!;
  const password = randomUUID();
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Another reader', Password: password } });
  assert.equal(created.status, 200);
  const observer = (await created.json()).Id;

  async function inspect(user: string) {
    const read = await fixture.administratorRequest('/Users/' + user + path);
    assert.equal(read.status, 200);
    const detail = await read.json();
    assert.equal(detail.RunTimeTicks, 30000);
    return detail.UserData;
  }

  async function color(tab: Page, channel: number) {
    await tab.waitForFunction(expected => {
      const canvas = document.querySelector<HTMLCanvasElement>('#pdfPlayer #container canvas');
      if (!canvas || canvas.height < 400 || canvas.width < 300) return false;
      const pixel = canvas.getContext('2d')?.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
      return pixel && pixel[3] === 255 && [0, 1, 2].every(i => i === expected ? pixel[i]! > 245 : pixel[i]! < 10);
    }, channel);
  }

  async function open(tab: Page, position: number) {
    step = 'open library at ' + position;
    await tab.locator('#indexPage a[aria-label="Web Books"]').click();
    const card = tab.locator('.page:not(.hide) .card[data-id="' + item + '"] .cardText a[title="Coastal Atlas"]').first();
    step = 'open book details at ' + position;
    const [details] = await Promise.all([
      tab.waitForResponse(row => new URL(row.url()).pathname.toLowerCase() === path.toLowerCase() && row.request().method() === 'GET'),
      card.click(),
    ]);
    assert.equal(details.status(), 200);
    const detail = await details.json();
    assert.equal(detail.UserData.PlaybackPositionTicks, position);
    assert.equal(detail.UserData.Played, false);
    assert.equal(detail.CanDownload, true);
    step = 'download PDF at ' + position;
    const [download] = await Promise.all([
      tab.waitForResponse(row => new URL(row.url()).pathname.toLowerCase() === path.toLowerCase() + '/download'
        && row.request().method() === 'GET'),
      tab.locator('#itemDetailPage:visible .btnPlay:visible').first().click(),
    ]);
    assert.equal(download.status(), 200);
    const bytes = await download.body();
    assert.equal(bytes.length, file.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    step = 'first rendered page at ' + position;
    await color(tab, position / 10000);
  }

  async function command(tab: Page, key: 'ArrowRight' | 'ArrowLeft' | 'Escape', position: number) {
    step = key + ' at ' + position;
    const endpoint = key === 'Escape' ? '/sessions/playing/stopped' : '/sessions/playing/progress';
    const [report] = await Promise.all([
      tab.waitForResponse(row => new URL(row.url()).pathname.toLowerCase() === endpoint && row.request().method() === 'POST'
        && row.request().postDataJSON().PositionTicks === position),
      tab.keyboard.press(key),
    ]);
    assert.equal(report.status(), 204);
    assert.equal(report.request().postDataJSON().ItemId, item);
    if (key === 'Escape') await tab.locator('#pdfPlayer').waitFor({ state: 'detached' });
    else await color(tab, position / 10000);
  }

  const other = await inspect(observer);
  await open(page, 0);
  await command(page, 'ArrowRight', 10000);
  await command(page, 'ArrowRight', 20000);
  await command(page, 'ArrowLeft', 10000);
  await command(page, 'Escape', 10000);
  const saved = await fixture.savedUserData(item);
  assert.ok(saved.length > 0 && saved.every(row => row.PlaybackPositionTicks === 10000n && row.Played === false));
  assert.equal((await inspect(fixture.userId)).PlaybackPositionTicks, 10000);
  step = 'sign in with an empty browser profile';
  const { page: restored } = await signIn(fixture.username, fixture.password, fixture.userId, true);
  await open(restored, 10000);
  await command(restored, 'ArrowRight', 20000);
  await command(restored, 'Escape', 20000);
  assert.equal((await inspect(fixture.userId)).PlaybackPositionTicks, 20000);
  assert.deepEqual(await inspect(observer), other);
  step = 'complete';
  check({ item, renderedPages: [1, 2, 3, 2, 2, 3], readers: 2 });
});
