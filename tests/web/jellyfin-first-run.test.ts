import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { freshInstance } from '../helpers/fresh-instance.ts';
import { readRecoveryCode } from './fixtures/recovery.mts';
import { assertWebObservationsClean, jellyfinWebObservationPolicy, serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'postgres'];

test('Jellyfin Web sets up a fresh server under a base path and recovers the first account after restart',
  { timeout: 240000 }, async t => {
    const startedAt = performance.now(), phases: Record<string, number> = {};
    const mark = (phase: string) => { phases[phase] = Math.round(performance.now() - startedAt); };
    t.after(() => t.diagnostic(JSON.stringify({ phases })));
    const state = await freshInstance(t);
    mark('instance');
    const supply = await browserInputs(), web = await jellyfinWebInputs();
    mark('inputs');
    const client = await serveWebClient(web.runtime);
    let handle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    t.after(async () => { try { await handle?.close(); } finally { await client.close(); } });
    const browser = handle = await chromium.launch({ executablePath: supply.executable, headless: true });
    assert.equal(browser.version(), supply.browserVersion);
    const username = 'First owner', password = randomUUID();
    const secrets = new Set<string>([password]);
    const writes: string[] = [];
    t.after(() => t.diagnostic(JSON.stringify({ source: web.receipt.sourceHead, browser: browser.version(), writes })));
    async function addServer() {
      const fixture = { origin: state.origin! + '/media' };
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
      await page.context().grantPermissions(['notifications'], { origin: client.origin });
      page.setDefaultTimeout(40000);
      const requests: { origin: string; path: string; method: string; failure?: string; status?: number }[] = [];
      const pageErrors: string[] = [], consoleErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.name));
      page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
      page.on('request', request => {
        if ([...secrets].some(value => request.url().includes(value))) pageErrors.push('Credential in URL');
      });
      page.on('requestfailed', request => {
        const url = new URL(request.url());
        requests.push({ origin: url.origin, path: url.pathname, method: request.method(), failure: request.failure()?.errorText });
      });
      page.on('response', response => {
        const url = new URL(response.url()), method = response.request().method();
        if (url.origin === state.origin && method === 'POST' && /\/(?:Startup|Users)\//iu.test(url.pathname)) {
          writes.push(url.pathname + ' ' + response.status());
        }
        requests.push({ origin: url.origin, path: url.pathname, method, status: response.status() });
      });
      await page.goto(client.origin + '/index.html');
      await page.locator('#selectServerPage .btnAddServer').click();
      await page.locator('#txtServerHost').fill(fixture.origin);
      await page.locator('.addServerForm button[type="submit"]').click();
      async function finish() {
        await page.close();
        assertWebObservationsClean({ client, requests, pageErrors, consoleErrors, ...jellyfinWebObservationPolicy(client, fixture) });
      }
      return { page, finish };
    }
    const responseFor = (page: Page, route: string, method = 'POST') => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === state.origin && url.pathname.toLowerCase() === '/media' + route.toLowerCase()
        && response.request().method() === method;
    });
    async function submit(page: Page, form: string, route: string, status = 204) {
      const [result] = await Promise.all([
        responseFor(page, route), page.locator(form + ':visible button[type="submit"]').click(),
      ]);
      assert.equal(result.status(), status, route);
      return result;
    }

    assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, false);
    const wizard = await addServer(), page = wizard.page;
    mark('wizard');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.wizardStartForm #txtServerName')?.value === 'Initial');
    await page.locator('.wizardStartForm #txtServerName').fill('Browser studio');
    await page.locator('.wizardStartForm #selectLocalizationLanguage').selectOption('en-US');
    await submit(page, '.wizardStartForm', '/Startup/Configuration');
    await page.waitForFunction(() => Boolean(document.querySelector<HTMLInputElement>('.wizardUserForm #txtUsername')?.value));
    await page.locator('.wizardUserForm #txtUsername').fill(username);
    await page.locator('.wizardUserForm #txtManualPassword').fill(password);
    await page.locator('.wizardUserForm #txtPasswordConfirm').fill(password);
    const [library] = await Promise.all([
      responseFor(page, '/Library/VirtualFolders', 'GET'), submit(page, '.wizardUserForm', '/Startup/User'),
    ]);
    assert.equal(library.status(), 200);
    assert.deepEqual(await library.json(), []);
    await page.locator('#wizardLibraryPage .button-submit').click();
    await page.locator('.wizardSettingsForm #selectLanguage').selectOption('fr');
    await page.locator('.wizardSettingsForm #selectCountry').selectOption('CA');
    await submit(page, '.wizardSettingsForm:has(#selectCountry)', '/Startup/Configuration');
    await page.locator('.wizardSettingsForm label:has(#chkRemoteAccess)').click();
    assert.equal(await page.locator('#chkRemoteAccess').isChecked(), false);
    await submit(page, '.wizardSettingsForm:has(#chkRemoteAccess)', '/Startup/RemoteAccess');
    // The Web client reloads its document from the completion callback.
    // Closing the context while Chromium swaps renderers can stall page.close().
    const [completed] = await Promise.all([responseFor(page, '/Startup/Complete'),
      page.waitForEvent('load'), page.locator('.btnWizardNext').click()]);
    assert.equal(completed.status(), 204);
    mark('configured');
    await page.locator('#loginPage:visible .btnForgotPassword, #selectServerPage:visible .btnAddServer').first().waitFor();
    mark('returnedToSignIn');
    await wizard.finish();
    mark('closed');

    await state.reopen!();
    mark('reopened');
    assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, true);
    assert.equal((await state.request!('/Startup/Configuration')).status, 401);
    const token = await state.login!(username, password);
    mark('authenticated');
    assert.deepEqual((await state.request!('/Startup/Configuration', { token })).body, {
      ServerName: 'Browser studio', UICulture: 'en-US', PreferredMetadataLanguage: 'fr', MetadataCountryCode: 'CA',
    });
    assert.equal(state.runtime!.networkConfiguration.EnableRemoteAccess, false);
    const recovery = await addServer();
    mark('recovery');
    // The PIN controller uses the legacy ApiClient singleton, initialized
    // from the last saved server when the application starts.
    await recovery.page.locator('#loginPage .btnForgotPassword').waitFor();
    await recovery.page.reload();
    mark('restored');
    await recovery.page.locator('#loginPage .btnForgotPassword').click();
    await recovery.page.locator('.forgotPasswordForm #txtName').fill(username);
    const started = await submit(recovery.page, '.forgotPasswordForm', '/Users/ForgotPassword', 200);
    const { Pin, PinFile } = await readRecoveryCode(started, state.root, username);
    secrets.add(Pin);
    await recovery.page.locator('.dialog:visible').filter({ hasText: PinFile }).locator('button[data-id="ok"]').click();
    await recovery.page.locator('.forgotPasswordPinForm #txtPin').fill(Pin);
    const done = await submit(recovery.page, '.forgotPasswordPinForm', '/Users/ForgotPassword/Pin', 200);
    assert.deepEqual(await done.json(), { Success: true, UsersReset: [username] });
    await recovery.page.locator('.dialog:visible').filter({ hasText: username }).waitFor();
    await assert.rejects(stat(PinFile), { code: 'ENOENT' });
    await recovery.finish();
    mark('recovered');

    const login = await addServer(), form = login.page.locator('#loginPage:visible');
    const account = form.locator('#divUsers button.card:visible').first(), name = form.locator('#txtManualName:visible');
    await name.or(account).first().waitFor();
    if (await account.isVisible()) await form.locator('.btnManual').click();
    await name.fill(username);
    await form.locator('#txtManualPassword').fill(Pin);
    const authenticated = await submit(login.page, '.manualLoginForm', '/Users/AuthenticateByName', 200);
    const { User } = await authenticated.json();
    assert.equal(User.Name, username);
    assert.equal(User.Policy.IsAdministrator, true);
    await login.page.locator('#indexPage').waitFor();
    await login.finish();
    mark('verified');
    assert.deepEqual(state.errors, []);
    for (const route of ['/Users/ForgotPassword', '/Users/ForgotPassword/Pin']) {
      assert.equal(writes.filter(entry => entry.toLowerCase() === '/media' + route.toLowerCase() + ' 200').length, 1);
    }
  });
