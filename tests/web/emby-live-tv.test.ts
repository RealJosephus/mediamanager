import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium, type Locator, type Page } from 'playwright';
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
  channel: { Id: string; Name: string; listing: { Name: string } }, output: string, steps: string[]) {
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
  // A metadata save emits LibraryChanged and replaces the source row. Open
  // both edits through the action sheet so no shortcut retains a detached row.
  const form = page.locator('form:visible:has(.selectGuideDataProvider)').last();
  const provider = form.locator('.selectGuideDataProvider');
  const program = form.locator('.selectGuideChannel');
  const options = () => response(/\/LiveTv\/ChannelMappingOptions$/iu);
  assert.ok(station.ListingsProviderId);
  for (const restore of [false, true]) {
    const target = restore ? station.ListingsProviderId : 'none';
    const status = restore ? 'ManuallyMapped' : 'Unmapped';
    await row.locator('button[data-action="menu"]:visible').tap();
    // The edit glyph contributes text adjacent to the label. Exclude Edit Images.
    const edit = page.locator('.actionSheetMenuItem:visible').filter({ hasText: /Edit(?: metadata)?\s*$/iu });
    await edit.waitFor();
    steps.push('station-menu');
    const [initial] = await Promise.all([restore ? undefined : options(), edit.tap()]);
    await edit.waitFor({ state: 'hidden', timeout: 10000 });
    await provider.locator('option[value="none"]').waitFor({ state: 'attached' });
    assert.equal(await provider.inputValue(), restore ? 'none' : station.ListingsProviderId);
    if (restore) {
      // The hosted editor rejects a dismissed dialog. Confirm the saved
      // unmapped state by assigning the original XMLTV channel again.
      const [choices] = await Promise.all([options(), provider.selectOption(target)]);
      assert.equal(choices.status(), 200);
      await program.selectOption('web-original');
    } else {
      assert.equal(initial?.status(), 200);
      await program.locator('option[value="web-original"]').waitFor({ state: 'attached' });
      assert.equal(await program.inputValue(), 'web-original');
      await provider.selectOption(target);
    }
    steps.push(restore ? 'selected-original-assignment' : 'opened-guide-assignment');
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
      assert.equal((await mapped.json()).ChannelMappingStatus, status);
      assert.equal(metadata.status(), 204);
      assert.equal(refreshed.status(), 200);
      const [reloaded] = (await refreshed.json()).Items;
      assert.equal(reloaded.Id, channel.Id);
      assert.equal(reloaded.ListingsProviderId, target);
      assert.equal(reloaded.ChannelMappingStatus, status);
      if (restore) assert.equal(reloaded.ListingsChannelId, station.ListingsChannelId);
      assert.ok(completion);
      assert.equal(completion[0].Result.Status, 'Completed');
    } finally { watch.abort(); }
    const guide = await fixture.administratorRequest('/LiveTv/Programs?ChannelIds=' + channel.Id);
    assert.equal(guide.status, 200);
    const items = (await guide.json()).Items;
    if (restore) {
      assert.equal(items.length, 1);
      assert.equal(items[0].Name, channel.listing.Name);
      assert.equal(items[0].ChannelId, channel.Id);
    } else assert.deepEqual(items, []);
    await form.waitFor({ state: 'hidden' });
    await row.getByText(restore ? /Mapped to/iu : /^Not mapped to guide data$/iu).first().waitFor();
    steps.push(restore ? 'restored-guide-assignment' : 'removed-guide-assignment');
  }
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
    const channel = await configureLiveTv(fixture, upstream, {}, { kids: true });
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
    const gate = visible('Emby Live TV & DVR require an active Emby Premiere subscription.');
    async function viewerContent(content: Locator) {
      await content.or(gate).first().waitFor();
      await waitForView();
      // The hosted client applies the same registration check to Tags and
      // Guide. Only an observed denial together with the original subscription
      // screen explains missing content. A licensed viewer must see the row.
      const checks = requests.filter(entry => registration(entry) && entry.method === 'POST');
      if (await gate.isVisible() && checks.some(entry => entry.queryKeys.includes('viewOnly'))
        && checks.every(entry => entry.status === 401 || entry.status === 404)) {
        await visible('Get Emby Premiere').waitFor();
        assert.equal(await content.isVisible(), false);
        return false;
      }
      await content.waitFor();
      assert.equal(await gate.isVisible(), false);
      return true;
    }
    await visible('Live TV').waitFor();
    await waitForView();
    const premieres = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && /\/Items$/iu.test(url.pathname) && url.searchParams.get('IsNewOrPremiere') === 'true';
    });
    const [folder, tags, series] = await Promise.all([responseFor(/\/LiveTv\/Folder$/iu),
      responseFor(/\/LiveTv\/ChannelTags$/iu), premieres, visible('Live TV').click()]);
    assert.equal(tags.status(), 200);
    const labels: { Id: string; Name: string }[] = (await tags.json()).Items;
    assert.deepEqual(labels.map(row => row.Name), ['Kids']);
    assert.equal(series.status(), 200);
    assert.ok(Array.isArray((await series.json()).Items));
    await waitForView();
    assert.equal(folder.status(), 200);
    const tv = await folder.json();
    assert.equal(tv.CollectionType, 'livetv');
    assert.ok(tv.Subviews.includes('tags'));
    steps.push('live-tv-folder');
    const [tagPage] = await Promise.all([responseFor(/\/LiveTv\/ChannelTags$/iu), visible('Tags').click()]);
    assert.equal(tagPage.status(), 200);
    const tagQuery = new URL(tagPage.url()).searchParams;
    assert.equal(tagQuery.get('UserId')?.replaceAll('-', '').toLowerCase(), fixture.userId.replaceAll('-', '').toLowerCase());
    assert.ok(tagQuery.has('IncludeItemTypes') && tagQuery.has('StartIndex'));
    const tagRows: { Id: string; Name: string }[] = (await tagPage.json()).Items;
    assert.ok(labels[0].Id);
    assert.deepEqual(tagRows.map(({ Id, Name }) => ({ Id, Name })), [{ Id: labels[0].Id, Name: 'Kids' }]);
    if (await viewerContent(visible('Kids'))) steps.push('channel-tag-library');
    else {
      steps.push('channel-tag-subscription-gate');
      t.diagnostic('Emby Web fetched the Kids tag and required Premiere to display the tag library.');
    }
    await page.screenshot({ path: path.join(output, 'channel-tags.png') });
    const [response] = await Promise.all([responseFor(/\/LiveTv\/EPG$/iu), visible('Guide').click()]);
    assert.equal(response.status(), 200);
    const schedule: { Channel: { Id: string }; Programs: { Id: string; ChannelId: string }[] }[] = (await response.json()).Items;
    const row = schedule.find(item => item.Channel.Id === channel.Id);
    assert.ok(row?.Programs.some(program => program.Id === channel.listing.Id && program.ChannelId === channel.Id));
    steps.push('guide-response');
    const cell = page.locator('.programCell:visible').filter({ hasText: channel.listing.Name }).first();
    const canOpen = await viewerContent(cell);
    await page.screenshot({ path: path.join(output, 'guide.png') });
    if (!canOpen) {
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
