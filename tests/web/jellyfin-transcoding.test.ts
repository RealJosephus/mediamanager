import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { observeHlsPlayback } from './fixtures/hls-playback.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web uses one universal audio session for HLS playback, reporting and encoder statistics', {
  timeout: 240000,
}, async t => {
  const { fixture, page, userRequest, sessionId, check } = await administrator(t, undefined, 'wma');
  const { origin, media } = fixture;
  assert.ok(media?.item && media.item.MediaStreams?.some(stream => stream.Type === 'Audio' && stream.Codec === 'wmav2'));
  const track = media.item.Id;
  const wait = (method: string, match: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && response.request().method() === method && match.test(url.pathname);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
  await page.locator('button[aria-controls="library-view-menu"]').click();
  await page.getByRole('menuitem', { name: 'Songs', exact: true }).click();
  const universal = new RegExp('/Audio/' + track + '/universal$', 'iu');
  const verifyPlayback = await observeHlsPlayback(t, page, origin);
  const [head, master, variant, segment, started] = await Promise.all([
    wait('HEAD', universal), wait('GET', universal), wait('GET', /\/main\.m3u8$/iu),
    wait('GET', /\/hls1\/main\/\d+\.(ts|mp4)$/iu), wait('POST', /\/Sessions\/Playing$/iu),
    page.locator('.listItem[data-id="' + track + '"]:visible .listItemBody.itemAction').click(),
  ]);
  const report = started.request().postDataJSON();
  assert.equal(started.status(), 204);
  assert.equal(report.ItemId, track);
  assert.equal(report.PlayMethod, 'Transcode');
  assert.ok(report.PlaySessionId);
  for (const response of [head, master, variant, segment]) {
    assert.equal(response.status(), 200);
    const params = new URL(response.url()).searchParams;
    assert.equal(params.get('PlaySessionId'), report.PlaySessionId);
    if (response === variant || response === segment) {
      assert.equal(params.has('StartTimeTicks'), false);
      assert.ok(params.get('TranscodeReasons')?.includes('AudioCodecNotSupported'));
    }
  }
  assert.equal(head.headers()['content-type'], 'application/vnd.apple.mpegurl');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('audio.mediaPlayerAudio')).some(node =>
    node instanceof HTMLAudioElement && !node.paused && !node.error && node.readyState >= 2 && node.currentTime > 2));
  const device = new URL(master.url()).searchParams.get('DeviceId');
  assert.ok(device);
  const read = async () => {
    const response = await userRequest('/Sessions?DeviceId=' + encodeURIComponent(device));
    assert.equal(response.status, 200);
    const [session] = await response.json();
    assert.equal(session.Id, sessionId);
    return session;
  };
  const active = await read();
  assert.equal(active.NowPlayingItem.Id, track);
  assert.equal(active.PlayState.PlayMethod, 'Transcode');
  assert.equal(active.TranscodingInfo.AudioCodec, 'aac');
  assert.equal(active.TranscodingInfo.IsAudioDirect, false);
  assert.ok(active.TranscodingInfo.TranscodeReasons.includes('AudioCodecNotSupported'));
  const [stop] = await Promise.all([
    wait('POST', /\/Sessions\/Playing\/Stopped$/iu), page.locator('.stopButton:visible').first().click(),
  ]);
  assert.equal(stop.status(), 204);
  assert.equal(stop.request().postDataJSON().PlaySessionId, report.PlaySessionId);
  const idle = await read();
  assert.equal(idle.NowPlayingItem, undefined);
  assert.equal(idle.TranscodingInfo, undefined);
  await verifyPlayback();
  check({ track, encoding: active.TranscodingInfo, files: media.files });
});

const cases = [
  { mode: 'video-transcode', title: 'Transcoding', section: 'Transcoding Info',
    reason: 'VideoCodecNotSupported', description: 'The video codec is not supported' },
  { mode: 'audio-transcode', title: 'Direct streaming', section: 'Direct Streaming Info',
    reason: 'AudioCodecNotSupported', description: 'The audio codec is not supported' },
  { mode: 'remux', title: 'Remuxing', section: 'Remuxing Info',
    reason: 'ContainerNotSupported', description: 'The container is not supported' },
] as const;

for (const { mode, title, section, reason, description } of cases) {
  test('Jellyfin Web decodes HLS and shows ' + section + ' from the playing session', { timeout: 240000 }, async t => {
    const { fixture, page, sessionId, userRequest, check } = await administrator(t, undefined, mode);
    const { origin, media } = fixture;
    assert.ok(media?.item && media.preparation);
    const movie = media.item.Id;
    const activity: string[] = [];
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === origin && /\/(Videos|Sessions|PlaybackInfo)\b/iu.test(url.pathname)) {
        activity.push(response.status() + ' ' + response.request().method() + ' ' + url.pathname);
      }
    });
    t.after(() => t.diagnostic(JSON.stringify({ mode, movie, activity })));
    await page.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
    await page.locator('.page:not(.hide) .card[data-id="' + movie + '"] .cardText a[title="' + media.name + '"]').first().click();
    const posted = (path: RegExp) => page.waitForResponse(response => {
      const target = new URL(response.url());
      return target.origin === origin && response.request().method() === 'POST' && path.test(target.pathname);
    });
    const verifyPlayback = await observeHlsPlayback(t, page, origin);
    const [info, started] = await Promise.all([
      posted(/\/PlaybackInfo$/iu), posted(/\/Sessions\/Playing$/iu),
      page.locator('#itemDetailPage:visible .btnPlay:visible').first().click(),
    ]);
    assert.equal(info.status(), 200);
    const { PlaySessionId, MediaSources: [source] } = await info.json();
    assert.ok(PlaySessionId);
    assert.equal(source.SupportsDirectPlay, false);
    assert.equal(source.SupportsDirectStream, false);
    assert.equal(source.SupportsTranscoding, true);
    assert.equal(source.TranscodingSubProtocol, 'hls');
    assert.equal(started.status(), 204);
    const report = started.request().postDataJSON();
    assert.equal(report.ItemId, movie);
    assert.equal(report.PlaySessionId, PlaySessionId);
    assert.equal(report.PlayMethod, 'Transcode');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
      !video.paused && !video.error && video.videoWidth === 320 && video.videoHeight === 180 && video.currentTime >= 2));
    for (const stage of [/\/master\.m3u8$/iu, /\/main\.m3u8$/iu, /\/hls1\/main\/\d+\.(ts|mp4)$/iu]) {
      assert.ok(activity.some(entry => entry.startsWith('200 GET ') && stage.test(entry)), stage.source);
    }

    await page.mouse.move(400, 330);
    await page.mouse.move(480, 360, { steps: 4 });
    await page.locator('.btnVideoOsdSettings:visible').click();
    const [read] = await Promise.all([page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && response.request().method() === 'GET' && /\/Sessions$/iu.test(url.pathname)
        && [...url.searchParams.keys()].some(key => key.toLowerCase() === 'deviceid');
    }), page.locator('button[data-id="stats"]:visible').click()]);
    assert.equal(read.status(), 200);
    const sessions = await read.json();
    assert.equal(sessions.length, 1);
    const [current] = sessions;
    assert.equal(current.Id, sessionId);
    assert.equal(current.NowPlayingItem.Id, movie);
    assert.equal(current.PlayState.PlayMethod, 'Transcode');
    const encoding = current.TranscodingInfo;
    assert.ok(encoding);
    assert.equal(encoding.IsVideoDirect, mode !== 'video-transcode');
    assert.equal(encoding.IsAudioDirect, mode !== 'audio-transcode');
    if (encoding.IsVideoDirect) assert.equal(encoding.VideoCodec, 'h264');
    else assert.notEqual(encoding.VideoCodec, 'mpeg2video');
    assert.equal(encoding.AudioCodec, 'aac');
    assert.ok(encoding.TranscodeReasons.includes(reason));
    const stats = page.locator('.playerStats:visible');
    await stats.locator('.playerStats-stat-header').getByText(section, { exact: true }).waitFor();
    const field = (label: string) => stats.locator('.playerStats-stat').filter({
      has: page.getByText(label, { exact: true }),
    }).locator('.playerStats-stat-value');
    assert.ok((await field('Player').innerText()).includes('(' + title + ')'));
    const target = (await field('Target codecs').innerText()).replace(/\s+/gu, ' ');
    const video = encoding.VideoCodec.toUpperCase() + (encoding.IsVideoDirect ? ' (direct)' : '');
    const audio = encoding.AudioCodec.toUpperCase() + (encoding.IsAudioDirect ? ' (direct)' : '');
    assert.ok(target.startsWith(video + ', ' + audio), target);
    assert.ok((await field('Reasons').innerText()).includes(description));
    if (mode === 'video-transcode' && encoding.CompletionPercentage) {
      assert.ok((await field('Progress / speed').innerText()).includes(encoding.CompletionPercentage.toFixed(1) + '%'));
    }
    await stats.locator('.playerStats-closeButton').click();
    await stats.waitFor({ state: 'hidden' });
    if (mode === 'audio-transcode') {
      // The Web player maps Digit8 to 80%. This lands outside its initial
      // 30-second buffer in the 90-second H.264 + PCM movie.
      const [segment] = await Promise.all([page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === origin && response.request().method() === 'GET'
          && /\/hls1\/main\/\d+\.(ts|mp4)$/iu.test(url.pathname) && Number(url.searchParams.get('runtimeTicks')) >= 600000000;
      }), page.keyboard.press('Digit8')]);
      assert.equal(segment.status(), 200);
      await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
        !video.paused && !video.seeking && !video.error && video.videoWidth === 320 && video.currentTime >= 73));
    }
    const [stopped] = await Promise.all([posted(/\/Sessions\/Playing\/Stopped$/iu), page.goBack()]);
    assert.equal(stopped.status(), 204);
    assert.equal(stopped.request().postDataJSON().PlaySessionId, PlaySessionId);
    if (mode === 'audio-transcode') assert.ok(stopped.request().postDataJSON().PositionTicks >= 720000000);
    const idle = await userRequest('/Sessions?DeviceId=' + encodeURIComponent(current.DeviceId));
    assert.equal(idle.status, 200);
    const [after] = await idle.json();
    assert.equal(after.Id, sessionId);
    assert.equal(after.NowPlayingItem, undefined);
    assert.equal(after.TranscodingInfo, undefined);
    await verifyPlayback();
    check({ mode, movie, target, original: media.preparation.original, encoding, files: media.files });
  });
}
