import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureRows, fixtureString } from '../helpers/required-fixture.ts';
import { embyDashboard } from './fixtures/dashboard/emby.mts';
import { publishSegments } from './fixtures/segments.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web keeps the correct chapter images and seek positions across plugin intro markers', {
  timeout: 240000,
}, async t => {
  const { page, fixture, origin, reply, settled, progress, inspectOnFailure, check, receiverHeaders } =
    await embyDashboard(t, { populated: 'chapters', administrator: false }, async server => {
      await publishSegments(server, 'Movie');
    });
  const movie = fixture.media?.item;
  assert.ok(movie?.Id);
  progress.phase = 'inspect the same movie with both intro markers and chapter images';
  const item = await fetch(origin + '/emby/Users/' + fixture.userId + '/Items/' + movie.Id,
    { headers: receiverHeaders, signal: t.signal });
  assert.equal(item.status, 200);
  const chapters = fixtureRows(await item.json(), 'Chapters');
  assert.deepEqual(chapters.map(row => [row.MarkerType ?? row.Name, row.StartPositionTicks, row.ChapterIndex]), [
    ['Harbour lights', 0, 0], ['IntroStart', 50000000, undefined], ['Open water', 300000000, 1],
    ['IntroEnd', 300000000, undefined], ['Landfall', 600000000, 2],
  ]);
  const tag = fixtureString(chapters[4], 'ImageTag');
  const activity: string[] = [];
  page.on('response', result => {
    const url = new URL(result.url());
    if (url.origin === origin && /\/Images\/Chapter|PlaybackInfo|Sessions\/Playing/iu.test(url.pathname)) {
      activity.push(result.status() + ' ' + url.pathname);
    }
  });
  const cards = page.locator('.chaptersItemsContainer .card:visible');
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({ activity, cards: await cards.count() })));
  progress.phase = 'open the movie and load its last scene image at index two';
  const title = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await title.waitFor();
  await settled();
  const last = cards.filter({ hasText: 'Landfall' });
  const [image] = await Promise.all([
    reply('/Items/' + movie.Id + '/Images/Chapter/2'),
    title.click().then(() => last.scrollIntoViewIfNeeded()),
  ]);
  assert.equal(image.status(), 200);
  assert.match(image.headers()['content-type'], /^image\//u);
  assert.equal(new URL(image.url()).searchParams.get('tag'), tag);
  assert.ok((await image.body()).length > 0);
  await settled();
  assert.equal(await cards.count(), 3);

  progress.phase = 'play the selected scene through the hosted player';
  const route = '/Videos/' + movie.Id + '/stream.mp4';
  const [started, stream] = await Promise.all([
    reply('/Sessions/Playing', 'POST'), reply(route),
    page.waitForFunction(path => Array.from(document.querySelectorAll('video')).some(video =>
      !video.paused && !video.error && video.videoWidth > 0 && video.readyState >= 2 &&
      video.currentTime >= 61 && new URL(video.currentSrc).pathname.toLowerCase() === path),
    '/emby' + route.toLowerCase(), { timeout: 30000 }),
    last.click(),
  ]);
  assert.equal(started.status(), 204);
  assert.equal(started.request().postDataJSON().ItemId, movie.Id);
  assert.ok([200, 206].includes(stream.status()));
  progress.phase = 'verify the selected scene in the final playback report';
  const [stop] = await Promise.all([reply('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(stop.status(), 204);
  const report = stop.request().postDataJSON();
  assert.equal(report.ItemId, movie.Id);
  assert.ok(report.PositionTicks >= 600000000 && report.PositionTicks < Number(movie.RunTimeTicks));
  await settled();
  await check();
});
