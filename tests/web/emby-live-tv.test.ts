import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { waitForTaskCompletion } from '../helpers/wait-for-reviewed-scan.ts';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { signInHostedServer, trackEmbyView } from './fixtures/emby-connection.mts';
import { configureLiveTv, location, prepareOriginal, serveOriginal } from './fixtures/live-tv/scenario.mts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'embyWeb', 'browser'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

async function manageChannel(page: Page, fixture: Awaited<ReturnType<typeof createWebServerFixture>>,
  channel: { Id: string; Name: string }, output: string, steps: string[]) {
  const response = (path: RegExp, method = 'GET') => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === fixture.origin && path.test(url.pathname) && item.request().method() === method;
  });
  const url = new URL(page.url());
  url.hash = '!/livetvsetup?tab=channels&serverId=' + fixture.source.serverId;
  const [inventory] = await Promise.all([response(/\/LiveTv\/Manage\/Channels$/iu), page.goto(url.href)]);
  assert.equal(inventory.status(), 200);
  const listing = await inventory.json();
  assert.equal(listing.TotalRecordCount, 1);
  const [station] = listing.Items;
  assert.equal(station.Id, channel.Id);
  assert.equal(station.ListingsChannelId, 'web-original');
  const row = page.locator('.listItem:visible:has(.chkItemCheckbox)').filter({ hasText: channel.Name });
  await row.waitFor();
  assert.ok((await row.innerText()).includes('Mapped to'));
  steps.push('original-channel-list');
  await page.screenshot({ path: path.join(output, 'channel-management.png') });
  for (const disabled of [true, false]) {
    const toggle = row.locator('label[data-action="toggleitemchecked"]');
    const [changed] = await Promise.all([
      response(new RegExp('/LiveTv/Manage/Channels/' + channel.Id + '/Disabled$', 'iu'), 'POST'), toggle.click(),
    ]);
    assert.equal(changed.status(), 200);
    assert.equal(new URL(changed.url()).searchParams.get('ManagementId'), station.ManagementId);
    assert.equal((await changed.json()).Disabled, disabled);
    const read = await fixture.administratorRequest('/LiveTv/Channels?EnableImages=false');
    assert.equal(read.status, 200);
    assert.equal((await read.json()).TotalRecordCount, disabled ? 0 : 1);
    await row.locator('.chkItemCheckbox' + (disabled ? ':not(:checked)' : ':checked')).waitFor({ state: 'attached' });
    steps.push(disabled ? 'disabled-station' : 'restored-station');
  }
  // The row shortcut keeps the original event target until the editor closes.
  // updateItem emits a local LibraryChanged and replaces that row during save.
  // Commit through the station menu, then reopen the refreshed row to verify it.
  await row.locator('button[data-action="menu"]:visible').tap();
  // The Material icon contributes the literal text "edit" adjacent to
  // the label. Target the menu action, excluding its Edit Images sibling.
  const edit = page.locator('.actionSheetMenuItem:visible').filter({ hasText: /Edit(?: metadata)?\s*$/iu });
  await edit.waitFor();
  steps.push('station-menu');
  const [options] = await Promise.all([response(/\/LiveTv\/ChannelMappingOptions$/iu),
    (async () => {
      await edit.tap();
      await edit.waitFor({ state: 'hidden', timeout: 10000 });
      steps.push('selected-station-editor');
    })()]);
  assert.equal(options.status(), 200);
  const form = page.locator('form:visible:has(.selectGuideDataProvider)').last();
  await form.locator('.selectGuideChannel option[value="web-original"]').waitFor({ state: 'attached' });
  assert.equal(await form.locator('.selectGuideChannel').inputValue(), 'web-original');
  await form.locator('.selectGuideDataProvider').selectOption('none');
  steps.push('opened-guide-assignment');
  const watch = new AbortController();
  try {
    const [completion, mapped, metadata, refreshed] = await Promise.all([
      waitForTaskCompletion(fixture.application.tasks, refreshGuideTaskId, {
        signal: AbortSignal.any([watch.signal, AbortSignal.timeout(60000)]),
      }),
      response(/\/LiveTv\/ChannelMappings$/iu, 'POST'),
      response(new RegExp('/Items/' + channel.Id + '$', 'iu'), 'POST'),
      response(/\/LiveTv\/Manage\/Channels$/iu),
      page.locator('.btnSave:visible').last().click(),
    ]);
    assert.equal(mapped.status(), 200);
    assert.equal((await mapped.json()).ChannelMappingStatus, 'Unmapped');
    assert.equal(metadata.status(), 204);
    assert.equal(refreshed.status(), 200);
    const [reloaded] = (await refreshed.json()).Items;
    assert.equal(reloaded.Id, channel.Id);
    assert.equal(reloaded.ListingsProviderId, 'none');
    assert.equal(reloaded.ChannelMappingStatus, 'Unmapped');
    assert.ok(completion);
    assert.equal(completion[0].Result.Status, 'Completed');
  } finally { watch.abort(); }
  const guide = await fixture.administratorRequest('/LiveTv/Programs?ChannelIds=' + channel.Id);
  assert.equal(guide.status, 200);
  assert.deepEqual((await guide.json()).Items, []);
  await form.waitFor({ state: 'hidden' });
  await row.getByText(/^Not mapped to guide data$/iu).waitFor();
  await row.locator('.listItemBodyText').filter({ hasText: channel.Name }).first().click();
  await form.locator('.selectGuideDataProvider option[value="none"]').waitFor({ state: 'attached' });
  assert.equal(await form.locator('.selectGuideDataProvider').inputValue(), 'none');
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'hidden' });
  steps.push('removed-guide-assignment');
}

test('hosted Emby Web reads the configured XMLTV guide and enforces the original viewer subscription boundary', {
  timeout: 240000,
}, t => discovery.run(async () => {
  const output = path.join(validationOutputRoot(), 'emby-live-tv-' + randomUUID());
  await mkdir(output, { recursive: true });
  const closers: Array<() => Promise<unknown>> = [];
  const own = <T extends { close(): Promise<unknown> }>(resource: T) => {
    closers.unshift(() => resource.close());
    return resource;
  };
  const requests: (ReturnType<typeof location> & { method: string; status?: number; failure?: string })[] = [];
  const pageErrors: string[] = [], consoleErrors: { text: string; origin: string; path: string }[] = [];
  const registration = (entry: { origin?: string; path?: string }) => entry.origin === 'https://mb3admin.com'
    && entry.path === '/admin/service/registration/validateDevice';
  const steps: string[] = [];
  let page: Page | undefined, fixture: Awaited<ReturnType<typeof createWebServerFixture>> | undefined;
  const sanitize = (text: string) => {
    for (const secret of fixture?.secrets ?? []) if (secret) text = text.replaceAll(secret, '[redacted]');
    return text.replace(/((?:api_key|access_token|x-emby-token|token)=)[^&\s"']+/giu, '$1[redacted]');
  };
  try {
    const web = await embyWebInputs(), browserInput = await browserInputs();
    const media = own(await prepareOriginal({}, { signal: t.signal }));
    const upstream = own(await serveOriginal(media.bytes, []));
    fixture = own(await createWebServerFixture({ populated: false, legacyAuthorization: false, signal: t.signal }));
    const channel = await configureLiveTv(fixture, upstream, {});
    steps.push('mapped-xmltv');
    const client = own(await serveWebClient(web.runtime));
    const browser = own(await chromium.launch({ headless: true, executablePath: browserInput.executable }));
    assert.equal(browser.version(), browserInput.browserVersion);
    const { origin, username, password } = fixture;
    async function signIn(name: string, secret: string) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', hasTouch: true });
      await context.grantPermissions(['notifications'], { origin: client.origin });
      const tab = await context.newPage();
      page = tab;
      tab.setDefaultTimeout(30000);
      const settle = trackEmbyView(tab, origin, /\/(?:Views|ThemeMedia|Items(?:\/Resume)?|LiveTv\/[^/]+)$/iu);
      tab.on('pageerror', error => pageErrors.push(error.message));
      tab.on('response', response => requests.push({ ...location(response.url()), status: response.status(), method: response.request().method() }));
      tab.on('requestfailed', request => requests.push({ ...location(request.url()), method: request.method(), failure: request.failure()?.errorText }));
      tab.on('console', message => {
        if (message.type() === 'error') consoleErrors.push({ ...location(message.location().url || 'about:blank'), text: message.text() });
      });
      await tab.goto(client.origin + '/index.html');
      await signInHostedServer(tab, origin + '/emby', name, secret);
      return { tab, settle };
    }
    const viewer = await signIn(username, password);
    page = viewer.tab;
    const waitForView = viewer.settle;
    steps.push('signed-in');
    const responseFor = (route: RegExp) => page!.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && route.test(url.pathname) && response.request().method() === 'GET';
    });
    const visible = (name: string) => page!.getByText(name, { exact: true }).filter({ visible: true }).first();
    await visible('Live TV').waitFor();
    await waitForView();
    const premieres = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && /\/Items$/iu.test(url.pathname) && url.searchParams.get('IsNewOrPremiere') === 'true';
    });
    const [folder, tags, series] = await Promise.all([responseFor(/\/LiveTv\/Folder$/iu),
      responseFor(/\/LiveTv\/ChannelTags$/iu), premieres, visible('Live TV').click()]);
    assert.equal(tags.status(), 200);
    assert.ok(Array.isArray((await tags.json()).Items));
    assert.equal(series.status(), 200);
    assert.ok(Array.isArray((await series.json()).Items));
    await waitForView();
    assert.equal(folder.status(), 200);
    assert.equal((await folder.json()).CollectionType, 'livetv');
    steps.push('live-tv-folder');
    const [response] = await Promise.all([responseFor(/\/LiveTv\/EPG$/iu), visible('Guide').click()]);
    assert.equal(response.status(), 200);
    const schedule: { Channel: { Id: string }; Programs: { Id: string; ChannelId: string }[] }[] = (await response.json()).Items;
    const row = schedule.find(item => item.Channel.Id === channel.Id);
    assert.ok(row?.Programs.some(program => program.Id === channel.listing.Id && program.ChannelId === channel.Id));
    steps.push('guide-response');
    const cell = page.locator('.programCell:visible').filter({ hasText: channel.listing.Name }).first();
    const gate = visible('Emby Live TV & DVR require an active Emby Premiere subscription.');
    await cell.or(gate).first().waitFor();
    await waitForView();
    await page.screenshot({ path: path.join(output, 'guide.png') });
    if (await gate.isVisible()) {
      await visible('Get Emby Premiere').waitFor();
      assert.ok(requests.some(entry => registration(entry) && entry.method === 'POST'
        && entry.queryKeys.includes('viewOnly') && (entry.status === 401 || entry.status === 404)));
      steps.push('original-subscription-gate');
      t.diagnostic('Emby Web fetched the guide and required Premiere. Visible program details and playback remain unverified.');
    } else {
      await cell.click();
      await visible('A journey along the coast.').waitFor();
      steps.push('opened-program');
      await page.screenshot({ path: path.join(output, 'program.png') });
    }
    // Keep the ordinary viewer and its original subscription boundary intact.
    // A separate browser profile must authenticate the operator through the UI.
    await viewer.tab.context().close();
    const operator = 'Guide_' + randomUUID().slice(0, 8), secret = randomUUID();
    fixture.secrets.add(secret);
    const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: operator, Password: secret } });
    assert.equal(created.status, 200);
    const user = await created.json();
    assert.equal(user.Policy.IsAdministrator, false);
    const elevated = await fixture.administratorRequest('/Users/' + user.Id + '/Policy', {
      method: 'POST', body: { ...user.Policy, IsAdministrator: true },
    });
    assert.equal(elevated.status, 204);
    const administrator = await signIn(operator, secret);
    await administrator.settle();
    steps.push('signed-in-operator');
    await manageChannel(administrator.tab, fixture, channel, output, steps);
    const expected = requests.filter(entry => registration(entry) && entry.method === 'POST' && [401, 404].includes(entry.status ?? 0));
    const unexpected = consoleErrors.filter(entry => {
      if (!registration(entry)) return true;
      const index = expected.findIndex(request => entry.text.startsWith('Failed to load resource: the server responded with a status of ' + request.status));
      if (index < 0) return true;
      expected.splice(index, 1);
      return false;
    });
    assertWebObservationsClean({ fixture, client, pageErrors, requests, consoleErrors: unexpected,
      allowedHttpError: entry => registration(entry) && entry.method === 'POST' && (entry.status === 401 || entry.status === 404) });
  } catch (error) {
    if (page) {
      await page.screenshot({ path: path.join(output, 'failure.png'), mask: [page.locator('input')] }).catch(() => {});
      const content = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
      t.diagnostic(sanitize(content.slice(0, 900)));
      const options = await page.locator('.actionSheetMenuItem:visible, .actionSheetItemText:visible')
        .evaluateAll(rows => rows.slice(0, 12).map(row => [row.className, row.textContent?.slice(0, 80)])).catch(() => []);
      t.diagnostic(sanitize(JSON.stringify({ options })));
    }
    t.diagnostic(sanitize(JSON.stringify({ steps, pageErrors, consoleErrors, requests: requests.filter(entry =>
      /\/LiveTv\//iu.test(entry.path) || (entry.status ?? 0) >= 400 || entry.failure).slice(-20) })));
    throw new Error(sanitize(error instanceof Error ? error.stack ?? error.message : String(error)));
  } finally {
    const failures: unknown[] = [];
    for (const close of closers) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    await writeFile(path.join(output, 'report.json'), sanitize(JSON.stringify({ steps, requests, pageErrors, consoleErrors,
      runtimeErrors: fixture?.errors }, null, 2)) + '\n');
    if (failures.length) throw new AggregateError(failures, 'Emby Web guide cleanup failed.');
  }
}, { signal: t.signal }));
