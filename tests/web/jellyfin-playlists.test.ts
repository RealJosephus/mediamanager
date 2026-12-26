import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { installLyricSource } from './fixtures/dashboard/timed-text.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

interface Song { Id: string; Name: string; RunTimeTicks: number; PlaylistItemId?: string }
interface PlayReport {
  ItemId: string; PlaylistItemId: string; PositionTicks: number;
  NowPlayingQueue: Array<{ Id: string; PlaylistItemId: string }>;
}

function parameter(url: URL, name: string) {
  return [...url.searchParams].find(([key]) => key.toLowerCase() === name)?.[1];
}

async function openMusic(t: TestContext, byGenre = false, cast = false) {
  const name = 'Evening programme';
  const genreName = 'Chamber music';
  let step = 'scan music and prepare the library', playlistId = '', genreId = '', albumId = '';
  const calls: Array<{ path: string; status: number; parent?: string; item?: string; position?: number }> = [];
  const order: Song[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, playlistId, order: order.map(row => row.Id), calls })));
  const frames: Array<{ PlayCommand: string; ItemIds: string[]; ControllingUserId: string }> = [];
  const { fixture, page, check, signIn, userRequest } = await administrator(t, async server => {
    const tracks = await server.administratorRequest('/Items?Recursive=true&IncludeItemTypes=Audio&Fields=MediaSources'
      + (cast ? '&SortBy=SortName&SortOrder=Ascending' : ''));
    assert.equal(tracks.status, 200);
    const songs: Song[] = (await tracks.json()).Items;
    assert.equal(songs.length, 2);
    const [first, second] = songs;
    assert.ok(first && second && first.Id !== second.Id);
    assert.ok(songs.every(song => Number(song.RunTimeTicks) > 50_000_000));
    if (byGenre) {
      // The Web genres tab requests MusicAlbum. The mix itself enumerates
      // Audio. Exercise both scopes using the same actual scanned release.
      step = 'edit the genre of the album and both tracks';
      const albums = await server.administratorRequest('/Items?Recursive=true&IncludeItemTypes=MusicAlbum');
      assert.equal(albums.status, 200);
      const releases: Array<{ Id: string }> = (await albums.json()).Items;
      assert.equal(releases.length, 1);
      albumId = releases[0]!.Id;
      for (const itemId of [...songs, ...releases].map(item => item.Id)) {
        const path = '/Items/' + itemId;
        const item = await server.administratorRequest(path);
        assert.equal(item.status, 200);
        const detail = await item.json();
        const saved = await server.administratorRequest(path, { method: 'POST',
          body: { ...detail, Genres: [genreName], LockedFields: [...new Set([...(detail.LockedFields ?? []), 'Genres'])] } });
        assert.equal(saved.status, 204);
        const updated = await server.administratorRequest(path);
        assert.equal(updated.status, 200);
        assert.deepEqual((await updated.json()).Genres, [genreName]);
      }
      // The named MusicGenre is created by post-scan maintenance after the track edits.
      step = 'index the new music genre';
      await server.refreshLibrary();
      const indexed = await server.administratorRequest('/MusicGenres?UserId=' + server.userId + '&IncludeItemTypes=Audio');
      assert.equal(indexed.status, 200);
      const names: Pick<Song, 'Id' | 'Name'>[] = (await indexed.json()).Items;
      const named = names.find(row => row.Name === genreName);
      assert.ok(named, JSON.stringify(names.map(row => row.Name)));
      genreId = named.Id;
      const albumGenres = await server.administratorRequest('/MusicGenres?UserId=' + server.userId + '&IncludeItemTypes=MusicAlbum');
      assert.equal(albumGenres.status, 200);
      assert.ok((await albumGenres.json()).Items.some((row: { Id: string }) => row.Id === genreId));
      order.push(...songs);
      return;
    }
    // Reverse the repository order, then repeat the opener. Editing exposes
    // all three links. Folder playback keeps one row per distinct song.
    order.push(second, first, second);
    const created = await server.administratorRequest('/Playlists', { method: 'POST',
      body: { Name: name, MediaType: 'Audio', UserId: server.userId, Ids: order.map(row => row.Id), IsPublic: false } });
    assert.equal(created.status, 200);
    playlistId = (await created.json()).Id;
    assert.match(playlistId, /^[a-f0-9]{32}$/iu);
  }, byGenre ? 'album' : 'concert', tab => {
    if (cast) tab.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.MessageType === 'Play') frames.push(message.Data);
    }));
    tab.on('response', response => {
      const url = new URL(response.url()), request = response.request();
      if (request.method() !== 'OPTIONS' && /^\/(?:Playlists\/|Sessions\/Playing|Audio\/|(?:Users\/[^/]+\/)?Items(?:\/|$))/iu.test(url.pathname)) {
        const report = request.method() === 'POST' && /^\/Sessions\/Playing/iu.test(url.pathname)
          ? request.postDataJSON() as PlayReport : undefined;
        calls.push({ path: url.pathname, status: response.status(), parent: parameter(url, 'parentid'),
          item: report?.ItemId, position: report?.PositionTicks });
      }
    });
  });
  const paint = () => page.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const delivered = (path: string, method = 'GET', match = (_url: URL) => true) =>
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname.toLowerCase() === path.toLowerCase()
        && response.request().method() === method && match(url);
    });

  let receiver: { page: Page; sessionId: string; deviceId: string } | undefined;
  if (cast) {
    step = 'select a second signed-in music player';
    receiver = await signIn(fixture.username, fixture.password, fixture.userId, true);
    await receiver.page.locator('#indexPage a[aria-label="Universal Audio"]').waitFor();
    const [sessions] = await Promise.all([delivered('/Sessions'),
      page.getByRole('button', { name: 'Cast to Device', exact: true }).click()]);
    assert.equal(sessions.status(), 200);
    const rows: Array<{ Id: string; DeviceId: string; DeviceName: string; Client: string;
      SupportsRemoteControl: boolean; PlayableMediaTypes: string[] }> = await sessions.json();
    const target = rows.find(row => row.Id === receiver!.sessionId);
    assert.ok(target?.SupportsRemoteControl);
    assert.equal(target.DeviceId, receiver.deviceId);
    assert.ok(target.PlayableMediaTypes.includes('Audio'));
    const label = target.DeviceName + ' - ' + target.Client;
    await page.locator('#app-remote-play-menu:visible').getByRole('menuitem').filter({ hasText: label }).click();
    await page.locator('button[aria-controls="app-remote-play-active-menu"]:visible').waitFor();
  }
  step = 'open the music library';
  const music = page.locator('#indexPage a[aria-label="Universal Audio"]');
  await music.waitFor();
  await paint();
  await music.click();
  await page.locator('button[aria-controls="library-view-menu"]').click();
  if (byGenre) {
    step = 'open the music genre menu';
    const [listed] = await Promise.all([
      delivered('/Genres', 'GET', url => !!parameter(url, 'parentid')),
      page.getByRole('menuitem', { name: 'Genres', exact: true }).click(),
    ]);
    assert.equal(listed.status(), 200);
    const genres: Array<{ Name: string; Id: string; Type: string }> = (await listed.json()).Items;
    const genre = genres.find(row => row.Name === genreName);
    assert.ok(genre, JSON.stringify(genres.map(row => [row.Type, row.Name])));
    assert.equal(genre.Type, 'MusicGenre');
    assert.equal(genre.Id, genreId);
    // The modern Genres tab groups album cards under the genre heading.
    // Its Instant Mix action belongs to the genre detail route.
    const section = page.locator('.verticalSection:visible').filter({
      has: page.getByRole('heading', { name: genreName, exact: true }),
    });
    await section.locator('.card[data-id="' + albumId + '"]:visible').waitFor();
    step = 'open the listed music genre in the original detail view';
    const url = new URL(page.url());
    url.hash = '/details?id=' + genre.Id + '&serverId=' + fixture.source.serverId;
    await page.goto(url.href);
    const details = page.locator('#itemDetailPage:visible');
    await details.locator('.nameContainer').filter({ hasText: genreName }).waitFor();
    await details.locator('.btnInstantMix:visible').waitFor();
    await paint();
    return { fixture, page, check, signIn, userRequest, playlistId, genreId, order, calls, details, paint, delivered, receiver, frames,
      progress(value: string) { step = value; } };
  }
  step = 'open playlist in the music library';
  await page.getByRole('menuitem', { name: 'Playlists', exact: true }).click();
  const link = page.locator('.card[data-id="' + playlistId + '"]:visible .cardText a').first();
  await link.waitFor();
  await paint();
  const [members] = await Promise.all([delivered('/Playlists/' + playlistId + '/Items'), link.click()]);
  assert.equal(members.status(), 200);
  const links: Song[] = (await members.json()).Items;
  assert.deepEqual(links.map(row => row.Id), order.map(row => row.Id));
  assert.deepEqual(links.map(row => row.PlaylistItemId), order.map(row => row.Id));
  const details = page.locator('#itemDetailPage:visible');
  await details.locator('.nameContainer').filter({ hasText: name }).waitFor();
  await details.locator('#childrenContent .listItem').nth(2).waitFor();
  await paint();
  return { fixture, page, check, signIn, userRequest, playlistId, genreId, order, calls, details, paint, delivered, receiver, frames,
    progress(value: string) { step = value; } };
}

test('Jellyfin Web honors an ordinary listener’s private playlist grant when moving and removing linked songs', { timeout: 240000 }, async t => {
  const { fixture, check, signIn, userRequest: owner, playlistId, order, progress } = await openMusic(t);
  const path = '/Playlists/' + playlistId;
  const password = randomUUID();
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Listener', Password: password } });
  assert.equal(created.status, 200);
  const listener = await created.json();
  assert.equal(listener.Policy.IsAdministrator, false);
  const grant = path + '/Users/' + listener.Id;
  // The imported administrator created this private list for the browser
  // account. Only the owner sees it and can publish shares.
  const hidden = await fixture.administratorRequest(grant, { method: 'POST', body: { CanEdit: true } });
  assert.equal(hidden.status, 404);
  assert.equal(await hidden.text(), 'Playlist not found');
  const ids = order.map(song => song.Id);
  const linked = path + '/Items';
  const rows = (page: Page) => page.locator('#itemDetailPage:visible #childrenContent .listItem');
  const response = (page: Page, route: string, method = 'GET') => page.waitForResponse(r => {
    const url = new URL(r.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === route.toLowerCase() && r.request().method() === method;
  });
  async function visit(edit: boolean) {
    progress('open the shared playlist with edit permission ' + edit);
    const updated = await owner(grant, { method: 'POST', body: { CanEdit: edit } });
    assert.equal(updated.status, 204);
    const { page, userRequest } = await signIn(listener.Name, password, listener.Id);
    await page.locator('#indexPage a[aria-label="Universal Audio"]').click();
    await page.locator('button[aria-controls="library-view-menu"]').click();
    await page.getByRole('menuitem', { name: 'Playlists', exact: true }).click();
    const link = page.locator('.card[data-id="' + playlistId + '"]:visible .cardText a').first();
    const [access, content] = await Promise.all([response(page, grant), response(page, linked), link.click()]);
    assert.equal(access.status(), 200);
    assert.deepEqual(await access.json(), { UserId: listener.Id, CanEdit: edit });
    assert.equal(content.status(), 200);
    assert.deepEqual((await content.json()).Items.map((item: Song) => item.Id), ids);
    await rows(page).nth(2).waitFor();
    assert.equal(await rows(page).locator('.listViewDragHandle').count(), edit ? 3 : 0);
    return { page, userRequest };
  }
  const { page: reader } = await visit(false);
  const more = (page: Page, index: number) => rows(page).nth(index).locator('button.listItemButton:has(.more_vert)').click();
  await more(reader, 1);
  await reader.locator('button[data-id="playallfromhere"]:visible').waitFor();
  assert.equal(await reader.locator('button[data-id="removefromplaylist"]:visible').count(), 0);
  await reader.keyboard.press('Escape');
  const { page: editor, userRequest: readerRequest } = await visit(true);
  const single = ids[1]!, repeated = ids[0]!;
  async function edit(index: number, command: string, route: string, expected: string[]) {
    progress('edit linked songs using ' + command);
    await more(editor, index);
    const [write, read] = await Promise.all([
      response(editor, route, command === 'removefromplaylist' ? 'DELETE' : 'POST'), response(editor, linked),
      editor.locator('button[data-id="' + command + '"]:visible').click()
    ]);
    assert.equal(write.status(), 204);
    if (command === 'removefromplaylist') assert.equal(parameter(new URL(write.url()), 'entryids'), repeated);
    assert.equal(read.status(), 200);
    assert.deepEqual((await read.json()).Items.map((song: Song) => song.Id), expected);
    await editor.waitForFunction(result => {
      const current = Array.from(document.querySelectorAll('#itemDetailPage #childrenContent .listItem'));
      return result.length === current.length && current.every((item, i) => item.getAttribute('data-id') === result[i]);
    }, expected);
  }
  await edit(1, 'movetobottom', linked + '/' + single + '/Move/2', [repeated, repeated, single]);
  await edit(2, 'movetotop', linked + '/' + single + '/Move/0', [single, repeated, repeated]);
  // Jellyfin addresses playlist links by media ID. Removing one ID removes
  // both copies. Emby occurrence commands have a different contract.
  await edit(1, 'removefromplaylist', linked, [single]);
  progress('verify owner readback and revoke sharing');
  const saved = await owner(linked);
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).Items.map((song: Song) => song.Id), [single]);
  assert.equal((await owner(grant, { method: 'DELETE' })).status, 204);
  const shares = await owner(path + '/Users');
  assert.equal(shares.status, 200);
  assert.deepEqual(await shares.json(), []);
  const revoked = await readerRequest(linked);
  assert.equal(revoked.status, 404);
  assert.equal(await revoked.text(), 'Playlist not found');
  check({ playlistId, ids, listener: listener.Id });
});

test('Jellyfin Web casts a playlist folder and the second browser decodes both songs in native remote sort order', { timeout: 240000 }, async t => {
  const { fixture, page, check, playlistId, order, details, delivered, receiver, frames, progress } = await openMusic(t, false, true);
  assert.ok(receiver);
  const target = receiver.page;
  t.after(() => t.diagnostic(JSON.stringify({ frames })));
  // SessionManager.TranslateItemForPlayback expands a folder using SortName.
  // Local playback uses Items?ParentId instead and preserves the link order.
  const sorted = [order[1]!, order[0]!];
  assert.deepEqual(sorted.map(row => row.Name), ['Evening Overture', 'Universal Audio Fixture']);
  const expected = sorted.map(row => row.Id);
  const reports = (event: string, id: string) => target.waitForResponse(response => {
    const url = new URL(response.url()), request = response.request();
    return url.origin === fixture.origin && url.pathname.toLowerCase() === '/sessions/playing' + event
      && request.method() === 'POST' && request.postDataJSON()?.ItemId === id
      && (!event || Number(request.postDataJSON().PositionTicks) >= order.find(row => row.Id === id)!.RunTimeTicks * 0.9);
  });
  progress('cast the playlist through the selected player');
  const [sent, start] = await Promise.all([
    delivered('/Sessions/' + receiver.sessionId + '/Playing', 'POST'),
    reports('', expected[0]!),
    details.locator('.btnPlay:visible').click(),
  ]);
  assert.equal(sent.status(), 204);
  assert.equal(parameter(new URL(sent.url()), 'playcommand'), 'PlayNow');
  assert.equal(parameter(new URL(sent.url()), 'itemids'), playlistId);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.PlayCommand, 'PlayNow');
  assert.equal(frames[0]!.ControllingUserId, fixture.userId);
  assert.deepEqual(frames[0]!.ItemIds, expected);
  const queue = (start.request().postDataJSON() as PlayReport).NowPlayingQueue;
  assert.deepEqual(queue.map(row => row.Id), expected);
  assert.equal(new Set(queue.map(row => row.PlaylistItemId)).size, 2);
  let current = start;
  for (const [index, id] of expected.entries()) {
    progress('observe remote decoding and completion of recording ' + (index + 1));
    assert.equal(current.status(), 204);
    const started = current.request().postDataJSON() as PlayReport;
    assert.equal(started.PlaylistItemId, queue[index]!.PlaylistItemId);
    assert.deepEqual(started.NowPlayingQueue, queue);
    const [ended, next] = await Promise.all([
      reports('/stopped', id), index === 0 ? reports('', expected[1]!) : undefined,
      target.waitForFunction(path => {
        const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
        return audio?.currentSrc && !audio.error && audio.readyState >= 2 && !audio.paused && audio.currentTime > 0
          && new URL(audio.currentSrc).pathname.toLowerCase() === path;
      }, '/audio/' + id.toLowerCase() + '/universal'),
    ]);
    assert.equal(ended.status(), 204);
    assert.ok(Number(ended.request().postDataJSON().PositionTicks) >= sorted[index]!.RunTimeTicks * 0.9);
    assert.equal(await page.locator('audio.mediaPlayerAudio').evaluateAll(nodes =>
      nodes.some(value => value instanceof HTMLAudioElement && !value.paused)), false);
    const saved = await fixture.savedUserData(id) as Array<{ PlayCount: number; Played: boolean }>;
    assert.ok(saved.length && saved.every(row => row.PlayCount === 1 && row.Played));
    if (next) current = next;
  }
  check({ playlistId, expected, queue, frames });
});

test('Jellyfin Web manages timed lyrics from the selected playlist member', { timeout: 240000 }, async t => {
  const { fixture, page, check, playlistId, order, details, paint, delivered, progress } = await openMusic(t);
  const song = order[1]!, path = '/Audio/' + song.Id + '/Lyrics';
  const editor = page.locator('.lyricsEditorDialog:visible');
  async function edit() {
    const row = details.locator('#childrenContent .listItem[data-id="' + song.Id + '"]');
    await row.waitFor();
    await paint();
    await row.locator('button.listItemButton:has(.more_vert)').click();
    const [lyrics] = await Promise.all([delivered(path), page.locator('button[data-id="editlyrics"]').click()]);
    await editor.waitFor();
    await paint();
    return lyrics;
  }
  progress('read a song without lyrics');
  const empty = await edit();
  assert.equal(empty.status(), 404);
  progress('search lyrics providers');
  const [results] = await Promise.all([
    delivered('/Audio/' + song.Id + '/RemoteSearch/Lyrics'), editor.locator('.btnSearchLyrics').click(),
  ]);
  assert.equal(results.status(), 200);
  assert.deepEqual(await results.json(), []);
  await editor.locator('.noSearchResults').waitFor();
  progress('upload timed lyrics');
  await editor.locator('.btnOpenUploadMenu').click();
  const form = page.locator('.uploadLyricsForm:visible');
  const text = '[00:00.50]Evening begins\n[00:02.30]The train is here\n';
  await form.locator('#uploadLyrics').setInputFiles({ name: 'evening.lrc', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await form.locator('#fldUpload').waitFor();
  const [uploaded] = await Promise.all([delivered(path, 'POST'), form.locator('button[type="submit"]').click()]);
  assert.equal(uploaded.status(), 200);
  const lines = (await uploaded.json()).Lyrics as Array<{ Text: string; Start: number }>;
  assert.deepEqual(lines.map(line => [line.Text, Number(line.Start)]), [['Evening begins', 5_000_000], ['The train is here', 23_000_000]]);
  await form.waitFor({ state: 'hidden' });
  await fixture.application.metadata!.drain();
  await editor.locator('.btnCancel').click();
  await editor.waitFor({ state: 'hidden' });
  progress('read the uploaded times and text from a fresh page');
  await page.reload();
  const reopened = await edit();
  assert.equal(reopened.status(), 200);
  assert.deepEqual((await reopened.json()).Lyrics, lines);
  await editor.locator('.currentLyrics').filter({ hasText: '[00:02.30] The train is here' }).waitFor();
  progress('delete and verify the missing lyric response');
  await editor.locator('.btnDeleteLyrics').click();
  const [removed, missing] = await Promise.all([delivered(path, 'DELETE'), delivered(path),
    page.locator('.btnOption.button-delete[data-id="ok"]').click()]);
  assert.equal(removed.status(), 204);
  assert.equal(missing.status(), 404);
  await editor.locator('.currentLyrics').getByText(/Evening begins/u).waitFor({ state: 'hidden' });
  assert.equal((await fixture.administratorRequest(path)).status, 404);
  progress('preview a matching release from a newly installed lyrics package');
  await installLyricSource(fixture);
  const remote = '/Audio/' + song.Id + '/RemoteSearch/Lyrics';
  const [lookup] = await Promise.all([delivered(remote), editor.locator('.btnSearchLyrics').click()]);
  assert.equal(lookup.status(), 200);
  const hits = await lookup.json() as Array<{ Id: string; ProviderName: string; Lyrics: { Metadata: {
    Title: string; Length: number; IsSynced: boolean;
  } } }>;
  assert.equal(hits.length, 1);
  const hit = hits[0]!;
  assert.equal(hit.ProviderName, 'Harbour Lyrics');
  assert.equal(hit.Lyrics.Metadata.Title, song.Name);
  assert.equal(hit.Lyrics.Metadata.Length, song.RunTimeTicks);
  assert.equal(hit.Lyrics.Metadata.IsSynced, true);
  const match = editor.locator('.lyricsResults .listItem').filter({ hasText: 'Port Ensemble - City scenes - ' + song.Name });
  await match.locator('.btnPreview').click();
  const preview = page.locator('.lyricsEditorDialog:visible:has(.lyricsPreview)');
  await preview.locator('.lyricsPreview').filter({ hasText: '[00:01.25] Harbour at noon' }).waitFor();
  assert.doesNotMatch(await preview.locator('.lyricsPreview').innerText(), /A single bell/u);
  await preview.locator('.btnCancel').click();
  await preview.waitFor({ state: 'hidden' });
  assert.equal((await fixture.administratorRequest(path)).status, 404);
  progress('download the full lyrics and read them after disabling the provider');
  const [download] = await Promise.all([delivered(remote + '/' + hit.Id, 'POST'), match.locator('.btnDownload').click()]);
  assert.equal(download.status(), 200);
  const full = (await download.json()).Lyrics as Array<{ Text: string; Start: number }>;
  assert.deepEqual(full.map(line => [line.Text, Number(line.Start)]), [['Harbour at noon', 12_500_000], ['A single bell', 42_500_000]]);
  await fixture.application.metadata!.drain();
  await editor.locator('.btnCancel').click();
  await editor.waitFor({ state: 'hidden' });
  await fixture.application.plugins.setEnabled('harbour-lyrics', false);
  assert.equal((await fixture.administratorRequest('/Providers/Lyrics/' + hit.Id)).status, 404);
  await page.reload();
  const saved = await edit();
  assert.equal(saved.status(), 200);
  assert.deepEqual((await saved.json()).Lyrics, full);
  await editor.locator('.currentLyrics').filter({ hasText: '[00:04.25] A single bell' }).waitFor();
  check({ playlistId, itemId: song.Id, lines: lines.length, downloadedLines: full.length }, new URL(empty.url()).pathname);
});

for (const mode of ['playlist', 'song', 'genre']) test(mode === 'genre'
  ? 'Jellyfin Web mixes a music genre from the library and decodes each song in server order'
  : mode === 'song'
  ? 'Jellyfin Web starts an instant mix at the selected song and decodes each result in server order'
  : 'Jellyfin Web plays a saved playlist in member order through the ordinary items endpoint', { timeout: 240000 }, async t => {
  const mix = mode !== 'playlist';
  const { fixture, page, check, playlistId, genreId, order, calls, details, delivered, progress } = await openMusic(t, mode === 'genre');

  progress(mix ? 'start an instant mix from the selected ' + mode : 'play the parent as a queue');
  // Capture before the player's target listener clears src. Automatic
  // advance can also report a second stop while reusing the audio element.
  const ended = await page.evaluateHandle(() => {
    const finished: Array<{ path: string; time: number; duration: number }> = [];
    document.addEventListener('ended', event => {
      const audio = event.target;
      if (audio instanceof HTMLAudioElement && audio.currentSrc && !audio.error) {
        finished.push({ path: new URL(audio.currentSrc).pathname.toLowerCase(), time: audio.currentTime, duration: audio.duration });
      }
    }, true);
    return finished;
  });
  const ready = (id: string) => page.waitForFunction(expected => {
    const audio = document.querySelector<HTMLAudioElement>('audio.mediaPlayerAudio');
    return !!audio?.currentSrc && !audio.error && audio.readyState >= 2 && !audio.paused && audio.currentTime > 0
      && new URL(audio.currentSrc).pathname.toLowerCase() === expected;
  }, '/audio/' + id.toLowerCase() + '/universal');
  const seed = genreId || order[1]!.Id;
  if (mix && !genreId) {
    const row = details.locator('#childrenContent .listItem[data-id="' + seed + '"]');
    await row.locator('button.listItemButton:has(.more_vert)').click();
  }
  const [children, start] = await Promise.all([
    mix ? delivered('/Items/' + seed + '/InstantMix') : page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && /\/Items$/iu.test(url.pathname)
        && response.request().method() === 'GET' && parameter(url, 'parentid') === playlistId;
    }),
    delivered('/Sessions/Playing', 'POST'),
    (genreId ? details.locator('.btnInstantMix:visible')
      : mix ? page.locator('button[data-id="instantmix"]') : details.locator('.btnPlay:visible')).click(),
  ]);
  assert.equal(children.status(), 200);
  if (mix) {
    const request = new URL(children.url());
    assert.equal(parameter(request, 'userid'), fixture.userId);
    assert.equal(parameter(request, 'limit'), '200');
  }
  const songs: Song[] = (await children.json()).Items;
  // A genre mix has no fixed first track. Verify the complete membership
  // before using the returned order for queue and decoder assertions.
  if (genreId) assert.deepEqual(songs.map(row => row.Id).sort(), order.map(row => row.Id).sort());
  const expected = (genreId ? songs : mix ? order.slice(1) : order.slice(0, 2)).map(row => row.Id);
  assert.deepEqual(songs.map(row => row.Id), expected);
  const queue = (start.request().postDataJSON() as PlayReport).NowPlayingQueue;
  assert.deepEqual(queue.map(row => row.Id), expected);
  assert.equal(new Set(queue.map(row => row.PlaylistItemId)).size, 2);
  let current = start;
  for (const [index, song] of songs.entries()) {
    progress('decode and finish track ' + (index + 1));
    assert.equal(current.status(), 204);
    const playing = current.request().postDataJSON() as PlayReport;
    assert.equal(playing.ItemId, song.Id);
    assert.equal(playing.PlaylistItemId, queue[index]!.PlaylistItemId);
    const [stop, next] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url()), request = response.request();
        return url.origin === fixture.origin && url.pathname.toLowerCase() === '/sessions/playing/stopped'
          && request.method() === 'POST' && request.postDataJSON()?.ItemId === song.Id;
      }),
      index + 1 < songs.length ? delivered('/Sessions/Playing', 'POST') : undefined,
      ready(song.Id),
    ]);
    assert.equal(stop.status(), 204);
    const finished = (await ended.jsonValue())[index];
    const duration = Number(order.find(row => row.Id === song.Id)!.RunTimeTicks);
    const reports = calls.filter(row => row.path.toLowerCase() === '/sessions/playing/stopped' && row.item === song.Id);
    const saved = await fixture.savedUserData(song.Id) as Array<{ PlayCount: number; Played: boolean }>;
    t.diagnostic(JSON.stringify({ index, duration, parentDuration: song.RunTimeTicks, finished, reports,
      saved: saved.map(({ PlayCount, Played }) => ({ PlayCount, Played })) }));
    assert.equal(finished?.path, '/audio/' + song.Id.toLowerCase() + '/universal');
    assert.ok(finished && Math.abs(finished.time - finished.duration) < 0.05 && Math.abs(finished.duration * 1e7 - duration) < 500_000);
    assert.equal(Number(song.RunTimeTicks), duration);
    assert.ok(reports.every(row => row.status === 204));
    assert.ok(reports.some(row => Number(row.position) >= duration * 0.9));
    assert.ok(saved.length && saved.every(row => row.Played && row.PlayCount === 1));
    if (next) current = next;
  }
  progress('verify media requests');
  for (const id of expected) assert.ok(calls.some(row => row.path.toLowerCase() === '/audio/' + id.toLowerCase()
    + '/universal' && [200, 206].includes(row.status)));
  check({ playlistId, genreId, expected, queue });
});
