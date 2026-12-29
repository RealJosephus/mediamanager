import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureRows, fixtureString } from '../helpers/required-fixture.ts';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web displays extracted chapter images and starts playback at the selected scene', {
  timeout: 240000,
}, async t => {
  let step = 'scan a movie with embedded chapters and extract its images';
  t.after(() => t.diagnostic(step));
  const { fixture, page, userRequest, check } = await administrator(t, undefined, 'chapters');
  const film = fixture.media?.item;
  assert.ok(film?.Id);
  const path = '/Users/' + fixture.userId + '/Items/' + film.Id;
  const details = await userRequest(path);
  assert.equal(details.status, 200);
  const chapters = fixtureRows(await details.json(), 'Chapters');
  assert.deepEqual(chapters.map(row => [row.Name, row.StartPositionTicks]), [
    ['Harbour lights', 0], ['Open water', 300000000], ['Landfall', 600000000],
  ]);
  const tags = chapters.map(row => fixtureString(row, 'ImageTag'));
  for (const tag of tags) assert.match(tag, /^[0-9a-f]{32}$/u);
  assert.ok(chapters.every(row => !Object.hasOwn(row, 'ChapterIndex')));
  const emby = await fixture.administratorRequest('/emby' + path, { client: 'Emby Web' });
  assert.equal(emby.status, 200);
  assert.deepEqual(fixtureRows(await emby.json(), 'Chapters').map(row => [row.ChapterIndex, row.ImageTag]),
    tags.map((tag, index) => [index, tag]));

  step = 'load the chapter carousel and the image for the second scene';
  const response = (method: string, suffix: string) => page.waitForResponse(result => {
    const url = new URL(result.url());
    return url.origin === fixture.origin && result.request().method() === method &&
      url.pathname.toLowerCase().endsWith(suffix.toLowerCase());
  });
  await page.locator('#indexPage a[aria-label="Web Movies"]').click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a').first();
  const scenes = page.locator('#itemDetailPage:visible #scenesContent button.chapterCard');
  const selected = scenes.nth(1);
  const [image] = await Promise.all([
    response('GET', '/Items/' + film.Id + '/Images/Chapter/1'),
    link.click().then(() => selected.scrollIntoViewIfNeeded()),
  ]);
  assert.equal(image.status(), 200);
  assert.match(image.headers()['content-type'], /^image\//u);
  assert.equal(new URL(image.url()).searchParams.get('tag'), tags[1]);
  assert.ok((await image.body()).length > 0);
  assert.deepEqual(await scenes.evaluateAll(cards => cards.map(card => [
    card.querySelector('.cardText')?.textContent, Number(card.getAttribute('data-positionticks')),
  ])), chapters.map(row => [row.Name, row.StartPositionTicks]));
  await selected.locator('.chapterCardImageContainer').waitFor();

  step = 'select the second scene and decode video from its requested position';
  const [playback, started] = await Promise.all([
    response('POST', '/Items/' + film.Id + '/PlaybackInfo'),
    response('POST', '/Sessions/Playing'), selected.click(),
  ]);
  assert.equal(playback.status(), 200);
  assert.equal(playback.request().postDataJSON().StartTimeTicks, 300000000);
  assert.equal(started.status(), 204);
  const report = started.request().postDataJSON();
  assert.equal(report.ItemId, film.Id);
  assert.equal(report.PlayMethod, 'DirectPlay');
  await page.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
    return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= 31 && video.currentTime < 60;
  }, undefined, { timeout: 25000 });
  step = 'stop playback and verify the session position';
  const [stopped] = await Promise.all([response('POST', '/Sessions/Playing/Stopped'), page.goBack()]);
  assert.equal(stopped.status(), 204);
  const stop = stopped.request().postDataJSON();
  assert.equal(stop.PlaySessionId, report.PlaySessionId);
  assert.equal(stop.ItemId, film.Id);
  assert.ok(stop.PositionTicks >= 300000000 && stop.PositionTicks < 600000000);
  step = 'verified';
  check({ movie: film.Id, scenes: chapters.length, positionTicks: stop.PositionTicks });
});
