import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

interface Episode {
  Id: string; Name: string; IndexNumber: number; ParentIndexNumber: number;
  SeriesId: string; SeasonId: string; UserData: { Played: boolean };
  MediaSources?: Array<{ Id: string }>;
}

function parameter(url: URL, name: string) {
  return [...url.searchParams].find(([key]) => key.toLowerCase() === name)?.[1];
}

test('Jellyfin Web marks an episode watched and starts the series queue at the new Next Up item', {
  timeout: 240000,
}, async t => {
  let step = 'scan and sign in';
  const calls: Array<{ path: string; status: number; first?: string }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, calls })));
  const { fixture, page, check } = await administrator(t, undefined, 'series', tab => {
    tab.on('response', response => {
      const url = new URL(response.url());
      if (response.request().method() !== 'OPTIONS' && /^\/(?:Shows|PlayedItems|Sessions\/Playing|Videos)\//iu.test(url.pathname))
        calls.push({ path: url.pathname, status: response.status(), first: parameter(url, 'startitemid') });
    });
  });
  const series = fixture.media?.item;
  assert.ok(series);
  const title = page.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: series.Name });
  const details = page.locator('#itemDetailPage:visible');
  const paint = () => page.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const result = (path: string, method = 'GET', match = (_url: URL) => true) =>
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === path.toLowerCase()
        && response.request().method() === method && match(url);
    });
  const next = () => result('/Shows/NextUp', 'GET', url => parameter(url, 'seriesid') === series.Id);
  const prefix = '/Shows/' + series.Id;
  const nextCard = (id: string) => details.locator('.nextUpItems .card[data-id="' + id + '"]');

  step = 'search for scanned series';
  await page.locator('#indexPage a[aria-label="Web Shows"]').waitFor();
  await paint();
  await page.getByRole('link', { name: 'Search', exact: true }).click();
  await page.locator('#searchPage .searchfields-txtSearch').fill('crossings');
  const hit = page.locator('#searchPage .card[data-id="' + series.Id + '"] .cardText a').first();
  await hit.waitFor();
  await paint();
  step = 'initial next episode and season';
  const [unplayed, seasons] = await Promise.all([next(), result(prefix + '/Seasons'), hit.click()]);
  await title.waitFor();
  assert.equal(unplayed.status(), 200);
  assert.equal(seasons.status(), 200);
  const first: Episode[] = (await unplayed.json()).Items;
  const seasonItems: Array<{ Id: string; IndexNumber: number }> = (await seasons.json()).Items;
  assert.deepEqual(seasonItems.map(item => item.IndexNumber), [1]);
  const season = seasonItems[0]!.Id;
  assert.deepEqual(first.map(item => [item.SeriesId, item.SeasonId, item.IndexNumber]), [[series.Id, season, 1]]);
  await nextCard(first[0]!.Id).waitFor();
  const seasonLink = details.locator('.card[data-id="' + season + '"] .cardText a').first();
  await seasonLink.waitFor();
  await paint();
  step = 'season list';
  const [episodes] = await Promise.all([
    result(prefix + '/Episodes', 'GET', url => parameter(url, 'seasonid') === season), seasonLink.click(),
  ]);
  assert.equal(episodes.status(), 200);
  const rows: Episode[] = (await episodes.json()).Items;
  assert.deepEqual(rows.map(row => [row.ParentIndexNumber, row.IndexNumber, row.Name, row.UserData.Played]),
    [[1, 1, 'Harbour', false], [1, 2, 'Open water', false], [1, 3, 'Landfall', false]]);
  const [one, two, three] = rows;
  assert.ok(one && two && three);
  assert.equal(one.Id, first[0]!.Id);
  const mark = details.locator('button[is="emby-playstatebutton"][data-id="' + one.Id + '"]');
  await mark.waitFor();
  await paint();
  step = 'mark the premiere watched';
  assert.equal(await mark.getAttribute('data-played'), 'false');
  const [played] = await Promise.all([page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/PlayedItems/' + one.Id)), mark.click()]);
  assert.equal(played.status(), 200);
  assert.equal((await played.json()).Played, true);
  await details.locator('button[data-id="' + one.Id + '"][data-played="true"]').waitFor();

  step = 'discover a series beside the registered playlist folder';
  const roots = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items?EnableImages=false');
  assert.equal(roots.status, 200);
  const folders: Array<{ Id: string; Type: string }> = (await roots.json()).Items;
  const playlists = folders.find(item => item.Type === 'ManualPlaylistsFolder');
  assert.ok(playlists);
  assert.ok(folders.some(item => item.Type === 'CollectionFolder'));
  const discovery = async (parent = '') => {
    const response = await fixture.administratorRequest('/Shows/NextUp?UserId=' + fixture.userId +
      '&EnableTotalRecordCount=true' + (parent ? '&ParentId=' + parent : ''));
    assert.equal(response.status, 200);
    const queue = await response.json();
    assert.equal(queue.TotalRecordCount, queue.Items.length);
    return queue.Items.map((item: Episode) => item.Id);
  };
  assert.deepEqual(await discovery(), [two.Id]);
  assert.deepEqual(await discovery(playlists.Id), []);

  // Restoring a page from the navigation stack can reuse its old cards. A
  // reload asks the server for the new list with the same signed-in profile.
  step = 'refresh series';
  await page.goBack();
  await title.waitFor();
  await paint();
  const [updated] = await Promise.all([next(), page.reload()]);
  assert.equal(updated.status(), 200);
  assert.deepEqual(((await updated.json()).Items as Episode[]).map(row => row.Id), [two.Id]);
  await nextCard(two.Id).waitFor();
  assert.equal(await nextCard(one.Id).count(), 0);

  step = 'play the series';
  await paint();
  const [queue, start, stream] = await Promise.all([
    result(prefix + '/Episodes', 'GET', url => parameter(url, 'startitemid') === two.Id),
    result('/Sessions/Playing', 'POST'),
    result('/Videos/' + two.Id + '/stream.mp4'),
    page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= 2;
    }),
    details.locator('.btnPlay:visible').first().click(),
  ]);
  assert.equal(queue.status(), 200);
  const selected: Episode[] = (await queue.json()).Items;
  assert.deepEqual(selected.map(row => row.Id), [two.Id, three.Id]);
  assert.ok(selected.every(row => row.MediaSources?.some(source => source.Id === row.Id)));
  assert.equal(start.status(), 204);
  const playing = start.request().postDataJSON();
  assert.equal(playing.ItemId, two.Id);
  assert.equal(playing.PlayMethod, 'DirectPlay');
  assert.ok([200, 206].includes(stream.status()));
  const delivery = new URL(stream.url());
  assert.equal(parameter(delivery, 'static')?.toLowerCase(), 'true');
  assert.equal(parameter(delivery, 'mediasourceid'), two.Id);
  assert.equal(playing.MediaSourceId, two.Id);
  // Jellyfin Web derives PlaySessionId from the delivery URL. Static
  // direct streams can omit it, even when PlaybackInfo issued an id.
  assert.equal(playing.PlaySessionId, parameter(delivery, 'playsessionid') ?? '');
  step = 'stop playback';
  const [stop] = await Promise.all([result('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(stop.status(), 204);
  const stopped = stop.request().postDataJSON();
  assert.equal(stopped.ItemId, two.Id);
  assert.equal(stopped.MediaSourceId, playing.MediaSourceId);
  assert.equal(stopped.PlaySessionId, playing.PlaySessionId);
  assert.ok(stopped.PositionTicks > 0);
  assert.deepEqual(await discovery(), [two.Id]);
  const watched = await fixture.savedUserData(one.Id) as Array<{ Played: boolean }>;
  assert.ok(watched.length && watched.every(row => row.Played));
  step = 'verified';
  check({ series: series.Id, first: one.Id, playing: playing.ItemId, queue: selected.map(item => item.Id) });
});
