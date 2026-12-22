import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Page, Response } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web opens scanned albums and uses the permitted image route for each viewer', {
  timeout: 240000,
}, async t => {
  let step = 'sign in';
  const traces = new Map<string, Response[]>();
  t.after(() => t.diagnostic(JSON.stringify({ step, requests: Array.from(traces.values(), rows =>
    rows.map(row => [new URL(row.url()).pathname, row.status()])) })));
  const { fixture, page, signIn, check } = await administrator(t, async source => {
    const user = await (await source.administratorRequest('/Users/' + source.userId)).json();
    assert.equal((await source.administratorRequest('/Users/' + source.userId + '/Policy', {
      method: 'POST', body: { ...user.Policy, EnableContentDownloading: true },
    })).status, 204);
  }, 'photos', (tab, id) => {
    const rows: Response[] = [];
    traces.set(id, rows);
    tab.on('response', response => {
      if (/^\/Items(?:$|\/[^/]+\/(?:Download|File|Images\/Primary)$)/iu.test(new URL(response.url()).pathname)
        && response.request().method() === 'GET') rows.push(response);
    });
  });
  const media = fixture.media;
  assert.ok(media?.item);
  const album = media.item.Id;
  const listing = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items?' + new URLSearchParams({
    ParentId: album, SortBy: 'SortName', IncludeItemTypes: 'Photo', Fields: 'Width,Height',
  }));
  assert.equal(listing.status, 200);
  const photos: Array<{ Id: string; Name: string; Width: number; Height: number; ImageTags: { Primary: string } }> =
    (await listing.json()).Items;
  assert.deepEqual(photos.map(item => [item.Name, item.Width, item.Height]), [['Aerial', 256, 192], ['Bay', 512, 64]]);
  assert.ok(photos.every(item => item.ImageTags.Primary));

  async function view(tab: Page, id: string, downloads: boolean) {
    const policy = downloads ? 'downloads' : 'images';
    const rows = traces.get(id)!;
    const paint = () => tab.evaluate(() =>
      new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    step = policy + ' library';
    const library = tab.locator('#indexPage a[aria-label="Web Photos"]');
    await library.waitFor();
    await paint();
    await library.click();
    step = policy + ' album';
    const folder = tab.locator('.page:not(.hide) .card[data-id="' + album + '"] .cardText a[title="Coastal walks"]').first();
    await folder.waitFor();
    await paint();
    await folder.click();
    const card = (index: number) => tab.locator('.page:not(.hide) .card[data-id="' + photos[index]!.Id + '"]').first();
    step = policy + ' stills';
    await Promise.all([card(0).waitFor(), card(1).waitFor()]);
    await paint();
    await card(0).locator('.cardOverlayContainer').click();
    async function showControls() {
      // The first movement only establishes the slideshow's pointer origin.
      // The next one must move at least ten CSS pixels to reveal its controls.
      await tab.mouse.move(640, 450);
      await tab.mouse.move(930, 390, { steps: 6 });
    }
    for (const [index, photo] of photos.entries()) {
      step = policy + ' ' + photo.Name;
      if (index) {
        await showControls();
        await tab.locator('.btnSlideshowNext:visible').click();
      }
      const active = tab.locator('.slideshowSwiperContainer .swiper-slide-active[data-itemid="' + photo.Id + '"] img.swiper-slide-img');
      await active.waitFor();
      const image = await active.evaluate(async element => {
        const node = element as HTMLImageElement;
        await node.decode();
        const url = new URL(node.currentSrc);
        return { width: node.naturalWidth, height: node.naturalHeight, origin: url.origin, path: url.pathname };
      });
      const path = '/Items/' + photo.Id + (downloads ? '/Download' : '/Images/Primary');
      assert.deepEqual(image, { width: photo.Width, height: photo.Height, origin: fixture.origin, path });
      const data = rows.find(row => new URL(row.url()).pathname === path && row.status() === 200);
      assert.ok(data, path);
      if (downloads) {
        const file = media!.files[photo.Name + '.png']!;
        const bytes = await data.body();
        assert.equal(bytes.length, file.bytes);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
      }
    }
    await showControls();
    await tab.locator('.btnSlideshowExit:visible').click();
    await tab.locator('.slideshowSwiperContainer').waitFor({ state: 'detached' });
    await card(1).waitFor();
    if (!downloads) assert.equal(rows.some(row => /\/(?:Download|File)$/iu.test(new URL(row.url()).pathname)), false);
  }
  await view(page, fixture.userId, true);
  step = 'create viewer';
  const password = randomUUID();
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Gallery', Password: password } });
  assert.equal(created.status, 200);
  const guest = await created.json();
  assert.equal(guest.Policy.IsAdministrator, false);
  assert.equal((await fixture.administratorRequest('/Users/' + guest.Id + '/Policy', {
    method: 'POST', body: { ...guest.Policy, EnableContentDownloading: false },
  })).status, 204);
  const { page: restricted } = await signIn(guest.Name, password, guest.Id);
  await view(restricted, guest.Id, false);
  step = 'complete';
  check({ album, images: photos.length, viewers: traces.size });
});
