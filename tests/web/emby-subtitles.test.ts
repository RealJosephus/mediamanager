import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { embyDashboard } from './fixtures/dashboard/emby.mts';
import { installCaptionSources } from './fixtures/dashboard/timed-text.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web filters, previews, downloads and deletes a caption using one media source', {
  timeout: 240000,
}, async t => {
  let updates = 0;
  const { page, fixture, settled, progress, reply, check, inspectOnFailure } =
    await embyDashboard(t, { populated: true, hasTouch: false, libraryUpdateDuration: 1 }, async (server, client) => {
      await installCaptionSources(server);
      client.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string' || !payload.includes('LibraryChanged')) return;
        const { MessageType, Data } = JSON.parse(payload);
        if (MessageType === 'LibraryChanged' && Data?.ItemsUpdated?.includes(server.media!.item!.Id)) updates++;
      }));
    });
  const film = fixture.media!.item!;
  const original = await readFile(film.Path);
  const editor = page.locator('.subtitleEditorDialog:visible');
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const requests: string[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === fixture.origin && /\/Subtitles\//iu.test(url.pathname) && response.request().method() !== 'OPTIONS') {
      requests.push([response.request().method(), url.pathname, response.status()].join(' '));
    }
  });
  inspectOnFailure(async () => {
    t.diagnostic(JSON.stringify({ requests, updates, editor: await editor.count(),
      existing: await editor.locator('.subtitleList .listItem').count(),
      actions: await editor.locator('button[data-action]:visible').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-action'))),
      languages: await editor.locator('select:visible option[value="en"]').count(),
      menu: await page.locator('.actionSheetMenuItem:visible').allTextContents() }));
  });
  async function tracks() {
    const item = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + film.Id);
    assert.equal(item.status, 200);
    type Track = { Type: string; Index: number; IsExternal: boolean; IsHearingImpaired: boolean; Path: string };
    const details: { MediaStreams: Track[]; MediaSources: { Id: string; MediaStreams: Track[] }[] } = await item.json();
    const streams = details.MediaStreams;
    assert.deepEqual(details.MediaSources.find(row => row.Id === source)?.MediaStreams.filter(row => row.Type === 'Subtitle')
      .map(row => row.Index), streams.filter(row => row.Type === 'Subtitle').map(row => row.Index));
    return streams.filter(row => row.Type === 'Subtitle' && row.IsExternal);
  }
  async function reopenAfter(previous: number) {
    // The detail menu passes a media-source object to SubtitleEditor, not
    // an item ID. On resume the hosted editor reuses that snapshot. Reopen
    // through the detail menu after the original client gets its update.
    await editor.locator('.formDialogHeader button[is="emby-dialogclosebutton"]').click();
    await editor.waitFor({ state: 'hidden' });
    const deadline = Date.now() + 20000;
    while (updates === previous && Date.now() < deadline) await delay(50, undefined, { signal: t.signal });
    assert.ok(updates > previous, 'Missing LibraryChanged notification for this film');
    await settled();
    await page.locator('.btnMoreCommands:visible').first().click();
    await visible('Edit Subtitles').click();
    await editor.locator('.selectLanguage').waitFor();
    await settled();
  }
  progress.phase = 'open the subtitle editor from the detail menu';
  await visible('Web feature').waitFor();
  await settled();
  const [detail] = await Promise.all([reply('/Items/' + film.Id + '/PlaybackInfo', 'POST'), visible('Web feature').click()]);
  assert.equal(detail.status(), 200);
  const source = (await detail.json()).MediaSources[0].Id;
  assert.ok(source);
  await settled();
  await page.locator('.btnMoreCommands:visible').first().click();
  await visible('Edit Subtitles').click();
  await editor.locator('.selectLanguage').selectOption('en');
  const remote = '/Items/' + film.Id + '/RemoteSearch/Subtitles/';
  const search = async (forced: boolean) => {
    const option = editor.locator('.chkForcedOnly');
    if (await option.isChecked() !== forced) await editor.locator('.fldForcedOnly label').click();
    assert.equal(await option.isChecked(), forced);
    const [response] = await Promise.all([reply(remote + 'en'), editor.locator('.btnSubmit').click()]);
    assert.equal(response.status(), 200);
    const params = new URL(response.url()).searchParams;
    assert.equal(params.get('MediaSourceId'), source);
    assert.equal(params.get('IsForced'), forced ? 'true' : null);
    return await response.json() as Array<{ Id: string; Name: string; IsHearingImpaired: boolean; Language: string }>;
  };
  progress.phase = 'check forced-only filtering and the two independent providers';
  assert.deepEqual(await search(true), []);
  await editor.locator('.noSearchResults').waitFor();
  const matches = await search(false);
  assert.deepEqual(matches.map(row => [row.Name, row.IsHearingImpaired, row.Language]), [
    ['Theatrical dialogue', false, 'eng'], ['Accessible captions', true, 'eng'],
  ]);
  const selected = matches[1]!.Id;
  assert.notEqual(matches[0]!.Id, selected);
  const row = editor.locator('.subtitleResults .listItem:visible').filter({ hasText: 'Accessible captions' });
  const button = (name: string) => row.locator('button[data-action="' + name + '"]');
  progress.phase = 'preview the SDH text without writing a file';
  const [preview] = await Promise.all([reply('/Providers/Subtitles/Subtitles/' + selected), button('preview').click()]);
  assert.equal(preview.status(), 200);
  const text = '1\n00:00:00,000 --> 00:00:02,000\n[Harbour bell]\n';
  assert.equal(await preview.text(), text);
  const alert = page.locator('.alertDialog:visible');
  const displayed = alert.locator('pre:visible').filter({ hasText: '[Harbour bell]' });
  await displayed.waitFor();
  assert.deepEqual(await tracks(), []);
  // Escape can close the editor underneath the preview on the hosted client.
  await alert.locator('.dialog-dialog-close').click();
  await displayed.waitFor({ state: 'hidden' });
  await row.waitFor();
  progress.phase = 'download the previewed file and read its assigned stream index';
  const beforeDownload = updates;
  const [saved] = await Promise.all([reply(remote + selected, 'POST'), button('download').click()]);
  assert.equal(saved.status(), 200);
  assert.equal(new URL(saved.url()).searchParams.get('MediaSourceId'), source);
  const { NewIndex } = await saved.json();
  assert.ok(Number.isSafeInteger(NewIndex));
  const files = await tracks();
  assert.equal(files.length, 1);
  assert.equal(files[0]!.Index, NewIndex);
  assert.equal(files[0]!.IsHearingImpaired, true);
  assert.equal(await readFile(files[0]!.Path, 'utf8'), text);
  progress.phase = 'confirm deletion in the refreshed list';
  await reopenAfter(beforeDownload);
  const remove = editor.locator('.subtitleList button[data-action="menu"]:visible');
  await remove.click();
  await visible('Delete').click();
  const beforeDelete = updates;
  const path = '/Videos/' + film.Id + '/Subtitles/' + NewIndex;
  const [removed] = await Promise.all([page.waitForResponse(response => {
    const url = new URL(response.url()), method = response.request().method();
    return url.origin === fixture.origin && (method === 'POST' || method === 'DELETE')
      && url.pathname.toLowerCase() === ('/emby' + path + (method === 'POST' ? '/Delete' : '')).toLowerCase();
  }), page.locator('[data-id="ok"]:visible').click()]);
  assert.equal(removed.status(), 204);
  assert.equal(new URL(removed.url()).searchParams.get('MediaSourceId'), source);
  progress.phase = 'reopen after deletion and verify both stream lists';
  await reopenAfter(beforeDelete);
  assert.equal(await editor.locator('.subtitleList .listItem').count(), 0);
  assert.deepEqual(await tracks(), []);
  await assert.rejects(readFile(files[0]!.Path), { code: 'ENOENT' });
  assert.deepEqual(await readFile(film.Path), original);
  await editor.locator('.formDialogHeader button[is="emby-dialogclosebutton"]').click();
  await editor.waitFor({ state: 'hidden' });
  await settled();
  t.diagnostic(JSON.stringify({ requests, NewIndex, updates }));
  await check();
});
