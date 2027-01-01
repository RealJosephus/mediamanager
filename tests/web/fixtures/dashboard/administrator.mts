import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type ConsoleMessage, type Locator, type Page, type Request, type WebSocket } from 'playwright';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { browserInputs } from '../../../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../../../tools/validation/jellyfin-web-inputs.ts';
import { assertWebObservationsClean, createWebServerFixture, jellyfinWebObservationPolicy, serveWebClient, type WebLibrary } from '../../web-fixture.ts';
import { startupProbes } from '../restart/network-probes.mts';
import { recoveredPlaybackError } from '../hls-playback.mts';
import { observeLoginSockets } from './login-sockets.mts';

type Fixture = Awaited<ReturnType<typeof createWebServerFixture>>;

export async function resetMovieFilters(filters: Locator) {
  await filters.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await filters.locator('input[type="checkbox"]:checked').first().waitFor({ state: 'detached' });
  // Reset keeps the popover open. Click the backdrop outside its paper.
  await filters.locator('.MuiBackdrop-root').click({ position: { x: 4, y: 4 } });
  await filters.waitFor({ state: 'hidden' });
}

// The original Users screen binds the card menu in its first mount effect.
// Open the user selector first so the same signed-in client already has a
// user query while the dashboard revalidates it.
export async function openDashboardUsers(page: Page, client: string, fixture: Pick<Fixture, 'origin' | 'username' | 'userId'>) {
  const users = () => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && /^\/Users$/iu.test(url.pathname) && response.request().method() === 'GET';
  });
  const [accounts] = await Promise.all([users(), page.goto(client + '/index.html#/dashboard/libraries/nfo')]);
  assert.equal(accounts.status(), 200);
  const items = await accounts.json();
  assert.ok(Array.isArray(items));
  assert.ok(items.some(user => user.Id === fixture.userId && user.Name === fixture.username));
  await page.locator('#metadataNfoPage').getByRole('combobox').first().click();
  await page.getByRole('option', { name: fixture.username, exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('listbox').waitFor({ state: 'hidden' });
  const [list] = await Promise.all([users(), page.locator('a[href="#/dashboard/users"]:visible').first().click()]);
  assert.equal(list.status(), 200);
  await page.locator('#userProfilesPage .localUsers').getByText(fixture.username, { exact: true }).waitFor();
  return items;
}

export async function selectDashboardFile(page: Page, origin: string, button: Locator, field: Locator, root: string, ...segments: string[]) {
  const filename = path.join(root, ...segments);
  await button.click();
  const picker = page.locator('#txtDirectoryPickerPath');
  await picker.waitFor({ state: 'visible' });
  for (const directory of [root, ...segments.slice(0, -1)]) {
    await page.locator('.lnkDirectory').filter({ hasText: directory }).click();
  }
  await page.locator('.lnkFile').filter({ hasText: path.basename(filename) }).click();
  assert.equal(await picker.inputValue(), filename);
  const [validated] = await Promise.all([page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname.toLowerCase() === '/environment/validatepath' && response.request().method() === 'POST';
  }), page.locator('form').filter({ has: picker }).locator('button[type="submit"]').click()]);
  assert.equal(validated.status(), 204);
  assert.equal(validated.request().postDataJSON().Path, filename);
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await field.inputValue(), filename);
}

export async function waitForDashboardQueryExpiry(root: string, signal: AbortSignal) {
  const policy = await readFile(path.join(root, 'source/src/utils/query/queryClient.ts'), 'utf8');
  const freshness = /const MAX_STALENESS = (\d+) \* 1000;/u.exec(policy);
  assert.ok(freshness);
  const declaredMs = Number(freshness[1]) * 1000;
  const since = Date.now();
  await delay(declaredMs + 1000, undefined, { signal });
  return { declaredMs, waitedMs: Date.now() - since };
}

export async function administrator(t: TestContext, prepare?: (fixture: Fixture) => Promise<void>, populated: WebLibrary = false,
  observe?: (page: Page, id: string) => void) {
  const supply = await browserInputs(), web = await jellyfinWebInputs();
  const preparation: { runtimeErrors?: unknown[] } = {};
  const fixture = await createWebServerFixture({ signal: t.signal, populated, preparation });
  let clientHandle: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let browserHandle: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    try { await browserHandle?.close(); } finally {
      try { await clientHandle?.close(); } finally { await fixture.close(); }
    }
  });
  const user = await (await fixture.administratorRequest('/Users/' + fixture.userId)).json();
  const policy = await fixture.administratorRequest('/Users/' + fixture.userId + '/Policy', {
    method: 'POST', body: { ...user.Policy, IsAdministrator: true },
  });
  assert.equal(policy.status, 204);
  await prepare?.(fixture);
  const client = clientHandle = await serveWebClient(web.runtime);
  const browser = browserHandle = await chromium.launch({ headless: true, executablePath: supply.executable });
  const responses: Array<{ path: string; method: string; status: number }> = [];
  const requests: Array<{ origin: string; path: string; method: string; failure?: string; status?: number }> = [];
  const probes = startupProbes(fixture.origin);
  const pageErrors: Array<{ message: string; stack?: string }> = [], consoleErrors: ReturnType<typeof probes.consoleError>[] = [];
  // The Web shell invalidates user queries while leaving a paired session.
  // Match each diagnostic to a real denial on that browser after logout
  // started. Reads issued before revocation must still succeed.
  const retiring = new WeakSet<Request>();
  const denied = new Set<object>();
  const signOutErrors = new Map<number, string>();
  const missingMusic = new Map<number, { page: Page; hash: string }>();
  const verifiedMusic = new Set<number>();
  const hlsErrors = new Map<number, ConsoleMessage>();
  const rejectedPaths: string[] = [];
  const logoutRequests = new Set<Request>();
  const deniedReconnects = new Set<number>();
  let observeReconnect: ((page: Page, text: string, index: number) => void) | undefined;
  let verifyReconnects: (() => void) | undefined;
  let leaving: Page | undefined, revocations = 0;
  function observeSignOut(browser: Page, token: string) {
    const { authentication } = fixture.application;
    const revoked = (value: string) => { if (value === token) revocations++; };
    authentication.on('TokenRevoked', revoked);
    t.after(() => { authentication.off('TokenRevoked', revoked); });
    leaving = browser;
    logoutRequests.clear();
    revocations = 0;
    // The pinned SDK reconnects after close when subscriptions outlive
    // logout. A failed handshake has no Playwright HTTP Response. Correlate
    // the viewer's new socket, the server upgrade and the browser diagnostic
    // with the exact retired token, without putting its URL in the report.
    const retiredPath = '/socket?ApiKey=' + encodeURIComponent(token);
    const viewerUrl = fixture.origin.replace(/^http/u, 'ws') + retiredPath;
    const refusal = 'Error during WebSocket handshake: Unexpected response code: 403';
    const attempts: { closed: boolean; frames: number; refused: boolean }[] = [];
    let upgrades = 0;
    const observeUpgrade = (request: IncomingMessage) => {
      if (revocations === 1 && request.url === retiredPath && request.headers.origin === client.origin) upgrades++;
    };
    const listeners = fixture.application.networkHost.listeners;
    for (const { server } of listeners) server.on('upgrade', observeUpgrade);
    t.after(() => { for (const { server } of listeners) server.off('upgrade', observeUpgrade); });
    browser.on('websocket', socket => {
      if (socket.url() !== viewerUrl || !logoutRequests.size || revocations !== 1) return;
      const attempt = { closed: false, frames: 0, refused: false };
      attempts.push(attempt);
      socket.on('framereceived', () => { attempt.frames++; });
      socket.on('framesent', () => { attempt.frames++; });
      socket.on('socketerror', message => { attempt.refused = message === refusal; });
      socket.on('close', () => { attempt.closed = true; });
    });
    observeReconnect = (page, text, index) => {
      if (page === browser && revocations === 1 && logoutRequests.size &&
          text === "WebSocket connection to '" + viewerUrl + "' failed: " + refusal) deniedReconnects.add(index);
    };
    verifyReconnects = () => {
      t.diagnostic(JSON.stringify({ retiredViewer: { revocations, upgrades, attempts, diagnostics: deniedReconnects.size } }));
      assert.equal(revocations, 1);
      assert.equal(logoutRequests.size, 2);
      assert.equal(upgrades, attempts.length);
      assert.equal(deniedReconnects.size, attempts.length);
      for (const attempt of attempts) assert.deepEqual(attempt, { closed: true, frames: 0, refused: true });
    };
    return async () => {
      leaving = undefined;
      assert.equal(logoutRequests.size, 2);
      assert.equal(revocations, 1);
      for (const request of logoutRequests) {
        const auth = authentication.read({ headers: await request.allHeaders(), url: request.url() });
        assert.ok(auth.Token === token, 'Both sign-out requests must use the paired viewer token');
      }
    };
  }
  const socketEndpoint = fixture.origin.replace(/^http:/u, 'ws:') + '/socket';
  const credentials = new WeakMap<Page, string>();
  const loginSockets = new WeakMap<Page, ReturnType<typeof observeLoginSockets>>();
  const verifiedLoginDenials = new Set<number>();
  function verifyLoginSockets(page: Page) {
    const observer = loginSockets.get(page), token = credentials.get(page);
    assert.ok(observer && token);
    const denials = observer.verify(token);
    for (const index of denials) verifiedLoginDenials.add(index);
    return { anonymousDenials: denials.length, keepAlive: true };
  }
  const reconnects = new Map<WebSocket, { id: string; handshake?: 'starting' | 'ready' }>();
  const restart = { offlineAttempts: 0, offlineReads: [] as string[], authenticated: new Set<string>() };
  const starting = new WeakSet<Request>();
  const disconnected = new Set<object>(), offlineErrors = new Map<number, string>();
  let stopping: Fixture['application'] | undefined;
  const offline = () => stopping && fixture.application === stopping
    && stopping.networkHost.listeners.every(listener => !listener.server.listening);
  async function observeRestart(restore: () => Promise<void>) {
    stopping = fixture.application;
    try {
      await probes.duringRestart(restore);
      assert.notEqual(fixture.application, stopping);
      assert.ok(stopping.networkHost.listeners.every(listener => !listener.server.listening));
      await probes.verifyRecovery(page.request);
      for (const [socket, attempt] of reconnects) {
        if (attempt.handshake && !socket.isClosed()) restart.authenticated.add(attempt.id);
      }
    } finally {
      // Include failed startup reads even outside the dashboard route list.
      // The URL query and request headers can contain credentials.
      t.diagnostic(JSON.stringify({ restartResponses: requests.filter(entry => entry.status && entry.status >= 500),
        restartSockets: [...reconnects].map(([socket, { handshake }]) => ({ handshake, closed: socket.isClosed() })) }));
    }
    return restart;
  }
  async function openLogin(id: string, origin = fixture.origin) {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
    const sockets = observeLoginSockets(page, origin);
    loginSockets.set(page, sockets);
    observe?.(page, id);
    // Installing packages also uses service worker notifications on an empty library.
    await page.context().grantPermissions(['notifications'], { origin: client.origin });
    page.setDefaultTimeout(40000);
    page.on('pageerror', error => pageErrors.push({ message: error.message, stack: error.stack }));
    page.on('request', request => {
      // The next instance can finish starting before Playwright delivers
      // the response. The dashboard's later 45-second poll is outside it.
      if (offline()) starting.add(request);
      if (page !== leaving) return;
      const { origin, pathname } = new URL(request.url());
      if (origin !== fixture.origin) return;
      if (request.method() === 'POST' && pathname === '/Sessions/Logout') logoutRequests.add(request);
      if (logoutRequests.size && request.method() === 'GET' && ['/System/Info', '/SyncPlay/List', '/UserViews', '/Users'].includes(pathname)) {
        retiring.add(request);
      }
    });
    page.on('websocket', socket => {
      // The restored listener can authenticate a dashboard before the
      // lifecycle publishes onReady. Require a new socket after the old
      // listeners closed, with this page's login and a live connection
      // still present after the dashboard confirms recovery.
      if (!stopping || stopping.networkHost.listeners.some(listener => listener.server.listening)) return;
      const url = new URL(socket.url());
      const token = credentials.get(page);
      if (url.origin + url.pathname !== socketEndpoint || !token || token !== url.searchParams.get('ApiKey')) return;
      const attempt: { id: string; handshake?: 'starting' | 'ready' } = { id };
      reconnects.set(socket, attempt);
      socket.on('framereceived', ({ payload }) => {
        if (attempt.handshake || typeof payload !== 'string' || !payload.includes('ForceKeepAlive')) return;
        const frame = JSON.parse(payload);
        if (frame.MessageType === 'ForceKeepAlive' && frame.Data === 60) {
          attempt.handshake = stopping === fixture.application ? 'starting' : 'ready';
        }
      });
    });
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const text = message.text();
      sockets.consoleError(text, consoleErrors.length);
      observeReconnect?.(page, text, consoleErrors.length);
      if (page === leaving && logoutRequests.size && text === 'Failed to load resource: the server responded with a status of 401 (Unauthorized)'
        && message.location().url.startsWith(fixture.origin + '/')) {
        signOutErrors.set(consoleErrors.length, new URL(message.location().url).pathname);
      }
      const refused = /^WebSocket connection to '([^']+)' failed: Error in connection establishment: net::ERR_CONNECTION_REFUSED$/u.exec(text);
      if (offline() && refused && refused[1].startsWith(socketEndpoint + '?')
        && fixture.secrets.has(new URL(refused[1]).searchParams.get('ApiKey') ?? '')) {
        restart.offlineAttempts++;
        return;
      }
      if (offline() && text === 'Failed to load resource: net::ERR_CONNECTION_REFUSED'
        && message.location().url.startsWith(fixture.origin + '/')) {
        offlineErrors.set(consoleErrors.length, new URL(message.location().url).pathname);
      }
      if (text === 'Translation key is missing from dictionary: Music' && message.location().url.startsWith(client.origin + '/')) {
        missingMusic.set(consoleErrors.length, { page, hash: new URL(page.url()).hash });
      }
      if (text.startsWith('HLS Error:')) hlsErrors.set(consoleErrors.length, message);
      const observation = probes.consoleError(message);
      observation.text = text.replace(/([?&]ApiKey=)[^&'\s]+/giu, '$1[redacted]');
      consoleErrors.push(observation);
    });
    page.on('requestfailed', request => {
      const url = new URL(request.url());
      const entry = { origin: url.origin, path: url.pathname, method: request.method(), failure: request.failure()?.errorText };
      requests.push(entry);
      if (entry.failure === 'net::ERR_NO_BUFFER_SPACE') {
        const peer = url.origin === fixture.origin ? 'server' : url.origin === client.origin ? 'web' : 'other';
        t.diagnostic(JSON.stringify({ failure: entry.failure, peer, method: entry.method, resource: request.resourceType(),
          route: peer === 'server' ? entry.path.split('/')[1] : undefined, time: request.timing() }));
      }
      if (offline() && entry.origin === fixture.origin && entry.method === 'GET' && entry.failure === 'net::ERR_CONNECTION_REFUSED') {
        disconnected.add(entry);
        restart.offlineReads.push(entry.path);
      }
    });
    page.on('response', response => {
      const url = new URL(response.url());
      const observation = { path: url.pathname, method: response.request().method(), status: response.status() };
      const entry = { origin: url.origin, ...observation };
      requests.push(entry);
      if (starting.has(response.request()) || offline()) probes.observe(entry, response);
      const alreadyRevoked = page === leaving && revocations === 1 && logoutRequests.has(response.request());
      if (response.status() === 401 && (alreadyRevoked || retiring.has(response.request()))) {
        denied.add(entry);
        rejectedPaths.push(url.pathname);
      }
      if (url.origin === fixture.origin && /\/(?:Backup|Packages|Plugins|Users|Library|web\/ConfigurationPages?)(?:\/|$)/iu.test(url.pathname)) {
        responses.push(observation);
      }
    });
    await page.goto(client.origin + '/index.html');
    await page.locator('#selectServerPage .btnAddServer').click();
    await page.locator('#txtServerHost').fill(origin);
    await page.locator('.addServerForm button[type="submit"]').click();
    return page;
  }
  function signIn(username: string, password: string, id: string, isAdministrator = false,
    observe?: (page: Page) => void) {
    return signInAt(fixture.origin, username, password, id, isAdministrator, observe);
  }
  async function signInAt(origin: string, username: string, password: string, id: string, isAdministrator = false,
    observe?: (page: Page) => void) {
    const page = await openLogin(id, origin);
    observe?.(page);
    // The initial template shows Manual before the public-user request
    // settles. An empty result hides that button and opens the form itself.
    const loginPage = page.locator('#loginPage:visible');
    const account = loginPage.locator('#divUsers button.card:visible').first();
    const name = loginPage.locator('#txtManualName:visible');
    await name.or(account).first().waitFor();
    if (await account.isVisible()) await loginPage.locator('.btnManual').click();
    await name.fill(username);
    await page.locator('#txtManualPassword').fill(password);
    const [auth, views] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).origin === origin && /\/Users\/AuthenticateByName$/iu.test(new URL(r.url()).pathname)),
      isAdministrator ? undefined : page.waitForResponse(r => new URL(r.url()).origin === origin
        && /\/(?:UserViews|Users\/[^/]+\/Views)$/iu.test(new URL(r.url()).pathname) && r.request().method() === 'GET'),
      page.locator('.manualLoginForm button[type="submit"]').click(),
    ]);
    assert.equal(auth.status(), 200);
    const login = await auth.json();
    fixture.secrets.add(login.AccessToken);
    credentials.set(page, login.AccessToken);
    assert.equal(login.User.Id, id);
    assert.equal(login.User.Policy.IsAdministrator, isAdministrator);
    await page.waitForURL(/#\/home(?:[?]|$)/u);
    await page.locator('#indexPage').waitFor({ state: 'visible' });
    const userRequest = (pathname: string, { method = 'GET', body, ifMatch }: {
      method?: string; body?: object; ifMatch?: string;
    } = {}) => {
      const target = new URL(pathname, origin);
      assert.equal(target.origin, origin);
      return fetch(target, { method, signal: t.signal, redirect: 'error',
        headers: { 'X-Emby-Token': login.AccessToken, 'Content-Type': 'application/json', ...(ifMatch && { 'If-Match': ifMatch }) },
        ...(body !== undefined && { body: JSON.stringify(body) }) });
    };
    return { page, views, userRequest, sessionId: String(login.SessionInfo.Id), deviceId: String(login.SessionInfo.DeviceId) };
  }
  const waitForQueryExpiry = () => waitForDashboardQueryExpiry(web.root, t.signal);
  const { page, userRequest, sessionId } = await signIn(fixture.username, fixture.password, fixture.userId, true);
  // ParentalControl.tsx requests Music, while the pinned English dictionary
  // has TabMusic. Only account for the diagnostic after checking the actual
  // fallback label and the corresponding permission in this document.
  async function verifyParentalMusic(userId: string, checked: boolean) {
    const hash = '#/dashboard/users/' + userId + '/parentalcontrol';
    assert.equal(new URL(page.url()).hash, hash);
    const group = page.locator('form.userParentalControlForm .blockUnratedItems .sectioncheckbox')
      .filter({ has: page.locator('input.chkUnratedItem[data-itemtype="Music"]') });
    await group.getByText('Music', { exact: true }).waitFor();
    assert.equal(await group.locator('input.chkUnratedItem').isChecked(), checked);
    const pending = [...missingMusic].filter(([index, event]) => !verifiedMusic.has(index) && event.page === page && event.hash === hash);
    if (pending.length && web.receipt.sourceHead === '4c6d87e61c28e15dcb0cfe431ba6c083bb307a0b') {
      assert.equal(pending.length, 1);
      const [index] = pending[0];
      verifiedMusic.add(index);
      t.diagnostic(JSON.stringify({ hash, fallback: consoleErrors[index], checked }));
    }
  }
  const encoderFailure = (entry: unknown) => {
    const details = failureProperty(entry, 'details');
    const diagnostic = failureProperty(details, 'diagnostic');
    if (typeof diagnostic !== 'string' || typeof failureProperty(details, 'exitCode') !== 'number') return;
    const lines = diagnostic.split(/\r?\n/u).filter(line =>
      /(?:failed|invalid|unsupported|error|cannot|unable|not found|not supported)/iu.test(line) &&
      !/(?:https?:|[?&]|authorization|token|key=|cookie)/iu.test(line) &&
      ![...fixture.secrets].some(secret => secret && line.includes(secret)));
    return { exit: failureProperty(details, 'exitCode'), lines: lines.slice(-8).map(line => line.slice(0, 256)) };
  };
  const runtimeFailures = () => preparation.runtimeErrors?.map(entry => ({
    encoder: encoderFailure(entry),
    phase: failureProperty(entry, 'phase'), name: failureProperty(entry, 'name'), code: failureProperty(entry, 'code'),
    request: failureProperty(entry, 'request'), at: failureProperty(entry, 'at'),
    frames: String(failureProperty(entry, 'stack')).split('\n').filter(line => /^\s+at /u.test(line)),
  }));
  return { fixture, client, page, userRequest, sessionId, responses, openLogin, signIn, signInAt, waitForQueryExpiry, observeRestart, observeSignOut, verifyParentalMusic,
    runtimeFailures, verifyLoginSockets,
    check(details: Record<string, unknown>,
    expectedMissingResource?: string) {
    const runtimeErrors = runtimeFailures();
    t.diagnostic(JSON.stringify({ source: web.receipt.sourceHead, browser: browser.version(),
      page: new URL(page.url()).hash, responses, runtimeErrors, ...details }));
    const remaining = [...rejectedPaths], interrupted = [...restart.offlineReads];
    verifyReconnects?.();
    const unexpected = consoleErrors.filter((entry, index) => {
      if (verifiedLoginDenials.has(index) || deniedReconnects.has(index)) return false;
      if (verifiedMusic.has(index) || !probes.unverified(entry)) return false;
      const hls = hlsErrors.get(index);
      if (hls && recoveredPlaybackError(hls)) return false;
      const pending = offlineErrors.has(index) ? interrupted : remaining;
      const path = offlineErrors.get(index) ?? signOutErrors.get(index);
      const position = path ? pending.indexOf(path) : -1;
      if (position === -1) return true;
      pending.splice(position, 1);
      return false;
    });
    assertWebObservationsClean({
      fixture, client, pageErrors, consoleErrors: unexpected, requests: requests.filter(probes.unverified),
      allowedRequestFailure: entry => disconnected.has(entry),
      allowedPageError: (entry: { message?: string; stack?: string }) => entry?.message === 'CancelledError' && /tanstack\.query-core/iu.test(entry?.stack ?? ''),
      ...jellyfinWebObservationPolicy(client, fixture, {
        allowedHttpError: entry => denied.has(entry) || !!expectedMissingResource && entry.origin === fixture.origin
          && entry.method === 'GET' && entry.status === 404 && entry.path === expectedMissingResource,
        allowedConsolePatterns: [/CancelledError[\s\S]*tanstack\.query-core/iu],
      }),
    });
  } };
}
