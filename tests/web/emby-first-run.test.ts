import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { freshInstance } from '../helpers/fresh-instance.ts';
import { connectHostedServer, signInHostedServer } from './fixtures/emby-connection.mts';
import { readRecoveryCode } from './fixtures/recovery.mts';
import { serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['browser', 'embyWeb', 'postgres'];

test('hosted Emby Web submits the setup forms and recovers the first account in a separate session',
  { timeout: 240000 }, async t => {
    const state = await freshInstance(t);
    const origin = state.origin!, address = origin + '/media/emby';
    const { Id: serverId, StartupWizardCompleted } = await (await fetch(address + '/System/Info/Public')).json();
    assert.equal(StartupWizardCompleted, false);
    assert.ok(serverId);
    // The setup pages after the first step use the hosted client's current server.
    // Keep the first account untouched by authenticating a separate administrator.
    const first = await state.request!('/Startup/User');
    assert.equal(first.status, 200);
    const users = state.runtime!.users;
    const operator = 'Setup operator', operatorPassword = randomUUID();
    const admin = await users.createUser({ Name: operator, Password: operatorPassword });
    const current = await users.getUser(admin.Id);
    assert.ok(current);
    await users.updatePolicy(admin.Id, { ...current.Policy, IsAdministrator: true });
    const username = 'Owner + Team', password = randomUUID() + ' + & =';
    const secrets = new Set([operatorPassword, password]);
    const client = await serveWebClient((await embyWebInputs()).runtime);
    let handle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    t.after(async () => { try { await handle?.close(); } finally { await client.close(); } });
    const supply = await browserInputs();
    const browser = handle = await chromium.launch({ executablePath: supply.executable, headless: true });
    assert.equal(browser.version(), supply.browserVersion);
    const failures: string[] = [];
    async function open() {
      const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 1280, height: 900 } });
      await page.context().grantPermissions(['notifications'], { origin: client.origin });
      page.setDefaultTimeout(40000);
      page.on('pageerror', error => failures.push(error.name));
      page.on('request', request => {
        if ([...secrets].some(value => request.url().includes(encodeURIComponent(value)))) failures.push('Credential in URL');
      });
      await page.goto(client.origin + '/index.html');
      return page;
    }
    async function route(page: Page, name: string) {
      const url = new URL(page.url());
      url.hash = '!/' + name + '.html?serverId=' + serverId;
      await page.goto(url.href);
    }
    function responseFor(page: Page, route: string, method = 'POST') {
      return page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === origin && url.pathname.toLowerCase().endsWith('/' + route.toLowerCase())
          && response.request().method() === method;
      });
    }
    async function submit(page: Page, selector: string, route: string, status = 204) {
      const [response] = await Promise.all([
        responseFor(page, route), page.locator(selector + ':visible button[type="submit"]').click(),
      ]);
      assert.equal(response.status(), status, route);
      assert.match(await response.request().headerValue('content-type') ?? '', /^application\/x-www-form-urlencoded/iu);
      return response;
    }

    const page = await open();
    await signInHostedServer(page, address, operator, operatorPassword);
    await route(page, 'wizard/wizardstart');
    await page.locator('form:visible .selectLocalizationLanguage').selectOption('en-US');
    await submit(page, 'form:has(.selectLocalizationLanguage)', 'Startup/Configuration');
    const owner = page.locator('form:visible:has(.txtPasswordConfirm)');
    await owner.locator('.txtUsername').waitFor();
    await page.waitForFunction(value => Array.from(document.querySelectorAll<HTMLInputElement>('form .txtUsername'))
      .some(input => input.getClientRects().length > 0 && input.value === value), first.body.Name);
    await owner.locator('.txtUsername').fill(username);
    await owner.locator('.txtPassword').fill(password);
    await owner.locator('.txtPasswordConfirm').fill(password);
    const [library, user] = await Promise.all([
      responseFor(page, 'Library/VirtualFolders/Query', 'GET'), submit(page, 'form:has(.txtPasswordConfirm)', 'Startup/User', 200),
    ]);
    assert.deepEqual(await user.json(), { Name: username });
    assert.equal(library.status(), 200);
    assert.deepEqual((await library.json()).Items, []);
    await page.locator('.btnWizardNext:visible').click();
    // The hosted wizard goes directly from libraries to automatic port mapping.
    const remote = page.locator('form:visible:has(.chkEnableUpnp)');
    await remote.locator('label:has(.chkEnableUpnp)').click();
    assert.equal(await remote.locator('.chkEnableUpnp').isChecked(), false);
    await submit(page, 'form:has(.chkEnableUpnp)', 'Startup/RemoteAccess');
    // Leave the third-party terms unaccepted. Completion is tested independently over HTTP.
    const agreement = page.locator('form:visible:has(.chkAccept)');
    await agreement.waitFor();
    assert.equal(await agreement.locator('.chkAccept').isChecked(), false);
    await page.close();
    assert.equal((await state.request!('/System/Info/Public')).body.StartupWizardCompleted, false);
    assert.deepEqual((await state.request!('/Startup/Configuration')).body, {
      UICulture: 'en-US', ServerName: 'Initial', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en',
    });
    assert.equal(state.runtime!.networkConfiguration.EnableRemoteAccess, true);
    assert.equal(state.runtime!.networkConfiguration.EnableUPnP, false);
    assert.ok(await state.login!(username, password));

    // The hosted client registers both anonymous routes even when the link is hidden.
    const recovery = await open();
    await connectHostedServer(recovery, address);
    await route(recovery, 'startup/forgotpassword');
    await recovery.locator('form:visible .txtName').fill(username);
    const started = await submit(recovery, 'form:has(.txtName)', 'Users/ForgotPassword', 200);
    const { Pin, PinFile } = await readRecoveryCode(started, state.root, username);
    secrets.add(Pin);
    await recovery.locator('.dialogContentInner:visible').filter({ hasText: PinFile }).waitFor();
    await recovery.locator('.btnOption:visible').click();
    await route(recovery, 'startup/forgotpasswordpin');
    await recovery.locator('form:visible .txtPin').fill(Pin);
    const done = await submit(recovery, 'form:has(.txtPin)', 'Users/ForgotPassword/Pin', 200);
    assert.deepEqual(await done.json(), { Success: true, UsersReset: [username] });
    await recovery.locator('.dialogContentInner:visible').filter({ hasText: username }).waitFor();
    await assert.rejects(stat(PinFile), { code: 'ENOENT' });
    await recovery.close();
    await state.reopen!();
    assert.ok(await state.login!(username, Pin));
    assert.deepEqual(failures, []);
    assert.deepEqual(state.errors, []);
  });
