import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixturePackage } from '../plugins/fixture.ts';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { recoverDirectoryLogin } from './fixtures/dashboard/directory-login.mts';
import { installTitleIndex } from './fixtures/dashboard/title-index.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

function namedItems(items: unknown): { Id: string; Name: string }[] {
  assert.ok(Array.isArray(items));
  for (const view of items) {
    assert.equal(typeof view?.Id, 'string');
    assert.equal(typeof view?.Name, 'string');
  }
  return items;
}

test('Jellyfin Web uploads, reloads and removes a profile picture with the native account controls', { timeout: 180000 }, async t => {
  const { fixture, client, page, check } = await administrator(t);
  const id = fixture.userId;
  const dashboard = client.origin + '/index.html#/dashboard/users/' + id + '/profile';
  const preferences = page.locator('#usersEditPage .lnkEditUserPreferences');
  const openPicture = async () => {
    // Load the account through the dashboard before opening the legacy image
    // editor. Its mount effect expects the shared user query to be populated.
    await preferences.click();
    await page.locator('#myPreferencesMenuPage .lnkUserProfile').click();
    await page.waitForURL(url => url.hash === '#/userprofile?userId=' + id);
  };
  const account = async () => {
    const response = await fixture.administratorRequest('/Users/' + id);
    assert.equal(response.status, 200);
    return response.json();
  };
  const image = (method: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    if (url.origin !== fixture.origin || response.request().method() !== method) return false;
    return /^\/UserImage$/iu.test(url.pathname) || url.pathname.toLowerCase() === '/users/' + id.toLowerCase() + '/images/primary';
  });
  assert.ok(!(await account()).PrimaryImageTag);
  await page.goto(dashboard);
  await openPicture();
  const add = page.locator('#userProfilePage #btnAddImage'), remove = page.locator('#userProfilePage #btnDeleteImage');
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), add.click()]);
  const buffer = await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url));
  const [saved, shown] = await Promise.all([image('POST'), image('GET'),
    picker.setFiles({ name: 'profile.png', mimeType: 'image/png', buffer })]);
  assert.equal(saved.status(), 204);
  assert.equal(shown.status(), 200);
  await remove.waitFor();
  const tag = (await account()).PrimaryImageTag;
  assert.ok(tag);
  assert.equal(new URL(shown.url()).searchParams.get('tag'), tag);
  await page.goto(dashboard);
  await preferences.waitFor();
  await page.reload();
  await openPicture();
  await remove.waitFor();
  const background = await page.locator('#userProfilePage #image').evaluate(element => getComputedStyle(element).backgroundImage);
  assert.ok(background.includes(tag));
  await remove.click();
  const dialog = page.locator('.dialog:visible').filter({ hasText: 'Are you sure you wish to delete this image?' });
  await dialog.waitFor();
  assert.equal((await account()).PrimaryImageTag, tag);
  const [removed] = await Promise.all([image('DELETE'), dialog.getByRole('button', { name: 'OK', exact: true }).click()]);
  assert.equal(removed.status(), 204);
  await add.waitFor();
  assert.ok(!(await account()).PrimaryImageTag);
  assert.equal((await fixture.administratorRequest('/UserImage?userId=' + id)).status, 404);
  check({ id, uploaded: true, removed: true });
});

test('Jellyfin Web creates a restricted viewer, edits their profile and opens the allowed library as that viewer', {
  timeout: 300000,
}, async t => {
  let step = 'administrator home';
  const { fixture, client, page, signIn, openLogin, waitForQueryExpiry, check } = await administrator(t, undefined, true, tab => {
    tab.on('pageerror', () => t.diagnostic('Page error during ' + step));
    tab.on('console', message => {
      if (message.type() === 'error') t.diagnostic('Console error during ' + step);
    });
  });
  // The legacy horizontal scroller schedules its initial scroll calculation
  // on the next animation frame. Let the visible row paint before replacing
  // the route, since disconnecting it also releases its scroll handler.
  const painted = (tab: typeof page) => tab.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const media = fixture.media;
  assert.ok(media?.item);
  const movieId = media.item.Id;
  const directory = await mkdtemp(path.join(tmpdir(), 'jellyfin-directory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const indexed = await installTitleIndex(fixture);
  const alias = await indexed(media.name, movieId);
  const homeMovie = (tab: typeof page) => tab.locator('#indexPage .card[data-id="' + movieId + '"]').first();
  const post = (path: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === 'POST' && path.test(url.pathname);
  });
  const password = randomUUID();
  fixture.secrets.add(password);
  const createdName = 'Household', editedName = 'Living room';
  const external = randomUUID(), salt = randomUUID();
  fixture.secrets.add(external);
  const loginPackage = await fixturePackage(directory, { id: 'directory-login' });
  const digest = scryptSync(external, salt, 32).toString('hex');
  await writeFile(path.join(loginPackage, 'index.js'), `import { scryptSync, timingSafeEqual } from 'node:crypto';
    import { writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    export async function activate(context) {
      const member = ${JSON.stringify(editedName)};
      const hash = password => scryptSync(password, '${salt}', 32);
      let verifier = Buffer.from('${digest}', 'hex');
      await context.register('authentication', {
        key: 'main', name: 'Testing directory',
        authenticate(account, password, { signal }) {
          signal.throwIfAborted();
          return account.Username === member && timingSafeEqual(hash(password), verifier);
        },
        changePassword(account, password, { signal }) {
          signal.throwIfAborted();
          if (account.Username !== member) return false;
          verifier = hash(password);
          return true;
        }
      });
      await context.register('passwordReset', {
        key: 'support', name: 'Directory support',
        start(account) { return { Action: account.Username === member ? 'PinCode' : 'ContactAdmin' }; },
        async deliver(account, code, { signal }) {
          if (account.Username !== member) return false;
          await writeFile(join(context.dataPath, 'inbox.json'), JSON.stringify({ account, code }),
            { flag: 'wx', mode: 0o600, signal });
          return true;
        }
      });
    }`);
  assert.equal((await fixture.application.plugins.install(loginPackage)).status, 'active');
  await homeMovie(page).waitFor();
  await painted(page);
  // Verify the same administrator list in two dashboard views. The user
  // page refreshes that query on entry and binds its buttons at mount.
  step = 'NFO user selector';
  const users = () => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && /^\/Users$/iu.test(url.pathname) && response.request().method() === 'GET';
  });
  const [accounts] = await Promise.all([users(), page.goto(client.origin + '/index.html#/dashboard/libraries/nfo')]);
  assert.equal(accounts.status(), 200);
  assert.ok(namedItems(await accounts.json()).some(user => user.Id === fixture.userId && user.Name === fixture.username));
  await page.locator('#metadataNfoPage').getByRole('combobox').first().click();
  await page.getByRole('option', { name: fixture.username, exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('listbox').waitFor({ state: 'hidden' });
  step = 'dashboard user list';
  const [list] = await Promise.all([users(), page.locator('a[href="#/dashboard/users"]:visible').first().click()]);
  assert.equal(list.status(), 200);
  await page.locator('#userProfilesPage .localUsers').getByText(fixture.username, { exact: true }).waitFor();
  step = 'create user';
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
  step = 'user profile';
  const profile = page.locator('form.editUserProfileForm');
  await page.waitForFunction(expected => document.querySelector<HTMLInputElement>('#txtUserName')?.value === expected, createdName);
  await profile.locator('#txtUserName').fill(editedName);
  await profile.locator('#selectLoginProvider').selectOption({ label: 'Testing directory' });
  await profile.locator('#selectPasswordResetProvider').selectOption({ label: 'Directory support' });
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
    AuthenticationProviderId: 'MediaManager.Authentication.directory-login.main',
    PasswordResetProviderId: 'MediaManager.PasswordReset.directory-login.support',
    MaxActiveSessions: 2, RemoteClientBitrateLimit: 3250000 };
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(saved.request().postDataJSON()[key], value, key);
    assert.deepEqual(persisted.Policy[key], value, key);
  }
  step = 'recover the directory account through the selected provider';
  const pin = await recoverDirectoryLogin(fixture, openLogin, id, editedName, external);
  step = 'viewer home';
  const { page: viewer, views: initial } = await signIn(editedName, pin, id);
  assert.ok(initial);
  assert.equal(initial.status(), 200);
  const before = namedItems((await initial.json()).Items);
  assert.ok(before.some(view => view.Name === media.libraryName));
  const homeLibrary = viewer.locator('#indexPage a[aria-label="' + media.libraryName + '"]');
  await homeLibrary.waitFor();
  await homeMovie(viewer).waitFor();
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
  await homeMovie(viewer).waitFor();
  const search = async (term: string, visible: boolean) => {
    // Home uses the modern toolbar. Its Search link opens the legacy
    // search page, whose own header button stays hidden in this layout.
    const entry = viewer.getByRole('link', { name: 'Search', exact: true });
    await painted(viewer);
    step = visible ? 'search before revocation' : 'search after revocation';
    const searchPage = viewer.locator('#searchPage');
    if (!await searchPage.isVisible()) {
      await entry.click();
      await viewer.waitForURL(/#\/search(?:[?]|$)/u);
    }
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
  const aliasBefore = await search(alias, true);
  step = 'return from search';
  await viewer.goto(client.origin + '/index.html#/home');
  await homeLibrary.waitFor();
  await homeMovie(viewer).waitFor();
  await painted(viewer);

  // The access tab uses the legacy API client and sends null block lists.
  // Its write must revoke this library in the already authenticated viewer.
  step = 'revoke access';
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
  const aliasAfter = await search(alias, false);
  await indexed(media.name, movieId);
  check({ created: id, policy: expected, detail, movie: movieId, cacheReadback, remainingViews: remaining.length,
    searchBefore, searchAfter, aliasBefore, aliasAfter });
});
