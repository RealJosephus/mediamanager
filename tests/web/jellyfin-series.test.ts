import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

test('Jellyfin Web saves episode visibility and reopens a watched successor on Home and the complete Next Up list', {
  timeout: 240000,
}, async t => {
  let step = 'create a completed series with a recent replay';
  const seen: Array<{ status: number; rewatch?: string; cutoff?: string; resumable?: string }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, seen })));
  const episodes: Episode[] = [];
  const { fixture, page, client, check } = await administrator(t, async server => {
    const show = server.media?.item;
    assert.ok(show);
    const response = await server.administratorRequest('/Shows/' + show.Id + '/Episodes?UserId=' + server.userId);
    assert.equal(response.status, 200);
    episodes.push(...(await response.json()).Items);
    assert.deepEqual(episodes.map(row => row.IndexNumber), [1, 2, 3]);
    const day = 86400000;
    for (const [index, ago] of [[0, 30], [1, 29], [2, 28], [0, 3]] as const) {
      const date = new Date(Date.now() - ago * day).toISOString().replace(/\D/gu, '').slice(0, 14);
      const mark = await server.administratorRequest('/Users/' + server.userId + '/PlayedItems/' + episodes[index]!.Id +
        '?datePlayed=' + date, { method: 'POST' });
      assert.equal(mark.status, 200);
      assert.equal((await mark.json()).Played, true);
    }
    const results = async (options: string) => {
      const read = await server.administratorRequest('/Shows/NextUp?UserId=' + server.userId + options);
      assert.equal(read.status, 200);
      return ((await read.json()).Items as Episode[]).map(row => row.Id);
    };
    assert.deepEqual(await results('&EnableRewatching=false'), []);
    assert.deepEqual(await results('&EnableRewatching=true'), [episodes[1]!.Id]);
    assert.deepEqual(await results('&EnableRewatching=true&NextUpDateCutoff=' + new Date().toISOString().slice(0, 10)), []);
  }, 'series', tab => tab.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.toLowerCase() === '/shows/nextup' && response.request().method() === 'GET') {
      seen.push({ status: response.status(), rewatch: parameter(url, 'enablerewatching'),
        cutoff: parameter(url, 'nextupdatecutoff'), resumable: parameter(url, 'enableresumable') });
    }
  }));
  step = 'save display preferences in the original client';
  await page.locator('#indexPage a[aria-label="Web Shows"]').waitFor();
  await page.locator('button[aria-controls="app-user-menu"]').click();
  await page.locator('#app-user-menu a[href="#/mypreferencesmenu"]').click();
  await page.locator('a.lnkDisplayPreferences:visible').click();
  const form = page.locator('#displayPreferencesPage');
  const missing = form.locator('input[name="displayMissingEpisodes"]');
  const rewatch = form.locator('input[name="enableRewatchingInNextUp"]');
  const days = form.locator('input[name="maxDaysForNextUp"]');
  assert.equal(await missing.isChecked(), false);
  assert.equal(await rewatch.isChecked(), false);
  assert.equal(await days.inputValue(), '365');
  await missing.check();
  await rewatch.check();
  await days.fill('7');
  const posted = (path: RegExp) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && path.test(url.pathname) && response.request().method() === 'POST';
  });
  const [account, display] = await Promise.all([
    posted(/^\/Users(?:\/[^/]+)?\/Configuration$/iu), posted(/^\/DisplayPreferences\/usersettings$/iu),
    form.locator('button[type="submit"]').click(),
  ]);
  assert.equal(account.status(), 204);
  assert.equal(display.status(), 204);
  assert.equal(account.request().postDataJSON().DisplayMissingEpisodes, true);
  const accountRead = await fixture.administratorRequest('/Users/' + fixture.userId);
  assert.equal((await accountRead.json()).Configuration.DisplayMissingEpisodes, true);
  for (const key of ['maxDaysForNextUp', 'enableRewatchingInNextUp']) {
    assert.equal(Object.hasOwn(display.request().postDataJSON().CustomPrefs, key), false);
    assert.deepEqual(await fixture.savedPreference(key), []);
  }

  step = 'read the watched successor on the dated home shelf';
  const next = (home: boolean) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === '/shows/nextup' && response.request().method() === 'GET'
      && parameter(url, 'enablerewatching') === 'true' && Boolean(parameter(url, 'nextupdatecutoff')) === home;
  });
  const expectedDate = () => page.evaluate(() => {
    const date = new Date();
    date.setDate(date.getDate() - 7);
    return date.toISOString().slice(0, 10);
  });
  const before = await expectedDate();
  const [shelf] = await Promise.all([next(true), page.goto(client.origin + '/index.html#/home')]);
  assert.equal(shelf.status(), 200);
  const homeUrl = new URL(shelf.url());
  const cutoff = parameter(homeUrl, 'nextupdatecutoff');
  assert.ok(cutoff === before || cutoff === await expectedDate());
  assert.equal(parameter(homeUrl, 'enableresumable'), 'false');
  const successor = episodes[1]!;
  assert.deepEqual(((await shelf.json()).Items as Episode[]).map(item => [item.Id, item.UserData.Played]), [[successor.Id, true]]);
  const card = '.card[data-id="' + successor.Id + '"]';
  await page.locator('#indexPage ' + card).first().waitFor();
  step = 'open the full list without the home cutoff';
  const [full] = await Promise.all([next(false), page.locator('#indexPage a[href*="type=nextup"]').click()]);
  assert.equal(full.status(), 200);
  assert.deepEqual(((await full.json()).Items as Episode[]).map(item => item.Id), [successor.Id]);
  await page.locator('.page:visible:has(.itemsViewSettingsContainer) ' + card).first().waitFor();
  check({ step, successor: successor.Id, cutoff });
});

test('Jellyfin Web marks an episode watched and starts the series queue at the new Next Up item', {
  timeout: 240000,
}, async t => {
  let step = 'scan and sign in';
  const calls: Array<{ path: string; status: number; first?: string }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, calls })));
  const { fixture, page, check, sessionId, userRequest, signIn } = await administrator(t, undefined, 'series', tab => {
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
  step = 'share the signed-in Web session with a second viewer';
  const Password = randomUUID();
  fixture.secrets.add(Password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Series guest', Password } });
  assert.equal(created.status, 200);
  const guest = await created.json();
  assert.equal(guest.Policy.IsAdministrator, false);
  const control = await fixture.administratorRequest('/Users/' + guest.Id + '/Policy', {
    method: 'POST', body: { ...guest.Policy, EnableRemoteControlOfOtherUsers: true, EnableAllDevices: true },
  });
  assert.equal(control.status, 204);
  const handset = await signIn(guest.Name, Password, guest.Id);
  assert.notEqual(handset.sessionId, sessionId);
  const screens = await handset.userRequest('/Sessions?controllableByUserId=' + guest.Id);
  assert.equal(screens.status, 200);
  const available = await screens.json() as { Id: string; UserId: string; SupportsRemoteControl: boolean }[];
  assert.ok(available.some(screen => screen.Id === sessionId && screen.UserId === fixture.userId && screen.SupportsRemoteControl));
  const membership = '/Sessions/' + sessionId + '/User/' + guest.Id;
  const inspect = async (attached: boolean, read = handset.userRequest) => {
    const review = await read(membership);
    assert.equal(review.status, 200);
    const { Session, User } = await review.json();
    assert.equal(Session.Id, sessionId);
    assert.equal(Session.UserId, fixture.userId);
    assert.deepEqual(User, { Id: guest.Id, Name: guest.Name });
    assert.deepEqual(Session.AdditionalUsers.map((entry: { UserId: string }) => entry.UserId), attached ? [guest.Id] : []);
    const tag = review.headers.get('etag');
    assert.ok(tag);
    return tag;
  };
  const guestData = async (episode: Episode) => {
    const state = await handset.userRequest('/UserItems/' + episode.Id + '/UserData');
    assert.equal(state.status, 200);
    return state.json();
  };
  const original = await inspect(false);
  assert.notEqual(await inspect(false, userRequest), original);
  assert.equal((await handset.userRequest(membership, { method: 'POST', ifMatch: original })).status, 204);
  assert.notEqual(await inspect(true), original);
  await inspect(true, userRequest);
  assert.equal((await guestData(one)).Played, false);
  step = 'mark the premiere watched';
  assert.equal(await mark.getAttribute('data-played'), 'false');
  const [played] = await Promise.all([page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/PlayedItems/' + one.Id)), mark.click()]);
  assert.equal(played.status(), 200);
  assert.equal((await played.json()).Played, true);
  await details.locator('button[data-id="' + one.Id + '"][data-played="true"]').waitFor();
  assert.equal((await guestData(one)).Played, true);
  step = 'remove the guest before continuing the series';
  assert.equal((await handset.userRequest(membership, { method: 'DELETE', ifMatch: await inspect(true) })).status, 204);
  assert.notEqual(await inspect(false), original);
  await inspect(false, userRequest);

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
  assert.equal((await guestData(one)).Played, true);
  const nextGuest = await guestData(two);
  assert.equal(nextGuest.PlayCount, 0);
  assert.equal(nextGuest.PlaybackPositionTicks, 0);
  step = 'verified';
  check({ series: series.Id, first: one.Id, playing: playing.ItemId, queue: selected.map(item => item.Id) });
});
