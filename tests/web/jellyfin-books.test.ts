import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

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
