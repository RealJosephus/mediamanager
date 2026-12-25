import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { chromium, type Locator } from 'playwright';
import { defaultConfiguration } from '../../../../src/core/configuration-xml.js';
import { refreshGuideTaskId } from '../../../../src/tasks/refresh-guide-task.js';
import { browserInputs } from '../../../../tools/validation/browser-inputs.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../../../database/postgres-fixture.ts';
import { createTestRuntime } from '../../../helpers/runtime.ts';
import { requireFixture } from '../../../helpers/required-fixture.ts';
import { waitForTaskCompletion } from '../../../helpers/wait-for-reviewed-scan.ts';
import { serveWebClient } from '../../web-fixture.ts';

// Both public dashboards use a real server, PostgreSQL, the installed provider,
// and the guide worker. Only the external subscription service is controlled.
export async function accountFixture(t: TestContext, webRoot: string, hasTouch = false) {
  const username = 'Guide operator', password = randomUUID();
  const account = 'Guide subscriber', secret = randomUUID(), token = randomUUID();
  const subscriptions: string[] = [];
  const calls: string[] = [];
  const service: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://json.schedulesdirect.org');
    const endpoint = url.pathname.slice('/20141201'.length);
    calls.push(endpoint);
    if (endpoint === '/available/countries') return Response.json({
      ZZZ: [{ shortName: 'OLD', fullName: 'Unavailable' }],
      North: [{ shortName: 'USA', fullName: 'United States' }, { shortName: 'CAN', fullName: 'Canada' }],
    });
    if (endpoint === '/token') {
      const body = JSON.parse(String(init?.body));
      assert.ok(body.username === account && body.password === createHash('sha1').update(secret).digest('hex'));
      return Response.json({ message: 'OK', token });
    }
    assert.ok(new Headers(init?.headers).get('token') === token);
    if (endpoint === '/status') return Response.json({ systemStatus: [{ status: 'Online' }], lineups: [] });
    if (endpoint === '/headends') {
      assert.equal(url.searchParams.get('country'), 'USA');
      assert.equal(url.searchParams.get('postalcode'), '12345');
      return Response.json([{ lineups: [{ lineup: 'NORTH', name: 'Regional' }, { lineup: 'LOCAL', name: 'Community' }] }]);
    }
    if (endpoint === '/lineups') return Response.json({ lineups: subscriptions.map(lineup => ({ lineup })) });
    if (endpoint === '/lineups/LOCAL') {
      if (init?.method !== 'PUT') return Response.json({ map: [], stations: [] });
      subscriptions.push('LOCAL');
      return Response.json({ code: 0 });
    }
    throw Error('Unexpected subscription endpoint ' + endpoint);
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mm-guide-account-'));
  const serverId = randomUUID().replaceAll('-', '');
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined;
  let application: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  let clientHandle: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let browserHandle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    try { await browserHandle?.close(); } finally {
      try { await clientHandle?.close(); } finally {
        try { await application?.close(); } finally {
          try { await dropPostgresTestDatabase(database); } finally { await rm(directory, { recursive: true, force: true }); }
        }
      }
    }
  });
  database = await createPostgresTestDatabase(null, 'web_guide_account');
  // The runtime resolves config and log next to the program data directory.
  // Both dashboards must own their own livetv.xml even on the same runner.
  const runtime = application = await createTestRuntime({ database, serverId, programDataPath: path.join(directory, 'program'),
    configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true, EnableLegacyAuthorization: false },
    pluginOptions: { options: { 'schedules-direct': { fetch: service } } } });
  const user = await runtime.users.createUser({ Name: username, Password: password });
  const details = requireFixture(await runtime.users.getUser(user.Id), 'dashboard administrator');
  await runtime.users.updatePolicy(user.Id, { ...details.Policy, IsAdministrator: true });
  const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const { AccessToken } = await runtime.apiKeys.create('Read persisted guide settings');
  const read = async (route: string) => {
    const response = await fetch(origin + route, { headers: { Authorization: 'MediaBrowser Token="' + AccessToken + '"' } });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await read('/System/Configuration/LiveTv')).ListingProviders.length, 0);
  const supply = await browserInputs();
  const client = clientHandle = await serveWebClient(webRoot);
  const browser = browserHandle = await chromium.launch({ executablePath: supply.executable, headless: true });
  assert.equal(browser.version(), supply.browserVersion);
  const page = await browser.newPage({ locale: 'en-US', hasTouch, viewport: { width: 1280, height: 900 } });
  await page.context().grantPermissions(['notifications'], { origin: client.origin });
  const failures: string[] = [];
  const writes: string[] = [];
  const requests: string[] = [];
  const redact = (value: string) => value.replace(/[?#][^\s)]*/gu, '').replace(/[0-9a-f-]{32,}/giu, '[id]')
    .replaceAll(account, '[account]').replaceAll(username, '[user]');
  const failed = (method: string, address: string, reason: string | number) => {
    const url = new URL(address);
    requests.push(method + ' ' + redact(url.pathname) + ' ' + reason);
  };
  t.after(() => t.diagnostic(JSON.stringify({ writes, subscriptions, requests })));
  page.on('response', response => {
    if (response.status() >= 400) failed(response.request().method(), response.url(), response.status());
  });
  page.on('requestfailed', request => failed(request.method(), request.url(), request.failure()?.errorText ?? 'failed'));
  page.on('pageerror', error => {
    const route = page.url().split('#').at(1)?.split(/[?&]/u)[0] ?? '';
    failures.push(redact(route + ' ' + (error.stack ?? error.message)).slice(0, 1000));
  });
  page.on('request', request => {
    const url = new URL(request.url()), { search } = url;
    if (search.includes(secret) || search.includes(token) || /[?&]pw=/iu.test(search)) failures.push('Credential in URL');
    if (url.origin === origin && request.method() === 'POST' && /\/LiveTv\/ListingProviders$/iu.test(url.pathname)) {
      writes.push([...url.searchParams.keys()].filter(key => /^validate(?:login|listings)$/iu.test(key)).join().toLowerCase());
    }
  });
  await page.goto(client.origin + '/index.html');
  let id: string | undefined;
  async function submit(button: Locator, flag: 'ValidateLogin' | 'ValidateListings') {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(60000)]);
    const [completion, result] = await Promise.all([
      waitForTaskCompletion(runtime.tasks, refreshGuideTaskId, { signal }),
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === origin && /\/LiveTv\/ListingProviders$/iu.test(url.pathname)
          && [...url.searchParams].some(([key, value]) => key.toLowerCase() === flag.toLowerCase() && value === 'true')
          && response.request().method() === 'POST';
      }),
      button.click(),
    ]);
    assert.equal(result.status(), 200);
    assert.ok(completion);
    assert.equal(completion[0].Result.Status, 'Completed', completion[0].Result.ErrorMessage);
    const saved = await result.json();
    const config = await read('/System/Configuration/LiveTv');
    assert.deepEqual(writes, flag === 'ValidateLogin' ? ['validatelogin'] : ['validatelogin', 'validatelistings']);
    assert.equal(config.ListingProviders.length, 1);
    const [guide] = config.ListingProviders;
    assert.equal(guide.Type, 'SchedulesDirect');
    assert.ok(guide.Password === secret && guide.Username === account);
    assert.ok(saved.Id && saved.Id === guide.Id);
    if (flag === 'ValidateLogin') {
      id = saved.Id;
      assert.deepEqual(subscriptions, []);
    } else {
      assert.equal(guide.Id, id);
      assert.equal(guide.Country, 'USA');
      assert.equal(guide.ZipCode, '12345');
      assert.equal(guide.ListingsId, 'LOCAL');
      assert.deepEqual(subscriptions, ['LOCAL']);
      assert.ok(calls.includes('/available/countries') && calls.includes('/headends'));
      const providers = await read('/emby/LiveTv/ListingProviders');
      assert.equal(providers[0].SetupUrl, 'configurationpage?name=schedules-direct');
      assert.ok(!JSON.stringify(providers).includes(secret));
    }
    assert.deepEqual(failures, []);
    return guide.Id as string;
  }
  return { page, origin, serverId, username, password, account, secret, submit, read, failures };
}
