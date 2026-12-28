import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Locator, Page, Response } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

interface View { Id: string; Name: string; CollectionType?: string }

test('Jellyfin Web restores a viewer’s home and distinguishes library defaults from device-local navigation', {
  timeout: 240000,
}, async t => {
  const name = 'Home viewer', password = randomUUID();
  let id = '';
  const { fixture, client, signIn, userRequest: otherRequest, check } = await administrator(t, async server => {
    server.secrets.add(password);
    const created = await server.administratorRequest('/Users/New', { method: 'POST', body: { Name: name, Password: password } });
    assert.equal(created.status, 200);
    const viewer = await created.json();
    id = viewer.Id;
    assert.equal((await server.administratorRequest('/Users/' + id + '/Policy', {
      method: 'POST', body: { ...viewer.Policy, EnableAllFolders: true },
    })).status, 204);
    const movie = server.media!.item!.Id;
    assert.equal((await server.administratorRequest('/Collections?Name=Double%20Bill&Ids=' + movie, { method: 'POST' })).status, 200);
    assert.equal((await server.administratorRequest('/Playlists', { method: 'POST',
      body: { Name: 'Home watchlist', MediaType: 'Video', UserId: id, Ids: [movie], IsPublic: false } })).status, 200);
  }, true);
  const movie = fixture.media!.item!.Id;
  const { page, views, userRequest, deviceId } = await signIn(name, password, id);
  const read = async (path: string, request = userRequest) => {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const display = (user: string) => '/DisplayPreferences/usersettings?client=emby&userId=' + user;
  const latest = (user: string, parent?: string) => '/Users/' + user + '/Items/Latest?IncludeItemTypes=Movie'
    + (parent ? '&ParentId=' + parent : '');
  const ids = (rows: View[]) => rows.map(row => row.Id);
  const sibling = async () => ({
    layout: (await read(display(fixture.userId), otherRequest)).CustomPrefs,
    libraries: ids((await read('/UserViews', otherRequest)).Items),
    configuration: (await read('/Users/Me', otherRequest)).Configuration,
    latest: ids(await read(latest(fixture.userId), otherRequest)),
  });
  const before = await sibling();
  assert.deepEqual(before.latest, [movie]);
  const initial: View[] = (await views!.json()).Items;
  const movies = initial.find(v => v.CollectionType === 'movies');
  const playlist = initial.find(v => v.CollectionType === 'playlists');
  const collection = initial.find(v => v.CollectionType === 'boxsets');
  assert.ok(movies && playlist && collection, JSON.stringify(initial.map(({ Name, CollectionType }) => [Name, CollectionType])));
  const title = page.locator('#indexPage .homeSectionsContainer .card[data-id="' + movie + '"]');
  await title.first().waitFor({ state: 'visible' });
  assert.deepEqual(ids(await read(latest(id))), [movie]);
  for (const kind of ['FavoriteItems', 'PlayedItems']) {
    assert.equal((await userRequest('/Users/' + id + '/' + kind + '/' + movie, { method: 'POST' })).status, 200);
  }
  assert.deepEqual(ids(await read(latest(id, movies.Id))), []);

  const open = async (tab: Page) => {
    await tab.goto(client.origin + '/index.html#/mypreferencesmenu');
    await tab.locator('a.lnkHomePreferences:visible').click();
    const form = tab.locator('form:has(#selectHomeSection1):visible');
    await form.locator('.viewItem[data-viewid="' + playlist.Id + '"]').waitFor({ state: 'visible' });
    return form;
  };
  const order = async (form: Locator) => form.locator('.viewItem').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-viewid')));
  const boxes = (form: Locator) => [
    form.locator('.chkHidePlayedFromLatest'),
    form.locator('.chkIncludeInLatest[data-folderid="' + movies.Id + '"]'),
    form.locator('.chkIncludeInMyMedia[data-folderid="' + playlist.Id + '"]'),
  ];
  const landing = (form: Locator) => form.locator('.selectLanding[data-folderid="' + movies.Id + '"]');
  const form = await open(page);
  assert.deepEqual(await order(form), ids(initial));
  const target = initial.filter(v => v.Id !== playlist.Id).reverse();
  target.push(playlist);
  for (const [index, item] of target.entries()) {
    const position = (await order(form)).indexOf(item.Id);
    assert.ok(position >= index);
    for (let i = position; i > index; --i) {
      await form.locator('.viewItem[data-viewid="' + item.Id + '"] .btnViewItemUp').click();
    }
  }
  assert.deepEqual(await order(form), ids(target));
  for (const input of boxes(form)) {
    assert.equal(await input.isChecked(), true);
    await input.locator('..').locator('.checkboxLabel').click();
    assert.equal(await input.isChecked(), false);
  }
  await form.locator('#selectHomeSection1').selectOption('librarybuttons');
  await form.locator('#selectHomeSection2').selectOption('latestmedia');
  // Jellyfin Web changes the default option's value to the empty string.
  // For sections eight to ten that default is already "None".
  for (let index = 3; index <= 10; ++index)
    await form.locator('#selectHomeSection' + index).selectOption(index < 8 ? 'none' : '');
  await landing(form).selectOption('favorites');
  const posted = (pattern: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && pattern.test(url.pathname) && response.request().method() === 'POST';
  });
  const [account, settings] = await Promise.all([
    posted(/^\/Users(?:\/[^/]+)?\/Configuration$/iu), posted(/^\/DisplayPreferences\/usersettings$/iu),
    form.locator('button[type="submit"]:visible').click(),
  ]);
  assert.equal(account.status(), 204);
  assert.equal(settings.status(), 204);
  const configuration = (await read('/Users/Me')).Configuration;
  for (const [key, value] of Object.entries({ HidePlayedInLatest: false, LatestItemsExcludes: [movies.Id],
    MyMediaExcludes: [playlist.Id], OrderedViews: ids(target) })) {
    assert.deepEqual(account.request().postDataJSON()[key], value, key + ' sent');
    assert.deepEqual(configuration[key], value, key + ' persisted');
  }
  const preferences = (await read(display(id))).CustomPrefs;
  for (let index = 7; index < 10; ++index) {
    const key = 'homesection' + index;
    assert.equal(settings.request().postDataJSON().CustomPrefs[key], '', key + ' sent as default');
    assert.equal(preferences[key], 'none', key + ' resolved');
  }
  for (const [key, value] of Object.entries({ homesection0: 'librarybuttons', homesection1: 'latestmedia',
    homesection6: 'none', ['landing-' + movies.Id]: 'favorites' })) {
    assert.equal(settings.request().postDataJSON().CustomPrefs[key], value, key + ' sent');
    assert.equal(preferences[key], value, key + ' persisted');
  }
  const visible = target.filter(v => v.Id !== playlist.Id);
  assert.deepEqual(ids((await read('/UserViews?IncludeHidden=true')).Items), ids(target));
  assert.deepEqual(ids((await read('/Users/' + id + '/Views')).Items), ids(visible));
  // Root excludes this library. A direct library request still sees the watched movie.
  assert.deepEqual(ids(await read(latest(id))), []);
  assert.deepEqual(ids(await read(latest(id, movies.Id))), [movie]);

  const reads: Response[] = [];
  const next = await signIn(name, password, id, false, tab => tab.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === fixture.origin && response.request().method() === 'GET'
      && /\/DisplayPreferences\/usersettings$/iu.test(url.pathname)) reads.push(response);
  }));
  assert.notEqual(next.deviceId, deviceId);
  assert.deepEqual(ids((await next.views!.json()).Items), ids(visible));
  const buttons = next.page.locator('#indexPage .homeLibraryButton');
  await buttons.first().waitFor({ state: 'visible' });
  assert.ok(reads.length);
  for (const response of reads) {
    const { CustomPrefs } = await response.json();
    assert.equal(CustomPrefs['landing-' + movies.Id], 'favorites');
    assert.equal(CustomPrefs.homesection0, 'librarybuttons');
  }
  assert.deepEqual(await buttons.locator('.homeLibraryText').allTextContents(), visible.map(view => view.Name));
  assert.equal(await next.page.locator('#indexPage .card[data-id="' + movie + '"]').count(), 0);
  const movieLibrary = buttons.filter({ hasText: movies.Name });
  assert.equal(await movieLibrary.count(), 1);
  const link = new URL(await movieLibrary.getAttribute('href') ?? '', client.origin);
  assert.match(link.hash, /^#\/movies\?/u);
  assert.equal(new URLSearchParams(link.hash.split('?')[1]).get('topParentId'), movies.Id);
  // The pinned modern movie route reads the landing key with
  // enableOnServer=false. Saving in Home writes both copies, whereas the
  // re-opened Home editor itself reads the server copy on a new device.
  const moviePage = async (browser: Page, action: () => Promise<unknown>, favorite: boolean) => {
    const [result] = await Promise.all([
      browser.waitForResponse(response => {
        const url = new URL(response.url());
        if (url.origin !== fixture.origin || response.request().method() !== 'GET' || !/\/Items$/iu.test(url.pathname))
          return false;
        const params = new Map([...url.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
        return params.get('parentid') === movies.Id && params.get('includeitemtypes') === 'Movie';
      }),
      action(),
    ]);
    const params = new Map([...new URL(result.url()).searchParams].map(([key, value]) => [key.toLowerCase(), value]));
    assert.equal(params.get('isfavorite')?.toLowerCase(), favorite ? 'true' : undefined);
    assert.equal(result.status(), 200);
    const items = (await result.json()).Items;
    assert.deepEqual(ids(items), [movie]);
    assert.equal(items[0].UserData.IsFavorite, true);
    const menu = browser.locator('button[aria-controls="library-view-menu"]:visible');
    await menu.waitFor();
    assert.equal((await menu.innerText()).trim().toLowerCase(), favorite ? 'favorites' : 'movies');
    await browser.locator('#moviesPage .card[data-id="' + movie + '"]:visible').first().waitFor();
    return menu;
  };
  await page.goto(client.origin + '/index.html#/home');
  const original = page.locator('#indexPage .homeLibraryButton').filter({ hasText: movies.Name });
  await moviePage(page, () => original.click(), true);

  const menu = await moviePage(next.page, () => movieLibrary.click(), false);
  await menu.click();
  const choice = next.page.locator('#library-view-menu').getByRole('menuitem', { name: 'Favorites', exact: true });
  await moviePage(next.page, () => choice.click(), true);
  assert.equal(new URLSearchParams(new URL(next.page.url()).hash.split('?')[1]).get('tab'), '2');
  const restored = await open(next.page);
  assert.deepEqual(await order(restored), ids(target));
  for (const input of boxes(restored)) assert.equal(await input.isChecked(), false);
  assert.equal(await landing(restored).inputValue(), 'favorites');
  assert.equal(await restored.locator('#selectHomeSection1').inputValue(), 'librarybuttons');
  assert.deepEqual(await sibling(), before);
  check({ movie, viewOrder: ids(target), visible: ids(visible), landing: 'favorites' });
});
