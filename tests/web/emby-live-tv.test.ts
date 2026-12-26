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
import { signInHostedServer, trackEmbyView } from './fixtures/emby-connection.mts';
import { configureLiveTv, location, prepareOriginal, serveOriginal } from './fixtures/live-tv/scenario.mts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'embyWeb', 'browser'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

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
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', hasTouch: true });
    await context.grantPermissions(['notifications'], { origin: client.origin });
    page = await context.newPage();
    page.setDefaultTimeout(30000);
    const waitForView = trackEmbyView(page, fixture.origin, /\/(?:Views|ThemeMedia|Items(?:\/Resume)?|LiveTv\/[^/]+)$/iu);
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('response', response => requests.push({ ...location(response.url()), status: response.status(), method: response.request().method() }));
    page.on('requestfailed', request => requests.push({ ...location(request.url()), method: request.method(), failure: request.failure()?.errorText }));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push({ ...location(message.location().url || 'about:blank'), text: message.text() });
    });
    await page.goto(client.origin + '/index.html');
    const { origin, username, password } = fixture;
    await signInHostedServer(page, origin + '/emby', username, password);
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
    }
    t.diagnostic(sanitize(JSON.stringify({ steps, pageErrors, consoleErrors, requests: requests.filter(entry =>
      /\/LiveTv\//iu.test(entry.path) || (entry.status ?? 0) >= 400 || entry.failure).slice(-20) })));
    throw new Error(sanitize(String(error)));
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
