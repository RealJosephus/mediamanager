import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { administrator, openDashboardUsers } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web retains catalog and favorites across a playback restriction, a grant and live resume policy changes', {
  timeout: 240000,
}, async t => {
  const { fixture, client, page, signIn, check } = await administrator(t, undefined, true);
  const media = fixture.media;
  assert.ok(media?.item);
  const movie = media.item.Id;
  const password = randomUUID(), username = 'Catalog viewer';
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: username, Password: password } });
  assert.equal(created.status, 200);
  const { Id: id, Policy: policy } = await created.json();
  const route = '/Users/' + id + '/Policy';
  const restricted = await fixture.administratorRequest(route, { method: 'POST', body: {
    ...policy, EnableAllFolders: true, EnableMediaPlayback: false, EnableContentDownloading: false,
  } });
  assert.equal(restricted.status, 204);

  const items = '/Users/' + id + '/Items/' + movie;
  const painted = (tab: typeof page) => tab.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const open = async (viewer: typeof page) => {
    await viewer.locator('#indexPage .card[data-id="' + movie + '"]').first().waitFor();
    await painted(viewer);
    await viewer.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
    const card = viewer.locator('.page:not(.hide) .card[data-id="' + movie + '"] .cardText a[title="' + media.name + '"]').first();
    await card.waitFor();
    await painted(viewer);
    const [response] = await Promise.all([
      viewer.waitForResponse(r => {
        const url = new URL(r.url());
        return url.origin === fixture.origin && url.pathname.endsWith('/Items/' + movie) && r.request().method() === 'GET';
      }),
      card.click(),
    ]);
    assert.equal(response.status(), 200);
    const dto = await response.json();
    assert.equal(dto.Id, movie);
    assert.equal(dto.Name, media.name);
    const details = viewer.locator('#itemDetailPage:visible');
    await details.locator('.nameContainer').filter({ hasText: media.name }).first().waitFor();
    return { dto, favorite: details.locator('.btnUserRating[data-id="' + movie + '"]'), play: details.locator('.btnPlay:visible').first() };
  };

  const account = await signIn(username, password, id);
  const viewer = account.page;
  const attempts: string[] = [];
  viewer.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === fixture.origin && (/^\/Videos\/[^/]+\/(?:stream\b|master\.m3u8|main\.m3u8|hls\/)/iu.test(url.pathname) ||
        request.method() === 'POST' && /(?:\/PlaybackInfo|\/Sessions\/Playing)$/iu.test(url.pathname))) attempts.push(url.pathname);
  });
  const denied = await open(viewer);
  assert.equal(denied.dto.PlayAccess, 'None');
  assert.equal(denied.dto.CanDownload, false);
  assert.equal(await denied.favorite.getAttribute('data-isfavorite'), 'false');
  const [favorite] = await Promise.all([
    viewer.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/FavoriteItems/' + movie)),
    denied.favorite.click(),
  ]);
  assert.equal(favorite.status(), 200);
  assert.equal((await favorite.json()).IsFavorite, true);
  await denied.play.click();
  const notice = viewer.getByText('Playback of this content is currently restricted.', { exact: false });
  await notice.waitFor();
  await viewer.getByRole('button', { name: 'Got It', exact: true }).click();
  await notice.waitFor({ state: 'hidden' });
  assert.deepEqual(attempts, []);
  assert.equal(await viewer.locator('video.htmlvideoplayer').count(), 0);

  await openDashboardUsers(page, client.origin, fixture);
  const userCard = page.locator('#userProfilesPage .localUsers [data-userid="' + id + '"]');
  await userCard.getByText(username, { exact: true }).waitFor();
  await userCard.locator('.cardContent').click();
  const profile = page.locator('form.editUserProfileForm');
  await page.waitForFunction(expected => document.querySelector<HTMLInputElement>('#txtUserName')?.value === expected, username);
  const grant = profile.locator('.chkEnableMediaPlayback');
  assert.equal(await grant.isChecked(), false);
  await grant.locator('..').click();
  const [saved] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === route),
    profile.locator('button[type="submit"]').click(),
  ]);
  assert.equal(saved.status(), 204);
  assert.equal(saved.request().postDataJSON().EnableMediaPlayback, true);
  assert.equal(saved.request().postDataJSON().EnableContentDownloading, false);
  await page.waitForURL(/\/dashboard\/users(?:[?]|$)/iu);
  await userCard.getByText(username, { exact: true }).waitFor();

  // The token already issued to this viewer must see the new grant on its
  // next request, independently of the Web client's cached user preferences.
  const reread = await account.userRequest(items);
  assert.equal(reread.status, 200);
  const current = await reread.json();
  assert.equal(current.PlayAccess, 'Full');
  assert.equal(current.CanDownload, false);
  assert.equal(current.UserData.IsFavorite, true);
  const configPath = '/System/Configuration';
  await page.goto(client.origin + '/index.html#/dashboard/playback/resume');
  const panel = page.locator('#playbackConfigurationPage');
  async function saveResume(minimum: number, maximum: number) {
    const values = { MinResumePercentage: minimum, MaxResumePercentage: maximum, MinResumeDuration: 0,
      MinAudiobookResume: 2, MaxAudiobookResume: 4 };
    for (const [name, value] of Object.entries(values)) {
      await panel.locator('input[name="' + name + '"]').fill(String(value));
    }
    const [post] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === fixture.origin && url.pathname === configPath && response.request().method() === 'POST';
      }),
      panel.locator('button[type="submit"]').click(),
    ]);
    assert.equal(post.status(), 204);
    const read = await fixture.administratorRequest(configPath);
    assert.equal(read.status, 200);
    const persisted = await read.json(), sent = post.request().postDataJSON();
    for (const [name, value] of Object.entries({ MinResumePct: minimum, MaxResumePct: maximum, MinResumeDurationSeconds: 0,
      MinAudiobookResume: 2, MaxAudiobookResume: 4 })) {
      assert.equal(sent[name], value, name);
      assert.equal(persisted[name], value, name);
    }
  }

  async function play(savedTicks: number) {
    const { page: device } = await signIn(username, password, id);
    const allowed = await open(device);
    assert.equal(allowed.dto.PlayAccess, 'Full');
    assert.equal(allowed.dto.UserData.PlaybackPositionTicks, savedTicks);
    assert.equal(await allowed.favorite.getAttribute('data-isfavorite'), 'true');
    assert.equal(await allowed.play.getAttribute('title'), savedTicks ? 'Resume' : 'Play');
    const status = (suffix: string) => device.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.endsWith(suffix) && response.request().method() === 'POST';
    });
    const [negotiation, started] = await Promise.all([
      status('/Items/' + movie + '/PlaybackInfo'), status('/Sessions/Playing'), allowed.play.click(),
    ]);
    assert.equal(negotiation.status(), 200);
    if (savedTicks) assert.equal(negotiation.request().postDataJSON().StartTimeTicks, savedTicks);
    assert.equal(started.status(), 204);
    assert.equal(started.request().postDataJSON().ItemId, movie);
    await device.waitForFunction(seconds => {
      const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
      return video && !video.paused && !video.error && !video.seeking && video.videoWidth > 0 && video.currentTime >= seconds + 3;
    }, savedTicks / 10000000);
    const [stopped] = await Promise.all([status('/Sessions/Playing/Stopped'), device.goBack()]);
    assert.equal(stopped.status(), 204);
    const report = stopped.request().postDataJSON();
    assert.equal(report.ItemId, movie);
    assert.ok(report.PositionTicks > savedTicks);
    return Number(report.PositionTicks);
  }

  async function checkProgress(position: number, played: boolean) {
    // Read through the original, still logged-in viewer, outside the
    // playback tab's detail cache. The administrator owns no progress.
    const detail = await account.userRequest(items);
    assert.equal(detail.status, 200);
    const { UserData } = await detail.json();
    assert.equal(UserData.IsFavorite, true);
    assert.equal(UserData.Played, played);
    assert.equal(UserData.PlaybackPositionTicks, position);
    const resume = '/UserItems/Resume?MediaTypes=Video&UserId=';
    const list = await account.userRequest(resume + id);
    assert.equal(list.status, 200);
    const rows = await list.json();
    assert.deepEqual(rows.Items.map((item: { Id: string }) => item.Id), position ? [movie] : []);
    if (position) assert.equal(rows.Items[0].UserData.PlaybackPositionTicks, position);
    const own = await fixture.administratorRequest(resume + fixture.userId);
    assert.equal(own.status, 200);
    assert.deepEqual((await own.json()).Items, []);
  }

  await saveResume(1, 90);
  const position = await play(0);
  await checkProgress(position, false);
  await saveResume(0, 1);
  // A configuration change does not rewrite an existing user's position.
  await checkProgress(position, false);
  const completed = await play(position);
  await checkProgress(0, true);
  assert.deepEqual(attempts, []);
  check({ movie, username, restricted: true, favorite: true, granted: true, stopped: true, position, completed });
});
