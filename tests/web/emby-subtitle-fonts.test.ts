import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web reads the selected edition font inside the ASS worker and paints captions', {
  timeout: 240000,
}, async t => {
  const { page, fixture, origin, reply, settled, progress, inspectOnFailure, check } = await embyDashboard(t,
    { populated: 'styled-captions', administrator: false, hasTouch: false }, async server => {
      const saved = await server.administratorRequest('/emby/Users/' + server.userId + '/Configuration/Partial', {
        method: 'POST', body: { SubtitleLanguagePreference: 'eng', SubtitleMode: 'Always' },
      });
      assert.equal(saved.status, 204);
    });
  const media = fixture.media!, id = media.item!.Id;
  const activity: string[] = [];
  page.context().on('response', response => {
    const { pathname } = new URL(response.url());
    if (/\/Videos\/|octopus|PlaybackInfo/iu.test(pathname)) activity.push(response.status() + ' ' + pathname);
  });
  inspectOnFailure(async () => { t.diagnostic(JSON.stringify({ activity })); });
  progress.phase = 'negotiate embedded subtitle and edition font';
  const movie = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await movie.waitFor();
  await settled();
  const [detail] = await Promise.all([reply('/Items/' + id + '/PlaybackInfo', 'POST'), movie.click()]);
  assert.equal(detail.status(), 200);
  const source = (await detail.json()).MediaSources[0];
  const tracks: { Type: string; Index: number; Codec?: string; IsExternal?: boolean; DisplayTitle?: string }[] = source.MediaStreams;
  const selected = tracks.find(track => track.Type === 'Subtitle' && track.Index === source.DefaultSubtitleStreamIndex);
  assert.equal(selected?.Codec, 'ass');
  assert.ok(!selected?.IsExternal);
  const attachment = tracks.find(track => track.Type === 'Attachment' && track.DisplayTitle === 'Harbour.ttf');
  assert.equal(attachment?.Codec, 'ttf');
  const path = '/emby/Videos/' + id + '/' + source.Id + '/Attachments/' + attachment!.Index;
  progress.phase = 'decode original media and load attachment in the subtitle worker';
  const [font] = await Promise.all([page.context().waitForEvent('response', { predicate: response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname.toLowerCase() === path.toLowerCase() && response.request().method() === 'GET';
  }, timeout: 45000 }), page.locator('.btnMainPlay:visible').first().click(),
  page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
    !video.paused && !video.error && video.videoWidth > 0 && video.readyState >= 2 && video.currentTime >= 2))]);
  assert.equal(font.status(), 200);
  const bytes = await font.body();
  assert.deepEqual({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, media.font);
  progress.phase = 'verify rendered ASS pixels';
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.htmlvideo-subtitles-canvas-parent canvas');
    if (!canvas?.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!pixels) return false;
    let opaque = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 128 && ++opaque > 100) return true;
    return false;
  });
  const [stopped] = await Promise.all([reply('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(stopped.status(), 204);
  await settled();
  await check();
});
