import { fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { assertWebObservationsClean, createWebServerFixture, jellyfinWebObservationPolicy, serveWebClient } from './web-fixture.ts';

const preference = 'useEpisodeImagesInNextUpAndResume';
const enabled = process.env.MEDIAMANAGER_JELLYFIN_WEB_ROOT && process.env.MEDIAMANAGER_BROWSER_EXECUTABLE
  && process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const requestPath = (value: string | URL) => {
  const url = new URL(value);
  return { origin: url.origin, path: url.pathname, queryKeys: [...new Set(url.searchParams.keys())].sort() };
};

test('designated Jellyfin Web connects, logs in, browses home and persists a visible setting through production PostgreSQL', { skip: !enabled, timeout: 240000 }, async () => {
  const output = path.join(validationOutputRoot(), `jellyfin-web-${randomUUID()}`);
  await mkdir(output, { recursive: true });
  const initialReport = { steps: [] as Array<string>, requests: [] as Array<{ method: string; status: number; origin: string; path: string; queryKeys: string[]; } | { method: string; failure: string | undefined; origin: string; path: string; queryKeys: string[]; }>, pageErrors: [] as Array<(Error)['message']>, consoleErrors: [] as Array<string>, cleanup: [] as Array<{ name: unknown; closed: boolean } | { name: unknown; closed: boolean; error: ReturnType<typeof failureProperty> }> };
  const report: typeof initialReport & {
    client?: { sourceHead: unknown; runtime: unknown };
    cacheReadback?: { source: string; sourceHead: unknown; staleTimeMs: number;  waitedMs?: number; };
    browser?: { revision: string; version: string;  actualVersion?: string; };
    source?: unknown;
    pageErrorStacks?: unknown;
    viewsResponse?: { requestAccept: string; contentType: string; status: number; body: string; };
    preference?: { key: typeof preference; value: unknown };
    layouts?: Array<{ requested: string[]; stored: string[]; reopened?: string[] }>;
    failure?: { name: unknown; message: unknown; stack: unknown; };
    screenshotError?: unknown;
    resources?: unknown;
    runtimeErrors?: unknown[];
  } = initialReport;
  let fixture: Awaited<ReturnType<typeof createWebServerFixture>> | undefined, client: Awaited<ReturnType<typeof serveWebClient>> | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined, failurePage: Page | undefined, failure;
  const sanitize = (text: string) => {
    if (process.env.MEDIAMANAGER_TEST_POSTGRES) text = text.replaceAll(process.env.MEDIAMANAGER_TEST_POSTGRES, '[database credential redacted]');
    for (const secret of fixture?.secrets ?? []) if (secret) text = text.replaceAll(secret, '[credential redacted]');
    return text.replace(/([?&](?:api_key|token|sign)=)[^&\s"']+/giu, '$1[redacted]');
  };
  try {
    const browserSupply = await browserInputs();
    const web = (await jellyfinWebInputs() as (Awaited<ReturnType<typeof import('../../tools/validation/jellyfin-web-inputs.ts').jellyfinWebInputs>>) & { receipt: { sourceHead: unknown; runtimeManifest: { sha256: unknown } } });
    report.client = { sourceHead: web.receipt.sourceHead, runtime: web.receipt.runtimeManifest.sha256 };
    const cacheSource = 'src/utils/query/queryClient.ts';
    const cachePolicy = await readFile(path.join(web.root, 'source', cacheSource), 'utf8');
    const staleTime = /const MAX_STALENESS = (\d+) \* 1000;/u.exec(cachePolicy);
    assert.ok(staleTime, 'The designated client must declare its query-cache freshness period.');
    const staleTimeMs = Number(staleTime[1]) * 1000;
    report.cacheReadback = { source: cacheSource, sourceHead: web.receipt.sourceHead, staleTimeMs };
    report.browser = { revision: browserSupply.revision, version: browserSupply.browserVersion };
    client = await serveWebClient(web.runtime);
    const clientIndex = `${client.origin}/index.html`;
    fixture = await createWebServerFixture({ webClientUrl: clientIndex });
    report.source = fixture.source;
    const userPath = `/Users/${fixture.userId}`;
    const initial = await fixture.administratorRequest(userPath);
    assert.equal(initial.status, 200);
    const regional = { ...(await initial.json()).Configuration, AudioLanguagePreference: 'pt-br', SubtitleLanguagePreference: 'zh-cn' };
    assert.equal((await fixture.administratorRequest(userPath + '/Configuration', { method: 'POST', body: regional })).status, 204);
    assert.notEqual(client.origin, fixture.origin);
    browser = await chromium.launch({ headless: true, executablePath: browserSupply.executable });
    report.browser.actualVersion = browser.version();
    assert.equal(fixtureValue(report, "browser", "actualVersion"), browserSupply.browserVersion);
    const login = async (server: NonNullable<typeof fixture>, driver: NonNullable<typeof browser>) => {
      const context = await driver.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
      const page = await context.newPage();
      failurePage = page;
      page.setDefaultTimeout(30000);
      page.on('pageerror', error => {
        report.pageErrors.push(error.message);
        ((report.pageErrorStacks ??= []) as unknown[]).push(error.stack);
      });
      page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(message.text()); });
      page.on('response', response => report.requests.push({ ...requestPath(response.url()), method: response.request().method(), status: response.status() }));
      page.on('requestfailed', request => report.requests.push({ ...requestPath(request.url()), method: request.method(), failure: request.failure()?.errorText }));

      // A fresh client selects its startup route before accepting server details.
      // Follow its visible connection flow instead of racing that navigation.
      const navigation = await page.goto(`${server.origin}/`);
      assert.equal(navigation!.status(), 200);
      assert.equal(navigation!.url(), clientIndex);
      const entry = navigation!.request().redirectedFrom();
      assert.equal(entry!.url(), `${server.origin}/web/`);
      assert.equal(entry!.redirectedFrom()!.url(), `${server.origin}/`);
      assert.equal(createHash('sha256').update(await navigation!.body()).digest('hex'),
        createHash('sha256').update(await readFile(path.join(web.runtime, 'index.html'))).digest('hex'));
      report.steps.push('server-root-to-designated-client');
      await page.locator('#selectServerPage .btnAddServer').click();
      await page.locator('#txtServerHost').fill(server.origin);
      await page.locator('.addServerForm button[type="submit"]').click();
      await page.locator('#loginPage').waitFor({ state: 'visible' });
      // With no publicly listed users, the client already shows this form.
      await page.locator('#txtManualName').fill(server.username);
      await page.locator('#txtManualPassword').fill(server.password);
      const [authentication] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).origin === server.origin
          && /\/Users\/AuthenticateByName$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'POST')
          .then(async response => {
            assert.equal(response.status(), 200);
            const result = await response.json();
            server.secrets.add(result.AccessToken);
            return result;
          }),
        page.waitForResponse(response => new URL(response.url()).origin === server.origin
          && /\/(?:UserViews|Users\/[^/]+\/Views)$/iu.test(new URL(response.url()).pathname) && response.status() === 200)
          .then(async response => {
            report.viewsResponse = {
              requestAccept: response.request().headers().accept ?? null,
              contentType: response.headers()['content-type'] ?? null,
              status: response.status(),
              body: await response.text()
            };
            const body = JSON.parse(report.viewsResponse.body);
            report.viewsResponse.body = body;
            assert.ok(Array.isArray(body.Items), 'UserViews must return its Items array to the client.');
          }),
        page.locator('.manualLoginForm button[type="submit"]').click()
      ]);
      assert.equal(authentication.User.Id, server.userId);
      await page.waitForURL(/#\/home(?:[?]|$)/u);
      await page.locator('#indexPage').waitFor({ state: 'visible' });
      return page;
    };
    const page = await login(fixture, browser);
    const userMenu = page.locator('button[aria-controls="app-user-menu"]');
    await userMenu.waitFor({ state: 'visible' });
    report.steps.push('connected', 'password-login', 'home-library-views');
    await page.screenshot({ path: path.join(output, 'home.png'), fullPage: true });

    await userMenu.click();
    await page.locator('#app-user-menu a[href="#/mypreferencesmenu"]').click();
    await page.locator('a.lnkDisplayPreferences').click();
    const checkbox = page.locator('#displayPreferencesPage input[name="episodeImagesInNextUp"]');
    await checkbox.waitFor({ state: 'visible' });
    assert.equal(await checkbox.isChecked(), false);
    await checkbox.check();
    const saved = page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
      && /\/DisplayPreferences\/usersettings$/iu.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST');
    const configured = page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
      && /\/Users(?:\/[^/]+)?\/Configuration$/iu.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST');
    await page.locator('#displayPreferencesPage button[type="submit"]').click();
    const [savedResponse, configurationResponse] = await Promise.all([saved, configured]);
    assert.equal(savedResponse.status(), 204);
    assert.equal(configurationResponse.status(), 204);
    const rows = (await fixture.savedPreference(preference) as Array<{ Value: unknown }>);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].Value, 'true');
    report.steps.push('display-setting-saved', 'postgres-value-confirmed');
    report.preference = { key: preference, value: rows[0].Value };

    // This client's persisted query cache remains fresh after its legacy settings
    // POST. Wait for its declared TTL; a full reload then awaits setUserInfo's
    // fetchQuery before useDisplaySettingForm initializes the visible values.
    const waitingSince = Date.now();
    await delay(staleTimeMs + 1000);
    report.cacheReadback.waitedMs = Date.now() - waitingSince;
    const reloaded = page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
      && /\/DisplayPreferences\/usersettings$/iu.test(new URL(response.url()).pathname)
      && response.request().method() === 'GET' && response.status() === 200);
    await page.reload();
    assert.equal((await (await reloaded).json()).CustomPrefs[preference], 'true');
    await checkbox.waitFor({ state: 'visible' });
    assert.equal(await checkbox.isChecked(), true);
    report.steps.push('server-readback', 'reloaded-ui');
    await page.screenshot({ path: path.join(output, 'saved-display.png'), fullPage: true });

    await page.goto(clientIndex + '#/mypreferencesmenu');
    await page.locator('a.lnkPlaybackPreferences:visible').click();
    const audio = page.locator('#selectAudioLanguage:visible');
    await audio.locator('option[value="pt-br"]').waitFor({ state: 'attached' });
    assert.equal(await audio.inputValue(), 'pt-br');
    await page.goto(clientIndex + '#/mypreferencesmenu');
    await page.locator('a.lnkSubtitlePreferences:visible').click();
    const subtitles = page.locator('#selectSubtitleLanguage:visible');
    const traditional = subtitles.locator('option[value="zh-tw"]');
    await traditional.waitFor({ state: 'attached' });
    assert.equal(await subtitles.inputValue(), 'zh-cn');
    assert.equal((await traditional.innerText()).trim(), 'Chinese (Traditional)');
    await subtitles.selectOption({ label: 'Chinese (Traditional)' });
    const [languageSave] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
        && /\/Users(?:\/[^/]+)?\/Configuration$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'POST'),
      page.locator('form:has(#selectSubtitleLanguage) button[type="submit"]:visible').click(),
    ]);
    assert.equal(languageSave.status(), 204);
    const languages = (await (await fixture.administratorRequest(userPath)).json()).Configuration;
    assert.equal(languages.AudioLanguagePreference, 'pt-br');
    assert.equal(languages.SubtitleLanguagePreference, 'zh-tw');
    await page.reload();
    await traditional.waitFor({ state: 'attached' });
    assert.equal(await subtitles.inputValue(), 'zh-tw');
    report.steps.push('regional-audio-and-subtitle-readback', 'traditional-subtitle-saved-and-reloaded');
    await page.screenshot({ path: path.join(output, 'saved-subtitles.png'), fullPage: true });

    const defaults = ['smalllibrarytiles', 'resume', 'resumeaudio', 'resumebook', 'livetv',
      'nextup', 'latestmedia', 'none', 'none', 'none'];
    const openLayout = async (target: Page) => {
      await target.goto(clientIndex + '#/mypreferencesmenu');
      await target.locator('a.lnkHomePreferences:visible').click();
      const form = target.locator('.homeScreenSettingsContainer form:visible');
      await form.locator('#selectHomeSection10 option[value=""]').waitFor({ state: 'attached' });
      await form.locator('button.btnSave').waitFor({ state: 'visible' });
      return form;
    };
    const layout = await openLayout(page);
    const settings = '/DisplayPreferences/usersettings?client=emby&userId=' + fixture.userId;
    const sectionValues = (prefs: Record<string, string>) => defaults.map((_, i) => prefs['homesection' + i]);
    report.layouts = [];
    for (const requested of [
      ['librarybuttons', 'resumebook', 'latestmedia', 'nextup', 'resumeaudio', 'none', 'livetv', 'activerecordings', 'resume', 'smalllibrarytiles'],
      ['', 'none', 'resume', '', 'nextup', 'latestmedia', 'resumeaudio', 'resumebook', 'librarybuttons', ''],
    ]) {
      for (const [i, value] of requested.entries()) await layout.locator('#selectHomeSection' + (i + 1)).selectOption(value);
      const [write, configure] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
          && /\/DisplayPreferences\/usersettings$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'POST'),
        page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
          && /\/Users(?:\/[^/]+)?\/Configuration$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'POST'),
        layout.locator('button.btnSave').click(),
      ]);
      assert.equal(write.status(), 204);
      assert.equal(configure.status(), 204);
      assert.deepEqual(sectionValues(write.request().postDataJSON().CustomPrefs), requested);
      const readback: Response = await fixture.administratorRequest(settings);
      assert.equal(readback.status, 200);
      const prefs: Record<string, string> = (await readback.json()).CustomPrefs;
      assert.equal(prefs[preference], 'true');
      const stored = sectionValues(prefs);
      assert.deepEqual(stored, requested.map((value, i) => value || defaults[i]));
      report.layouts.push({ requested, stored });
    }
    // A second clean browser profile cannot read back the editor's memory or its persisted query cache.
    const reopened = await login(fixture, browser);
    const form = await openLayout(reopened);
    const last = report.layouts.at(-1)!;
    last.reopened = await Promise.all(defaults.map((_, i) => form.locator('#selectHomeSection' + (i + 1)).inputValue()));
    assert.deepEqual(last.reopened, last.requested);
    report.steps.push('two-home-layout-saves-and-clean-profile-readback');
    await reopened.screenshot({ path: path.join(output, 'saved-layout.png'), fullPage: true });
    assertWebObservationsClean({
      fixture,
      client,
      pageErrors: report.pageErrors,
      consoleErrors: report.consoleErrors,
      requests: report.requests,
      ...jellyfinWebObservationPolicy(client, fixture),
    });
  } catch (error) {
    failure = error;
    report.failure = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    if (failurePage) await failurePage.screenshot({ path: path.join(output, 'failure.png'), fullPage: true,
      mask: [failurePage.locator('input[type="password"]'), failurePage.locator('#txtManualName')] }).catch(error => {
      report.screenshotError = error.message;
    });
  } finally {
    if (client) report.resources = Object.fromEntries(client.resources);
    for (const [name, resource] of [['browser', browser], ['client', client], ['production-instance-and-schema', fixture]] satisfies [unknown, unknown][]) {
      if (!resource) continue;
      try { await resource.close(); report.cleanup.push({ name, closed: true }); }
      catch (error) { report.cleanup.push({ name, closed: false, error: failureProperty(error, 'message') }); failure ??= error; }
    }
    report.runtimeErrors = fixture?.errors ?? [];
    await writeFile(path.join(output, 'report.json'), sanitize(JSON.stringify(report, null, 2)));
  }
  if (failure) throw new Error(sanitize((failureProperty(failure, 'message') as string)));
});
