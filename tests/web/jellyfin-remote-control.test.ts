import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Page, type Response, type WebSocket } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { errorObservation } from '../helpers/error-observation.ts';
import { assertWebObservationsClean, createWebServerFixture, jellyfinWebObservationPolicy, serveWebClient } from './web-fixture.ts';

const enabled = process.env.MEDIAMANAGER_JELLYFIN_WEB_ROOT && process.env.MEDIAMANAGER_BROWSER_EXECUTABLE
  && process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE && process.env.MEDIAMANAGER_TEST_POSTGRES;
const location = (value: string | URL) => {
  const url = new URL(value);
  return { origin: url.origin, path: url.pathname, queryKeys: [...new Set(url.searchParams.keys())].sort() };
};
const guid = (value: string) => value.replaceAll('-', '').toLowerCase();

type Actor = 'receiver' | 'controller';
type WebFixture = Awaited<ReturnType<typeof createWebServerFixture>>;
interface PlaybackMessage { PlayMethod: string; ItemId: string; PlaySessionId: string; MediaSourceId: string; PositionTicks: number | string;
  SubtitleStreamIndex?: number; VolumeLevel?: number }
interface QueueMessage extends PlaybackMessage {
  PlaylistItemId: string; NowPlayingQueue: { Id: string; PlaylistItemId: string }[];
}
interface PlaystateFrame { MessageType: 'Playstate'; Data: { Command: string; ControllingUserId: string; SeekPositionTicks?: number } }
interface SoundMessage extends PlaybackMessage { IsMuted: boolean; VolumeLevel: number; EventName: string }
interface SocketObservation extends ReturnType<typeof location> {
  actor: Actor; openedAt: string; closedAt?: string; error?: string; messages: unknown[];
}
function playstateFrame(value: unknown): value is PlaystateFrame {
  if (typeof value !== 'object' || value === null || !('MessageType' in value) || value.MessageType !== 'Playstate') return false;
  assert.ok('Data' in value && typeof value.Data === 'object' && value.Data !== null);
  assert.ok('Command' in value.Data && typeof value.Data.Command === 'string');
  assert.ok('ControllingUserId' in value.Data && typeof value.Data.ControllingUserId === 'string');
  return true;
}

test('two designated Jellyfin Web sessions mirror details and control subtitles, sound and transport on decoded video with persisted progress', {
  skip: !enabled, timeout: 360000,
}, async t => {
  const output = path.join(validationOutputRoot(), 'jellyfin-remote-control-' + randomUUID());
  await mkdir(output, { recursive: true });
  const report: {
    steps: string[]; actors: Partial<Record<Actor, { sessionId: string; deviceId: string; userId: string }>>;
    requests: Array<ReturnType<typeof location> & { actor: Actor; method: string; status?: number; failure?: string }>;
    sockets: SocketObservation[]; pageErrors: Array<{ actor: Actor; error: unknown }>; consoleErrors: Array<{ actor: Actor; text: string }>;
    cleanup: Array<{ name: string; closed: boolean; error?: unknown }>; preparation: {};
    browser?: unknown; client?: unknown; source?: unknown; media?: WebFixture['media']; initialDetail?: unknown;
    negotiation?: { MediaSources: Array<{ SupportsDirectPlay?: boolean }> }; started?: PlaybackMessage;
    mediaDelivery?: ReturnType<typeof location> & { playSessionId: string }; playing?: Awaited<ReturnType<typeof videoState>>;
    remoteUi?: { castEntry: string | null; targetLabel?: string };
    targets?: Array<{ Id: string; DeviceId: string; DeviceName: string; Client?: string; SupportsRemoteControl: boolean;
      NowPlayingItem: { Id: string; RunTimeTicks: number; MediaStreams: Array<{ Type: string; Index: number; IsExternal: boolean; Language: string; DisplayTitle: string }> };
      PlayState: { CanSeek: boolean }; SupportedCommands: string[] }>;
    captions?: { index: number; text: string; route: ReturnType<typeof location>; disabled: boolean };
    sound: Array<{ name: string; progress: SoundMessage; video: Awaited<ReturnType<typeof videoState>> }>;
    seek?: { ticks: number; video: Awaited<ReturnType<typeof videoState>> };
    pause?: { route: ReturnType<typeof location>; progress: PlaybackMessage; video: Awaited<ReturnType<typeof videoState>> };
    resumed?: { progress: PlaybackMessage; video: Awaited<ReturnType<typeof videoState>> }; stopped?: PlaybackMessage;
    pausedUserData?: Awaited<ReturnType<WebFixture['savedUserData']>>; stoppedUserData?: Awaited<ReturnType<WebFixture['savedUserData']>>;
    receivedCommands?: PlaystateFrame[]; resources?: unknown; runtimeErrors?: readonly string[]; failure?: unknown;
    queue?: { command: string; selection: string; order: string[] }[];
    modes: { name: string; argument: string; repeat: string; order: string }[];
  } = { steps: [], actors: {}, requests: [], sockets: [], pageErrors: [], consoleErrors: [], preparation: {}, cleanup: [], sound: [], modes: [] };
  let fixture: WebFixture | undefined, client: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined, failure: unknown, failed = false;
  const pages: Partial<Record<Actor, Page>> = {};
  const sockets: Partial<Record<Actor, WebSocket>> = {};
  const sanitize = (text: string) => {
    for (const secret of fixture?.secrets ?? [process.env.MEDIAMANAGER_TEST_POSTGRES]) {
      if (secret) text = text.replaceAll(secret, '[credential redacted]');
    }
    return text.replace(/([?&](?:api_?key|token|sign)=)[^&\s"']+/giu, '$1[redacted]');
  };
  const api = (page: Page, pattern: RegExp, method = 'GET', predicate: (response: Response) => boolean = () => true) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture!.origin && pattern.test(url.pathname)
      && response.request().method() === method && predicate(response);
  });
  const body = async (response: Response, status = 200) => {
    if (status === 204) { assert.equal(response.status(), 204); return null; }
    const text = await response.text();
    assert.equal(response.status(), status, text);
    return text === '' ? null : JSON.parse(text);
  };
  const videoState = () => pages.receiver!.locator('video.htmlvideoplayer').evaluate((video: HTMLVideoElement) => ({
    paused: video.paused, ended: video.ended, currentTime: video.currentTime, readyState: video.readyState,
    volume: video.volume, muted: video.muted, duration: video.duration,
    width: video.videoWidth, height: video.videoHeight, error: video.error ? { code: video.error.code, message: video.error.message } : null,
  }));
  try {
    const supplied = await browserInputs(), web = await jellyfinWebInputs();
    report.browser = { revision: supplied.revision, version: supplied.browserVersion };
    const runtimeManifest = web.receipt.runtimeManifest;
    assert.ok(runtimeManifest && typeof runtimeManifest === 'object' && 'sha256' in runtimeManifest);
    report.client = { sourceHead: web.receipt.sourceHead, runtime: runtimeManifest.sha256 };
    fixture = await createWebServerFixture({ populated: 'captions', resumePlayback: true, preparation: report.preparation, signal: t.signal });
    report.source = fixture.source;
    report.media = fixture.media;
    client = await serveWebClient(web.runtime);
    assert.notEqual(client.origin, fixture.origin);
    browser = await chromium.launch({ headless: true, executablePath: supplied.executable });
    assert.equal(browser.version(), supplied.browserVersion);
    for (const actor of ['receiver', 'controller'] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
      await context.grantPermissions(['notifications'], { origin: client.origin });
      const page = await context.newPage(); pages[actor] = page;
      page.setDefaultTimeout(30000);
      page.on('pageerror', error => report.pageErrors.push({ actor, error: errorObservation(error) }));
      page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push({ actor, text: message.text() }); });
      page.on('response', response => report.requests.push({ actor, ...location(response.url()),
        method: response.request().method(), status: response.status() }));
      page.on('requestfailed', request => report.requests.push({ actor, ...location(request.url()),
        method: request.method(), failure: request.failure()?.errorText }));
      page.on('websocket', socket => {
        sockets[actor] = socket;
        const observation: SocketObservation = { actor, ...location(socket.url()), messages: [], openedAt: new Date().toISOString() };
        report.sockets.push(observation);
        socket.on('framereceived', event => {
          const text = typeof event.payload === 'string' ? event.payload : event.payload.toString('utf8');
          try { observation.messages.push(JSON.parse(text)); }
          catch { observation.messages.push({ unparsed: text }); }
        });
        socket.on('socketerror', error => { observation.error = error; });
        socket.on('close', () => { observation.closedAt = new Date().toISOString(); });
      });
      await page.goto(client.origin + '/index.html');
      await page.locator('#selectServerPage .btnAddServer').click();
      await page.locator('#txtServerHost').fill(fixture.origin);
      await page.locator('.addServerForm button[type="submit"]').click();
      await page.locator('#loginPage').waitFor({ state: 'visible' });
      await page.locator('#txtManualName').fill(fixture.username);
      await page.locator('#txtManualPassword').fill(fixture.password);
      const [authentication] = await Promise.all([
        api(page, /\/Users\/AuthenticateByName$/iu, 'POST'),
        api(page, /\/(?:UserViews|Users\/[^/]+\/Views)$/iu),
        page.locator('.manualLoginForm button[type="submit"]').click(),
      ]);
      const login = await body(authentication); fixture.secrets.add(login.AccessToken);
      assert.equal(login.User.Id, fixture.userId);
      report.actors[actor] = { sessionId: login.SessionInfo.Id, deviceId: login.SessionInfo.DeviceId, userId: login.User.Id };
      await page.waitForURL(/#\/home(?:[?]|$)/u);
      await page.locator('#indexPage').waitFor({ state: 'visible' });
    }
    assert.ok(report.actors.receiver && report.actors.controller);
    assert.ok(pages.receiver && pages.controller);
    assert.ok(fixture.media?.item);
    assert.notEqual(report.actors.receiver.sessionId, report.actors.controller.sessionId);
    assert.notEqual(report.actors.receiver.deviceId, report.actors.controller.deviceId);
    report.steps.push('two-independent-browser-password-logins');
    const receiver = pages.receiver, controller = pages.controller, movieId = fixture.media.item.Id;
    await receiver.locator(`#indexPage a[aria-label="${fixture.media.libraryName}"]`).click();
    const card = receiver.locator(`.page:not(.hide) .card[data-id="${movieId}"] .cardText a[title="${fixture.media.name}"]`).first();
    const [detail] = await Promise.all([api(receiver, new RegExp(`/Items/${movieId}$`, 'iu')), card.click()]);
    report.initialDetail = await body(detail);
    const [negotiation, start] = await Promise.all([
      api(receiver, new RegExp(`/Items/${movieId}/PlaybackInfo$`, 'iu'), 'POST'),
      api(receiver, /\/Sessions\/Playing$/iu, 'POST'),
      receiver.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
        return video && !video.paused && !video.error && video.readyState >= 2 && video.currentTime >= 4 && video.videoWidth > 0;
      }),
      receiver.locator('#itemDetailPage:visible .btnPlay').click(),
    ]);
    report.negotiation = await body(negotiation);
    await body(start, 204);
    report.started = start.request().postDataJSON();
    assert.ok(report.started);
    assert.equal(report.started.PlayMethod, 'DirectPlay');
    assert.equal(report.started.ItemId, movieId);
    // The client reads this value from the actual media URL. A static direct
    // stream has no playSessionId query parameter, so it reports an empty ID.
    const deliveryUrl = new URL(await receiver.locator('video.htmlvideoplayer').evaluate((video: HTMLVideoElement) => video.currentSrc));
    const deliveryPlaySessionId = [...deliveryUrl.searchParams].find(([name]) => name.toLowerCase() === 'playsessionid')?.[1] ?? '';
    report.mediaDelivery = { ...location(deliveryUrl.href), playSessionId: deliveryPlaySessionId };
    assert.equal(report.started.PlaySessionId, deliveryPlaySessionId);
    assert.ok(report.negotiation?.MediaSources.some(source => source.SupportsDirectPlay));
    report.playing = await videoState();
    assert.equal(report.playing.error, null);
    const preparation = fixture.media.preparation as { output?: { packetEvidence: Array<{ type: string; output: { width: number; height: number } }> } } | undefined;
    const video = preparation?.output?.packetEvidence.find(stream => stream.type === 'video')?.output;
    assert.ok(video, 'The fixture records the dimensions of its prepared video stream.');
    assert.equal(report.playing.width, video.width);
    assert.equal(report.playing.height, video.height);
    assert.ok(report.requests.some(request => request.actor === 'receiver' && request.origin === fixture!.origin
      && /\/(?:Videos\/[^/]+\/stream(?:\.[^/]+)?|Items\/[^/]+\/File)$/iu.test(request.path) && (request.status === 200 || request.status === 206)));
    report.steps.push('receiver-decoded-direct-play');

    const targetId = report.actors.receiver.sessionId;
    // The modern toolbar is visible on this designated client's home page;
    // its legacy header remains mounted and hidden in the same document.
    const castButton = controller.getByRole('button', { name: 'Cast to Device', exact: true });
    report.remoteUi = { castEntry: await castButton.getAttribute('aria-controls') };
    const [targets] = await Promise.all([api(controller, /\/Sessions$/iu), castButton.click()]);
    report.targets = await body(targets);
    assert.ok(report.targets);
    const target = report.targets.find(session => session.Id === targetId);
    assert.ok(target, 'The actual controllable-session response must contain the playing receiver.');
    assert.equal(target.NowPlayingItem.Id, movieId);
    assert.equal(target.SupportsRemoteControl, true);
    assert.equal(target.DeviceId, report.actors.receiver.deviceId);
    assert.equal(target.PlayState.CanSeek, true);
    assert.ok(target.SupportedCommands.includes('Mute') && target.SupportedCommands.includes('SetVolume'));
    assert.ok(target.SupportedCommands.includes('SetSubtitleStreamIndex'));
    assert.ok(target.SupportedCommands.includes('DisplayContent'));
    assert.ok(['MoveUp', 'Select', 'SendString'].every(name => target.SupportedCommands.includes(name)));
    assert.ok(target.SupportedCommands.includes('SetRepeatMode') && target.SupportedCommands.includes('SetShuffleQueue'));
    const captions = target.NowPlayingItem.MediaStreams.filter(stream => stream.Type === 'Subtitle' && stream.IsExternal);
    assert.deepEqual(captions.map(stream => stream.Language).sort(), ['por', 'spa']);
    const caption = captions.find(stream => stream.Index !== report.started!.SubtitleStreamIndex);
    assert.ok(caption?.DisplayTitle);
    const targetLabel = target.Client ? `${target.DeviceName} - ${target.Client}` : target.DeviceName;
    report.remoteUi.targetLabel = targetLabel;
    await controller.locator('#app-remote-play-menu:visible').getByRole('menuitem').filter({ hasText: targetLabel }).click();
    const cast = controller.locator('button[aria-controls="app-remote-play-active-menu"]:visible');
    await cast.waitFor({ state: 'visible' });
    await cast.click();
    await controller.locator('#app-remote-play-active-menu:visible').getByRole('menuitem', { name: 'Remote Control', exact: true }).click();
    const remote = controller.locator('#nowPlayingPage:visible');
    await remote.locator('.nowPlayingPageTitle').filter({ hasText: fixture.media.name }).waitFor({ state: 'visible' });
    const toggle = remote.locator('.btnPlayPause');
    await toggle.waitFor({ state: 'visible' });
    report.steps.push('receiver-selected-in-cast-menu', 'remote-control-ui-opened');
    const remoteCommand = new RegExp(`/Sessions/${targetId}/Playing/PlayPause$`, 'iu');
    const [pauseCommand, pauseProgress] = await Promise.all([
      api(controller, remoteCommand, 'POST'),
      api(receiver, /\/Sessions\/Playing\/Progress$/iu, 'POST', response => response.request().postDataJSON().IsPaused === true),
      receiver.waitForFunction(() => document.querySelector<HTMLVideoElement>('video.htmlvideoplayer')?.paused === true),
      toggle.click(),
    ]);
    await body(pauseCommand, 204); await body(pauseProgress, 204);
    report.pause = { route: location(pauseCommand.url()), progress: pauseProgress.request().postDataJSON(), video: await videoState() };
    assert.equal(report.pause.progress.ItemId, report.started.ItemId);
    assert.equal(report.pause.progress.MediaSourceId, report.started.MediaSourceId);
    assert.equal(report.pause.progress.PlaySessionId, report.started.PlaySessionId);
    assert.equal(report.pause.video.error, null);
    assert.equal(report.pause.video.paused, true);
    report.pausedUserData = await fixture.savedUserData(movieId);
    assert.ok(report.pausedUserData.length > 0);
    assert.ok(report.pausedUserData.every(row => row.PlaybackPositionTicks === BigInt(report.pause!.progress.PositionTicks) && row.PlayCount === 1));
    await remote.locator('.btnPlayPause .play_circle_filled').waitFor({ state: 'visible' });
    report.steps.push('pause-ui-http-ws-video-and-postgres');
    await controller.screenshot({ path: path.join(output, 'paused-remote.png'), fullPage: true });

    const commandRoute = new RegExp(`/Sessions/${targetId}/Command$`, 'iu');
    const slider = remote.locator('.nowPlayingVolumeSlider');
    const mute = remote.locator('.buttonMute');
    const adjustSound = async (name: 'SetVolume' | 'ToggleMute', muted: boolean) => {
      const [command, progress] = await Promise.all([
        api(controller, commandRoute, 'POST', response => response.request().postDataJSON().Name === name),
        api(receiver, /\/Sessions\/Playing\/Progress$/iu, 'POST', response => {
          const value = response.request().postDataJSON();
          // jellyfin-apiclient coalesces updates during its 3 s volume limit.
          // A timeupdate can carry the confirmed mute state in the same report.
          return value.ItemId === movieId && value.IsPaused === true && value.IsMuted === muted &&
            (name !== 'SetVolume' || value.VolumeLevel !== report.pause!.progress.VolumeLevel);
        }),
        (name === 'SetVolume' ? slider : mute).click(),
      ]);
      await body(command, 204);
      await body(progress, 204);
      const observed: SoundMessage = progress.request().postDataJSON();
      const video = await videoState();
      report.sound.push({ name, progress: observed, video });
      assert.equal(observed.ItemId, movieId);
      assert.equal(observed.MediaSourceId, report.started!.MediaSourceId);
      assert.equal(observed.PlaySessionId, report.started!.PlaySessionId);
      assert.equal(observed.IsMuted, muted);
      assert.equal(video.muted, muted);
      assert.equal(video.paused, true);
      assert.equal(video.error, null);
      const level = name === 'SetVolume' ? Number(command.request().postDataJSON().Arguments.Volume) : report.sound[0]!.progress.VolumeLevel;
      // The unmodified Web player applies its cubic gain curve to the element.
      assert.ok(level >= 47 && level <= 53);
      assert.equal(observed.VolumeLevel, level);
      assert.ok(Math.abs(video.volume - (level / 100) ** 3) < 0.00001);
      await mute.locator(muted ? '.volume_off' : '.volume_up').waitFor({ state: 'visible' });
    };
    await adjustSound('SetVolume', false);
    await adjustSound('ToggleMute', true);
    await adjustSound('ToggleMute', false);
    report.steps.push('remote-volume-and-mute-round-trip');
    const [seek] = await Promise.all([
      api(controller, new RegExp(`/Sessions/${targetId}/Playing/Seek$`, 'iu'), 'POST'),
      remote.locator('.nowPlayingPositionSlider').click(),
    ]);
    await body(seek, 204);
    const ticks = Number([...new URL(seek.url()).searchParams].find(([name]) => name.toLowerCase() === 'seekpositionticks')?.[1]);
    assert.ok(ticks / target.NowPlayingItem.RunTimeTicks > 0.47 && ticks / target.NowPlayingItem.RunTimeTicks < 0.53);
    await receiver.waitForFunction(time => {
      const element = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return element && !element.seeking && !element.error && Math.abs(element.currentTime - time) < 0.25;
    }, ticks / 10000000);
    report.seek = { ticks, video: await videoState() };
    assert.equal(report.seek.video.paused, true);
    report.steps.push('remote-seek-decoded-frame');

    const [unpauseCommand, unpauseProgress] = await Promise.all([
      api(controller, remoteCommand, 'POST'),
      api(receiver, /\/Sessions\/Playing\/Progress$/iu, 'POST', response => response.request().postDataJSON().IsPaused === false),
      receiver.waitForFunction(position => {
        const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
        return video && !video.paused && !video.error && video.currentTime >= position + 1;
      }, report.seek.video.currentTime),
      toggle.click(),
    ]);
    await body(unpauseCommand, 204); await body(unpauseProgress, 204);
    report.resumed = { progress: unpauseProgress.request().postDataJSON(), video: await videoState() };
    assert.equal(report.resumed.progress.ItemId, report.started.ItemId);
    assert.equal(report.resumed.progress.MediaSourceId, report.started.MediaSourceId);
    assert.equal(report.resumed.progress.PlaySessionId, report.started.PlaySessionId);
    assert.equal(report.resumed.video.error, null);
    assert.equal(report.resumed.video.paused, false);
    await remote.locator('.btnPlayPause .pause_circle_filled').waitFor({ state: 'visible' });
    report.steps.push('resume-ui-http-ws-and-advancing-video');

    const selectSubtitle = async (index: number, title: string) => {
      await remote.locator('.btnSubtitles').click();
      const option = controller.locator('.actionSheetMenuItem[data-id="' + index + '"]:visible').filter({ hasText: title });
      const [command] = await Promise.all([
        api(controller, commandRoute, 'POST', response => response.request().postDataJSON().Name === 'SetSubtitleStreamIndex'),
        option.click(),
      ]);
      await body(command, 204);
      assert.equal(Number(command.request().postDataJSON().Arguments.Index), index);
    };
    const [download] = await Promise.all([
      api(receiver, new RegExp('/Subtitles/' + caption.Index + '/(?:[0-9]+/)?Stream\\.js$', 'iu')),
      selectSubtitle(caption.Index, caption.DisplayTitle),
    ]);
    const text = 'Receiver captions ' + caption.Language;
    const payload = await body(download);
    assert.deepEqual(payload.TrackEvents.map((event: { Text: string }) => event.Text), [text]);
    report.captions = { index: caption.Index, text, route: location(download.url()), disabled: false };
    await receiver.waitForFunction(expected => {
      const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return video && !video.paused && !video.error && (document.querySelector('.videoSubtitlesInner')?.textContent?.includes(expected)
        || Array.from(video.textTracks).some(track => track.mode === 'showing' && track.activeCues &&
          Array.from(track.activeCues).some(cue => cue instanceof VTTCue && cue.text.includes(expected))));
    }, text);
    await receiver.screenshot({ path: path.join(output, 'remote-caption.png') });
    await selectSubtitle(-1, 'Off');
    await receiver.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return video && !video.paused && !video.error && !document.querySelector('.videoSubtitlesInner')
        && !Array.from(video.textTracks).some(track => track.mode === 'showing');
    });
    report.captions.disabled = true;
    report.steps.push('remote-subtitle-file-active-cue-and-off');

    const [stopCommand, stopReport] = await Promise.all([
      api(controller, new RegExp(`/Sessions/${targetId}/Playing/Stop$`, 'iu'), 'POST'),
      api(receiver, /\/Sessions\/Playing\/Stopped$/iu, 'POST'),
      remote.locator('.btnStop').click(),
    ]);
    await body(stopCommand, 204); await body(stopReport, 204);
    report.stopped = stopReport.request().postDataJSON();
    assert.ok(report.stopped);
    assert.equal(report.stopped.ItemId, movieId);
    assert.equal(report.stopped.MediaSourceId, report.started.MediaSourceId);
    assert.equal(report.stopped.PlaySessionId, report.started.PlaySessionId);
    report.stoppedUserData = await fixture.savedUserData(movieId);
    assert.ok(report.stoppedUserData.length > 0);
    assert.ok(report.stoppedUserData.every(row => row.PlaybackPositionTicks === BigInt(report.stopped!.PositionTicks)
      && row.PlaybackPositionTicks >= BigInt(report.pause!.progress.PositionTicks)
      && row.PlaybackPositionTicks >= BigInt(ticks) && row.PlayCount === 1));
    await receiver.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return !video || video.paused;
    });
    const messages = report.sockets.filter(socket => socket.actor === 'receiver').flatMap(socket => socket.messages);
    const commands = messages.filter(playstateFrame);
    report.receivedCommands = commands;
    assert.deepEqual(commands.map(message => message.Data.Command), ['PlayPause', 'Seek', 'PlayPause', 'Stop']);
    assert.equal(commands[1]!.Data.SeekPositionTicks, ticks);
    assert.ok(commands.every(message => guid(message.Data.ControllingUserId) === guid(fixture!.userId)));
    const general = messages.flatMap(message => {
      if (!message || typeof message !== 'object' || !('MessageType' in message) || message.MessageType !== 'GeneralCommand') return [];
      assert.ok('Data' in message && message.Data && typeof message.Data === 'object');
      const data = message.Data as { Name: string; Arguments?: { Volume?: string; Index?: string }; ControllingUserId: string };
      return ['SetVolume', 'ToggleMute', 'SetSubtitleStreamIndex'].includes(data.Name) ? [data] : [];
    });
    assert.deepEqual(general.map(command => command.Name), ['SetVolume', 'ToggleMute', 'ToggleMute',
      'SetSubtitleStreamIndex', 'SetSubtitleStreamIndex']);
    assert.equal(general[0]!.Arguments?.Volume, String(report.sound[0]!.progress.VolumeLevel));
    assert.deepEqual(general.slice(3).map(command => command.Arguments?.Index), [String(caption.Index), '-1']);
    assert.ok(general.every(command => guid(command.ControllingUserId) === guid(fixture!.userId)));
    report.steps.push('stop-ui-http-ws-player-and-postgres', 'ordered-authorized-remote-commands');

    const mirrored = receiver.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: fixture.media.name });
    await mirrored.waitFor();
    const sendUiCommand = async (name: string, button: string) => {
      assert.ok(sockets.receiver);
      const [response, frame] = await Promise.all([
        api(controller, commandRoute, 'POST', reply => reply.request().postDataJSON().Name === name),
        sockets.receiver.waitForEvent('framereceived', event => {
          const value = JSON.parse(event.payload.toString());
          return value.MessageType === 'GeneralCommand' && value.Data?.Name === name;
        }),
        remote.locator(button).click(),
      ]);
      await body(response, 204);
      const command = JSON.parse(frame.payload.toString()).Data;
      assert.equal(guid(command.ControllingUserId), guid(fixture!.userId));
      assert.deepEqual(command.Arguments, response.request().postDataJSON().Arguments ?? {});
      return command;
    };
    await remote.locator('.navigationSection .emby-collapsible-button').click();
    await sendUiCommand('MoveUp', '.navigationSection .btnArrowUp');
    const search = receiver.getByRole('link', { name: 'Search', exact: true }).or(receiver.locator('.headerSearchButton:visible'));
    await search.focus();
    assert.ok(await search.evaluate(element => element === document.activeElement));
    await sendUiCommand('Select', '.navigationSection .btnOk');
    const field = receiver.locator('#searchPage:visible .searchfields-txtSearch');
    await field.waitFor();
    await remote.locator('.sendTextSection .emby-collapsible-button').click();
    const entry = remote.locator('#txtTypeText');
    const sentText = '  Remote input \u{1f37f} e\u0301 + & "film"  ';
    await entry.fill(sentText);
    await field.focus();
    const typed = await sendUiCommand('SendString', '.typeTextForm button[type="submit"]');
    assert.deepEqual(typed.Arguments, { String: sentText });
    await receiver.waitForFunction(value => document.querySelector<HTMLInputElement>('#searchPage .searchfields-txtSearch')?.value === value, sentText);
    assert.equal(await field.inputValue(), sentText);
    assert.equal(await entry.inputValue(), '');
    assert.ok(report.sockets.filter(socket => socket.actor === 'controller').every(socket => !JSON.stringify(socket.messages).includes('Remote input')));
    await receiver.goBack();
    await mirrored.waitFor();
    report.steps.push('remote-navigation-select-and-exact-text-in-receiver-search');

    // On the designated Web build display mirroring defaults to enabled.
    // Leave the receiver on the library grid so a stale detail view cannot
    // satisfy the assertion when the controller opens the movie.
    await receiver.goBack();
    await card.waitFor();
    const starts = () => report.requests.filter(entry => entry.actor === 'receiver' && entry.method === 'POST'
      && /\/(?:PlaybackInfo|Sessions\/Playing)$/iu.test(entry.path)).length;
    const startsBeforeMirror = starts();
    await controller.goBack();
    await controller.locator(`#indexPage a[aria-label="${fixture.media.libraryName}"]`).click();
    const [mirror] = await Promise.all([
      api(controller, commandRoute, 'POST', response => {
        const command = response.request().postDataJSON();
        return command.Name === 'DisplayContent' && command.Arguments?.ItemId === movieId;
      }),
      mirrored.waitFor(),
      controller.locator(`.page:not(.hide) .card[data-id="${movieId}"] .cardText a[title="${fixture.media.name}"]`).first().click(),
    ]);
    await body(mirror, 204);
    const args = { ItemId: movieId, ItemName: fixture.media.name, ItemType: 'Movie' };
    assert.deepEqual(mirror.request().postDataJSON().Arguments, args);
    const displays = report.sockets.filter(socket => socket.actor === 'receiver').flatMap(socket => socket.messages).flatMap(frame => {
      if (!frame || typeof frame !== 'object' || !('MessageType' in frame) || frame.MessageType !== 'GeneralCommand') return [];
      assert.ok('Data' in frame && frame.Data && typeof frame.Data === 'object');
      const data = frame.Data as { Name: string; Arguments?: { ItemId?: string }; ControllingUserId: string };
      return data.Name === 'DisplayContent' && data.Arguments?.ItemId === movieId ? [data] : [];
    });
    assert.equal(displays.length, 1);
    assert.deepEqual(displays[0]!.Arguments, args);
    assert.equal(guid(displays[0]!.ControllingUserId), guid(fixture.userId));
    assert.equal(starts(), startsBeforeMirror);
    const afterMirror = await fixture.savedUserData(movieId);
    assert.equal(afterMirror.length, report.stoppedUserData.length);
    assert.ok(afterMirror.every(row => row.PlayCount === 1 && row.PlaybackPositionTicks === BigInt(report.stopped!.PositionTicks)));
    report.steps.push('mirror-controller-browsing-to-idle-receiver-without-playback');

    // Start playback entirely from the controller. Repeat one movie to
    // distinguish occurrences from item IDs.
    const details = controller.locator('#itemDetailPage:visible');
    const playRoute = new RegExp(`/Sessions/${targetId}/Playing$`, 'iu');
    report.queue = [];
    async function queueUpdate(command: string, count: number, click: () => Promise<void>) {
      const start = command === 'PlayNow' || command === 'NextTrack' || command === 'PreviousTrack';
      const navigating = command.endsWith('Track');
      const [sent, received] = await Promise.all([
        api(controller, navigating ? new RegExp(`/Sessions/${targetId}/Playing/${command}$`, 'iu') : playRoute, 'POST'),
        api(receiver, start ? /\/Sessions\/Playing$/iu : /\/Sessions\/Playing\/Progress$/iu, 'POST',
          response => response.request().postDataJSON().NowPlayingQueue?.length === count),
        click(),
      ]);
      await body(sent, 204);
      await body(received, 204);
      if (!navigating) {
        const parameters = new Map([...new URL(sent.url()).searchParams].map(([key, value]) => [key.toLowerCase(), value]));
        assert.equal(parameters.get('playcommand'), command);
        assert.equal(parameters.get('itemids'), movieId);
      }
      const { PlaylistItemId: selection, NowPlayingQueue: queue } = received.request().postDataJSON() as QueueMessage;
      assert.deepEqual(queue.map(row => row.Id), Array(count).fill(movieId));
      const order = queue.map(row => row.PlaylistItemId);
      assert.equal(new Set(order).size, count);
      assert.ok(order.every(id => typeof id === 'string' && id.length));
      assert.ok(order.includes(selection));
      report.queue!.push({ command, selection, order });
      if (start) {
        await receiver.waitForFunction(() => {
          const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
          return video && !video.paused && !video.error && video.readyState >= 2 && video.currentTime > 0 && video.videoWidth > 0;
        });
      }
      return { selection, order };
    }
    const direct = await queueUpdate('PlayNow', 1, () => details.locator('.btnPlay:visible').first().click());
    const enqueue = async (id: string) => {
      await details.locator('.btnMoreCommands').click();
      await controller.locator(`button[data-id="${id}"]:visible`).click();
    };
    const appended = await queueUpdate('PlayLast', 2, () => enqueue('queue'));
    const inserted = await queueUpdate('PlayNext', 3, () => enqueue('queuenext'));
    assert.equal(appended.selection, direct.selection);
    assert.equal(inserted.selection, direct.selection);
    assert.equal(inserted.order[0], direct.selection);
    assert.equal(inserted.order[2], appended.order[1]);
    // The regular progress timer deliberately omits the queue. A controller
    // joining after that tick must still see all three occurrences.
    const tick = await api(receiver, /\/Sessions\/Playing\/Progress$/iu, 'POST', response => {
      const progress = response.request().postDataJSON();
      return progress.EventName === 'timeupdate' && progress.NowPlayingQueue == null;
    });
    await body(tick, 204);
    const projected = await fixture.administratorRequest('/Sessions');
    assert.equal(projected.status, 200);
    const active = (await projected.json() as Array<{ Id: string } & QueueMessage>).find(row => row.Id === targetId);
    assert.ok(active);
    assert.equal(active.PlaylistItemId, inserted.selection);
    assert.deepEqual(active.NowPlayingQueue.map(row => row.PlaylistItemId), inserted.order);
    assert.deepEqual(active.NowPlayingQueue.map(row => row.Id), [movieId, movieId, movieId]);
    await controller.goBack();
    await controller.locator(`.page:not(.hide) .card[data-id="${movieId}"]`).first().waitFor();
    await controller.goBack();
    await cast.click();
    await controller.locator('#app-remote-play-active-menu:visible').getByRole('menuitem', { name: 'Remote Control', exact: true }).click();
    await remote.locator('.nowPlayingPageTitle').filter({ hasText: fixture.media.name }).waitFor();
    const next = await queueUpdate('NextTrack', 3, () => remote.locator('.btnNextTrack').click());
    assert.deepEqual(next.order, inserted.order);
    assert.equal(next.selection, inserted.order[1]);
    // Shuffle uses different values for the command and the session state.
    // Exercise both directions while the second occurrence is playing.
    const changeMode = async (name: 'SetRepeatMode' | 'SetShuffleQueue', repeat: string, order: string) => {
      const repeating = name === 'SetRepeatMode';
      const argument = repeating ? repeat : order === 'Shuffle' ? 'Shuffle' : 'Sorted';
      const control = repeating ? '.btnRepeat' : '.btnShuffleQueue';
      const [sent, received] = await Promise.all([
        api(controller, commandRoute, 'POST', response => response.request().postDataJSON().Name === name),
        api(receiver, /\/Sessions\/Playing\/Progress$/iu, 'POST', response => {
          const value = response.request().postDataJSON();
          return value.ItemId === movieId && value.PlaylistItemId === next.selection &&
            value.RepeatMode === repeat && value.PlaybackOrder === order;
        }),
        remote.locator(control + ':visible').first().click(),
      ]);
      await body(sent, 204);
      await body(received, 204);
      const key = repeating ? 'RepeatMode' : 'ShuffleMode';
      assert.equal(sent.request().postDataJSON().Arguments[key], argument);
      const response = await fixture!.administratorRequest('/Sessions');
      assert.equal(response.status, 200);
      const session = (await response.json() as Array<{ Id: string; PlaylistItemId: string;
        PlayState: { RepeatMode: string; PlaybackOrder: string } }>).find(row => row.Id === targetId);
      assert.equal(session?.PlaylistItemId, next.selection);
      assert.equal(session?.PlayState.RepeatMode, repeat);
      assert.equal(session?.PlayState.PlaybackOrder, order);
      const active = repeating ? repeat !== 'RepeatNone' : order === 'Shuffle';
      const icon = repeating ? (repeat === 'RepeatOne' ? ' .repeat_one' : ' .repeat') : '';
      await remote.locator(control + (active ? '.buttonActive' : ':not(.buttonActive)') + ':visible' + icon).first().waitFor();
      report.modes.push({ name, argument, repeat, order });
    };
    await changeMode('SetRepeatMode', 'RepeatAll', 'Default');
    await changeMode('SetShuffleQueue', 'RepeatAll', 'Shuffle');
    await changeMode('SetRepeatMode', 'RepeatOne', 'Shuffle');
    await changeMode('SetShuffleQueue', 'RepeatOne', 'Default');
    await changeMode('SetRepeatMode', 'RepeatNone', 'Default');
    report.steps.push('remote-queue-mode-commands-receiver-progress-and-controller-state');
    const previous = await queueUpdate('PreviousTrack', 3, () => remote.locator('.btnPreviousTrack').click());
    assert.deepEqual(previous, inserted);
    const [finish, finished] = await Promise.all([
      api(controller, new RegExp(`/Sessions/${targetId}/Playing/Stop$`, 'iu'), 'POST'),
      api(receiver, /\/Sessions\/Playing\/Stopped$/iu, 'POST'),
      remote.locator('.btnStop').click(),
    ]);
    await body(finish, 204);
    await body(finished, 204);
    const frames = report.sockets.filter(socket => socket.actor === 'receiver').flatMap(socket => socket.messages);
    const play = frames.flatMap(frame => {
      if (!frame || typeof frame !== 'object' || !('MessageType' in frame) || frame.MessageType !== 'Play') return [];
      assert.ok('Data' in frame && frame.Data && typeof frame.Data === 'object');
      return [frame.Data as { PlayCommand: string; ItemIds: string[]; ControllingUserId: string }];
    });
    assert.deepEqual(play.map(data => data.PlayCommand), ['PlayNow', 'PlayLast', 'PlayNext']);
    for (const data of play) {
      assert.deepEqual(data.ItemIds, [movieId]);
      assert.equal(guid(data.ControllingUserId), guid(fixture.userId));
    }
    const navigated = frames.filter(playstateFrame).slice(commands.length);
    const modes = frames.flatMap(frame => {
      if (!frame || typeof frame !== 'object' || !('MessageType' in frame) || frame.MessageType !== 'GeneralCommand') return [];
      assert.ok('Data' in frame && frame.Data && typeof frame.Data === 'object');
      const data = frame.Data as { Name: string; Arguments: Record<string, string>; ControllingUserId: string };
      if (data.Name !== 'SetRepeatMode' && data.Name !== 'SetShuffleQueue') return [];
      assert.equal(guid(data.ControllingUserId), guid(fixture!.userId));
      return [[data.Name, data.Arguments[data.Name === 'SetRepeatMode' ? 'RepeatMode' : 'ShuffleMode']]];
    });
    assert.deepEqual(modes, report.modes.map(row => [row.name, row.argument]));
    assert.deepEqual(navigated.map(frame => frame.Data.Command), ['NextTrack', 'PreviousTrack', 'Stop']);
    assert.ok(navigated.every(frame => guid(frame.Data.ControllingUserId) === guid(fixture!.userId)));
    report.steps.push('cast-play-insert-append-and-navigate-repeated-items');
    assertWebObservationsClean({
      fixture,
      client,
      pageErrors: report.pageErrors,
      consoleErrors: report.consoleErrors,
      requests: report.requests,
      ...jellyfinWebObservationPolicy(client, fixture),
    });
  } catch (error) {
    failure = error; failed = true; report.failure = errorObservation(error);
    for (const [actor, page] of Object.entries(pages)) {
      await page.screenshot({ path: path.join(output, actor + '-failure.png'), fullPage: true,
        mask: [page.locator('input[type="password"]'), page.locator('#txtManualName')] }).catch(() => {});
      await writeFile(path.join(output, actor + '-failure.html'), sanitize(await page.content())).catch(() => {});
    }
  } finally {
    if (client) report.resources = Object.fromEntries(client.resources);
    const cleanupErrors = [];
    for (const [name, resource] of [['browser', browser], ['client', client], ['production-instance-and-schema', fixture]] as const) {
      if (!resource) continue;
      try { await resource.close(); report.cleanup.push({ name, closed: true }); }
      catch (error) { cleanupErrors.push(error); report.cleanup.push({ name, closed: false, error: errorObservation(error) }); }
    }
    if (cleanupErrors.length) {
      failure = new AggregateError([...(failed ? [failure] : []), ...cleanupErrors], 'Remote control verification or cleanup failed.',
        failed ? { cause: failure } : {});
      failed = true;
    }
    report.runtimeErrors = fixture?.errors ?? [];
    await writeFile(path.join(output, 'report.json'), sanitize(JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? String(value) : value, 2)));
  }
  if (failed) throw new Error(sanitize(typeof failure === 'object' && failure !== null && 'message' in failure ? String(failure.message) : String(failure)), { cause: errorObservation(failure) });
});
