import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright';
import { observeHlsPlayback } from './hls-playback.mts';

// Exercise the original Songs view and its player identically on both servers.
export async function playUniversalAudio(t: TestContext, page: Page, origin: string, libraryName: string, track: string) {
  const wait = (method: string, match: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && response.request().method() === method && match.test(url.pathname);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#indexPage a[aria-label="' + libraryName + '"]').click();
  await page.locator('button[aria-controls="library-view-menu"]').click();
  await page.getByRole('menuitem', { name: 'Songs', exact: true }).click();
  const universal = new RegExp('/Audio/' + track + '/universal$', 'iu');
  const verifyPlayback = await observeHlsPlayback(t, page, origin);
  const start = performance.now();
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
  const decoded = performance.now();
  const protocol = {
    type: head.headers()['content-type'], method: report.PlayMethod,
    container: new URL(segment.url()).pathname.split('.').at(-1),
    reason: new URL(variant.url()).searchParams.get('TranscodeReasons'),
  };
  return { device, verifyPlayback, protocol, async stop() {
    const [stop] = await Promise.all([
      wait('POST', /\/Sessions\/Playing\/Stopped$/iu), page.locator('.stopButton:visible').first().click(),
    ]);
    assert.equal(stop.status(), 204);
    assert.equal(stop.request().postDataJSON().PlaySessionId, report.PlaySessionId);
    t.diagnostic(JSON.stringify({ event: 'universalAudio', protocol, decodedMs: Math.round(decoded - start),
      stoppedMs: Math.round(performance.now() - start) }));
  } };
}
