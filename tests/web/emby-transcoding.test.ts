import assert from 'node:assert/strict';
import test from 'node:test';
import { guid } from '../../src/library/records.js';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web decodes an MPEG-2 film through authenticated HLS and reports the same play session', {
  timeout: 240000,
}, async t => {
  const { page, fixture, origin, reply, progress, settled, inspectOnFailure, check, receiverHeaders } =
    await embyDashboard(t, { populated: 'video-transcode', administrator: false, resumePlayback: true });
  const movie = fixture.media?.item;
  assert.ok(movie?.Id);
  const base = '/emby/videos/' + guid(movie.Id) + '/';
  const activity: string[] = [];
  const reports: { event: string; ticks: unknown }[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin && /\/(Videos|Sessions|PlaybackInfo)\b/iu.test(url.pathname)) {
      activity.push(response.status() + ' ' + url.pathname);
      if (response.request().method() === 'POST' && /\/Sessions\/Playing\b/iu.test(url.pathname))
        reports.push({ event: url.pathname.split('/').at(-1)!, ticks: response.request().postDataJSON().PositionTicks });
    }
  });
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({ activity, reports, runtime: movie.RunTimeTicks, players: await page.evaluate(() =>
    Array.from(document.querySelectorAll('video'), node => ({
      width: node.videoWidth, ready: node.readyState, time: node.currentTime, error: node.error?.code,
    }))) })));
  progress.phase = 'open the MPEG-2 film in the hosted client';
  const title = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await title.waitFor();
  await settled();
  const [detail] = await Promise.all([reply('/Items/' + movie.Id + '/PlaybackInfo', 'POST'), title.click()]);
  assert.equal(detail.status(), 200);
  // The scanned list requests MediaSources. Inspect the actual viewer's
  // PlaybackInfo for the streams offered to this browser.
  const [source] = (await detail.json()).MediaSources;
  assert.equal(source.Id, movie.Id);
  assert.ok(source.MediaStreams.some((track: { Type: string; Codec: string }) =>
    track.Type === 'Video' && track.Codec === 'mpeg2video'));
  await settled();

  progress.phase = 'negotiate conversion and decode HLS under the Emby base path';
  const read = (suffix: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    const path = url.pathname.toLowerCase();
    return url.origin === origin && response.request().method() === 'GET' && path.startsWith(base)
      && suffix.test(path.slice(base.length));
  });
  const [master, variant, segment, start, update, offer] = await Promise.all([
    read(/^master\.m3u8$/u), read(/^main\.m3u8$/u), read(/^hls1\/main\/\d+\.(ts|mp4)$/u),
    reply('/Sessions/Playing', 'POST'),
    // The first progress event can describe startup. Wait for the hosted
    // player's own position clock as well as decoded video on the HLS timeline.
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && url.pathname.toLowerCase() === '/emby/sessions/playing/progress'
        && response.request().method() === 'POST' && response.request().postDataJSON().PositionTicks >= 30000000;
    }),
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && url.pathname.toLowerCase() === '/emby/items/' + movie.Id + '/playbackinfo'
        && url.searchParams.get('IsPlayback')?.toLowerCase() === 'true';
    }),
    page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
      video.videoWidth === 320 && video.videoHeight === 180 && !video.error && !video.paused && video.readyState >= 2 && video.currentTime >= 3)),
    page.locator('.btnMainPlay:visible').first().click(),
  ]);
  const session = start.request().postDataJSON().PlaySessionId;
  assert.ok(session);
  const { MediaSources: [selection], PlaySessionId } = await offer.json();
  assert.equal(PlaySessionId, session);
  assert.equal(selection.SupportsDirectPlay, false);
  assert.equal(selection.SupportsDirectStream, false);
  assert.equal(selection.DirectStreamUrl, undefined);
  assert.equal(selection.TranscodingSubProtocol, 'hls');
  assert.equal(selection.Id, source.Id);
  assert.equal(start.request().postDataJSON().MediaSourceId, source.Id);
  assert.equal(start.request().postDataJSON().PlayMethod, 'Transcode');
  for (const response of [master, variant, segment]) {
    assert.equal(response.status(), 200);
    const query = new URL(response.url()).searchParams;
    assert.ok(query.get('api_key'));
    assert.equal(query.get('PlaySessionId'), session);
  }
  assert.ok((await segment.body()).length > 0);
  assert.ok(!activity.some(line => /\/stream[.]/iu.test(line)), 'The browser must not fetch the incompatible original');

  progress.phase = 'check start, progress and stop against the encoder session';
  const decoded = await page.evaluate(() => Array.from(document.querySelectorAll('video'))
    .find(node => !node.paused && node.videoWidth === 320)?.currentTime);
  const [stop] = await Promise.all([reply('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  for (const response of [start, update, stop]) {
    assert.equal(response.status(), 204);
    const report = response.request().postDataJSON();
    assert.equal(report.ItemId, movie.Id);
    assert.equal(report.PlaySessionId, session);
  }
  const ticks = stop.request().postDataJSON().PositionTicks;
  t.diagnostic(JSON.stringify({ decoded, runtime: movie.RunTimeTicks, sourceRuntime: source.RunTimeTicks, reports }));
  assert.ok(Number.isSafeInteger(ticks) && ticks >= 30000000 && ticks < Number(movie.RunTimeTicks));
  assert.ok(ticks >= update.request().postDataJSON().PositionTicks);
  assert.ok(decoded && Math.abs(decoded - ticks / 10000000) < 3);
  progress.phase = 'read back the stopped position and resume the same transcoded movie';
  const saved = await fixture.savedUserData(movie.Id);
  assert.ok(saved.length && saved.every(row => row.PlayCount === 1 && row.Played === false
    && row.PlaybackPositionTicks === BigInt(ticks)));
  const readBack = await fetch(origin + '/emby/Users/' + fixture.userId + '/Items/' + movie.Id,
    { headers: receiverHeaders, signal: t.signal });
  assert.equal(readBack.status, 200);
  assert.equal((await readBack.json()).UserData.PlaybackPositionTicks, ticks);
  const resume = page.locator('.btnResume:visible').first();
  await resume.waitFor();
  await settled();
  const [resumed] = await Promise.all([reply('/Sessions/Playing', 'POST'), resume.click()]);
  assert.equal(resumed.status(), 204);
  const next = resumed.request().postDataJSON();
  assert.equal(next.ItemId, movie.Id);
  assert.equal(next.PlayMethod, 'Transcode');
  assert.ok(next.PlaySessionId && next.PlaySessionId !== session);
  await page.waitForFunction(position => Array.from(document.querySelectorAll('video')).some(video =>
    !video.paused && !video.seeking && !video.error && video.videoWidth === 320 && video.readyState >= 2 &&
    Math.abs(video.currentTime - position) < 3), ticks / 10000000);
  const [finished] = await Promise.all([reply('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(finished.status(), 204);
  assert.equal(finished.request().postDataJSON().PlaySessionId, next.PlaySessionId);
  await settled();
  await check();
});
