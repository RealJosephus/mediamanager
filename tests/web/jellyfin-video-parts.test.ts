import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web expands a scanned stack, decodes both files and saves each position separately', {
  timeout: 240000,
}, async t => {
  let step = 'scan the stack';
  const starts: string[] = [], stops: string[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, starts, stops })));
  const { fixture, page, check } = await administrator(t, undefined, 'stack', tab => tab.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === '/Sessions/Playing') starts.push(request.postDataJSON().ItemId);
    if (path === '/Sessions/Playing/Stopped') stops.push(request.postDataJSON().ItemId);
  }));
  const film = fixture.media?.item;
  assert.ok(film?.Id);
  assert.match(film.Path, / cd1\.mp4$/u);
  assert.equal(film.PartCount, 2);
  const request = (method: string, suffix: string, id?: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === method &&
      url.pathname.toLowerCase().endsWith(suffix.toLowerCase()) && (!id || response.request().postDataJSON().ItemId === id);
  });
  const decoded = (id: string, seconds: number) => page.waitForFunction(({ id, seconds }) => {
    const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
    return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= seconds &&
      new URL(video.currentSrc).pathname.toLowerCase().endsWith('/videos/' + id.toLowerCase() + '/stream.mp4');
  }, { id, seconds });
  step = 'read the continuation from movie details';
  await page.locator('#indexPage a[aria-label="Web Movies"]').click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a').first();
  const [response] = await Promise.all([request('GET', '/Videos/' + film.Id + '/AdditionalParts'), link.click()]);
  assert.equal(response.status(), 200);
  const parts = await response.json();
  assert.equal(parts.TotalRecordCount, 1);
  assert.equal(parts.StartIndex, 0);
  assert.equal(parts.Items.length, 1);
  const [second] = parts.Items;
  assert.equal(second.Type, 'Video');
  assert.notEqual(second.Id, film.Id);
  assert.ok(second.RunTimeTicks >= 900000000);
  const detail = page.locator('#itemDetailPage:visible');
  await detail.locator('#additionalPartsContent .card[data-id="' + second.Id + '"]').waitFor();
  const playing = async (id: string, seconds: number) => {
    const [started, stream] = await Promise.all([request('POST', '/Sessions/Playing', id),
      request('GET', '/Videos/' + id + '/stream.mp4'), decoded(id, seconds)]);
    assert.ok([200, 206].includes(stream.status()));
    assert.equal(started.status(), 204);
    const report = started.request().postDataJSON();
    assert.equal(report.PlayMethod, 'DirectPlay');
    assert.equal(report.MediaSourceId, id);
    assert.ok(report.PlaySessionId);
    return report.PlaySessionId;
  };
  step = 'start the primary and let it reach the end';
  const [firstSession] = await Promise.all([playing(film.Id, 1), detail.locator('.btnPlay:visible').first().click()]);
  step = 'advance automatically to the second file';
  const [ended, secondSession] = await Promise.all([
    request('POST', '/Sessions/Playing/Stopped', film.Id), playing(second.Id, 5),
  ]);
  assert.equal(ended.status(), 204);
  assert.equal(ended.request().postDataJSON().PlaySessionId, firstSession);
  assert.notEqual(firstSession, secondSession);
  step = 'stop the second file and check both PostgreSQL records';
  const [stop] = await Promise.all([request('POST', '/Sessions/Playing/Stopped', second.Id), page.goBack()]);
  assert.equal(stop.status(), 204);
  const report = stop.request().postDataJSON();
  assert.equal(report.PlaySessionId, secondSession);
  assert.equal(report.MediaSourceId, second.Id);
  assert.ok(report.PositionTicks > 0 && report.PositionTicks < second.RunTimeTicks);
  await detail.locator('.nameContainer').filter({ hasText: film.Name }).waitFor();
  assert.deepEqual(starts, [film.Id, second.Id]);
  assert.deepEqual(stops, starts);
  type State = { PlayCount: number; Played: boolean; PlaybackPositionTicks: bigint };
  const firstRows = await fixture.savedUserData(film.Id) as State[];
  const nextRows = await fixture.savedUserData(second.Id) as State[];
  assert.ok(firstRows.length && firstRows.every(row => row.PlayCount === 1 && row.Played && row.PlaybackPositionTicks === 0n));
  assert.ok(nextRows.length && nextRows.every(row => row.PlayCount === 1 && !row.Played && row.PlaybackPositionTicks === BigInt(report.PositionTicks)));
  step = 'verified';
  check({ starts, stops, resumedTicks: report.PositionTicks });
});
