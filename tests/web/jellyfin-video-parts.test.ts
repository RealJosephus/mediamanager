import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

for (const mode of ['stack', 'stack-editions'] as const) test(mode === 'stack'
  ? 'Jellyfin Web expands a scanned stack, decodes both files and saves each position separately'
  : 'Jellyfin Web plays only the selected alternate stack and resumes its own continuation', {
  timeout: 240000,
}, async t => {
  let step = 'scan the stack';
  const starts: string[] = [], stops: string[] = [];
  const stopRequests: Request[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, starts, stops })));
  const { fixture, page, check } = await administrator(t, undefined, mode, tab => tab.on('request', request => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === '/Sessions/Playing') starts.push(request.postDataJSON().ItemId);
    if (path === '/Sessions/Playing/Stopped') {
      stops.push(request.postDataJSON().ItemId);
      stopRequests.push(request);
    }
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
  const decoded = (id: string, seconds: number, duration: number) => page.waitForFunction(({ id, seconds, duration }) => {
    const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
    return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= seconds &&
      Math.abs(video.duration - duration) < 1 &&
      new URL(video.currentSrc).pathname.toLowerCase().endsWith('/videos/' + id.toLowerCase() + '/stream.mp4');
  }, { id, seconds, duration });
  step = 'read the continuation from movie details';
  await page.locator('#indexPage a[aria-label="Web Movies"]').click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a').first();
  const [response] = await Promise.all([request('GET', '/Videos/' + film.Id + '/AdditionalParts'), link.click()]);
  assert.equal(response.status(), 200);
  const parts = await response.json();
  assert.equal(parts.TotalRecordCount, 1);
  assert.equal(parts.StartIndex, 0);
  assert.equal(parts.Items.length, 1);
  const [primaryPart] = parts.Items;
  assert.equal(primaryPart.Type, 'Video');
  assert.notEqual(primaryPart.Id, film.Id);
  const detail = page.locator('#itemDetailPage:visible');
  await detail.locator('#additionalPartsContent .card[data-id="' + primaryPart.Id + '"]').waitFor();
  let selected = film.Id;
  if (mode === 'stack-editions') {
    step = 'choose the non-primary cut in the Web version selector';
    const selector = detail.locator('select.selectSource:visible');
    await selector.waitFor();
    const ids = await selector.locator('option').evaluateAll(options => options.map(node => node.getAttribute('value')));
    assert.equal(ids.length, 2);
    assert.ok(ids.includes(film.Id));
    const alternate = ids.find(id => id !== film.Id);
    assert.ok(alternate);
    selected = alternate;
    const [details] = await Promise.all([request('GET', '/Items/' + selected), selector.selectOption(selected)]);
    assert.equal(details.status(), 200);
    assert.equal((await details.json()).Id, selected);
    assert.equal(await selector.inputValue(), selected);
  }
  const owner = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + selected);
  assert.equal(owner.status, 200);
  const version = await owner.json();
  assert.equal(version.Id, selected);
  assert.equal(version.PartCount, 2);
  assert.match(version.Path, / cd1\.mp4$/u);
  const playing = async (id: string, seconds: number, ticks: number) => {
    const [info, started, stream] = await Promise.all([request('POST', '/Items/' + id + '/PlaybackInfo'),
      request('POST', '/Sessions/Playing', id),
      request('GET', '/Videos/' + id + '/stream.mp4'), decoded(id, seconds, ticks / 10000000)]);
    assert.equal(info.status(), 200);
    const negotiation = await info.json();
    assert.ok(negotiation.PlaySessionId);
    assert.ok(negotiation.MediaSources.some((source: { Id: string }) => source.Id === id));
    assert.ok([200, 206].includes(stream.status()));
    const query = new URL(stream.url()).searchParams;
    assert.equal(query.get('mediaSourceId'), id);
    assert.equal(started.status(), 204);
    const report = started.request().postDataJSON();
    assert.equal(report.PlayMethod, 'DirectPlay');
    assert.equal(report.MediaSourceId, id);
    // Jellyfin Web takes the report ID from the stream URL. DirectPlay
    // omits it even though PlaybackInfo issued a unique negotiation ID.
    assert.equal(query.has('playSessionId'), false);
    assert.equal(report.PlaySessionId, '');
    return { negotiation: negotiation.PlaySessionId, reported: report.PlaySessionId };
  };
  step = 'play the selected file and read its own queue expansion';
  const [firstSession, expansion] = await Promise.all([
    playing(selected, 1, version.RunTimeTicks),
    request('GET', '/Videos/' + selected + '/AdditionalParts'),
    detail.locator('.btnPlay:visible').first().click(),
  ]);
  assert.equal(expansion.status(), 200);
  const queue = await expansion.json();
  assert.equal(queue.TotalRecordCount, 1);
  assert.equal(queue.Items.length, 1);
  const [second] = queue.Items;
  assert.equal(second.Type, 'Video');
  assert.equal(second.Path, version.Path.replace(/ cd1\.mp4$/u, ' cd2.mp4'));
  assert.ok(second.RunTimeTicks >= (mode === 'stack' ? 900000000 : 590000000));
  if (mode === 'stack-editions') assert.notEqual(second.Id, primaryPart.Id);
  else assert.equal(second.Id, primaryPart.Id);
  step = 'advance automatically to the second file';
  const [ended, secondSession] = await Promise.all([
    request('POST', '/Sessions/Playing/Stopped', selected), playing(second.Id, 5, second.RunTimeTicks),
  ]);
  assert.equal(ended.status(), 204);
  assert.equal(ended.request().postDataJSON().MediaSourceId, selected);
  assert.equal(ended.request().postDataJSON().PlaySessionId, firstSession.reported);
  assert.notEqual(firstSession.negotiation, secondSession.negotiation);
  step = 'stop the second file and check both PostgreSQL records';
  const [stop] = await Promise.all([request('POST', '/Sessions/Playing/Stopped', second.Id), page.goBack()]);
  assert.equal(stop.status(), 204);
  const report = stop.request().postDataJSON();
  assert.equal(report.PlaySessionId, secondSession.reported);
  assert.equal(report.MediaSourceId, second.Id);
  assert.ok(report.PositionTicks > 0 && report.PositionTicks < second.RunTimeTicks);
  await detail.locator('.nameContainer').filter({ hasText: film.Name }).waitFor();
  assert.deepEqual(starts, [selected, second.Id]);
  // The web player reports the first file at natural EOF and again when
  // replacing the active player. Both requests must be accepted without
  // double-counting the first part or touching another version.
  assert.deepEqual(stops, [selected, selected, second.Id]);
  for (const [index, request] of stopRequests.entries()) {
    const body = request.postDataJSON();
    assert.equal(body.MediaSourceId, stops[index]);
    assert.equal(body.PlaySessionId, index === 2 ? secondSession.reported : firstSession.reported);
    assert.equal((await request.response())?.status(), 204);
  }
  type State = { PlayCount: number; Played: boolean; PlaybackPositionTicks: bigint };
  if (mode === 'stack-editions') {
    const untouched = await fixture.savedUserData(primaryPart.Id) as State[];
    assert.ok(untouched.every(row => row.PlayCount === 0 && !row.Played && row.PlaybackPositionTicks === 0n));
    // Watched status propagates between editions but their play counts stay independent.
    const primaryRows = await fixture.savedUserData(film.Id) as State[];
    assert.ok(primaryRows.every(row => row.PlayCount === 0 && row.PlaybackPositionTicks === 0n));
  }
  const firstRows = await fixture.savedUserData(selected) as State[];
  const nextRows = await fixture.savedUserData(second.Id) as State[];
  assert.ok(firstRows.length && firstRows.every(row => row.PlayCount === 1 && row.Played && row.PlaybackPositionTicks === 0n));
  assert.ok(nextRows.length && nextRows.every(row => row.PlayCount === 1 && !row.Played && row.PlaybackPositionTicks === BigInt(report.PositionTicks)));
  step = 'verified';
  check({ starts, stops, selected, resumedTicks: report.PositionTicks });
});
