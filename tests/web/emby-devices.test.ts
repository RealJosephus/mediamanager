import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { embyRegistrationPolicy, signInHostedServer, trackEmbyView } from './fixtures/emby-connection.mts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient } from './web-fixture.ts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

type Device = { Id: string; Name: string; CustomName?: string; ReportedDeviceId: string };

test('Emby Web loads an existing device, saves its name and clears it across both dashboard protocols', {
  timeout: 240000,
}, async t => {
  const fixture = await createWebServerFixture({ signal: t.signal, legacyAuthorization: false });
  let web: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let handle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let phase = 'register second screen';
  const actions: string[] = [];
  t.after(async () => {
    t.diagnostic(JSON.stringify({ phase, actions }));
    try { await handle?.close(); } finally {
      try { await web?.close(); } finally { await fixture.close(); }
    }
  });
  const { origin, userId, username, password, administratorRequest } = fixture;
  const operator = await administratorRequest('/Users/' + userId);
  assert.equal(operator.status, 200);
  assert.equal((await administratorRequest('/Users/' + userId + '/Policy', {
    method: 'POST', body: { ...(await operator.json()).Policy, IsAdministrator: true, EnableLiveTvAccess: false },
  })).status, 204);
  const reported = randomUUID(), screen = 'Loft screen';
  const declaration = 'MediaBrowser Client="Living room", Device="' + screen + '", DeviceId="' + reported + '", Version="1"';
  const login = await fetch(origin + '/Users/AuthenticateByName', {
    method: 'POST', headers: { Authorization: declaration, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: username, Pw: password }), signal: t.signal,
  });
  assert.equal(login.status, 200);
  const { AccessToken } = await login.json();
  fixture.secrets.add(AccessToken);
  const client = web = await serveWebClient((await embyWebInputs()).runtime);
  const supply = await browserInputs();
  const browser = handle = await chromium.launch({ executablePath: supply.executable, headless: true });
  assert.equal(browser.version(), supply.browserVersion);
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 1280, height: 900 } });
  await page.context().grantPermissions(['notifications'], { origin: client.origin });
  page.setDefaultTimeout(40000);
  const requests: { method: string; origin: string; path: string; status?: number; failure?: string }[] = [];
  const pageErrors: string[] = [], consoleErrors: { text: string; origin: string; path: string }[] = [];
  const location = (value: string) => {
    const url = new URL(value);
    return { origin: url.origin, path: url.pathname };
  };
  page.on('pageerror', error => pageErrors.push(error.name));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location().url;
    consoleErrors.push({ text: message.text(), ...(/^https?:\/\//u.test(url) ? location(url) : { origin: '', path: '' }) });
  });
  page.on('requestfailed', item => requests.push({ ...location(item.url()), method: item.method(), failure: item.failure()?.errorText }));
  page.on('response', item => {
    const entry = { ...location(item.url()), method: item.request().method(), status: item.status() };
    requests.push(entry);
    if (entry.origin === origin && /\/Devices\b/iu.test(entry.path)) actions.push([entry.method, entry.path, entry.status].join(' '));
  });
  const settled = trackEmbyView(page, origin, /\/(?:Devices(?:\/Info|\/Options)?|Views|ThemeMedia)$/iu);
  const reply = (path: string, method = 'GET') => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === origin && item.request().method() === method && url.pathname.toLowerCase() === '/emby/devices' + path;
  });
  phase = 'administrator login';
  await page.goto(client.origin + '/index.html');
  await signInHostedServer(page, origin + '/emby', username, password);
  const navigate = async (target: string) => {
    const url = new URL(page.url());
    url.hash = '!/devices' + target;
    await page.goto(url.href);
  };
  const form = page.locator('.deviceForm:visible');
  // Use the visible name field independently of the bundled input's DOM id.
  const input = form.getByRole('textbox');
  let registration: string | undefined;
  const open = async (custom: string) => {
    phase = 'registered devices';
    await settled();
    const [list] = await Promise.all([reply(''), navigate('?serverId=' + fixture.source.serverId)]);
    assert.equal(list.status(), 200);
    const items: Device[] = (await list.json()).Items;
    const matches = items.filter(row => row.ReportedDeviceId === reported);
    assert.equal(matches.length, 1);
    const [row] = matches;
    assert.ok(!('Revision' in row));
    registration ??= row.Id;
    assert.equal(row.Id, registration);
    assert.equal(row.Name, custom || screen);
    assert.match(row.Id, /^\d+$/u);
    await page.getByText(custom || screen, { exact: true }).filter({ visible: true }).first().waitFor();
    await settled();
    phase = 'read device and options by list id';
    const [info, options] = await Promise.all([reply('/info'), reply('/options'), navigate('/device.html?id=' + row.Id)]);
    assert.deepEqual([info.status(), options.status()], [200, 200]);
    const details = await info.json();
    assert.equal(details.ReportedDeviceId, reported);
    assert.equal(details.Id, registration);
    assert.equal((await options.json()).CustomName ?? '', custom);
    await form.locator('.reportedName').filter({ hasText: details.Name }).waitFor();
    await settled();
    assert.equal(await input.count(), 1);
    assert.equal(await input.inputValue(), custom);
  };
  async function save(value: string) {
    phase = value ? 'assign name' : 'clear name';
    await input.fill(value);
    const [answer] = await Promise.all([reply('/options', 'POST'), form.locator('button[type="submit"]').click()]);
    assert.equal(answer.status(), 204);
    assert.equal(new URL(answer.url()).searchParams.get('Id'), registration);
    assert.deepEqual(answer.request().postDataJSON(), { CustomName: value });
    assert.equal(await answer.finished(), null);
    const readback = await administratorRequest('/Devices/Info?id=' + reported);
    assert.equal(readback.status, 200);
    const device = await readback.json();
    assert.equal(device.Id, reported);
    assert.equal(device.Name, screen);
    assert.equal(device.CustomName ?? '', value);
  }
  const alias = 'Reading room & cinema';
  await open('');
  await save(alias);
  await open(alias);
  await save('');
  await open('');
  phase = 'check session and browser';
  const who = await fetch(origin + '/Users/Me', { signal: t.signal, headers: { Authorization: declaration + ', Token="' + AccessToken + '"' } });
  assert.equal(who.status, 200);
  assert.equal((await who.json()).Id, userId);
  assertWebObservationsClean({ fixture, client, pageErrors, requests, ...embyRegistrationPolicy(requests, consoleErrors) });
});
