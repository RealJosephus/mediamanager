import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web plays a local trailer and a special feature without starting the main movie', {
  timeout: 240000,
}, async t => {
  let step = 'scan the movie and its extras';
  const requests: Array<{ path: string; status: number }> = [];
  const started: string[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, requests, started })));
  const { fixture, page, check } = await administrator(t, undefined, 'extras', tab => tab.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (response.request().method() === 'OPTIONS') return;
    if (/\/(?:LocalTrailers|SpecialFeatures|PlaybackInfo|Sessions\/Playing|Videos\/)/iu.test(path))
      requests.push({ path, status: response.status() });
    if (path === '/Sessions/Playing' && response.request().method() === 'POST')
      started.push(response.request().postDataJSON().ItemId);
  }));
  const film = fixture.media?.item;
  assert.ok(film?.Id);
  const before = await fixture.savedUserData(film.Id);
  const response = (method: string, suffix: string) => page.waitForResponse(row => {
    const url = new URL(row.url());
    return url.origin === fixture.origin && row.request().method() === method
      && url.pathname.toLowerCase().endsWith(suffix.toLowerCase());
  });
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const detail = page.locator('#itemDetailPage:visible');
  const title = detail.locator('.nameContainer').filter({ hasText: film.Name });
  const trailerButton = detail.locator('.btnPlayTrailer:visible').first();
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  await paint();
  await shelf.click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a').first();
  await link.waitFor();
  await paint();
  step = 'read the special features on the movie detail page';
  const [extras] = await Promise.all([response('GET', '/Items/' + film.Id + '/SpecialFeatures'), link.click()]);
  assert.equal(extras.status(), 200);
  const features = await extras.json();
  assert.equal(features.length, 1);
  const feature = features[0];
  assert.equal(feature.ExtraType, 'BehindTheScenes');
  assert.notEqual(feature.Id, film.Id);
  const card = detail.locator('#specialsContent .card[data-id="' + feature.Id + '"]');
  await card.waitFor();
  assert.ok((await card.innerText()).includes(feature.Name));
  await trailerButton.waitFor();
  await paint();

  const play = async (click: () => Promise<unknown>) => {
    const [start, delivery] = await Promise.all([
      response('POST', '/Sessions/Playing'),
      response('GET', '/stream.mp4'),
      page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
        return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= 2;
      }),
      click(),
    ]);
    assert.equal(start.status(), 204);
    const playing = start.request().postDataJSON();
    assert.notEqual(playing.ItemId, film.Id);
    assert.equal(playing.PlayMethod, 'DirectPlay');
    assert.equal(playing.MediaSourceId, playing.ItemId);
    assert.ok([200, 206].includes(delivery.status()));
    assert.equal(new URL(delivery.url()).pathname.toLowerCase(), '/videos/' + playing.ItemId.toLowerCase() + '/stream.mp4');
    const [stop] = await Promise.all([response('POST', '/Sessions/Playing/Stopped'), page.goBack()]);
    assert.equal(stop.status(), 204);
    const stopped = stop.request().postDataJSON();
    assert.equal(stopped.ItemId, playing.ItemId);
    assert.equal(stopped.MediaSourceId, playing.MediaSourceId);
    assert.equal(stopped.PlaySessionId, playing.PlaySessionId);
    assert.ok(stopped.PositionTicks > 0);
    await title.waitFor();
    await paint();
    assert.deepEqual(await fixture.savedUserData(film.Id), before);
    return playing.ItemId;
  };
  step = 'play the local trailer and return to the movie';
  const [trailers, trailer] = await Promise.all([
    response('GET', '/Items/' + film.Id + '/LocalTrailers'),
    play(() => trailerButton.click()),
  ]);
  assert.equal(trailers.status(), 200);
  const local = await trailers.json();
  assert.deepEqual(local.map((item: { Id: string }) => item.Id), [trailer]);
  assert.equal(local[0].Type, 'Trailer');
  assert.notEqual(trailer, feature.Id);
  step = 'play the special feature from its card and return to the movie';
  await card.scrollIntoViewIfNeeded();
  await paint();
  assert.equal(await play(() => card.locator('a.cardImageContainer[data-action="play"]').press('Enter')), feature.Id);
  assert.deepEqual(started, [trailer, feature.Id]);
  step = 'verified';
  check({ owner: film.Id, trailer, feature: feature.Id });
});
