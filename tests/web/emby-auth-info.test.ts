import { fixtureValue } from '../helpers/required-fixture.ts';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { waitForTaskCompletion } from '../helpers/wait-for-reviewed-scan.ts';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { trickplayImagesTaskId } from '../../src/tasks/trickplay-images-task.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Locator, type Page, type Response } from 'playwright';
import { nativeGuid } from '../../src/users/native.js';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { embyWebInputs } from '../../tools/validation/emby-web-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { assertWebObservationsClean, createWebServerFixture, serveWebClient } from './web-fixture.ts';
import { embyRegistrationPolicy, trackEmbyView } from './fixtures/emby-connection.mts';
import { playEmbyCopies } from './fixtures/emby-music-queue.mts';
import { installFilmCatalog } from './fixtures/dashboard/film-catalog.mts';
import { browseRecommendations, watchAndFavorite } from './fixtures/movie-recommendations.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');
const requestPath = (value: string | URL) => {
  const url = new URL(value);
  return { origin: url.origin, path: url.pathname, queryKeys: [...new Set(url.searchParams.keys())].sort() };
};

type WebFixture = Awaited<ReturnType<typeof createWebServerFixture>>;

async function createViewerFromTemplate(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const post = (path: string, body?: unknown) => fixture.administratorRequest(path, { method: 'POST', body });
  const password = randomUUID();
  fixture.secrets.add(password);
  const template = await post('/Users/New', { Name: 'Fjord template', Password: password });
  assert.equal(template.status, 200);
  const user = await template.json();
  const source = '/Users/' + user.Id;
  assert.equal((await post(source + '/Policy', { ...user.Policy, EnableLiveTvAccess: false, EnableAudioPlaybackTranscoding: false })).status, 204);
  assert.equal((await post(source + '/Configuration', { ...user.Configuration, SubtitleLanguagePreference: 'pt-br' })).status, 204);
  const movie = fixture.media!.item!.Id;
  const favorite = await post(source + '/FavoriteItems/' + movie);
  assert.equal(favorite.status, 200);
  assert.equal((await favorite.json()).IsFavorite, true);

  const responseFor = (path: RegExp, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && path.test(url.pathname) && response.request().method() === method;
  });
  await waitForView();
  const url = new URL(page.url());
  url.hash = '!/users/new?serverId=' + fixture.source.serverId;
  // The hosted client builds the choices locally for a 4.9 server. Newer clients
  // can fetch them over HTTP. Wait for the choices the administrator can use.
  await page.goto(url.href);
  const form = page.locator('.newUserProfileForm:visible');
  const option = (id: string) => form.locator('.chkCopyDataOption[data-id="' + id + '"]');
  await option('userdata').waitFor({ state: 'attached' });
  assert.deepEqual((await form.locator('.chkCopyDataOption').evaluateAll(inputs =>
    inputs.map(input => input.getAttribute('data-id')))).sort(), ['userconfiguration', 'userdata', 'userpolicy']);
  const name = 'Fjord viewer';
  await form.locator('.txtUserName').fill(name);
  const [directory] = await Promise.all([
    responseFor(/\/emby\/Users\/Query$/iu), form.locator('.selectCopyFromUser').click(),
  ]);
  assert.equal(directory.status(), 200);
  await page.getByText(user.Name, { exact: true }).filter({ visible: true }).click();
  await form.locator('.copyOptionsContainer:visible').waitFor();
  assert.equal(await option('userpolicy').isChecked(), true);
  assert.equal(await option('userconfiguration').isChecked(), true);
  assert.equal(await option('userdata').isChecked(), false);
  await option('userdata').locator('..').click();
  assert.equal(await option('userdata').isChecked(), true);
  steps.push('selected-user-template-and-playback-data');
  const [created, saved] = await Promise.all([
    responseFor(/\/emby\/Users\/New$/iu, 'POST'), responseFor(/\/emby\/Users\/[^/]+\/Policy$/iu, 'POST'),
    form.locator('button[type="submit"]').click(),
  ]);
  assert.equal(created.status(), 200);
  assert.equal(saved.status(), 204);
  const viewer = await created.json();
  assert.equal(viewer.Name, name);
  assert.notEqual(nativeGuid(viewer.Id), nativeGuid(user.Id));
  assert.equal(nativeGuid(new URL(saved.url()).pathname.split('/').at(-2)), nativeGuid(viewer.Id));
  await form.waitFor({ state: 'hidden' });
  const profile = page.locator('.view:visible').filter({ has: page.locator('.chkEnableLiveTvAccess') });
  await page.waitForFunction(value => [...document.querySelectorAll<HTMLInputElement>('.txtUserName')]
    .some(input => input.getClientRects().length && input.value === value), name);
  await waitForView();
  assert.equal(await profile.locator('.chkIsAdmin').isChecked(), false);
  assert.equal(await profile.locator('.chkEnableLiveTvAccess').isChecked(), false);
  for (const [id, username, credential] of [[viewer.Id, name, ''], [user.Id, user.Name, password]] as const) {
    const account = await fixture.administratorRequest('/Users/' + id);
    assert.equal(account.status, 200);
    const result = await account.json();
    assert.equal(result.Policy.IsAdministrator, false);
    assert.equal(result.Policy.EnableLiveTvAccess, false);
    assert.equal(result.Policy.EnableAudioPlaybackTranscoding, false);
    assert.equal(result.Configuration.SubtitleLanguagePreference, 'pt-br');
    const details = await fixture.administratorRequest('/Users/' + id + '/Items/' + movie);
    assert.equal(details.status, 200);
    assert.equal((await details.json()).UserData.IsFavorite, true);
    // The Jellyfin user DTO always advertises password support. Establish
    // independent sessions to check the actual credentials after the copy.
    const declaration = 'MediaBrowser Client="Emby Web", Device="Browser", DeviceId="' + randomUUID() + '", Version="26"';
    const login = await fetch(fixture.origin + '/emby/Users/AuthenticateByName', {
      method: 'POST', headers: { Authorization: declaration, 'Content-Type': 'application/json' },
      body: JSON.stringify({ Username: username, Pw: credential }),
    });
    assert.equal(login.status, 200);
    const session = await login.json();
    fixture.secrets.add(session.AccessToken);
    assert.equal(nativeGuid(session.User.Id), nativeGuid(id));
    const logout = await fetch(fixture.origin + '/emby/Sessions/Logout', {
      method: 'POST', headers: { Authorization: declaration + ', Token="' + session.AccessToken + '"' },
    });
    assert.equal(logout.status, 204);
  }
  steps.push('new-user-policy-roundtrip', 'jellyfin-account-and-favorites-readback', 'independent-viewer-logins');

  await waitForView();
  url.hash = '!/settings/profile.html?serverId=' + fixture.source.serverId + '&userId=' + viewer.Id;
  await page.goto(url.href);
  const settings = page.locator('.view:visible').filter({ has: page.locator('.newImageForm') });
  const upload = settings.locator('.newImageForm');
  await upload.waitFor();
  await waitForView();
  assert.equal((await settings.locator('.username').innerText()).trim(), name);
  const buffer = await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url));
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), upload.locator('.btnBrowse').click()]);
  await picker.setFiles({ name: 'portrait.png', mimeType: 'image/png', buffer });
  const preview = upload.locator('.userImageOutput img');
  await preview.waitFor();
  await preview.evaluate(element => (element as HTMLImageElement).decode());
  const accountPicture = async (id: string) => {
    const response = await fixture.administratorRequest('/Users/' + id);
    assert.equal(response.status, 200);
    return (await response.json()).PrimaryImageTag;
  };
  assert.ok(!(await accountPicture(viewer.Id)));
  const imagePath = new RegExp('^/emby/Users/' + viewer.Id + '/Images/Primary$', 'iu');
  const [added, loaded] = await Promise.all([
    responseFor(imagePath, 'POST'), responseFor(imagePath), upload.locator('button[type="submit"]').click(),
  ]);
  assert.equal(added.status(), 204);
  assert.equal(loaded.status(), 200);
  const picture = settings.locator('.fldImage img');
  await picture.waitFor();
  await picture.evaluate(element => (element as HTMLImageElement).decode());
  const tag = await accountPicture(viewer.Id);
  assert.ok(tag);
  assert.equal(new URL(loaded.url()).searchParams.get('tag'), tag);
  assert.ok(!(await accountPicture(user.Id)));
  steps.push('viewer-picture-submitted-and-decoded');
  await settings.locator('.btnDeleteImage').click();
  const confirm = page.locator('[data-id="ok"]:visible');
  await confirm.waitFor();
  assert.equal(await accountPicture(viewer.Id), tag);
  const [removed] = await Promise.all([
    page.waitForResponse(response => {
      const { origin, pathname } = new URL(response.url());
      const method = response.request().method();
      return origin === fixture.origin && (method === 'DELETE' && imagePath.test(pathname)
        || method === 'POST' && /\/Delete$/iu.test(pathname) && imagePath.test(pathname.slice(0, -7)));
    }),
    confirm.click(),
  ]);
  assert.equal(removed.status(), 204);
  await picture.waitFor({ state: 'detached' });
  assert.ok(!(await accountPicture(viewer.Id)));
  steps.push('viewer-picture-removal-confirmed');
}

async function verifyRecordingDestination(page: Page, fixture: WebFixture, waitForView: () => Promise<void>) {
  const configuration = '/System/Configuration/LiveTv';
  const read = async () => {
    const response = await fixture.administratorRequest(configuration);
    assert.equal(response.status, 200);
    return response.json();
  };
  const match = (path: string, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === '/emby' + path.toLowerCase()
      && response.request().method() === method;
  });
  const url = new URL(page.url());
  url.hash = '!/livetvsetup?tab=advanced&serverId=' + fixture.source.serverId;
  const form = page.locator('.liveTvSettingsForm:visible');
  const movie = form.locator('.selectMovieRecordingFolder');
  const [settings, options] = await Promise.all([
    match(configuration), match('/LiveTv/AvailableRecordingOptions'),
    (async () => {
      await page.goto(url.href);
      await form.waitFor();
      await waitForView();
      await movie.click();
    })(),
  ]);
  assert.equal(settings.status(), 200);
  assert.equal(options.status(), 200);
  const { RecordingFolders, MovieRecordingFolders, SeriesRecordingFolders } = await options.json();
  const target = MovieRecordingFolders.find((row: { Name: string }) => row.Name.includes('Web Movies'));
  assert.ok(target?.Id);
  assert.ok(![...RecordingFolders, ...SeriesRecordingFolders].some(row => row.Id === target.Id));
  const libraries = await (await fixture.administratorRequest('/Library/VirtualFolders')).json();
  const library = libraries.find((row: { Name: string }) => row.Name === 'Web Movies');
  assert.ok(library?.ItemId && library.ItemId !== target.Id);
  await page.getByText(target.Name, { exact: true }).filter({ visible: true }).first().click();
  await page.waitForFunction(id => document.querySelector<HTMLSelectElement>('.selectMovieRecordingFolder')?.value === id, target.Id);
  const [saved] = await Promise.all([match(configuration, 'POST'), form.locator('[type="submit"]').click()]);
  assert.equal(saved.status(), 204);
  assert.equal(saved.request().postDataJSON().MovieRecordingFolderId, target.Id);
  const native = await read();
  assert.equal(native.MovieRecordingPath, library.Locations[0]);
  assert.equal(Object.hasOwn(native, 'MovieRecordingFolderId'), false);
  const [loaded] = await Promise.all([match(configuration), page.reload()]);
  const restored = await loaded.json();
  assert.equal(restored.MovieRecordingFolderId, target.Id);
  assert.equal(restored.MovieRecordingPath, undefined);
  await movie.waitFor();
  await page.waitForFunction(id => document.querySelector<HTMLSelectElement>('.selectMovieRecordingFolder')?.value === id, target.Id);
  await waitForView();
  const change = (body: object) => fixture.administratorRequest('/emby' + configuration,
    { client: 'Emby Web', method: 'POST', body });
  const rejections = new Set<number>();
  for (const id of [target.Id, randomUUID().replaceAll('-', '')]) {
    const before = fixture.errors.length;
    assert.equal((await change({ ...restored, SeriesRecordingFolderId: id, MovieRecordingFolderId: null })).status, 400);
    assert.deepEqual(fixture.errors.slice(before), ['The recording folder is unavailable for this content type.']);
    rejections.add(before);
    assert.equal((await read()).MovieRecordingPath, native.MovieRecordingPath);
  }
  assert.equal((await change({ ...restored, MovieRecordingFolderId: null })).status, 204);
  assert.equal((await read()).MovieRecordingPath ?? null, null);
  return rejections;
}

async function verifyGuideEditor(page: Page, fixture: WebFixture, output: string) {
  const response = await fixture.administratorRequest('/emby/LiveTv/ListingProviders/Available?Country=US');
  assert.equal(response.status, 200);
  const available: { Id: string; SetupUrl: string }[] = await response.json();
  const provider = available.find(item => item.Id === 'xmltv');
  const schedules = available.find(item => item.Id === 'SchedulesDirect');
  assert.ok(provider && schedules);
  const folder = path.dirname(fixture.media!.item!.Path);
  const filename = path.join(folder, 'test-guide.xml');
  await writeFile(filename, '<tv><channel id="local"><display-name>Local channel</display-name></channel></tv>');
  const url = new URL(page.url());
  url.hash = '!/' + schedules.SetupUrl + '&country=USA&serverId=' + fixture.source.serverId;
  await page.goto(url.href);
  const account = page.locator('.schedules-direct-setup:visible');
  await account.locator('input[name="user"]:enabled').waitFor();
  assert.equal(await account.locator('input[type="password"]').inputValue(), '');
  assert.equal(await account.locator('form.search').isVisible(), false);
  await page.screenshot({ path: path.join(output, 'guide-account.png'), fullPage: true });
  url.hash = '!/' + provider.SetupUrl + '&country=US&serverId=' + fixture.source.serverId;
  const editor = page.locator('.xmltv-setup:visible');
  const prefix = editor.locator('input[name="prefix"]:enabled');
  const location = editor.locator('input[name="location"]:enabled');
  const save = async (label: string) => {
    await prefix.fill(label);
    // Both saves queue a scan of all active tuners. Observe each one to completion
    // before editing again, otherwise the new scan cancels its predecessor.
    const watch = new AbortController();
    try {
      const [completion] = await Promise.all([
        waitForTaskCompletion(fixture.application.tasks, refreshGuideTaskId, {
          signal: AbortSignal.any([watch.signal, AbortSignal.timeout(60000)]),
        }),
        page.waitForResponse(item => {
          const target = new URL(item.url());
          return target.origin === fixture.origin && target.pathname.toLowerCase() === '/emby/livetv/listingproviders'
            && item.request().method() === 'POST';
        }).then(response => assert.equal(response.status(), 200)),
        editor.locator('button[type="submit"]').click(),
      ]);
      assert.ok(completion, 'The guide editor must trigger a guide refresh.');
      const [{ Result }] = completion;
      assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
    } finally { watch.abort(); }
    await editor.getByText('Guide saved.', { exact: true }).waitFor();
    assert.equal(await location.inputValue(), '');
    const config = await (await fixture.administratorRequest('/System/Configuration/LiveTv')).json();
    assert.equal(config.ListingProviders.length, 1);
    const [actual] = config.ListingProviders;
    assert.equal(actual.Path, filename);
    assert.equal(actual.MoviePrefix, label);
    return actual.Id;
  };
  await page.goto(url.href);
  await location.fill(filename);
  const id = await save('Movie');
  assert.match(id, /^[a-f0-9]{32}$/iu);
  url.hash += '&id=' + id;
  await page.goto('about:blank');
  await page.goto(url.href);
  assert.equal(await prefix.inputValue(), 'Movie');
  assert.equal(await save('Film'), id);
  await page.screenshot({ path: path.join(output, 'guide-editor.png'), fullPage: true });
}

async function verifyTranscoding(page: Page, fixture: WebFixture, output: string) {
  const configuration = '/System/Configuration/encoding';
  const nativeSettings = async () => {
    const response = await fixture.administratorRequest(configuration);
    assert.equal(response.status, 200);
    return response.json();
  };
  const expected = await nativeSettings();
  const responseFor = (path: string, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === '/emby' + path.toLowerCase()
      && response.request().method() === method;
  });
  const url = new URL(page.url());
  url.hash = '!/transcoding?serverId=' + fixture.source.serverId + '&tab=transcoding';
  const form = page.locator('.encodingSettingsForm:visible');
  const boost = form.locator('.txtDownMixAudioBoost');
  const open = async (target: number, navigate: () => Promise<unknown>) => {
    const [tone, settings, codecs, hardware] = await Promise.all([
      responseFor('/Encoding/ToneMapOptions'), responseFor(configuration), responseFor('/Encoding/CodecInformation/Video'),
      responseFor('/Encoding/CodecConfiguration/Defaults'), navigate(),
    ]);
    for (const response of [tone, settings, codecs, hardware]) assert.equal(response.status(), 200);
    assert.equal((await settings.json()).DownMixAudioBoost, target);
    const encoder = (await codecs.json()).find((item: { Id: string }) => item.Id === 'V-E-libx264');
    assert.ok(encoder?.SupportsParameters);
    await form.locator('.softwareEncoders').getByText(encoder.MediaTypeName, { exact: true }).first().waitFor();
    assert.equal(Number(await boost.inputValue()), target);
  };
  await open(expected.DownMixAudioBoost, () => page.goto(url.href));
  const next = expected.DownMixAudioBoost === 1.5 ? 2 : 1.5;
  await boost.fill(String(next));
  const [submitted] = await Promise.all([responseFor(configuration, 'POST'), form.locator('button[type="submit"]').click()]);
  assert.equal(submitted.status(), 204);
  const input = submitted.request().postDataJSON();
  assert.equal(Number(input.DownMixAudioBoost), next);
  assert.equal(input.HardwareAccelerationType, null);
  const persisted = await nativeSettings();
  assert.equal(persisted.DownMixAudioBoost, next);
  for (const key of ['HardwareAccelerationType', 'HardwareDecodingCodecs', 'EncoderPreset', 'H264Crf', 'H265Crf', 'AllowHevcEncoding']) {
    assert.deepEqual(persisted[key], expected[key], key);
  }
  await open(next, () => page.reload());
  await page.screenshot({ path: path.join(output, 'transcoding.png'), fullPage: true });
}

async function editAudioPlaylist(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const song = fixture.media?.item;
  assert.ok(song);
  const name = 'Encore programme';
  const created = await fixture.administratorRequest('/Playlists', { method: 'POST',
    body: { Name: name, MediaType: 'Audio', UserId: fixture.userId, Ids: [song.Id, song.Id], IsPublic: false } });
  assert.equal(created.status, 200);
  const { Id: id } = await created.json();
  assert.ok(id);
  const members = async () => {
    const rows = await fixture.application.store.run(db => db.rows('LinkedChildren', {
      where: { ParentId: nativeGuid(id) }, orderBy: [{ column: 'SortOrder' }],
    }));
    return rows.map(row => row.ChildId);
  };
  assert.deepEqual(await members(), [nativeGuid(song.Id), nativeGuid(song.Id)]);
  await waitForView();
  await page.getByText('Playlists', { exact: true }).filter({ visible: true }).first().click();
  const card = page.getByText(name, { exact: true }).filter({ visible: true }).first();
  await card.waitFor();
  await waitForView();
  steps.push('playlist-library');
  const [listing] = await Promise.all([page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === 'GET' &&
      /\/Items$/iu.test(url.pathname) && url.searchParams.get('ParentId') === id &&
      url.searchParams.get('SortBy') === 'ListItemOrder';
  }), card.click()]);
  assert.equal(listing.status(), 200);
  const { Items } = await listing.json();
  assert.deepEqual(Items.map((item: { Id: string }) => item.Id), [song.Id, song.Id]);
  assert.ok(Items[0].PlaylistItemId && Items[1].PlaylistItemId);
  assert.notEqual(Items[0].PlaylistItemId, Items[1].PlaylistItemId);
  const tracks = page.locator('[data-monitor="PlaylistItems"]:visible');
  const menus = tracks.locator('button[data-action="menu"]:visible');
  await menus.nth(1).waitFor();
  await waitForView();
  assert.equal(await menus.count(), 2);
  steps.push('playlist-copies');
  await playEmbyCopies(page, fixture, tracks, song.Id, Number(song.RunTimeTicks), steps);
  await waitForView();
  await menus.nth(1).click();
  const remove = page.getByText(/^Remove from playlist$/iu).filter({ visible: true }).first();
  await remove.waitFor();
  const [deleted] = await Promise.all([page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === 'POST' &&
      url.pathname.toLowerCase() === '/emby/playlists/' + id.toLowerCase() + '/items/delete';
  }), remove.click()]);
  assert.equal(deleted.status(), 204);
  assert.equal(new URL(deleted.url()).searchParams.get('EntryIds'), Items[1].PlaylistItemId);
  await menus.nth(1).waitFor({ state: 'hidden' });
  await menus.first().waitFor();
  assert.deepEqual(await members(), [nativeGuid(song.Id)]);
  steps.push('playlist-removed-second-copy');
  const playlist = '/emby/items/' + id.toLowerCase();
  const preview = async () => {
    await waitForView();
    await page.locator('.btnMoreCommands:visible').first().click();
    const [review] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === fixture.origin && url.pathname.toLowerCase() === playlist + '/deleteinfo'
          && response.request().method() === 'GET';
      }),
      page.getByText('Delete', { exact: true }).filter({ visible: true }).first().click(),
    ]);
    assert.equal(review.status(), 200);
    assert.deepEqual(await review.json(), { Paths: [] });
    await page.locator('[data-id="ok"]:visible').waitFor();
  };
  await preview();
  await page.locator('[data-id="cancel"]:visible').click();
  await menus.first().waitFor();
  assert.deepEqual(await members(), [nativeGuid(song.Id)]);
  steps.push('playlist-delete-cancelled');
  await preview();
  // The detail menu reviews the single item but submits a one-element
  // selection through the bulk deletion endpoint in the hosted Web client.
  const [removed] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === '/emby/items/delete'
        && response.request().method() === 'POST';
    }),
    page.locator('[data-id="ok"]:visible').click(),
  ]);
  assert.equal(removed.status(), 204);
  assert.deepEqual(new URL(removed.url()).searchParams.getAll('Ids'), [id]);
  await tracks.waitFor({ state: 'hidden' });
  assert.deepEqual(await members(), []);
  const stale = await fixture.administratorRequest('/emby/Users/' + fixture.userId + '/Items?ParentId=' + id
    + '&SortBy=ListItemOrder&SortOrder=Ascending&Limit=50');
  assert.equal(stale.status, 200);
  const refreshed = await stale.json();
  assert.deepEqual(refreshed.Items, []);
  assert.equal(refreshed.TotalRecordCount, 0);
  const read = (item: string) => fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + item);
  assert.equal((await read(id)).status, 404);
  assert.equal((await read(song.Id)).status, 200);
  steps.push('playlist-delete-confirmed-and-song-retained');
}

async function checkMissingEpisodes(page: Page, fixture: WebFixture, lead: { Id: string; SeasonId: string; SeriesId: string }) {
  const series = nativeGuid(lead.SeriesId), season = nativeGuid(lead.SeasonId), specials = nativeGuid(randomUUID());
  // Use the scanner's actual season, presentation key and library ancestry.
  // Only the remote metadata records lack physical files.
  await fixture.application.store.run(async db => {
    const [existing] = await db.rows('BaseItems', { where: { Id: nativeGuid(lead.Id) } });
    assert.ok(existing);
    const ancestors = (await db.rows('AncestorIds', { where: { ItemId: season } })).map(row => row.ParentItemId);
    assert.ok(ancestors.includes(series));
    const add = async (id: string, name: string, number: number, episode?: number, premiere?: string) => {
      const parent = episode == null ? series : number ? season : specials;
      await db.insert('BaseItems', postgresTestRow('BaseItems', {
        Id: id, Type: 'MediaBrowser.Controller.Entities.TV.' + (episode == null ? 'Season' : 'Episode'),
        Name: name, SortName: name, CleanName: name, PresentationUniqueKey: id, ParentId: parent,
        TopParentId: existing.TopParentId, SeriesId: series, SeriesName: existing.SeriesName,
        SeriesPresentationUniqueKey: existing.SeriesPresentationUniqueKey, IsVirtualItem: true, Data: '{}',
        IsFolder: episode == null, MediaType: episode == null ? 'Unknown' : 'Video',
        IndexNumber: episode ?? number, ParentIndexNumber: episode == null ? null : number,
        SeasonId: episode == null ? null : parent, Overview: 'Synopsis for ' + name,
        PremiereDate: premiere && premiere + ' 00:00:00',
      }));
      for (const ancestor of episode == null ? ancestors : [parent, ...ancestors])
        await db.insert('AncestorIds', postgresTestRow('AncestorIds', { ItemId: id, ParentItemId: ancestor }));
    };
    await add(specials, 'Specials', 0);
    await add(nativeGuid(randomUUID()), 'Lost charts', 0, 1, '2024-12-11');
    await add(nativeGuid(randomUUID()), 'Tidal flats', 1, 4, '2025-01-04');
    await add(nativeGuid(randomUUID()), 'Autumn passage', 1, 5, '2099-01-05');
  });
  const report = async (special: boolean, upcoming: boolean, control: Locator) => {
    const [response] = await Promise.all([
      page.waitForResponse(value => {
        const url = new URL(value.url());
        return url.origin === fixture.origin && url.pathname.toLowerCase() === '/emby/shows/missing'
          && value.request().method() === 'GET';
      }),
      control.click(),
    ]);
    assert.equal(response.status(), 200);
    const params = new URL(response.url()).searchParams;
    assert.equal(params.get('ParentId'), lead.SeriesId);
    assert.equal(params.get('IncludeSpecials'), String(special));
    assert.equal(params.get('IncludeUnaired'), String(upcoming));
    const { Items, TotalRecordCount } = await response.json();
    const expected = [...(special ? ['Lost charts'] : []), 'Tidal flats', ...(upcoming ? ['Autumn passage'] : [])];
    assert.equal(TotalRecordCount, expected.length);
    assert.deepEqual(Items.map((row: { Name: string; Overview: string }) => [row.Name, row.Overview]),
      expected.map(name => [name, 'Synopsis for ' + name]));
    const list = page.locator('.formDialogContent:has(.chkSpecials) .allItemsContainer:visible');
    for (const name of expected) await list.getByText(name, { exact: false }).first().waitFor();
  };
  await page.locator('.btnMoreCommands:visible').first().click();
  await report(false, false, page.getByText('View Missing Episodes', { exact: true }).filter({ visible: true }).first());
  await report(true, false, page.locator('label:has(.chkSpecials):visible'));
  await report(true, true, page.locator('label:has(.chkUnaired):visible'));
  await page.locator('button[is="emby-dialogclosebutton"][closetype="done"]:visible').click();
  await page.locator('.chkSpecials').waitFor({ state: 'detached' });
}

async function playSeries(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const series = fixture.media?.item;
  assert.ok(series);
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const read = (suffix: string, method = 'GET', match = (_url: URL) => true) =>
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && response.request().method() === method &&
        url.pathname.toLowerCase() === '/emby' + suffix.toLowerCase() && match(url);
    });
  const next = () => read('/Shows/NextUp', 'GET', url => url.searchParams.get('SeriesId') === series.Id);
  const resumeCard = () => read('/Users/' + fixture.userId + '/Items/Resume', 'GET', url =>
    url.searchParams.get('ParentId') === series.Id && url.searchParams.get('IncludeItemTypes') === 'Episode' &&
    url.searchParams.get('Limit') === '1' && url.searchParams.get('EnableTotalRecordCount') === 'false' &&
    url.searchParams.get('EnableUserData') !== 'false');
  await visible('Web Shows').waitFor();
  await waitForView();
  await visible('Search').click();
  await page.locator('.searchfields-txtSearch:visible').first().fill('crossings');
  const hit = visible(series.Name);
  await hit.waitFor();
  await waitForView();
  steps.push('series-search');
  const [seasons, initial, listing, specials, schedule] = await Promise.all([
    read('/Shows/' + series.Id + '/Seasons'), resumeCard(),
    read('/Users/' + fixture.userId + '/Items', 'GET', url => url.searchParams.get('ParentId') === series.Id &&
      url.searchParams.get('IsStandaloneSpecial') === 'false'),
    read('/Users/' + fixture.userId + '/Items', 'GET', url => url.searchParams.get('ParentId') === series.Id &&
      url.searchParams.get('IsSpecialEpisode') === 'true'),
    read('/LiveTv/Programs', 'GET', url => url.searchParams.get('LibrarySeriesId') === series.Id), hit.click(),
  ]);
  assert.equal(seasons.status(), 200);
  assert.equal(initial.status(), 200);
  const season = (await seasons.json()).Items[0];
  assert.equal(season.IndexNumber, 1);
  assert.equal(specials.status(), 200);
  assert.deepEqual((await specials.json()).Items, []);
  assert.equal(schedule.status(), 200);
  assert.deepEqual(await schedule.json(), { Items: [], TotalRecordCount: 0 });
  assert.deepEqual(await initial.json(), { Items: [], TotalRecordCount: 0 });
  await waitForView();
  const seriesPage = page.url();
  steps.push('series-not-started');
  assert.equal(listing.status(), 200);
  const episodes: Array<{ Name: string; Id: string; SeriesId: string; SeasonId: string; IndexNumber: number; UserData: { Played: boolean } }> =
    (await listing.json()).Items;
  assert.deepEqual(episodes.map(row => [row.Name, row.IndexNumber, row.UserData.Played]),
    [['Harbour', 1, false], ['Open water', 2, false], ['Landfall', 3, false]]);
  const lead = episodes[0];
  assert.equal(lead.SeriesId, series.Id);
  assert.equal(lead.SeasonId, season.Id);
  const first = page.locator('.childrenItemsContainer:visible').getByText(/Harbour/u).filter({ visible: true }).first();
  await first.waitFor();
  await waitForView();
  steps.push('series-season-episodes');
  await checkMissingEpisodes(page, fixture, lead);
  await waitForView();
  steps.push('series-missing-specials-and-upcoming');
  const [info] = await Promise.all([read('/Items/' + lead.Id + '/PlaybackInfo', 'POST'), first.click()]);
  assert.equal(info.status(), 200);
  await waitForView();
  const [change] = await Promise.all([read('/Users/' + fixture.userId + '/PlayedItems/' + lead.Id, 'POST'),
    page.locator('.btnPlaystate:visible').first().click()]);
  assert.equal(change.status(), 200);
  assert.equal((await change.json()).Played, true);
  const saved = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + lead.Id);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).UserData.Played, true);
  steps.push('series-first-watched-readback');
  const [changed] = await Promise.all([resumeCard(), page.goto(seriesPage)]);
  assert.equal(changed.status(), 200);
  const second = episodes[1];
  const card = await changed.json();
  assert.equal(card.Items[0].Id, second.Id);
  assert.equal(card.Items.length, 1);
  assert.equal(card.TotalRecordCount, 0);
  await page.locator('.detailResumeInfo:visible .resumeName').filter({ hasText: second.Name }).waitFor();
  await waitForView();
  steps.push('series-second-next');
  const [queue, playing, progress] = await Promise.all([
    next(), read('/Sessions/Playing', 'POST'), read('/Sessions/Playing/Progress', 'POST'),
    page.locator('.btnResume:visible').first().click(),
    page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
      !video.paused && !video.error && video.videoWidth > 0 && video.readyState >= 2 && video.currentTime >= 3)),
  ]);
  const remaining = await queue.json();
  assert.equal(remaining.TotalRecordCount, 0);
  assert.deepEqual(remaining.Items.map((item: { Id: string }) => item.Id), episodes.slice(1).map(item => item.Id));
  for (const response of [playing, progress]) {
    assert.equal(response.status(), 204);
    assert.equal(response.request().postDataJSON().ItemId, second.Id);
  }
  const [stop] = await Promise.all([read('/Sessions/Playing/Stopped', 'POST'), page.goBack()]);
  assert.equal(stop.status(), 204);
  assert.equal(stop.request().postDataJSON().ItemId, second.Id);
  steps.push('series-second-decoded-and-stopped');
}

const compact = (id: string) => id.replaceAll('-', '').toLowerCase();

async function playSpokenBook(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[],
  updates: ReadonlyArray<{ user: string; item: string; IsFavorite: boolean }>) {
  const media = fixture.media, lead = media?.item;
  assert.ok(media && lead && typeof lead.ParentId === 'string');
  const directory = lead.ParentId;
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const read = (suffix: string, match = (_url: URL) => true, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === method &&
      url.pathname.toLowerCase() === '/emby' + suffix.toLowerCase() && match(url);
  });
  await visible(media.libraryName).waitFor();
  await waitForView();
  const watched = await fixture.administratorRequest('/Users/' + fixture.userId + '/PlayedItems/' + lead.Id, { method: 'POST' });
  assert.equal(watched.status, 200);
  assert.equal((await watched.json()).Played, true);
  steps.push('spoken-first-completed');
  await visible(media.libraryName).click();
  const album = visible(media.name);
  await album.waitFor();
  await waitForView();
  steps.push('spoken-album-browse');
  const [detail, resume, themes] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      const root = '/emby/users/' + fixture.userId.toLowerCase() + '/items/';
      return url.origin === fixture.origin && response.request().method() === 'GET' &&
        url.pathname.toLowerCase().startsWith(root) && /^[a-f0-9]{32}$/iu.test(url.pathname.slice(root.length));
    }),
    read('/Users/' + fixture.userId + '/Items/Resume', url => url.searchParams.has('ParentId') &&
      url.searchParams.get('IncludeItemTypes') === 'Audio' && url.searchParams.get('Limit') === '1' &&
      url.searchParams.get('EnableTotalRecordCount') === 'false'),
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && response.request().method() === 'GET'
        && /^\/emby\/items\/[a-f0-9]{32}\/thememedia$/iu.test(url.pathname);
    }), album.click(),
  ]);
  assert.equal(detail.status(), 200);
  const title = await detail.json();
  assert.equal(title.Type, 'MusicAlbum');
  const parent = title.Id;
  assert.notEqual(parent, directory);
  const themeUrl = new URL(themes.url());
  assert.equal(themeUrl.pathname.toLowerCase(), '/emby/items/' + parent + '/thememedia');
  assert.equal(themes.status(), 200);
  const result = await themes.json();
  for (const kind of ['ThemeSongs', 'ThemeVideos']) {
    const enabled = themeUrl.searchParams.get('Enable' + kind);
    assert.deepEqual(result[kind + 'Result'], { OwnerId: enabled === 'false' ? 0 : parent, Items: [], TotalRecordCount: 0 });
  }
  steps.push('spoken-theme-media');
  assert.equal(new URL(resume.url()).searchParams.get('ParentId'), parent);
  assert.equal(title.SupportsResume, true);
  assert.equal(title.Name, media.name);
  assert.equal(title.AlbumArtist, 'Alpine Library');
  assert.equal(title.AlbumArtists[0].Name, 'Alpine Library');
  assert.equal(title.ArtistItems[0].Name, 'Glacier');
  for (const artist of [title.AlbumArtists[0], title.ArtistItems[0]]) {
    assert.match(artist.Id, /^[a-f0-9]{32}$/iu);
    assert.notEqual(artist.Id, '0'.repeat(32));
  }
  assert.notEqual(title.AlbumArtists[0].Id, title.ArtistItems[0].Id);
  await visible('Alpine Library').waitFor();
  const card = await resume.json();
  assert.equal(card.TotalRecordCount, 0);
  assert.equal(card.Items.length, 1);
  const second = card.Items[0];
  assert.equal(second.AlbumId, parent);
  assert.equal(second.Type, 'Audio');
  assert.equal(second.SupportsResume, true);
  assert.match(second.Name, /Passage/u);
  await page.locator('.detailResumeInfo:visible .resumeName').filter({ hasText: /Passage/u }).waitFor();
  await waitForView();
  steps.push('spoken-next-track-and-title');
  for (const enable of [true, false]) {
    const since = updates.length;
    const [changed] = await Promise.all([
      read('/Users/' + fixture.userId + '/FavoriteItems/' + parent + (enable ? '' : '/Delete'), undefined, 'POST'),
      page.locator('.btnUserRating:visible').first().click(),
    ]);
    assert.equal(changed.status(), 200);
    assert.equal((await changed.json()).IsFavorite, enable);
    const deadline = Date.now() + 30000;
    while (!updates.slice(since).some(row => row.item === compact(parent) && row.user === compact(fixture.userId) && row.IsFavorite === enable)) {
      assert.ok(Date.now() < deadline, 'Missing spoken album update');
      await delay(50);
    }
    await page.locator('.btnUserRating[data-isfavorite="' + enable + '"]:visible').first().waitFor();
    assert.ok((await fixture.savedUserData(directory)).every(row => !row.IsFavorite));
  }
  steps.push('spoken-album-favorite-and-undo');
  const [queue, delivery, start, decoded] = await Promise.all([
    read('/AudioBooks/NextUp', url => url.searchParams.get('AlbumId') === parent),
    read('/Audio/' + second.Id + '/universal'), read('/Sessions/Playing', undefined, 'POST'),
    page.waitForFunction(() => {
      const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
      if (!audio || !audio.currentSrc || audio.readyState < 2 || audio.error || audio.paused || audio.currentTime < 1) return false;
      return { duration: audio.duration, path: new URL(audio.currentSrc).pathname };
    }),
    page.locator('.btnResume:visible').first().click(),
  ]);
  const tail = await queue.json();
  assert.equal(tail.TotalRecordCount, 0);
  assert.equal(tail.Items.length, 2);
  assert.equal(tail.Items[0].Id, second.Id);
  assert.match(tail.Items[1].Name, /Summit/u);
  assert.equal(start.status(), 204);
  assert.equal(start.request().postDataJSON().ItemId, second.Id);
  assert.ok([200, 206].includes(delivery.status()));
  const frame = await decoded.jsonValue();
  assert.ok(frame && Math.abs(frame.duration - 1200) < 0.1);
  assert.equal(frame.path, new URL(delivery.url()).pathname);
  const content = await fetch(delivery.url(), { headers: { Range: 'bytes=0-' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(content.status, 206);
  const source = media.files['02 - Passage.flac']!;
  assert.equal(createHash('sha256').update(Buffer.from(await content.arrayBuffer())).digest('hex'), source.sha256);
  const [stop] = await Promise.all([read('/Sessions/Playing/Stopped', undefined, 'POST'),
    page.locator('.stopButton:visible').first().click()]);
  assert.equal(stop.status(), 204);
  assert.equal(stop.request().postDataJSON().ItemId, second.Id);
  steps.push('spoken-remaining-queue-decoded-and-stopped');
}

async function playSong(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const media = fixture.media, song = media?.item;
  assert.ok(media && song);
  assert.equal(media.files[media.name]?.sha256, '20539fbbd6ae28cea2b2182a4c60c6c70cbb710a136199fc83200c4e5fa00b1c');
  assert.ok(song.MediaStreams?.some(stream => stream.Type === 'Audio' && stream.Codec === 'flac'));
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  await visible(media.libraryName).waitFor();
  await waitForView();
  await visible(media.libraryName).click();
  await visible('Songs').waitFor();
  await waitForView();
  steps.push('music-library');
  await visible('Songs').click();
  const row = page.locator('.listItemBody:visible').filter({ hasText: song.Name }).first();
  await row.waitFor();
  await waitForView();
  steps.push('songs-tab');
  const api = (path: RegExp, method: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === method && path.test(url.pathname);
  });
  const [delivery, start, decoded, stop] = await Promise.all([
    api(new RegExp('/Audio/' + song.Id + '/', 'iu'), 'GET'),
    api(/\/Sessions\/Playing$/iu, 'POST'),
    page.waitForFunction(() => {
      const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
      if (!audio || !audio.currentSrc || audio.readyState < 2 || audio.error || audio.paused || audio.currentTime < 0.25) return false;
      return { duration: audio.duration, path: new URL(audio.currentSrc).pathname };
    }),
    api(/\/Sessions\/Playing\/Stopped$/iu, 'POST'),
    row.click(),
  ]);
  assert.ok([200, 206].includes(delivery.status()));
  assert.match(delivery.headers()['content-type']!, /^audio\/flac\b/iu);
  const frame = await decoded.jsonValue();
  assert.ok(frame);
  assert.equal(frame.path, new URL(delivery.url()).pathname);
  assert.ok(Math.abs(frame.duration - Number(song.RunTimeTicks) / 10000000) < 0.1);
  assert.equal(start.status(), 204);
  assert.equal(stop.status(), 204);
  const started = start.request().postDataJSON(), stopped = stop.request().postDataJSON();
  assert.equal(started.ItemId, song.Id);
  assert.equal(stopped.ItemId, song.Id);
  // The hosted playback manager labels every audio StreamUrl as Transcode,
  // including a universal endpoint that actually delivers the original.
  // Check the client's receipt and the media bytes independently.
  const url = new URL(delivery.url());
  assert.equal(url.pathname.toLowerCase(), '/emby/audio/' + song.Id.toLowerCase() + '/universal');
  const playSession = url.searchParams.get('PlaySessionId');
  assert.ok(playSession);
  assert.equal(started.PlayMethod, 'Transcode');
  assert.equal(started.PlaySessionId, playSession);
  assert.equal(stopped.PlaySessionId, started.PlaySessionId);
  assert.ok(stopped.PositionTicks >= Number(song.RunTimeTicks) * 0.9);
  const source = media.files[media.name]!;
  assert.equal(Number(delivery.headers()['content-length']), source.bytes);
  if (delivery.status() === 206) {
    assert.equal(delivery.headers()['content-range'], `bytes 0-${source.bytes - 1}/${source.bytes}`);
  }
  const copy = await fetch(url, { headers: { Range: 'bytes=0-' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(copy.status, 206);
  const bytes = Buffer.from(await copy.arrayBuffer());
  assert.equal(bytes.length, source.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sha256);
  steps.push('universal-stream-session-and-original-bytes');
  const saved = await fixture.savedUserData(song.Id) as Array<{ PlayCount: number; Played: boolean }>;
  assert.ok(saved.length && saved.every(item => item.PlayCount === 1 && item.Played));
  steps.push('original-flac-decoded', 'music-completed-and-counted');
}

async function identifyMovie(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const film = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await film.waitFor();
  await waitForView();
  const responseFor = (path: RegExp, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === method && path.test(url.pathname);
  });
  const [detail] = await Promise.all([responseFor(/\/PlaybackInfo$/iu, 'POST'), film.click()]);
  assert.equal(detail.status(), 200);
  const movieId = new URL(detail.url()).pathname.split('/').at(-2);
  assert.ok(movieId && /^[\da-f-]+$/iu.test(movieId));
  await waitForView();
  await page.locator('.btnMoreCommands:visible').first().click();
  const [external] = await Promise.all([responseFor(new RegExp('/Items/' + movieId + '/ExternalIdInfos$', 'iu')),
    page.getByText('Identify', { exact: true }).filter({ visible: true }).click()]);
  assert.equal(external.status(), 200);
  assert.equal(new URL(external.url()).searchParams.get('IsSupportedAsIdentifier'), 'true');
  await external.finished();
  await waitForView();
  steps.push('movie-identification-opened');
  const form = page.locator('.popupIdentifyForm:visible');
  await form.locator('.txtLookupName').fill('Chamber');
  await form.locator('.txtLookupYear').fill('2026');
  const [results] = await Promise.all([responseFor(/\/Items\/RemoteSearch\/Movie$/iu, 'POST'),
    form.locator('button[type="submit"]').click()]);
  assert.equal(results.status(), 200);
  assert.equal(results.request().postDataJSON().ItemId, movieId);
  const rows = await results.json();
  assert.deepEqual(rows.map((row: { Name: string }) => row.Name), ['Matinee performance', 'Evening performance']);
  steps.push('movie-identification-search');
  await waitForView();
  await page.locator('.identificationSearchResultList:visible').getByText('Evening performance', { exact: true }).first().click();
  const options = page.locator('.identifyOptionsForm:visible');
  await options.locator('.selectedSearchResult').filter({ hasText: 'Evening performance' }).waitFor();
  await waitForView();
  const [applied] = await Promise.all([responseFor(new RegExp('/Items/RemoteSearch/Apply/' + movieId + '$', 'iu'), 'POST'),
    options.locator('button[type="submit"]').click()]);
  assert.equal(applied.status(), 204);
  assert.equal(new URL(applied.url()).searchParams.get('ReplaceAllImages'), 'true');
  assert.equal(applied.request().postDataJSON().ProviderIds.Imdb, 'tt0000511');
  await options.waitFor({ state: 'hidden' });
  steps.push('movie-identification-applied');
  await waitForView();
  await page.reload();
  await page.getByText('Evening performance', { exact: true }).filter({ visible: true }).first().waitFor();
  const item = await fixture.administratorRequest('/Items/' + movieId);
  assert.equal(item.status, 200);
  const saved = await item.json();
  assert.equal(saved.Name, 'Evening performance');
  assert.equal(saved.ProviderIds.Imdb, 'tt0000511');
  assert.equal(saved.Overview, 'Recorded in a chamber hall.');
  steps.push('movie-identification-reopened');
}

async function editMovie(page: Page, fixture: WebFixture, waitForView: () => Promise<void>, steps: string[]) {
  const film = page.getByText('Web feature', { exact: true }).filter({ visible: true }).first();
  await film.waitFor();
  await waitForView();
  const responseFor = (path: RegExp, method = 'GET') => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && response.request().method() === method && path.test(url.pathname);
  });
  const [detail] = await Promise.all([responseFor(/\/PlaybackInfo$/iu, 'POST'), film.click()]);
  assert.equal(detail.status(), 200);
  const movieId = new URL(detail.url()).pathname.split('/').at(-2);
  assert.ok(movieId && /^[\da-f-]+$/iu.test(movieId));
  const read = async () => {
    const current = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + movieId);
    assert.equal(current.status, 200);
    return current.json();
  };
  const original = await read();
  const open = async () => {
    await waitForView();
    const [choices] = await Promise.all([
      responseFor(new RegExp('/Items/' + movieId + '/MetadataEditor$', 'iu')),
      page.locator('.btnEditMetadata:visible').first().click(),
    ]);
    assert.equal(choices.status(), 200);
    assert.ok((await choices.json()).Cultures.length > 0);
    await page.locator('.txtName:visible').waitFor();
    await waitForView();
  };
  await open();
  const title = page.locator('.txtName:visible'), description = page.locator('.txtOverview:visible');
  assert.equal(await title.inputValue(), original.Name);
  const name = 'Web feature revised', overview = 'A lantern in the valley.\nThe last train arrives.';
  await title.fill(name);
  await description.fill(overview);
  await page.locator('.txtSortName:visible').fill('Feature sorted');
  await page.locator('.txtCommunityRating:visible').fill('7.5');
  await page.locator('.txtTagline:visible').fill('Catch the train');
  const tag = 'Evening express', genre = 'Railway adventure';
  const actor = { Name: 'Morgan Meadows', Type: 'Actor', Role: 'Conductor' };
  const search = async (input: Locator, path: string, term: string) => {
    const [response] = await Promise.all([page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && response.request().method() === 'GET'
        && url.pathname.endsWith('/' + path) && url.searchParams.get('SearchTerm') === term;
    }), input.fill(term)]);
    assert.equal(response.status(), 200);
    const items = (await response.json()).Items as Array<{ Id: string; Name: string }>;
    // The suggestion sheet owns the backdrop even for an empty result.
    const choices = page.locator('.emby-input-actionsheet:visible');
    await choices.waitFor();
    if (!items.length) {
      // The unmodified dialog installs its backdrop handlers after showing
      // the sheet. Escape also dismisses the prompt, so wait for the real
      // pointer handlers before clicking above the input.
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.emby-input-actionsheet.opened'))
        .some(sheet => typeof Reflect.get(sheet, 'boundDocumentClick') === 'function'));
      const box = await input.boundingBox();
      assert.ok(box && box.y > 10);
      await page.mouse.click(box.x + box.width / 2, box.y - 10);
      await choices.waitFor({ state: 'hidden' });
      assert.equal(await input.inputValue(), term);
    }
    return items;
  };
  const prompt = page.locator('.txtInput:visible');
  const add = async (field: string, path: string, name: string) => {
    await page.locator('.btnAddTextItem[data-field="' + field + '"]:visible').click();
    assert.deepEqual(await search(prompt, path, name), []);
    await page.locator('form:has(.txtInput) .btnSubmit:visible').click();
    await prompt.waitFor({ state: 'hidden' });
    await page.getByText(name, { exact: true }).filter({ visible: true }).first().waitFor();
  };
  await add('GenreItems', 'Genres', genre);
  await add('TagItems', 'Tags', tag);
  await page.locator('.btnAddPerson:visible').click();
  const person = page.locator('.txtPersonName:visible');
  assert.deepEqual(await search(person, 'Persons', actor.Name), []);
  await page.locator('.selectPersonType:visible').selectOption(actor.Type);
  await page.locator('.txtPersonRole:visible').fill(actor.Role);
  await page.locator('form:has(.txtPersonName) button[type=submit]:visible').click();
  await person.waitFor({ state: 'hidden' });
  steps.push('movie-linked-values-entered');
  const [save] = await Promise.all([
    responseFor(new RegExp('/Items/' + movieId + '$', 'iu'), 'POST'),
    page.locator('.btnSave:visible').last().click(),
  ]);
  const payload = save.request().postDataJSON();
  assert.equal(payload.Name, name);
  assert.equal(payload.Overview.replaceAll('\r\n', '\n'), overview);
  assert.equal(payload.GenreItems.at(-1).Name, genre);
  assert.equal(payload.TagItems.at(-1).Name, tag);
  assert.deepEqual(payload.People.at(-1), actor);
  const problem = save.status() === 400 ? await save.json() : undefined;
  assert.equal(save.status(), 204, JSON.stringify({ status: save.status(), fields: Object.keys(problem?.errors ?? {}),
    submitted: Object.keys(payload).sort(), locks: payload.LockedFields }));
  await title.waitFor({ state: 'hidden' });
  const saved = await read();
  assert.equal(saved.Name, name);
  assert.equal(saved.Overview.replaceAll('\r\n', '\n'), overview);
  assert.equal(saved.ForcedSortName, 'Feature sorted');
  assert.deepEqual(saved.Genres, [...original.Genres, genre]);
  assert.deepEqual(saved.Tags, [...original.Tags, tag]);
  const { Name, Type, Role } = saved.People.at(-1);
  assert.deepEqual({ Name, Type, Role }, actor);
  const expected = ['Name', 'SortName', 'CommunityRating', 'Tagline', 'Overview', 'Genres', 'Tags', 'Cast'];
  assert.deepEqual(payload.LockedFields.slice().sort(), [...expected].sort());
  const linked = await fixture.administratorRequest('/emby/Users/' + fixture.userId + '/Items/' + movieId);
  assert.equal(linked.status, 200);
  const movie = await linked.json();
  assert.deepEqual(movie.LockedFields.sort(), [...expected].sort());
  const storedTag = movie.TagItems.at(-1);
  assert.match(storedTag.Id, /^[a-f0-9]{32}$/u);
  assert.equal(storedTag.Name, tag);
  assert.equal(saved.CommunityRating, 7.5);
  assert.deepEqual(saved.Taglines, ['Catch the train']);
  assert.equal(saved.LockData, original.LockData);
  assert.equal(saved.ProductionYear, original.ProductionYear);
  assert.deepEqual(saved.ProviderIds, original.ProviderIds);
  assert.deepEqual(saved.Studios, original.Studios);
  steps.push('movie-metadata-saved', 'native-item-readback');
  await waitForView();
  await page.reload();
  await page.locator('.btnEditMetadata:visible').first().waitFor();
  await open();
  assert.equal(await title.inputValue(), name);
  assert.equal(await description.inputValue(), overview);
  assert.equal(await page.locator('.txtSortName:visible').inputValue(), 'Feature sorted');
  assert.equal(await page.locator('.txtTagline:visible').inputValue(), 'Catch the train');
  for (const field of expected) assert.ok(await page.locator('.chkLockedField[data-field="' + field + '"]:checked').count(), field);
  await page.locator('.genresItemsContainer:visible').getByText(genre, { exact: true }).waitFor();
  await page.locator('.tagsItemsContainer:visible').getByText(tag, { exact: true }).waitFor();
  await page.getByText(actor.Name, { exact: true }).filter({ visible: true }).first().waitFor();
  steps.push('movie-metadata-reopened');
  await page.locator('.btnAddTextItem[data-field="TagItems"]:visible').click();
  const matches = await search(prompt, 'Tags', 'Evening');
  assert.deepEqual(matches.map(({ Id, Name }) => ({ Id, Name })), [storedTag]);
  await page.locator('.emby-input-actionsheet:visible').getByText(tag, { exact: true }).click();
  await page.locator('.emby-input-actionsheet').waitFor({ state: 'hidden' });
  assert.equal(await prompt.inputValue(), tag);
  steps.push('saved-tag-found-by-autocomplete');
}

test('unmodified hosted Emby Web reconnects, saves preferences, searches and decodes video with legacy authorization disabled', {
  timeout: 240000,
}, () => runEmbyWeb('auth-info'));

test('unmodified hosted Emby Web browses all four movie recommendation shelves and opens a suggested film', {
  timeout: 240000,
}, () => runEmbyWeb('recommendations'));

test('unmodified hosted Emby Web saves transcoding settings and creates and edits an XMLTV guide', {
  timeout: 240000,
}, t => discovery.run(() => runEmbyWeb('transcoding'), { signal: t.signal }));

test('unmodified hosted Emby Web browses songs and finishes a scanned FLAC from the music library', {
  timeout: 240000,
}, () => runEmbyWeb('music'));

test('unmodified hosted Emby Web opens a spoken album and resumes the next scanned FLAC', {
  timeout: 240000,
}, () => runEmbyWeb('spoken'));

test('unmodified hosted Emby Web filters missing episodes, marks one watched and decodes the next available episode', {
  timeout: 240000,
}, () => runEmbyWeb('series'));

test('unmodified hosted Emby Web edits movie metadata and reopens the saved fields', {
  timeout: 240000,
}, () => runEmbyWeb('metadata'));

test('unmodified hosted Emby Web identifies a scanned film with a third-party provider', {
  timeout: 240000,
}, () => runEmbyWeb('identification'));

test('unmodified hosted Emby Web creates a viewer with a policy, preferences and favorites from another account', {
  timeout: 240000,
}, () => runEmbyWeb('users'));

async function prepareTimeline(fixture: WebFixture) {
  const watch = new AbortController();
  try {
    const [completion] = await Promise.all([
      waitForTaskCompletion(fixture.application.tasks, trickplayImagesTaskId, {
        signal: AbortSignal.any([watch.signal, AbortSignal.timeout(60000)]),
      }),
      fixture.administratorRequest('/ScheduledTasks/Running/' + trickplayImagesTaskId, { method: 'POST' })
        .then(response => assert.equal(response.status, 204)),
    ]);
    assert.ok(completion);
    const [{ Result }] = completion;
    assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
    const item = fixture.media!.item!;
    const detail = await fixture.administratorRequest('/emby/Users/' + fixture.userId + '/Items/' + item.Id);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).HasThumbnailSet, true, 'A scheduled extraction must publish the scanned movie thumbnails');
  } finally { watch.abort(); }
}

async function hoverTimeline(page: Page, fixture: WebFixture, movieId: string) {
  const prefix = '/emby/items/' + movieId.toLowerCase();
  const responseFor = (path: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === prefix + path && response.request().method() === 'GET';
  });
  const slider = page.locator('.videoOsdPositionSlider:visible').first();
  const [list] = await Promise.all([responseFor('/thumbnailset'), (async () => {
    const bounds = await page.locator('video:visible').first().boundingBox();
    assert.ok(bounds);
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { steps: 4 });
    await slider.hover();
  })()]);
  assert.equal(list.status(), 200);
  const manifest = await list.json() as { AspectRatio: number; Thumbnails: Array<{ ImageTag: string; PositionTicks: number }> };
  assert.ok(manifest.AspectRatio > 0 && manifest.Thumbnails.length > 1);
  for (const { ImageTag } of manifest.Thumbnails) fixture.secrets.add(ImageTag);
  assert.equal(new URL(list.url()).searchParams.get('Width'), '400');
  // The list is fetched asynchronously on the first hover. Move to a
  // different position once it is available to render the selected frame.
  const box = await slider.boundingBox();
  assert.ok(box);
  const [image] = await Promise.all([responseFor('/images/thumbnail'),
    slider.hover({ position: { x: box.width * 0.72, y: box.height / 2 } })]);
  assert.equal(image.status(), 200);
  assert.match(image.headers()['content-type']!, /^image\/jpeg\b/iu);
  const query = new URL(image.url()).searchParams;
  const ticks = Number(query.get('PositionTicks'));
  assert.ok(ticks > 0 && manifest.Thumbnails.some(frame => frame.PositionTicks === ticks && frame.ImageTag === query.get('tag')));
  const bubble = page.locator('.sliderBubble.chapterThumbImageContainer:visible').first();
  const decoded = await bubble.evaluate(async (element, expected) => {
    const url = getComputedStyle(element).backgroundImage.match(/^url\(["']?([^"']+)["']?\)$/u)?.[1];
    if (!url || url !== expected) return;
    const frame = new Image();
    frame.src = url;
    await frame.decode();
    return { width: frame.naturalWidth, height: frame.naturalHeight };
  }, image.url());
  assert.ok(decoded && decoded.width > 0 && decoded.height > 0);
  assert.ok(Math.abs(decoded.width / decoded.height - manifest.AspectRatio) < 0.02);
}

async function runEmbyWeb(scenario: 'auth-info' | 'recommendations' | 'transcoding' | 'music' | 'spoken' | 'series' | 'metadata' | 'identification' | 'users') {
  const administrator = scenario === 'transcoding' || scenario === 'metadata' || scenario === 'identification' || scenario === 'users';
  const output = path.join(validationOutputRoot(), `emby-${scenario}-${randomUUID()}`);
  await mkdir(output, { recursive: true });
  const initialReport = { steps: [] as Array<string>, requests: [] as Array<{ method: string; status: number; origin: string; path: string; queryKeys: string[]; } | { method: string; failure: string | undefined; origin: string; path: string; queryKeys: string[];  status?: never; }>, sockets: [] as Array<{ messages: Array<unknown>; errors: Array<ReturnType<typeof failureProperty> | string>; origin: string; path: string; queryKeys: string[]; }>, systemInfo: [] as Array<unknown>, capabilities: [] as Array<{ method: string; status: number; contentType: string; body: string; origin: string; path: string; queryKeys: string[];  supportedCommands?: unknown; }>, userSettings: [] as Array<{ method: string; status: number; contentType: string; body: string; origin: string; path: string; queryKeys: string[]; }>, infoErrors: [] as Array<unknown>, pageErrors: [] as Array<{ message: string; stack: string | undefined; }>, consoleErrors: [] as Array<{ text: string; origin: string; path: string }>, externalScripts: [] as Array<{ url: string; bytes: number; sha256: string; }>, externalScriptErrors: [] as Array<unknown>, cleanup: [] as Array<{ name: unknown; closed: boolean } | { name: unknown; closed: boolean; error: ReturnType<typeof failureProperty> }> };
  const report: typeof initialReport & {
    client?: { origin: unknown; version: unknown; runtimeManifest: unknown; declaredChecksumDifferences: unknown };
    source?: unknown;
    permissions?: { liveTvAccess: boolean; administrator: boolean };
    browser?: { revision: string; version: string; };
    authentication?: { userId: unknown; serverId: unknown; sessionId: unknown; request: ReturnType<typeof requestPath>; contentType: string };
    device?: { appName: unknown; appVersion: unknown; deviceName: unknown };
    failure?: { name: unknown; message: unknown; stack: unknown;  url?: string; visibleText?: string; };
    screenshotError?: unknown;
    resources?: unknown;
    clientErrors?: unknown[];
    runtimeErrors?: unknown[];
    runtimeDiagnostics?: unknown[];
  } = initialReport;
  const preparation: { runtimeErrors?: unknown[] } = {};
  let verifiedRejections = new Set<number>();
  const resourceChecks: Array<Promise<number | void>> = [];
  const updates: Array<{ user: string; item: string; Played: boolean; IsFavorite: boolean }> = [];
  let fixture: Awaited<ReturnType<typeof createWebServerFixture>> | undefined, client: Awaited<ReturnType<typeof serveWebClient>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined, page: Page | undefined, failure;
  const sanitize = (value: string) => {
    for (const secret of [process.env.MEDIAMANAGER_TEST_POSTGRES, ...(fixture?.secrets ?? [])]) {
      if (secret) value = value.replaceAll(secret, '[credential redacted]');
    }
    return value.replace(/([?&](?:api_key|token|sign)=)[^&\s"']+/giu, '$1[redacted]');
  };
  const waitForKeepAlive = async (since: number) => {
    const deadline = Date.now() + 30000;
    while (!report.sockets.slice(since).some(socket => (socket.messages as ReadonlyArray<{ MessageType: string }>).some((message: { MessageType: string }) => message.MessageType === 'ForceKeepAlive'))) {
      assert.ok(Date.now() < deadline, 'The actual Emby socket did not receive its authenticated keepalive.');
      await delay(100);
    }
  };
  try {
    const supply = await browserInputs(), web = (await embyWebInputs() as (Awaited<ReturnType<typeof import('../../tools/validation/emby-web-inputs.ts').embyWebInputs>>) & { receipt: { externalResources: Array<unknown>; origin: unknown; version: unknown; runtimeManifest: { sha256: unknown }; declaredChecksumDifferences: unknown } });
    const externalInputs = new Map(web.receipt.externalResources.flatMap((resource) => [[fixtureValue(resource, "url"), resource], [fixtureValue(resource, "resolvedUrl"), resource]]));
    report.client = { origin: web.receipt.origin, version: web.receipt.version,
      runtimeManifest: web.receipt.runtimeManifest.sha256, declaredChecksumDifferences: web.receipt.declaredChecksumDifferences };
    const audioFixture = scenario === 'music'
      ? new URL('../playback/fixtures/flac-copy-current/assets/upstream/subset/60 - mono audio.flac', import.meta.url) : undefined;
    fixture = await createWebServerFixture({ legacyAuthorization: false, preparation,
      populated: scenario === 'series' || scenario === 'spoken' || scenario === 'recommendations' ? scenario : true,
      resumePlayback: !audioFixture, audioFixture,
      timeline: scenario === 'auth-info' });
    report.source = fixture.source;
    if (scenario === 'identification') await installFilmCatalog(fixture);
    if (scenario === 'auth-info') {
      await prepareTimeline(fixture);
      report.steps.push('scheduled-movie-preview-extraction');
    }
    // The viewer and the dashboard operator each use a fresh database and a real login.
    const userResponse = await fixture.administratorRequest(`/Users/${fixture.userId}`);
    assert.equal(userResponse.status, 200);
    const user = await userResponse.json();
    assert.equal((await fixture.administratorRequest(`/Users/${fixture.userId}/Policy`, {
      method: 'POST', body: { ...user.Policy, IsAdministrator: administrator, EnableLiveTvAccess: false },
    })).status, 204);
    report.permissions = { liveTvAccess: false, administrator };
    const configuration = await fixture.administratorRequest('/System/Configuration');
    assert.equal(configuration.status, 200);
    assert.equal((await configuration.json()).EnableLegacyAuthorization, false);
    client = await serveWebClient(web.runtime);
    assert.notEqual(client.origin, fixture.origin);
    browser = await chromium.launch({ headless: true, executablePath: supply.executable });
    assert.equal(browser.version(), supply.browserVersion);
    report.browser = { revision: supply.revision, version: browser.version() };
    // Audio Stop lives in the center of the unmodified player's footer,
    // which is only shown when the footer itself is at least 50 em wide.
    const viewport = scenario === 'spoken' ? { width: 2048, height: 1152 } : { width: 1280, height: 900 };
    const context = await browser.newContext({ viewport, locale: 'en-US', hasTouch: true });
    await context.grantPermissions(['notifications'], { origin: client.origin });
    page = await context.newPage();
    page.setDefaultTimeout(30000);
    const waitForView = trackEmbyView(page, fixture.origin);
    page.on('pageerror', error => report.pageErrors.push({ message: error.message, stack: error.stack }));
    page.on('console', message => {
      if (message.type() !== 'error') return;
      const url = message.location().url;
      const location = /^https?:\/\//u.test(url) ? requestPath(url) : { origin: '', path: '' };
      report.consoleErrors.push({ text: message.text(), origin: location.origin, path: location.path });
    });
    page.on('response', response => {
      report.requests.push({ ...requestPath(response.url()), method: response.request().method(), status: response.status() });
      if (new URL(response.url()).origin === fixture!.origin
        && /\/(?:Sessions\/Capabilities\/Full|UserSettings\/[^/]+(?:\/Partial)?)$/iu.test(new URL(response.url()).pathname)) {
        resourceChecks.push((async () => {
          const initialObservation = { ...requestPath(response.url()), method: response.request().method(), status: response.status(),
            contentType: response.request().headers()['content-type'], body: await response.text() };
          const observation: typeof initialObservation & { supportedCommands?: unknown; playableMediaTypes?: unknown } = initialObservation;
          if (/\/Sessions\//iu.test(observation.path)) {
            const input = JSON.parse(response.request().postData()!);
            observation.supportedCommands = input.SupportedCommands;
            observation.playableMediaTypes = input.PlayableMediaTypes;
            report.capabilities.push(observation);
          }
          else report.userSettings.push(observation);
        })().catch(error => report.infoErrors.push(error.message)));
      }
      if (new URL(response.url()).origin === fixture!.origin && response.status() === 200
        && /\/System\/Info(?:\/Public)?$/iu.test(new URL(response.url()).pathname)) {
        resourceChecks.push((async () => {
          const body = await response.json();
          report.systemInfo.push({ ...requestPath(response.url()), body });
          assert.equal(body.Version, '4.9.5.0');
          assert.equal(body.ProductName, 'MediaManager');
          assert.equal(body.Id, fixture!.source.serverId);
        })().catch(error => report.infoErrors.push(error.message)));
      }
      if (response.request().resourceType() !== 'script' || new URL(response.url()).origin === client!.origin) return;
      resourceChecks.push((async () => {
        const scriptUrl = new URL(response.url());
        if (scriptUrl.origin === fixture!.origin && scriptUrl.pathname.toLowerCase() === '/emby/web/configurationpage') {
          const controllers = new Map([['xmltv-setup.js', 'xmltv'], ['schedules-direct-setup.js', 'schedules-direct']]);
          const name = scriptUrl.searchParams.get('name');
          const resource = fixture!.application.plugins.configurationPages().find(page =>
            page.name === name && controllers.has(page.name) && page.owner === controllers.get(page.name));
          assert.ok(resource, 'Expected the active guide provider controller.');
          assert.equal(response.status(), 200);
          const bytes = await response.body();
          assert.deepEqual(bytes, Buffer.from(resource.content));
          report.externalScripts.push({ url: scriptUrl.pathname, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
          return;
        }
        const expected = externalInputs.get(response.url())
          ?? (scriptUrl.protocol === 'http:' && scriptUrl.hostname === 'www.gstatic.com'
            ? externalInputs.get(`https://${scriptUrl.host}${scriptUrl.pathname}${scriptUrl.search}`)
            : undefined);
        assert.ok(expected, `Unbound external client script: ${response.url()}`);
        assert.equal(response.status(), 200);
        const bytes = await response.body(), sha256 = createHash('sha256').update(bytes).digest('hex');
        report.externalScripts.push({ url: response.url(), bytes: bytes.length, sha256 });
        assert.equal(sha256, fixtureValue(expected, "sha256"), 'The browser received a different external client script.');
        assert.equal(bytes.length, fixtureValue(expected, "bytes"));
      })().catch(error => report.externalScriptErrors.push(error.message)));
    });
    page.on('requestfailed', request => report.requests.push({ ...requestPath(request.url()), method: request.method(), failure: request.failure()?.errorText }));
    page.on('websocket', socket => {
      const observation = { ...requestPath(socket.url()), messages: [] as Array<unknown>, errors: [] as Array<ReturnType<typeof failureProperty> | string> };
      report.sockets.push(observation);
      socket.on('framereceived', ({ payload }) => {
        try {
          const message = JSON.parse(String(payload));
          if (message.MessageType === 'UserDataChanged') {
            for (const { ItemId, Played, IsFavorite } of message.Data.UserDataList) {
              updates.push({ user: compact(message.Data.UserId), item: compact(ItemId), Played, IsFavorite });
            }
          }
          observation.messages.push({ MessageType: message.MessageType, ...(message.MessageType === 'ForceKeepAlive' ? { Data: message.Data } : {}) });
        } catch (error) { observation.errors.push(failureProperty(error, 'message')); }
      });
      socket.on('socketerror', error => observation.errors.push(String(error)));
    });
    await page.goto(`${client.origin}/index.html`);
    await page.locator('.btnWelcomeNext').click();
    await page.locator('.btnSkipConnect').click();
    // Both actions are the client's own visible connection wizard.
    const serverHost = page.locator('.txtServerHost:visible');
    const addServer = page.getByText('Add Server', { exact: true }).filter({ visible: true });
    await serverHost.or(addServer).first().waitFor({ state: 'visible' });
    if (!await serverHost.count()) await addServer.click();
    await page.locator('.txtServerHost').fill(`${fixture.origin}/emby`);
    await page.locator('.txtServerPort').fill('');
    await page.locator('.manualServerForm button[type="submit"]').click();
    const loginForm = page.locator('form:visible:has(.txtUserName)');
    await loginForm.locator('.txtUserName').waitFor({ state: 'visible' });
    report.steps.push('connection-wizard', 'server-discovery-with-emby-prefix');
    await loginForm.locator('.txtUserName').fill(fixture.username);
    await loginForm.locator('.txtPassword').fill(fixture.password);
    const [authenticated] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
        && /\/emby\/Users\/authenticatebyname$/iu.test(new URL(response.url()).pathname)
        && response.request().method() === 'POST').then(async response => {
          assert.equal(response.status(), 200);
          const body = await response.json();
          fixture!.secrets.add(body.AccessToken);
          report.authentication = { userId: body.User.Id, serverId: body.ServerId, sessionId: body.SessionInfo.Id,
            request: requestPath(response.url()), contentType: response.request().headers()['content-type'] };
          return body;
        }),
      loginForm.locator('button[type="submit"]').click(),
    ]);
    assert.equal(authenticated.User.Id, fixture.userId);
    assert.equal(authenticated.User.Configuration.IntroSkipMode, 'None');
    assert.equal(authenticated.User.Configuration.ResumeRewindSeconds, 0);
    assert.equal(authenticated.ServerId, fixture.source.serverId);
    await page.waitForURL(/#.*\/home(?:[?]|$)/u);
    await waitForKeepAlive(0);
    report.steps.push('password-login', 'home', 'authenticated-websocket');
    const capabilityDeadline = Date.now() + 30000;
    while (!report.capabilities.some(request => request.method === 'POST')
      || !report.userSettings.some(request => request.method === 'GET')) {
      assert.ok(Date.now() < capabilityDeadline, 'The real client must finish reporting capabilities and loading user settings.');
      await delay(100);
    }
    await Promise.all(resourceChecks);
    assert.ok(report.capabilities.some(request => request.method === 'POST' && request.status === 204));
    assert.ok(report.userSettings.some(request => request.method === 'GET' && request.status === 200));
    await page.screenshot({ path: path.join(output, 'home.png'), fullPage: true });
    const infoRequests = report.requests.filter(request => request.origin === fixture!.origin && /\/System\/Info$/iu.test(request.path));
    assert.ok(infoRequests.some(request => request.status === 200), 'The real client must consume private System Info.');
    const discovery = report.requests.filter(request => request.origin === fixture!.origin && /\/web\/(?:manifest\.json|index\.html|strings\/en-US\.json)$/iu.test(request.path));
    assert.equal(new Set(discovery.filter(request => request.status === 200).map(request => request.path)).size, 3);
    const devices = (await fixture.application.store.run((db) => db.rows('Devices', { where: { UserId: nativeGuid(fixture!.userId) } })) as Array<{ AppName: unknown; AppVersion: unknown; DeviceName: unknown }>);
    assert.equal(fixtureValue(devices, "length"), 1);
    assert.equal(devices[0].AppName, 'Emby Web');
    assert.equal(devices[0].AppVersion, web.receipt.version);
    report.device = { appName: devices[0].AppName, appVersion: devices[0].AppVersion, deviceName: devices[0].DeviceName };
    const advertised = report.capabilities.find(request => request.status === 204)!.supportedCommands;
    assert.ok(Array.isArray(advertised) && advertised.every(name => typeof name === 'string') && advertised.includes('SetShuffle'));
    for (const client of ['Emby Web', 'Jellyfin Web'] as const) {
      const sessionsResponse = await fixture.administratorRequest(client === 'Emby Web' ? '/emby/Sessions' : '/Sessions', { client });
      assert.equal(sessionsResponse.status, 200);
      const session = (await sessionsResponse.json()).find((session: { Id: unknown }) => session.Id === authenticated.SessionInfo.Id);
      const expected: string[] = client === 'Emby Web' ? advertised : advertised.map(name => name === 'SetShuffle' ? 'SetShuffleQueue' : name);
      assert.deepEqual(session.SupportedCommands, expected);
      assert.deepEqual(session.Capabilities.SupportedCommands, expected);
    }
    const socketCount = report.sockets.length;
    const reconnected = page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
      && /\/System\/Info$/iu.test(new URL(response.url()).pathname)
      && new URL(response.url()).searchParams.has('api_key') && response.status() === 200);
    await page.reload();
    const savedInfo = await (await reconnected).json();
    assert.equal(savedInfo.Id, fixture.source.serverId);
    assert.equal(savedInfo.ProductName, 'MediaManager');
    assert.equal(savedInfo.Version, '4.9.5.0');
    await page.waitForURL(/#.*\/home(?:[?]|$)/u);
    await waitForKeepAlive(socketCount);
    assert.equal(await page.locator('.txtUserName:visible').count(), 0);
    report.steps.push('stored-token-info-readback', 'authenticated-reload-and-websocket-reconnect');
    if (scenario === 'music') {
      await playSong(page, fixture, waitForView, report.steps);
      await editAudioPlaylist(page, fixture, waitForView, report.steps);
    } else if (scenario === 'spoken') {
      await playSpokenBook(page, fixture, waitForView, report.steps, updates);
    } else if (scenario === 'series') {
      await playSeries(page, fixture, waitForView, report.steps);
    } else if (scenario === 'recommendations') {
      const movies = await watchAndFavorite(fixture);
      const visible = (text: string) => page!.getByText(text, { exact: true }).filter({ visible: true }).first();
      await visible('Web Movies').waitFor();
      await waitForView();
      await visible('Web Movies').click();
      await page.waitForURL(/\/videos(?:[?/]|$)/iu);
      await visible(movies.next.Name).waitFor();
      await waitForView();
      const { next, card, headings } = await browseRecommendations(page, fixture, movies, 'Emby');
      report.steps.push(...headings);
      const [playback] = await Promise.all([page.waitForResponse(row => {
        const url = new URL(row.url());
        return url.origin === fixture!.origin && row.request().method() === 'POST' &&
          url.pathname.toLowerCase() === '/emby/items/' + next.Id.toLowerCase() + '/playbackinfo';
      }), card.click()]);
      assert.equal(playback.status(), 200);
      assert.ok((await playback.json()).MediaSources.length);
      await waitForView();
      report.steps.push('suggested-film-playback-info');
    } else if (scenario === 'users') {
      assert.equal(authenticated.User.Policy.IsAdministrator, true);
      await createViewerFromTemplate(page, fixture, waitForView, report.steps);
    } else if (scenario === 'identification') {
      assert.equal(authenticated.User.Policy.IsAdministrator, true);
      await identifyMovie(page, fixture, waitForView, report.steps);
    } else if (scenario === 'metadata') {
      assert.equal(authenticated.User.Policy.IsAdministrator, true);
      await editMovie(page, fixture, waitForView, report.steps);
    } else if (administrator) {
      assert.equal(authenticated.User.Policy.IsAdministrator, true);
      await waitForView();
      await verifyTranscoding(page, fixture, output);
      report.steps.push('transcoding-editor', 'native-configuration-readback', 'transcoding-reload');
      await waitForView();
      await verifyGuideEditor(page, fixture, output);
      report.steps.push('xmltv-setup', 'xmltv-reopen', 'xmltv-update-and-native-readback');
      await waitForView();
      verifiedRejections = await verifyRecordingDestination(page, fixture, waitForView);
      report.steps.push('dvr-folder-selected', 'dvr-folder-reopened', 'dvr-folder-validation-and-clear');
    } else {
      const home = page.url();
      const visible = (text: string) => page!.getByText(text, { exact: true }).filter({ visible: true }).first();
      // The socket reconnects before the home controller finishes routing.
      // Its last navigation can discard the first settings click after reload.
      const homeReady = async () => {
        await visible('Web feature').waitFor();
        await waitForView();
      };
      await homeReady();
      report.steps.push('reconnected-home-media');
      await page.locator('.headerSettingsButton:visible').click();
      await page.getByText('App Settings', { exact: true }).filter({ visible: true }).click();
      await page.locator('.view:visible').getByText('Display', { exact: true }).click();
      const toggle = page.locator('input[data-settingmethod="enableAutoFolderJumpThrough"]:visible');
      await toggle.waitFor({ state: 'visible' });
      const initial = await toggle.isChecked();
      const [saved] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
          && /\/usersettings\/[^/]+\/Partial$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'POST'),
        toggle.locator('..').click(),
      ]);
      assert.equal(saved.status(), 204);
      assert.equal(await toggle.isChecked(), !initial);
      const settings = await fixture.application.displayPreferences.getUserSettings(fixture.userId);
      assert.equal(settings.get('enableAutoFolderJumpThrough'), String(!initial));
      report.steps.push('visible-display-setting-save', 'postgres-setting-readback');
      // The form mounts before hydration and background traffic can continue
      // while it is usable. Observe this reload's account and socket instead.
      const reloadSettings = async (display = false) => {
        const previous = report.sockets.length;
        const views = display ? page!.waitForResponse(response => new URL(response.url()).origin === fixture!.origin
          && /\/Views$/iu.test(new URL(response.url()).pathname) && response.request().method() === 'GET') : undefined;
        const [response] = await Promise.all([page!.waitForResponse(response => {
          const url = new URL(response.url());
          return url.origin === fixture!.origin && response.request().method() === 'GET'
            && url.pathname.toLowerCase() === '/emby/usersettings/' + fixture!.userId.toLowerCase();
        }), page!.reload(), views]);
        assert.equal(response.status(), 200);
        assert.equal(await response.finished(), null);
        if (views) assert.equal(await (await views).finished(), null);
        await waitForKeepAlive(previous);
      };
      await reloadSettings(true);
      await toggle.waitFor({ state: 'visible' });
      await page.waitForFunction(expected =>
        document.querySelector<HTMLInputElement>('input[data-settingmethod="enableAutoFolderJumpThrough"]')?.checked === expected, !initial);
      assert.equal(await toggle.isChecked(), !initial);
      report.steps.push('setting-reload-readback');
      await page.screenshot({ path: path.join(output, 'settings.png'), fullPage: true });
      const responseFor = (path: RegExp, method = 'POST'): Promise<Response> => page!.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === fixture!.origin && response.request().method() === method && path.test(url.pathname);
      });
      const returnHome = async () => {
        await waitForView();
        await page!.goto(home);
        await homeReady();
      };
      await returnHome();
      await page.locator('.headerSettingsButton:visible').click();
      await visible('App Settings').click();
      await visible('Subtitles').click();
      // The unmodified form mounts an unchecked input, then loads the user's
      // configuration. Act only once the visible switch shows the login value.
      const before = authenticated.User.Configuration.RememberSubtitleSelections;
      assert.equal(before, true);
      const remember = page.locator('.chkRememberSubtitles:visible');
      await page.locator('.chkRememberSubtitles:visible:checked').waitFor();
      const [partial] = await Promise.all([responseFor(/\/Configuration\/Partial$/iu), remember.locator('..').click()]);
      assert.equal(partial.status(), 204);
      assert.equal(partial.request().postDataJSON().RememberSubtitleSelections, !before);
      assert.equal(await remember.isChecked(), !before);
      const reloaded = await fixture.administratorRequest(`/Users/${fixture.userId}`);
      assert.equal((await reloaded.json()).Configuration.RememberSubtitleSelections, !before);
      report.steps.push('user-preference-partial-readback');
      await returnHome();
      await page.locator('.headerSettingsButton:visible').click();
      await visible('App Settings').click();
      // Both the application and personal settings contain a Playback button.
      const personal = page.locator('.view:visible .navDrawerItemsContainer:visible')
        .filter({ has: page.getByText('Subtitles', { exact: true }) });
      await personal.getByText('Playback', { exact: true }).click();
      await page.waitForURL(/\/settings\/playback\.html(?:[?]|$)/iu);
      const rewind = page.locator('.selectResumeRewind:visible'), intro = page.locator('.selectIntroSkip:visible');
      const selectPreference = async (control: typeof rewind, value: string) => {
        const [saved] = await Promise.all([responseFor(/\/Configuration\/Partial$/iu), control.selectOption(value)]);
        assert.equal(saved.status(), 204);
      };
      await selectPreference(rewind, '15');
      await selectPreference(intro, 'ShowButton');
      await reloadSettings();
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('.selectResumeRewind')?.value === '15'
        && document.querySelector<HTMLSelectElement>('.selectIntroSkip')?.value === 'ShowButton');
      await selectPreference(intro, 'None');
      report.steps.push('rewind-intro-save-and-reload');
      await returnHome();
      await visible('Web Movies').click();
      await page.waitForURL(/\/videos(?:[?/]|$)/iu);
      await visible('Web feature').waitFor();
      report.steps.push('home-movie-library-browse');
      await returnHome();
      await visible('Search').click();
      const [types, hits] = await Promise.all([
        responseFor(/\/ItemTypes$/iu, 'GET'),
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.origin === fixture!.origin && /\/Items$/iu.test(url.pathname) && url.searchParams.get('SearchTerm') === 'Web feature';
        }),
        page.locator('.searchfields-txtSearch:visible').first().fill('Web feature'),
      ]);
      assert.equal(types.status(), 200);
      assert.equal(hits.status(), 200);
      assert.ok((await types.json()).Items.some((item: { Name: string }) => item.Name === 'Movie'));
      const [details] = await Promise.all([responseFor(/\/PlaybackInfo$/iu), visible('Web feature').click()]);
      assert.equal(details.status(), 200);
      assert.ok((await details.json()).MediaSources.length);
      const movieId = new URL(details.url()).pathname.split('/').at(-2);
      assert.ok(movieId && /^[\da-f-]+$/iu.test(movieId));
      await waitForView();
      report.steps.push('search-and-item-types', 'detail-playback-info');
      for (const [selector, resource, field] of [['.btnUserRating', 'FavoriteItems', 'IsFavorite'], ['.btnPlaystate', 'PlayedItems', 'Played']] as const) {
        for (const enable of [true, false]) {
          const since = updates.length;
          const [change]: [Response, void] = await Promise.all([responseFor(new RegExp(`/${resource}/${movieId}${enable ? '' : '/Delete'}$`, 'iu')),
            page.locator(selector + ':visible').first().click()]);
          assert.equal(change.status(), 200);
          assert.equal((await fixture.savedUserData(movieId))[0][field], enable);
          // Both buttons react to a whole user data snapshot. The client also
          // updates them optimistically, so wait for each server acknowledgement
          // before starting an edit that the previous snapshot could overwrite.
          const deadline = Date.now() + 30000;
          while (!updates.slice(since).some(row => row.user === compact(fixture!.userId)
            && row.item === compact(movieId) && row[field] === enable)) {
            assert.ok(Date.now() < deadline, 'Missing UserDataChanged for ' + field + '=' + enable);
            await delay(50);
          }
          await page.locator(selector + '[data-' + field.toLowerCase() + '="' + enable + '"]:visible').first().waitFor();
        }
      }
      report.steps.push('favorite-watched-set-and-undo');
      await waitForView();
      const [playing, progress] = await Promise.all([responseFor(/\/Sessions\/Playing$/iu), responseFor(/\/Sessions\/Playing\/Progress$/iu),
        page.locator('.btnMainPlay:visible').first().click(),
        page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
          !video.paused && !video.error && video.videoWidth > 0 && video.readyState >= 2 && video.currentTime >= 3))]);
      assert.equal(playing.status(), 204);
      assert.equal(progress.status(), 204);
      const streamRequest = report.requests.find(entry => entry.origin === fixture!.origin && entry.method === 'GET'
        && /^\/emby\/Videos\/[^/]+\/stream\.mp4$/iu.test(entry.path) && (entry.status === 200 || entry.status === 206));
      assert.ok(streamRequest, 'The unmodified client must read the static original under its Emby server base.');
      for (const key of ['Static', 'mediaSourceId', 'deviceId', 'api_key', 'Tag']) assert.ok(streamRequest.queryKeys.includes(key), key);
      report.steps.push('authenticated-emby-original');
      await hoverTimeline(page, fixture, movieId);
      report.steps.push('decoded-seek-preview');
      await page.locator('video').first().evaluate((element: HTMLVideoElement) => { element.currentTime = 35; });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
        !video.paused && video.readyState >= 2 && video.currentTime >= 36));
      const [stopped] = await Promise.all([responseFor(/\/Sessions\/Playing\/Stopped$/iu), page.goBack()]);
      assert.equal(stopped.status(), 204);
      report.steps.push('decoded-original-video', 'playback-progress-and-stop');
      const position = Number((await fixture.savedUserData(movieId))[0].PlaybackPositionTicks) / 10_000_000;
      assert.ok(position >= 34 && position < 60, `Expected saved progress near the seek position, received ${position}`);
      await page.locator('.btnResume:visible').first().waitFor();
      await waitForView();
      const [resumed] = await Promise.all([responseFor(/\/Sessions\/Playing$/iu), page.locator('.btnResume:visible').first().click()]);
      assert.equal(resumed.status(), 204);
      await page.waitForFunction(expected => Array.from(document.querySelectorAll('video')).some(video =>
        !video.paused && video.readyState >= 2 && video.videoWidth > 0 && Math.abs(video.currentTime - expected) < 3), position - 15);
      const [secondStop] = await Promise.all([responseFor(/\/Sessions\/Playing\/Stopped$/iu), page.goBack()]);
      assert.equal(secondStop.status(), 204);
      report.steps.push('decoded-resume-with-fifteen-second-rewind');
      await page.locator('.btnResume:visible').first().waitFor();
      await waitForView();
      const newPassword = randomUUID();
      fixture.secrets.add(newPassword);
      const profile = new URL(home);
      profile.hash = `!/settings/profile.html?serverId=${fixture.source.serverId}&userId=${fixture.userId}`;
      await page.goto(profile.href);
      await page.locator('.txtNewPassword:visible').fill(newPassword);
      await page.locator('.txtNewPasswordConfirm:visible').fill(newPassword);
      assert.equal(await page.locator('.txtCurrentPassword:visible').count(), 0);
      const [passwordChange] = await Promise.all([responseFor(/\/Users\/[^/]+\/Password$/iu), visible('Save Password').click()]);
      assert.equal(passwordChange.status(), 204);
      report.steps.push('profile-password-change');
    }
    await Promise.all(resourceChecks);
    assert.deepEqual(report.infoErrors, []);
    assert.deepEqual(report.externalScriptErrors, []);
    assertWebObservationsClean({
      fixture: { origin: fixture.origin, errors: fixture.errors.filter((_, index) => !verifiedRejections.has(index)) },
      client, pageErrors: report.pageErrors, requests: report.requests,
      ...embyRegistrationPolicy(report.requests, report.consoleErrors),
    });
    assert.ok(report.sockets.every(socket => socket.errors.length === 0));
  } catch (error) {
    failure = error;
    report.failure = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') };
    if (page) {
      report.failure.url = page.url();
      report.failure.visibleText = await page.locator('body').innerText().catch(() => 'Unavailable');
      await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true,
        mask: [page.locator('input[type="password"]'), page.locator('.txtUserName')] }).catch(error => { report.screenshotError = error.message; });
    }
  } finally {
    if (client) report.resources = Object.fromEntries(client.resources);
    for (const [name, resource] of [['browser', browser], ['client', client], ['production-instance-and-schema', fixture]] satisfies [unknown, unknown][]) {
      if (!resource) continue;
      try { await resource.close(); report.cleanup.push({ name, closed: true }); }
      catch (error) { report.cleanup.push({ name, closed: false, error: failureProperty(error, 'message') }); failure ??= error; }
    }
    await Promise.all(resourceChecks);
    if (report.infoErrors.length) failure ??= new Error(report.infoErrors.join('\n'));
    if (report.externalScriptErrors.length) failure ??= new Error(report.externalScriptErrors.join('\n'));
    report.clientErrors = client?.errors ?? [];
    report.runtimeErrors = fixture?.errors ?? [];
    report.runtimeDiagnostics = preparation.runtimeErrors?.map(entry => ({
      phase: failureProperty(entry, 'phase'), name: failureProperty(entry, 'name'), code: failureProperty(entry, 'code'),
      stack: failureProperty(entry, 'stack'),
    }));
    await writeFile(path.join(output, 'report.json'), sanitize(JSON.stringify(report, null, 2)) + '\n');
  }
  if (failure) throw new Error(sanitize((failureProperty(failure, 'message') as string)));
}
