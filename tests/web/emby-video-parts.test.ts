import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web plays a continuation from the movie page without advancing the first file', {
  timeout: 240000,
}, async t => {
  const { page, fixture, origin, reply, settled, progress, inspectOnFailure, check } = await embyDashboard(t,
    { populated: 'stack', administrator: false });
  const first = fixture.media?.item;
  assert.ok(first?.Id);
  assert.equal(first.PartCount, 2);
  const activity: string[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin && /\/Videos\/|PlaybackInfo|Sessions\/Playing/iu.test(url.pathname)) {
      activity.push(response.status() + ' ' + url.pathname);
    }
  });
  const cards = page.locator('.additionalPartsItemsContainer .card:visible');
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({ activity, cards: await cards.count() })));
  progress.phase = 'load the additional part on the movie page';
  const movie = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await movie.waitFor();
  await settled();
  const [detail, parts] = await Promise.all([reply('/Items/' + first.Id + '/PlaybackInfo', 'POST'),
    reply('/Videos/' + first.Id + '/AdditionalParts'), movie.click()]);
  assert.equal(detail.status(), 200);
  assert.equal(parts.status(), 200);
  assert.equal(new URL(parts.url()).searchParams.get('userId'), fixture.userId);
  const pageData = await parts.json();
  assert.equal(pageData.TotalRecordCount, 1);
  assert.equal(pageData.Items.length, 1);
  const [second] = pageData.Items;
  assert.equal(second.Type, 'Video');
  assert.notEqual(second.Id, first.Id);
  assert.ok(second.RunTimeTicks >= 900000000);
  await cards.first().waitFor();
  assert.equal(await cards.count(), 1);
  await settled();
  const primary = () => fixture.savedUserData(first.Id);
  const before = await primary();
  progress.phase = 'decode the selected continuation';
  const route = '/Videos/' + second.Id + '/stream.mp4';
  const [start, delivery] = await Promise.all([reply('/Sessions/Playing', 'POST'), reply(route),
    page.waitForFunction(path => Array.from(document.querySelectorAll('video')).some(video =>
      !video.paused && !video.error && video.videoWidth > 0 && video.readyState >= 2 && video.currentTime >= 5
      && new URL(video.currentSrc).pathname.toLowerCase() === path), '/emby' + route.toLowerCase()),
    cards.first().click()]);
  assert.ok([200, 206].includes(delivery.status()));
  assert.equal(start.status(), 204);
  const report = start.request().postDataJSON();
  assert.equal(report.ItemId, second.Id);
  assert.equal(report.MediaSourceId, second.Id);
  // The hosted player labels an original file delivered over HTTP as DirectStream.
  assert.equal(report.PlayMethod, 'DirectStream');
  const query = new URL(delivery.url()).searchParams;
  assert.equal(query.get('mediaSourceId'), second.Id);
  assert.equal(query.get('Static'), 'true');
  progress.phase = 'read the continuation resume point from PostgreSQL';
  const [stop] = await Promise.all([reply('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(stop.status(), 204);
  const stopped = stop.request().postDataJSON();
  assert.equal(stopped.ItemId, second.Id);
  assert.ok(stopped.PositionTicks > 0 && stopped.PositionTicks < second.RunTimeTicks);
  await cards.first().waitFor();
  await settled();
  const saved = await fixture.savedUserData(second.Id);
  assert.ok(saved.length && saved.every(row => row.PlayCount === 1 && row.Played === false
    && row.PlaybackPositionTicks === BigInt(stopped.PositionTicks)));
  assert.deepEqual(await primary(), before);
  await check();
});
