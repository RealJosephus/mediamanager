import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web opens a scanned lyric from the audio playlist and displays its literal lines', {
  timeout: 180000,
}, async t => {
  const name = 'Harbour programme';
  const { page, fixture, settled, progress, reply, check, inspectOnFailure } =
    await embyDashboard(t, { populated: 'lyrics', hasTouch: false }, async fixture => {
      const song = fixture.media!.item!;
      const created = await fixture.administratorRequest('/Playlists', { method: 'POST',
        body: { Name: name, MediaType: 'Audio', UserId: fixture.userId, Ids: [song.Id], IsPublic: false } });
      assert.equal(created.status, 200);
    });
  const song = fixture.media!.item!;
  const paths: string[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === fixture.origin && url.pathname.includes(song.Id)) paths.push(url.pathname);
  });
  inspectOnFailure(async () => {
    t.diagnostic(JSON.stringify({ paths, menu: await page.locator('.actionSheetMenuItem:visible').allTextContents() }));
  });
  const native = await fixture.administratorRequest('/Audio/' + song.Id + '/Lyrics');
  assert.equal(native.status, 200);
  const line = 'Harbour <b>lights</b> & waves';
  assert.equal((await native.json()).Lyrics[0].Text, line);
  const detail = await fixture.administratorRequest('/emby/Users/' + fixture.userId + '/Items/' + song.Id +
    '?ExcludeFields=Chapters,People,Overview,MediaStreams');
  assert.equal(detail.status, 200);
  const source = (await detail.json()).MediaSources[0];
  for (const present of [true, false]) {
    const response = await fixture.administratorRequest('/emby/Users/' + fixture.userId +
      '/Items?Recursive=true&IncludeItemTypes=Audio&Ids=' + song.Id + '&HasSubtitles=' + present);
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.deepEqual(page.Items.map((item: { Id: string }) => item.Id), present ? [song.Id] : []);
    assert.equal(page.TotalRecordCount, Number(present));
  }
  const track = source.MediaStreams.find((entry: { Type: string }) => entry.Type === 'Subtitle');
  assert.equal(source.DefaultSubtitleStreamIndex, track.Index);
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  progress.phase = 'open the audio playlist';
  await settled();
  await visible('Playlists').click();
  await visible(name).waitFor();
  await settled();
  await visible(name).click();
  const menu = page.locator('[data-monitor="PlaylistItems"]:visible button[data-action="menu"]:visible');
  await menu.waitFor();
  await settled();
  progress.phase = 'open the scanned lyric in View Lyrics';
  await menu.click();
  const path = '/Items/' + song.Id + '/' + source.Id + '/Subtitles/' + track.Index + '/Stream.js';
  const [response] = await Promise.all([reply(path), visible('View Lyrics').click()]);
  assert.equal(response.status(), 200);
  const { TrackEvents } = await response.json();
  assert.equal(TrackEvents[0].StartPositionTicks, 12500000);
  assert.equal(TrackEvents[0].EndPositionTicks, 45000000);
  await visible(line).waitFor();
  await visible('Evening ferry').waitFor();
  assert.equal(await page.locator('b:visible').filter({ hasText: 'lights' }).count(), 0);
  await page.locator('.alertDialog:visible .dialog-dialog-close').click();
  await visible(line).waitFor({ state: 'hidden' });
  await check();
});
