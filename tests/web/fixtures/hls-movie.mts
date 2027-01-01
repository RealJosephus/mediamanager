import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright';
import type { EncoderMovie } from './movie-media.mts';
import { observeHlsPlayback } from './hls-playback.mts';

// Navigate through the original client with the same media and device profile
// on each server. Keep each server's item and session identities separate.
export async function playHlsMovie(t: TestContext, page: Page, origin: string, media: { libraryName: string; name: string },
  movie: string, mode: EncoderMovie) {
  let masterType: string | undefined, reason: string | null = null, container: string | undefined;
  const activity: string[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin && /\/(Videos|Sessions|PlaybackInfo)\b/iu.test(url.pathname)) {
      if (response.status() === 200 && response.request().method() === 'GET') {
        if (/\/master\.m3u8$/iu.test(url.pathname)) {
          masterType = response.headers()['content-type'];
          reason = [...url.searchParams].find(([key]) => key.toLowerCase() === 'transcodereasons')?.[1] ?? null;
        }
        container ??= /\/hls1\/main\/\d+\.(ts|mp4)$/iu.exec(url.pathname)?.[1];
      }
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
  assert.ok(masterType && container);
  const protocol = { type: masterType, method: report.PlayMethod, container, reason };
  return { verifyPlayback, protocol, async stop() {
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
  } };
}
