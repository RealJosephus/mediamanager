import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

function namedItems(items: unknown): { Id: string; Name: string }[] {
  assert.ok(Array.isArray(items));
  for (const view of items) {
    assert.equal(typeof view?.Id, 'string');
    assert.equal(typeof view?.Name, 'string');
  }
  return items;
}

test('Jellyfin Web creates a restricted viewer, edits their profile and opens the allowed library as that viewer', {
  timeout: 300000,
}, async t => {
  const { fixture, client, page, signIn, waitForQueryExpiry, check } = await administrator(t, undefined, true);
  // The legacy horizontal scroller schedules its initial scroll calculation
  // on the next animation frame. Let the visible row paint before replacing
  // the route, since disconnecting it also releases its scroll handler.
  const painted = (tab: typeof page) => tab.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const media = fixture.media;
  assert.ok(media?.item);
  const post = (path: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === 'POST' && path.test(url.pathname);
  });
  const password = randomUUID();
  fixture.secrets.add(password);
  const createdName = 'Household', editedName = 'Living room';
  await painted(page);
  await page.goto(client.origin + '/index.html#/dashboard/users');
  await page.locator('#btnAddUser').click();
  const form = page.locator('#newUserPage');
  const library = form.locator('label').filter({ has: page.locator('.chkFolder'), hasText: media.libraryName });
  await library.waitFor({ state: 'visible' });
  const folder = library.locator('.chkFolder');
  const folderId = await folder.getAttribute('data-id');
  assert.ok(folderId);
  assert.equal(await form.locator('.chkEnableAllFolders').isChecked(), false);
  await form.locator('#txtUsername').fill(createdName);
  await form.locator('#txtPassword').fill(password);
  if (!await folder.isChecked()) await library.click();
  assert.ok(await folder.isChecked());
  const policyPath = /^\/Users\/[\da-f-]+\/Policy$/iu;
  const [created, access] = await Promise.all([
    post(/^\/Users\/New$/iu), post(policyPath), form.locator('button[type="submit"]').click(),
  ]);
  assert.equal(created.status(), 200);
  const { Id: id, Name: name, Policy: policy } = await created.json();
  assert.match(id, /^[\da-f]{32}$/iu);
  assert.equal(name, createdName);
  assert.equal(policy.IsAdministrator, false);
  assert.equal(access.status(), 204);
  assert.equal(new URL(access.url()).pathname.toLowerCase(), '/users/' + id.toLowerCase() + '/policy');
  assert.deepEqual(access.request().postDataJSON().EnabledFolders, [folderId]);
  await page.waitForURL(new RegExp('/dashboard/users/' + id + '/profile(?:[?]|$)', 'iu'));
  const profile = page.locator('form.editUserProfileForm');
  await page.waitForFunction(expected => document.querySelector<HTMLInputElement>('#txtUserName')?.value === expected, createdName);
  await profile.locator('#txtUserName').fill(editedName);
  await profile.locator('#txtMaxActiveSessions').fill('2');
  await profile.locator('#txtRemoteClientBitrateLimit').fill('3.25');
  for (const [selector, value] of [['.chkIsHidden', true], ['.chkEnableDownloading', false],
    ['.chkEnableVideoPlaybackTranscoding', false], ['.chkEnableMediaPlayback', true]] as const) {
    const field = profile.locator(selector);
    if (await field.isChecked() !== value) await field.locator('..').click();
    assert.equal(await field.isChecked(), value, selector);
  }
  const [updated, saved] = await Promise.all([
    post(/^\/Users(?:\/[\da-f-]+)?$/iu), post(policyPath), profile.locator('button[type="submit"]').click(),
  ]);
  assert.equal(updated.status(), 204);
  assert.equal(updated.request().postDataJSON().Name, editedName);
  assert.equal(saved.status(), 204);
  assert.equal(new URL(saved.url()).pathname, new URL(access.url()).pathname);
  await page.waitForURL(/\/dashboard\/users(?:[?]|$)/iu);
  await page.locator('#userProfilesPage .localUsers').getByText(editedName, { exact: true }).waitFor();
  const read = await fixture.administratorRequest('/Users/' + id);
  assert.equal(read.status, 200);
  const persisted = await read.json();
  assert.equal(persisted.Name, editedName);
  const expected = { IsAdministrator: false, IsHidden: true, EnableAllFolders: false, EnabledFolders: [folderId],
    EnableMediaPlayback: true, EnableContentDownloading: false, EnableVideoPlaybackTranscoding: false,
    MaxActiveSessions: 2, RemoteClientBitrateLimit: 3250000 };
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(saved.request().postDataJSON()[key], value, key);
    assert.deepEqual(persisted.Policy[key], value, key);
  }
  const { page: viewer, views: initial } = await signIn(editedName, password, id);
  let step = 'viewer home';
  viewer.on('pageerror', () => t.diagnostic('Viewer page error during ' + step));
  assert.ok(initial);
  assert.equal(initial.status(), 200);
  const before = namedItems((await initial.json()).Items);
  assert.ok(before.some(view => view.Name === media.libraryName));
  const homeLibrary = viewer.locator('#indexPage a[aria-label="' + media.libraryName + '"]');
  await homeLibrary.waitFor();
  await painted(viewer);
  step = 'open library';
  await homeLibrary.click();
  const card = viewer.locator('.page:not(.hide) .card[data-id="' + media.item.Id + '"] .cardText a[title="' + media.name + '"]').first();
  await card.waitFor();
  await painted(viewer);
  step = 'open movie';
  await card.click();
  await viewer.locator('.page:not(.hide) .nameContainer').filter({ hasText: media.name }).first().waitFor();
  const detail = new URL(viewer.url()).hash;
  await painted(viewer);
  step = 'return from movie';
  await viewer.goto(client.origin + '/index.html#/home');
  await homeLibrary.waitFor();
  const movieId = media.item.Id;
  const search = async (term: string, visible: boolean) => {
    // Home uses the modern toolbar. Its Search link opens the legacy
    // search page, whose own header button stays hidden in this layout.
    const entry = viewer.getByRole('link', { name: 'Search', exact: true });
    await painted(viewer);
    step = visible ? 'search before revocation' : 'search after revocation';
    await entry.click();
    await viewer.waitForURL(/#\/search(?:[?]|$)/u);
    const searchPage = viewer.locator('#searchPage');
    const [result] = await Promise.all([
      viewer.waitForResponse(response => {
        const url = new URL(response.url());
        if (url.origin !== fixture.origin || !/\/Items$/iu.test(url.pathname) || response.request().method() !== 'GET') return false;
        const params = new Map(Array.from(url.searchParams, ([key, value]) => [key.toLowerCase(), value] as const));
        return params.get('searchterm') === term && params.get('limit') === '800';
      }),
      searchPage.locator('.searchfields-txtSearch').fill(term),
    ]);
    assert.equal(result.status(), 200);
    const found = namedItems((await result.json()).Items);
    const cards = searchPage.locator('.card[data-id="' + movieId + '"]');
    if (visible) {
      assert.ok(found.some(row => row.Id === movieId && row.Name === media.name));
      await cards.first().waitFor({ state: 'visible' });
    } else {
      assert.deepEqual(found, []);
      await searchPage.locator('.noItemsMessage').filter({ hasText: term }).first().waitFor({ state: 'visible' });
      assert.equal(await cards.count(), 0);
    }
    await painted(viewer);
    return found.length;
  };
  const searchBefore = await search('feature', true);
  step = 'return from search';
  await viewer.goto(client.origin + '/index.html#/home');
  await homeLibrary.waitFor();

  // The access tab uses the legacy API client and sends null block lists.
  // Its write must revoke this library in the already authenticated viewer.
  await page.goto(client.origin + '/index.html#/dashboard/users/' + id + '/access');
  const permissions = page.locator('form.userLibraryAccessForm');
  const allowed = permissions.locator('.chkFolder[data-id="' + folderId + '"]');
  await permissions.locator('.chkFolder[data-id="' + folderId + '"]:checked').waitFor({ state: 'attached' });
  await allowed.locator('..').click();
  assert.equal(await allowed.isChecked(), false);
  const [revoked] = await Promise.all([post(policyPath), permissions.locator('button[type="submit"]').click()]);
  assert.equal(revoked.status(), 204);
  assert.deepEqual(revoked.request().postDataJSON().EnabledFolders, []);
  assert.equal(revoked.request().postDataJSON().BlockedMediaFolders, null);
  // Replay the viewer's original authenticated request immediately. The Web
  // client also persists query results across reloads while they are fresh.
  const headers = Object.fromEntries(Object.entries(await initial.request().allHeaders()).filter(([name]) =>
    /^(?:authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token)$/iu.test(name)));
  assert.ok(Object.keys(headers).length > 0);
  const immediate = await viewer.request.get(initial.url(), { headers, maxRedirects: 0 });
  assert.equal(immediate.status(), 200);
  const after = namedItems((await immediate.json()).Items);
  assert.ok(after.every(view => view.Id !== folderId && view.Name !== media.libraryName));
  const cacheReadback = await waitForQueryExpiry();
  step = 'reload after revocation';
  const [views] = await Promise.all([
    viewer.waitForResponse(response => new URL(response.url()).origin === fixture.origin
      && /\/(?:UserViews|Users\/[^/]+\/Views)$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'GET'),
    viewer.reload(),
  ]);
  assert.equal(views.status(), 200);
  const remaining = namedItems((await views.json()).Items);
  assert.ok(remaining.every(view => view.Id !== folderId && view.Name !== media.libraryName));
  await viewer.locator('#indexPage').waitFor({ state: 'visible' });
  await viewer.locator('#indexPage a[aria-label="' + media.libraryName + '"]').waitFor({ state: 'hidden' });
  assert.equal(await viewer.locator('#indexPage a[aria-label="' + media.libraryName + '"]').count(), 0);
  const searchAfter = await search('feature', false);
  check({ created: id, policy: expected, detail, movie: movieId, cacheReadback, remainingViews: remaining.length,
    searchBefore, searchAfter });
});
