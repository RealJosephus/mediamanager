import type { OriginalMediaPreparation } from './fixtures/live-tv/scenario.mts';
import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import type { Page } from 'playwright';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { md5Guid } from '../../src/core/identity.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { assertWebObservationsClean, createWebServerFixture, jellyfinWebObservationPolicy, serveWebClient } from './web-fixture.ts';
import { startupProbes } from './fixtures/restart/network-probes.mts';
import { configureLiveTv, descriptorSnapshot, location, mediaRows, observeProductionUpgrades, prepareOriginal, savedChannelData, serveOriginal, sha256, until } from './fixtures/live-tv/scenario.mts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'jellyfinWeb', 'browser'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_WEB_ROOT && process.env.MEDIAMANAGER_BROWSER_EXECUTABLE
  && process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(enabled) });

interface BrowserSocketFrame { at: string; bytes: number; value: unknown }
interface BrowserSocketRecord {
  createdAt: string;
  hasToken: boolean;
  received: BrowserSocketFrame[];
  sent: BrowserSocketFrame[];
  error?: string;
  closedAt?: string;
}

// Real M3U Guide preparation also scans the official HDHomeRun provider.
test('designated Jellyfin Web browses official M3U live TV and opens, decodes, stops and reconnects to the original through production PostgreSQL', {
  skip: !enabled, timeout: 360000,
}, async t => discovery.run(async () => {
  const output = path.join(validationOutputRoot(), 'jellyfin-live-tv-' + randomUUID()); await mkdir(output);
  const initialReport = { steps: [] as Array<string>, preparation: {}, requests: [] as Array<{ at: string; method: string; type: string; failure?: string | undefined; origin: string; path: string; queryKeys: string[]; }>, upstream: [], pageErrors: [] as Array<{ at: string; message: string; stack: string | undefined; }>, consoleErrors: [] as Array<{ at: string; text: string; }>, webSockets: [] as BrowserSocketRecord[], transitions: [] as Array<{ kind: string; startedAt: string; }>,
    negotiations: [] as Array<unknown>, opens: [] as Array<unknown>, playback: [] as Array<{ path: (InstanceType<typeof URL>)['pathname']; at: string; body: unknown }>, userData: [] as Array<{ phase: string; rows: unknown; }>, observations: [] as Array<{ label: string; at: string; streams: unknown; }>, cleanup: [] as Array<{ name: unknown; closed: boolean } | { name: unknown; closed: boolean; error: ReturnType<typeof failureProperty> } | { name: string; error: unknown; }>, phaseAcceptance: false, releaseAcceptance: false,
    actualDesignatedClientExecuted: false, actualNativeHostExecuted: false, nativeSharedHttpStreamOpenExecuted: false,
    productionRemuxOrRecordingExecuted: false, boundary: 'Actual designated Web + production PG/official M3U/Guide/auth/Open/probe/session + direct original HTTP bytes. Separate HTTP/oracle tests establish native equivalence. Browser UI playback is mandatory; anonymous HTTP is a separate negative authorization observation. No recording, encoded provider, HLS or production packet-copy path is admitted.' };
  const report: typeof initialReport & {
    browser?: { revision: string; expectedVersion: string;  actualVersion?: string; userAgent?: string; };
    client?: { sourceHead: unknown; runtimeManifestSha256: unknown; buildReceiptSha256: ReturnType<typeof sha256> ; observedResourcesMatchManifest?: boolean; };
    source?: unknown;
    anonymousPlayback?: { status: number; body: string; transport: string; };
    tuner?: { Type: string; AllowStreamSharing: boolean };
    guide?: unknown;
    authenticatedAt?: string;
    sessionId?: unknown;
    views?: { Items: Array<{ CollectionType: string; }> };
    homeProgram?: { id: string; channelId: string; title: string };
    channelList?: { Items: { length: number } };
    detail?: { Type: string; Name: string };
    mediaRowsBefore?: Awaited<ReturnType<typeof mediaRows>>;
    descriptorObservations?: unknown;
    mediaPreparation?: OriginalMediaPreparation;
    playbackResults?: unknown;
    mediaRowsAfterFirst?: Awaited<ReturnType<typeof mediaRows>>;
    cacheReadback?: { source: string; sha256: string; declaredMs: number; waitedMs: number; };
    reconnectedDetail?: { Id: unknown; UserData: { PlayCount: number; PlaybackPositionTicks: number } };
    productionUpgradeSockets?: NonNullable<Parameters<typeof observeProductionUpgrades>[0]["productionUpgradeSockets"]>;
    mediaRowsAfter?: Awaited<ReturnType<typeof mediaRows>>;
    failure?: { name: unknown; message: unknown; stack: unknown; };
    lastVideo?: unknown;
    resources?: unknown;
    runtimeErrors?: unknown[];
    clientErrors?: unknown[];
    passed?: boolean;
  } = initialReport;
  let fixture: Awaited<ReturnType<typeof createWebServerFixture>> | undefined, media: Awaited<ReturnType<typeof prepareOriginal>> | undefined, upstream: Awaited<ReturnType<typeof serveOriginal>> | undefined, client: Awaited<ReturnType<typeof serveWebClient>> | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined, page: Awaited<Promise<Page>> | undefined, channel: Awaited<ReturnType<typeof configureLiveTv>>, failure, web: Awaited<ReturnType<typeof jellyfinWebInputs>> | undefined, supplied: Awaited<ReturnType<typeof browserInputs>>, upgradeSockets: ReturnType<typeof import('./fixtures/live-tv/scenario.mts').observeProductionUpgrades> | undefined;
  const pendingBodies = new Set<Promise<void>>();
  const sanitize = (text: string) => {
    for (const secret of fixture?.secrets ?? [process.env.MEDIAMANAGER_TEST_POSTGRES]) if (secret) text = text.replaceAll(secret, '[credential redacted]');
    return text.replace(/([?&](?:api_?key|token|sign)=)[^&\s"']+/giu, '$1[redacted]');
  };
  const mark = async (step: string) => { report.steps.push(step); await writeFile(path.join(output, 'progress.json'), JSON.stringify(report.steps) + '\n'); };
  const observe = (label: string) => {
    const streams = fixture!.application.liveStreams!.snapshot(); report.observations.push({ label, at: new Date().toISOString(), streams }); return streams;
  };
  const transition = async <Result>(kind: string, action: () => Result) => {
    const initialInterval = { kind, startedAt: new Date().toISOString() };
    const interval: typeof initialInterval & { finishedAt?: string } = initialInterval; report.transitions.push(interval);
    try { return await action(); } finally { interval.finishedAt = new Date().toISOString(); }
  };
  const videoState = () => page!.locator('video.htmlvideoplayer').evaluate((video: HTMLVideoElement) => ({ currentTime: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : String(video.duration), readyState: video.readyState, paused: video.paused, ended: video.ended,
    width: video.videoWidth, height: video.videoHeight, error: video.error ? { code: video.error.code, message: video.error.message } : null }));
  try {
    supplied = await browserInputs(); web = await jellyfinWebInputs();
    report.browser = { revision: supplied.revision, expectedVersion: supplied.browserVersion };
    report.client = { sourceHead: web.receipt.sourceHead, runtimeManifestSha256: fixtureValue(web.receipt.runtimeManifest, "sha256"),
      buildReceiptSha256: sha256(await readFile(path.join(web.root, 'receipts/build-receipt.json'))) };
    (report.client as typeof report.client & { sourceBindings: unknown }).sourceBindings = [];
    for (const relative of ['src/components/playback/playbackmanager.js', 'src/apps/legacy/controllers/livetv/livetvchannels.js',
      'src/apps/legacy/controllers/livetv/livetvsuggested.js', 'src/apps/legacy/controllers/livetv.html', 'src/RootAppRouter.tsx',
      'src/components/layoutManager.js', 'src/apps/modern/features/libraries/components/LibraryPage.tsx',
      'src/apps/modern/features/libraries/components/LibraryViewMenu.tsx', 'src/apps/modern/features/libraries/constants/libraryRoutes.ts',
      'src/components/homesections/sections/liveTv.ts', 'src/elements/emby-scrollbuttons/emby-scrollbuttons.js',
      'src/utils/query/queryClient.ts']) {
      const bytes = await readFile(path.join(web.root, 'source', relative)); (fixtureValue(report, "client", "sourceBindings") as unknown[]).push({ relative, bytes: bytes.length, sha256: sha256(bytes) });
    }
    media = await prepareOriginal(report, { signal: t.signal }); upstream = await serveOriginal(media.bytes, report.upstream);
    fixture = await createWebServerFixture({ populated: false, preparation: report.preparation, signal: t.signal }); report.source = fixture.source;
    upgradeSockets = observeProductionUpgrades(report);
    for (const entry of fixture.application.networkHost.listeners) upgradeSockets.attach(entry.server, 'initial-production-server');
    t.signal.throwIfAborted();
    channel = await configureLiveTv(fixture, upstream, report);
    assert.deepEqual(observe('configured channel before browser'), []);
    client = await serveWebClient(web.runtime); assert.notEqual(client.origin, fixture.origin);
    t.signal.throwIfAborted();
    browser = await chromium.launch({ headless: true, executablePath: supplied.executable });
    report.browser.actualVersion = browser.version(); assert.equal(browser.version(), supplied.browserVersion);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
    await context.grantPermissions(['notifications'], { origin: client.origin }); page = await context.newPage(); page.setDefaultTimeout(45000);
    report.browser.userAgent = await page.evaluate(() => navigator.userAgent);
    page.on('pageerror', error => report.pageErrors.push({ at: new Date().toISOString(), message: error.message, stack: error.stack }));
    const probes = startupProbes(fixture.origin);
    page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(probes.consoleError(message)); });
    page.on('requestfailed', request => report.requests.push({ ...location(request.url()), at: new Date().toISOString(), method: request.method(), type: request.resourceType(), failure: request.failure()?.errorText }));
    page.on('response', response => {
      const request = response.request();
      const info: ReturnType<typeof location> & { at: string; method: string; type: string; status: number; contentType: string | null; contentLength: string | null; contentRange: string | null; responseBody?: string; responseReadError?: string } = { ...location(response.url()), at: new Date().toISOString(), method: request.method(), type: request.resourceType(), status: response.status(),
        contentType: response.headers()['content-type'] ?? null, contentLength: response.headers()['content-length'] ?? null, contentRange: response.headers()['content-range'] ?? null };
      report.requests.push(info);
      probes.observe(info, response);
      if (info.origin === fixture!.origin && (info.path.startsWith('/LiveTv/') || /\/Items\/[^/]+(?:\/PlaybackInfo)?$/iu.test(info.path)
        || /\/LiveStreams\//iu.test(info.path) || /\/Sessions\/Playing/iu.test(info.path))) {
        const pending = response.text().then(text => { info.responseBody = text; }).catch(error => { info.responseReadError = error.message; });
        pendingBodies.add(pending); pending.finally(() => pendingBodies.delete(pending));
      }
    });
    page.on('request', request => {
      const url = new URL(request.url()); if (url.origin !== fixture!.origin || request.method() !== 'POST') return;
      if (/\/Items\/[^/]+\/PlaybackInfo$/iu.test(url.pathname)) report.negotiations.push({ ...location(request.url()), at: new Date().toISOString(), body: request.postDataJSON() });
      if (/\/LiveStreams\/Open$/iu.test(url.pathname)) report.opens.push({ ...location(request.url()), at: new Date().toISOString(), body: request.postDataJSON() });
      if (/\/Sessions\/Playing(?:\/Progress|\/Stopped)?$/iu.test(url.pathname)) report.playback.push({ path: url.pathname, at: new Date().toISOString(), body: request.postDataJSON() });
    });
    page.on('websocket', socket => {
      const url = new URL(socket.url()), record: BrowserSocketRecord & ReturnType<typeof location> = { ...location(socket.url()), createdAt: new Date().toISOString(), received: [], sent: [],
        hasToken: [...url.searchParams].some(([name, value]) => /^(?:api_?key|token)$/iu.test(name) && value.length > 0) };
      report.webSockets.push(record);
      const frame = (event: { payload: string | Buffer; }) => {
        const text = typeof event.payload === 'string' ? event.payload : event.payload.toString('utf8');
        let value: unknown; try { value = JSON.parse(text); } catch { value = { unparsed: text }; }
        return { at: new Date().toISOString(), bytes: Buffer.byteLength(text), value };
      };
      socket.on('framereceived', event => record.received.push(frame(event))); socket.on('framesent', event => record.sent.push(frame(event)));
      socket.on('socketerror', error => { record.error = error; }); socket.on('close', () => { record.closedAt = new Date().toISOString(); });
    });
    const api = (pattern: RegExp, method: string = 'GET', match: (response: import('playwright').Response) => boolean = () => true) => page!.waitForResponse((response) => {
      const url = new URL(response.url()); return url.origin === fixture!.origin && pattern.test(url.pathname) && response.request().method() === method && match(response);
    });
    const json = async (response: import('playwright').Response, status = 200) => {
      assert.equal(response.status(), status);
      if (status === 204) return null;
      const text = await response.text(); return text ? JSON.parse(text) : null;
    };

    // This separate HTTP probe uses a fresh browser context with no login token.
    const negative = await browser.newContext();
    try {
      const before = report.upstream.length, response = await negative.request.get(fixture.origin + '/Items/' + (fixtureValue(channel, "Id") as string) + '/PlaybackInfo');
      report.anonymousPlayback = { status: response.status(), body: await response.text(), transport: 'Pinned browser APIRequestContext, not a Web UI action' };
      assert.equal(response.status(), 401); assert.equal(report.upstream.length, before); assert.deepEqual(observe('anonymous playback rejected'), []);
    } finally { await negative.close(); }

    await page.goto(client.origin + '/index.html'); report.actualDesignatedClientExecuted = true;
    assert.equal(await page.evaluate(() => Notification.permission), 'granted');
    await page.locator('#selectServerPage .btnAddServer').click(); await page.locator('#txtServerHost').fill(fixture.origin);
    await page.locator('.addServerForm button[type="submit"]').click(); await page.locator('#loginPage').waitFor({ state: 'visible' });
    await page.locator('#txtManualName').fill(fixture.username); await page.locator('#txtManualPassword').fill(fixture.password);
    const [authenticated, viewsResponse, onNowResponse] = await Promise.all([api(/\/Users\/AuthenticateByName$/iu, 'POST'), api(/\/(?:UserViews|Users\/[^/]+\/Views)$/iu),
      api(/\/LiveTv\/Programs\/Recommended$/iu, 'GET', response => new URL(response.url()).searchParams.get('isAiring') === 'true'),
      page.locator('.manualLoginForm button[type="submit"]').click()]);
    const login = await json(authenticated); fixture.secrets.add(login.AccessToken); report.authenticatedAt = new Date().toISOString();
    assert.equal(login.User.Id, fixture.userId); report.sessionId = login.SessionInfo.Id; report.views = await json(viewsResponse);
    const liveView = report.views!.Items.find((item) => item.CollectionType === 'livetv'); assert.ok(liveView);
    await page.waitForURL(/#\/home(?:[?]|$)/u); await page.locator('#indexPage').waitFor({ state: 'visible' });
    // The library link becomes interactive before the asynchronous On Now scroller is mounted.
    // Verify the listing rendered by that scroller before leaving Home and detaching its buttons.
    const onNow = await json(onNowResponse);
    assert.deepEqual(onNow.Items.map((item: { Id: string; ChannelId: string; Name: string }) =>
      [item.Id, item.ChannelId, item.Name]), [[channel.listing.Id, channel.Id, channel.listing.Name]]);
    const homeProgram = page.locator('#indexPage .homeSectionsContainer .card[data-type="Program"][data-id="' + channel.listing.Id + '"]');
    await homeProgram.waitFor({ state: 'visible' });
    assert.equal(await homeProgram.getAttribute('data-channelid'), channel.Id);
    assert.ok((await homeProgram.innerText()).includes(channel.listing.Name));
    await homeProgram.screenshot({ path: path.join(output, 'home-on-now.png') });
    report.homeProgram = { id: channel.listing.Id, channelId: channel.Id, title: channel.listing.Name };
    await mark('home-on-now-program-and-channel');
    await page.locator('#indexPage a[aria-label="' + (fixtureValue(liveView, "Name") as string) + '"]').click();
    await page.locator('#liveTvPage').waitFor({ state: 'visible' });
    await page.locator('button[aria-controls="library-view-menu"]').click();
    const [guideResponse] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        if (url.origin !== fixture!.origin || !/\/LiveTv\/Programs$/iu.test(url.pathname)) return false;
        const request = response.request();
        return (url.search + (request.postData() ?? '')).toLowerCase().includes(channel.Id.toLowerCase());
      }),
      page.getByRole('menuitem', { name: 'Guide', exact: true }).click(),
    ]);
    const guide = await json(guideResponse);
    assert.deepEqual(guide.Items.map((item: { Id: string; ChannelId: string; Name: string }) =>
      [item.Id, item.ChannelId, item.Name]), [[channel.listing.Id, channel.Id, channel.listing.Name]]);
    const current = page.locator('.programCell-active[data-channelid="' + channel.Id + '"][data-id="' + channel.listing.Id + '"]');
    await current.waitFor({ state: 'visible' });
    assert.equal(await current.getAttribute('data-type'), 'Program');
    assert.ok((await current.locator('.guideProgramNameText').innerText()).includes(channel.listing.Name));
    assert.equal(Date.parse((await current.getAttribute('data-startdate'))!), Date.parse(channel.listing.StartDate));
    assert.equal(Date.parse((await current.getAttribute('data-enddate'))!), Date.parse(channel.listing.EndDate));
    await page.screenshot({ path: path.join(output, 'guide.png') });
    await mark('xmltv-guide-current-program-and-channel');
    await page.locator('button[aria-controls="library-view-menu"]').click();
    const [channelResponse] = await Promise.all([api(/\/LiveTv\/Channels$/iu), page.getByRole('menuitem', { name: 'Channels', exact: true }).click()]);
    report.channelList = await json(channelResponse); assert.equal(report.channelList!.Items.length, 1); assert.equal(fixtureValue(fixtureValue(report.channelList!.Items, "0"), "Id"), fixtureField(channel, "Id"));
    const channelCard = page.locator('#liveTvPage .card[data-id="' + (fixtureValue(channel, "Id") as string) + '"] .cardText a').first();
    const [details] = await Promise.all([api(new RegExp('/Items/' + (fixtureValue(channel, "Id") as string) + '$', 'iu')), channelCard.click()]);
    report.detail = await json(details); assert.equal(report.detail!.Type, 'TvChannel'); assert.equal(report.detail!.Name, upstream.name);
    const play = page.locator('#itemDetailPage:visible .btnPlay'); await play.waitFor({ state: 'visible' });
    report.mediaRowsBefore = await mediaRows(fixture.application); report.userData.push({ phase: 'before', rows: await savedChannelData(fixture, (fixtureValue(channel, "Id") as string)) });
    assert.equal(report.upstream.filter((record: { route: string; }) => record.route === '/original.mp4').length, 0, 'Guide and browsing cannot acquire original media bytes.');
    await page.screenshot({ path: path.join(output, 'channel.png'), fullPage: true }); await mark('visible-login-live-tv-channels-details');

    const playOnce = async (label: string) => {
      // The unmodified Web requests AutoOpenLiveStream. Its opened response no
      // longer advertises OpenToken, so bind the cache through a separate real
      // public GET before playback, keeping both observations and side effects.
      const before = await descriptorSnapshot(fixture!.application), originalsBefore = report.upstream.filter((record: { route: string; }) => record.route === '/original.mp4').length;
      const pathname = '/Items/' + (fixtureValue(channel, "Id") as string) + '/PlaybackInfo?UserId=' + fixture!.userId;
      const descriptorResponse = await fixture!.administratorRequest(pathname);
      const descriptorText = await descriptorResponse.text(); assert.equal(descriptorResponse.status, 200, descriptorText);
      const descriptor = JSON.parse(descriptorText), after = await descriptorSnapshot(fixture!.application);
      const observation = { label, transport: 'Separate administrator HTTP GET with explicit playback user; not a client request or an open',
        request: { method: 'GET', pathname }, response: { status: descriptorResponse.status, body: descriptor }, before, after,
        changedTables: Object.keys(before.database).filter(name => stringifyNativeJson(before.database[name]) !== stringifyNativeJson(after.database[name])) };
      ((report.descriptorObservations ??= []) as unknown[]).push(observation);
      assert.deepEqual(after.mediaRows, before.mediaRows); assert.deepEqual(after.database.UserData, before.database.UserData);
      assert.deepEqual(after.files, before.files);
      assert.equal(report.upstream.filter((record: { route: string; }) => record.route === '/original.mp4').length, originalsBefore);
      assert.deepEqual(observe(label + ' descriptor GET before playback'), []);
      const advertised = descriptor.MediaSources.find((source: { RequiresOpening: unknown; OpenToken: { length: number } }) => source.RequiresOpening && typeof source.OpenToken === 'string' && source.OpenToken.length > 0);
      assert.ok(advertised, label + ': the separate public descriptor must advertise the actual open token.');
      assert.equal(advertised.LiveStreamId, undefined);
      const sourceCount = report.upstream.length;
      const opensBefore = report.opens.length;
      const [negotiationResponse, startResponse, progressResponse, tracksResponse] = await Promise.all([
        api(new RegExp('/Items/' + (fixtureValue(channel, "Id") as string) + '/PlaybackInfo$', 'iu'), 'POST'), api(/\/Sessions\/Playing$/iu, 'POST'),
        api(/\/Sessions\/Playing\/Progress$/iu, 'POST', (response) => Number(response.request().postDataJSON()?.PositionTicks) >= 10000000),
        api(/\/LiveStreams\/MediaInfo$/iu, 'POST'),
        page!.waitForFunction(() => { const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer'); return video && !video.paused && !video.error && video.readyState >= 2 && video.currentTime >= 4 && video.videoWidth > 0; }),
        play.click(),
      ]);
      const negotiation = await json(negotiationResponse); await json(startResponse, 204); await json(progressResponse, 204);
      assert.equal(negotiationResponse.request().postDataJSON().AutoOpenLiveStream, true);
      assert.equal(report.opens.length, opensBefore, 'The actual AutoOpen client must reuse the returned LiveStreamId without another explicit Open request.');
      const source = negotiation.MediaSources.find((source: { Id: unknown }) => source.Id === advertised.Id), playing = startResponse.request().postDataJSON(), progress = progressResponse.request().postDataJSON(), video = await videoState();
      assert.ok(source); assert.equal(source.RequiresOpening, true); assert.equal(typeof source.LiveStreamId, 'string'); assert.ok(source.LiveStreamId.length > 0);
      const current = await json(tracksResponse);
      assert.deepEqual(tracksResponse.request().postDataJSON(), { LiveStreamId: source.LiveStreamId });
      assert.equal(current.LiveStreamId, source.LiveStreamId);
      assert.equal(tracksResponse.headers()['cache-control'], 'private, no-store');
      const track = (row: { Type: string; Index: number; Codec: string }) => [row.Type, row.Index, row.Codec];
      assert.deepEqual(current.MediaStreams.map(track), source.MediaStreams.map(track));
      assert.equal(source.Protocol, 'Http'); assert.equal(source.Path, upstream!.origin + '/original.mp4');
      assert.equal(source.SupportsDirectPlay, true);
      assert.equal(source.SupportsTranscoding, true);
      assert.equal(source.TranscodingUrl, undefined, 'The browser can use the original source with this profile.');
      assert.equal(source.RequiresClosing, true);
      assert.ok(source.MediaStreams.some((stream: { Codec: string }) => stream.Codec === 'h264')); assert.ok(source.MediaStreams.some((stream: { Codec: string }) => stream.Codec === 'aac'));
      assert.equal(playing.ItemId, fixtureField(channel, "Id")); assert.equal(playing.LiveStreamId, source.LiveStreamId); assert.equal(playing.PlayMethod, 'DirectPlay');
      assert.equal(progress.LiveStreamId, source.LiveStreamId); assert.ok(progress.PositionTicks >= 10000000);
      assert.equal(video.error, null); assert.ok(video.currentTime >= 4); assert.equal(video.width, fixtureValue(report.mediaPreparation!.output!.packetEvidence.find((stream) => stream.type === 'video'), "output", "width"));
      assert.equal(video.height, fixtureValue(report.mediaPreparation!.output!.packetEvidence.find((stream) => stream.type === 'video'), "output", "height"));
      const active = observe(label + ' playing'); assert.equal(active.length, 1); assert.equal(active[0].ConsumerCount, 1); assert.equal(active[0].ReaderCount, 0, 'Direct original playback has no retained byte reader.');
      const browserBytes = report.upstream.slice(sourceCount).filter(record => fixtureValue(record, "route") === '/original.mp4' && fixtureValue(record, "userAgent") === fixtureValue(report, "browser", "userAgent") && fixtureValue(record, "method") === 'GET' && [200, 206].includes((fixtureValue(record, "status") as number)));
      assert.ok(browserBytes.length > 0, 'The actual browser must request the original independently of ffprobe.');
      for (const record of browserBytes) assert.equal(fixtureValue(record, "sha256"), sha256(media!.bytes.subarray((fixtureValue(record, "start") as number), (fixtureValue(record, "end") as number) + 1)));
      const rows = await savedChannelData(fixture!, (fixtureValue(channel, "Id") as string)); assert.ok(rows.length > 0); assert.ok(rows.every((row) => row.PlayCount >= 1 && row.Played === false && row.PlaybackPositionTicks === 0n));
      report.userData.push({ phase: label + ' playing', rows });
      const openToken = advertised.OpenToken;
      const cache = path.join(fixture!.application.liveStreamProbe!.cachePath, 'mediainfo', md5Guid(openToken) + '.json'), cacheBytes = await readFile(cache);
      const initialResult = { label, negotiation, open: { transport: 'Actual client PlaybackInfo AutoOpenLiveStream', sourceId: source.Id, liveStreamId: source.LiveStreamId,
        observedOpenToken: advertised.OpenToken, explicitClientOpenRequests: report.opens.length - opensBefore }, playing, progress, video, browserBytes,
        cache: { filename: cache, bytes: cacheBytes.length, sha256: sha256(cacheBytes), binding: 'Separate real public pre-open descriptor matched to actual client AutoOpen source ID' } };
      const result: typeof initialResult & { stopped?: { LiveStreamId: unknown; PositionTicks: number }; rowsAfter?: Awaited<ReturnType<typeof savedChannelData>> } = initialResult;
      ((report.playbackResults ??= []) as unknown[]).push(result); await page!.screenshot({ path: path.join(output, label + '-playing.png'), fullPage: true });
      const [stoppedResponse] = await transition(label + '-history-stop', () => Promise.all([api(/\/Sessions\/Playing\/Stopped$/iu, 'POST'), page!.goBack()]));
      await json(stoppedResponse, 204); result.stopped = stoppedResponse.request().postDataJSON();
      assert.equal(result.stopped!.LiveStreamId, source.LiveStreamId); assert.ok(result.stopped!.PositionTicks > 0);
      await until(() => fixture!.application.liveStreams!.snapshot(), (value: { length: number }) => value.length === 0, label + ' client stop closes public stream');
      assert.deepEqual(observe(label + ' stopped'), []); await play.waitFor({ state: 'visible' }); assert.equal(await play.getAttribute('title'), 'Play');
      result.rowsAfter = await savedChannelData(fixture!, (fixtureValue(channel, "Id") as string)); assert.ok(result.rowsAfter.length > 0); assert.ok(result.rowsAfter.every((row) => row.Played === false && row.PlaybackPositionTicks === 0n));
      return { ...result, rowsAfter: result.rowsAfter };
    };
    const first = await playOnce('first'); assert.ok(first.rowsAfter.every((row) => row.PlayCount === 1)); await mark('client-open-direct-original-decoded-progress-stop');
    const stoppedRows = await savedChannelData(fixture, (fixtureValue(channel, "Id") as string)); report.mediaRowsAfterFirst = await mediaRows(fixture.application);
    assert.deepEqual(report.mediaRowsAfterFirst, report.mediaRowsBefore, 'Opening/probing cannot persist a new library item or stream row.');
    assert.ok(report.webSockets.some(socket => socket.hasToken && socket.received.some(frame => fixtureField(frame.value, 'MessageType') === 'ForceKeepAlive')));
    await until(() => report.webSockets, sockets => sockets.some((socket) => socket.hasToken && socket.received.some((frame) => fixtureField(frame.value, 'MessageType') === 'UserDataChanged')), 'real client UserDataChanged notification');
    await transition('production-restart', async () => {
      const previous = fixture!.application.networkHost.listeners;
      await probes.duringRestart(() => fixture!.restart());
      assert.ok(previous.every((entry) => !entry.server.listening));
      for (const entry of fixture!.application.networkHost.listeners) upgradeSockets!.attach(entry.server, 'reopened-production-server');
    }); await mark('same-production-entry-reopened');
    await probes.verifyRecovery(page.request);
    const policySource = 'src/utils/query/queryClient.ts', policyBytes = await readFile(path.join(web.root, 'source', policySource));
    const freshness = /const MAX_STALENESS = (\d+) \* 1000;/u.exec(policyBytes.toString('utf8')); assert.ok(freshness);
    const waitingSince = Date.now(), declaredMs = Number(freshness[1]) * 1000;
    await delay(declaredMs + 1000); report.cacheReadback = { source: policySource, sha256: sha256(policyBytes), declaredMs, waitedMs: Date.now() - waitingSince };
    const [readback] = await transition('browser-reload', () => Promise.all([api(new RegExp('/Items/' + (fixtureValue(channel, "Id") as string) + '$', 'iu')), page!.reload()]));
    report.reconnectedDetail = await json(readback); assert.equal(report.reconnectedDetail!.Id, fixtureField(channel, "Id")); assert.equal(report.reconnectedDetail!.UserData.PlayCount, 1);
    assert.equal(report.reconnectedDetail!.UserData.PlaybackPositionTicks, 0); assert.deepEqual(await savedChannelData(fixture, (fixtureValue(channel, "Id") as string)), stoppedRows);
    await play.waitFor({ state: 'visible' });
    const restart = report.transitions.find(value => value.kind === 'production-restart');
    await until(() => report.webSockets, sockets => sockets.some((socket) => socket.hasToken && socket.createdAt >= restart!.startedAt
      && socket.received.some((frame) => fixtureField(frame.value, 'MessageType') === 'ForceKeepAlive')), 'same browser authenticated WebSocket reconnection');
    const second = await playOnce('reconnected'); assert.equal(second.cache.sha256, first.cache.sha256); assert.ok(second.rowsAfter.every((row) => row.PlayCount === 2));
    for (const owner of ['initial-production-server', 'reopened-production-server']) assert.ok(report.productionUpgradeSockets!.some((socket) => socket.server === owner), 'Actual socket upgrade on ' + owner);
    report.mediaRowsAfter = await mediaRows(fixture.application); assert.deepEqual(report.mediaRowsAfter, report.mediaRowsBefore);
    await mark('same-browser-session-reconnected-replayed-stopped');
    assert.equal(report.requests.filter(request => request.origin === fixture!.origin && /(?:master|main)\.m3u8|\/LiveTv\/LiveStreamFiles\//iu.test(request.path)).length, 0);
    assertWebObservationsClean({
      fixture,
      client,
      pageErrors: report.pageErrors,
      consoleErrors: report.consoleErrors.filter(probes.unverified),
      requests: report.requests.filter(probes.unverified),
      transitions: report.transitions,
      allowOfflineRestart: true,
      ...jellyfinWebObservationPolicy(client, fixture),
    });
  } catch (error) {
    failure = error; report.failure = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    if (page) {
      await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true, mask: [page.locator('input[type="password"]'), page.locator('#txtManualName')] }).catch(() => {});
      await writeFile(path.join(output, 'failure.html'), sanitize(await page.content())).catch(() => {}); report.lastVideo = await videoState().catch(() => null);
    }
  } finally {
    for (const [name, resource] of [['browser', browser], ['client', client], ['production-instance-and-schema', fixture],
      ['production-upgrade-sockets', upgradeSockets], ['original-http', upstream], ['controlled-media', media]] satisfies [unknown, unknown][]) {
      if (!resource) continue;
      try {
        await transition('cleanup-' + name, () => resource.close());
        if (name === 'browser') assert.equal(browser!.isConnected(), false);
        if (name === 'production-instance-and-schema') {
          assert.ok(fixture!.application.networkHost.listeners.every((entry) => !entry.server.listening));
          assert.deepEqual(fixture!.application.liveStreams!.snapshot(), []); assert.deepEqual(fixture!.application.liveTvTuners!.getLiveStreams(), []);
        }
        report.cleanup.push({ name, closed: true });
      } catch (error) { failure ??= error; report.cleanup.push({ name, closed: false, error: failureProperty(error, 'stack') }); }
    }
    await Promise.allSettled([...pendingBodies]);
    if (client && web) try {
      report.resources = Object.fromEntries(client.resources);
      const manifest = JSON.parse(await readFile(path.join(web.root, (fixtureValue(web, "receipt", "runtimeManifest", "path") as string)), 'utf8'));
      for (const [relative, actual] of client.resources) {
        const declared = manifest.files.find((entry: { path: unknown }) => entry.path === relative); assert.ok(declared, 'Every served client resource belongs to the sealed runtime.');
        assert.equal(actual.sha256, declared.sha256); assert.equal(actual.bytes, declared.bytes);
      }
      report.client!.observedResourcesMatchManifest = true;
    } catch (error) { failure ??= error; report.cleanup.push({ name: 'client-resource-identity', error: failureProperty(error, 'stack') }); }
    report.runtimeErrors = fixture?.errors ?? [];
    report.clientErrors = client?.errors ?? [];
    report.passed = !failure;
    await writeFile(path.join(output, 'report.json'), sanitize(stringifyNativeJson(report)!) + '\n');
  }
  if (failure) throw new Error(sanitize((failureProperty(failure, 'message') as string)));
}, { signal: t.signal }));
