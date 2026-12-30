import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { browserInputs } from '../../../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../../../tools/validation/emby-web-inputs.ts';
import { embyRegistrationPolicy, signInHostedServer, trackEmbyView } from '../emby-connection.mts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient, type WebLibrary } from '../../web-fixture.ts';

export async function embyDashboard(t: TestContext, { populated = false, hasTouch = true, administrator = true, libraryUpdateDuration, resumePlayback }: {
  populated?: WebLibrary; hasTouch?: boolean; administrator?: boolean; libraryUpdateDuration?: number; resumePlayback?: boolean;
} = {},
  beforeLogin?: (fixture: Awaited<ReturnType<typeof createWebServerFixture>>, page: Page) => Promise<void>) {
  const fixture = await createWebServerFixture({ signal: t.signal, legacyAuthorization: false, populated, libraryUpdateDuration, resumePlayback });
  let web: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let handle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const progress = { phase: 'register second screen' };
  let inspect: (() => Promise<void>) | undefined;
  const actions: string[] = [];
  t.after(async () => {
    t.diagnostic(JSON.stringify({ phase: progress.phase, actions }));
    if (inspect && progress.phase !== 'check session and browser') {
      t.diagnostic(JSON.stringify({ pageErrors, failed: requests.filter(row => row.failure || Number(row.status) >= 400),
        consolePaths: consoleErrors.map(row => row.path) }));
      await inspect();
    }
    try { await handle?.close(); } finally {
      try { await web?.close(); } finally { await fixture.close(); }
    }
  });
  const { origin, userId, username, password, administratorRequest } = fixture;
  const operator = await administratorRequest('/Users/' + userId);
  assert.equal(operator.status, 200);
  assert.equal((await administratorRequest('/Users/' + userId + '/Policy', {
    method: 'POST', body: { ...(await operator.json()).Policy, IsAdministrator: administrator, EnableLiveTvAccess: false },
  })).status, 204);
  const reported = randomUUID(), screen = 'Loft screen';
  const declaration = 'MediaBrowser Client="Living room", Device="' + screen + '", DeviceId="' + reported + '", Version="1"';
  const login = await fetch(origin + '/Users/AuthenticateByName', {
    method: 'POST', headers: { Authorization: declaration, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: username, Pw: password }), signal: t.signal,
  });
  assert.equal(login.status, 200);
  const { AccessToken, SessionInfo } = await login.json();
  fixture.secrets.add(AccessToken);
  const receiverHeaders = { Authorization: declaration + ', Token="' + AccessToken + '"', 'Content-Type': 'application/json' };
  const client = web = await serveWebClient((await embyWebInputs()).runtime);
  const supply = await browserInputs();
  const browser = handle = await chromium.launch({ executablePath: supply.executable, headless: true });
  assert.equal(browser.version(), supply.browserVersion);
  const page = await browser.newPage({ locale: 'en-US', hasTouch, viewport: { width: 1280, height: 900 } });
  const subscriptions: string[] = [], updates: { name: string; id?: string }[] = [];
  page.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('SessionEventsStart')) return;
      const { MessageType, Data } = JSON.parse(payload);
      if (MessageType === 'SessionEventsStart') { subscriptions.push(Data); actions.push(MessageType); }
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('SessionEvents')) return;
      const { MessageType, Data } = JSON.parse(payload);
      if (MessageType === 'SessionEvents') {
        updates.push({ name: Data.EventName, id: Data.SessionInfo?.Id });
        actions.push(MessageType + ' ' + Data.EventName);
      }
    });
  });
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
  // The hosted apphost module chooses the HTML5 device icon for Chromium.
  // Report Chromium blocking the external image separately from API failures.
  const blockedIcons = new Set<object>();
  page.on('requestfailed', item => {
    const entry = { ...location(item.url()), method: item.method(), failure: item.failure()?.errorText };
    if (item.resourceType() === 'image' && entry.method === 'GET' && entry.failure === 'net::ERR_BLOCKED_BY_ORB'
      && item.url() === 'https://raw.githubusercontent.com/MediaBrowser/Emby.Resources/master/images/devices/html5.png') {
      blockedIcons.add(entry);
      t.diagnostic('Chromium blocked the hosted Emby HTML5 device icon at ' + item.url());
    }
    requests.push(entry);
  });
  page.on('response', item => {
    const entry = { ...location(item.url()), method: item.request().method(), status: item.status() };
    requests.push(entry);
    if (entry.origin === origin && /\/(?:Devices|Sessions|Plugins|Packages|ScheduledTasks)\b/iu.test(entry.path)) actions.push([entry.method, entry.path, entry.status].join(' '));
  });
  const settled = trackEmbyView(page, origin, /\/(?:Devices(?:\/Info|\/Options)?|Plugins|Packages(?:\/[^/]+)?|ConfigurationPages|Views|ThemeMedia)$/iu);
  const reply = (path: string, method = 'GET') => page.waitForResponse(item => {
    const url = new URL(item.url());
    return url.origin === origin && item.request().method() === method && url.pathname.toLowerCase() === '/emby' + path.toLowerCase();
  });
  await beforeLogin?.(fixture, page);
  progress.phase = administrator ? 'administrator login' : 'viewer login';
  await page.goto(client.origin + '/index.html');
  await signInHostedServer(page, origin + '/emby', username, password);
  async function check() {
    progress.phase = 'check session and browser';
    const who = await fetch(origin + '/Users/Me', { signal: t.signal, headers: receiverHeaders });
    assert.equal(who.status, 200);
    assert.equal((await who.json()).Id, userId);
    assertWebObservationsClean({ fixture, client, pageErrors, requests, ...embyRegistrationPolicy(requests, consoleErrors),
      allowedRequestFailure: entry => blockedIcons.has(entry) });
  }
  return { fixture, origin, page, settled, progress, reply, reported, screen, administratorRequest, check,
    receiverHeaders, subscriptions, updates, session: String(SessionInfo.Id),
    inspectOnFailure(action: () => Promise<void>) { inspect = action; } };
}
