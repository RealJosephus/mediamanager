import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web identifies a scanned film with an independently installed metadata provider', { timeout: 240000 }, async t => {
  let step = 'install provider';
  const calls: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, calls })));
  const directory = await mkdtemp(path.join(os.tmpdir(), 'web-film-provider-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const name = 'web-film-catalog';
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Film Catalog', entry: 'index.js' },
  }));
  await writeFile(path.join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  await context.register("metadata", { id: context.id, name: "Film Catalog", providers: [{',
    '    id: "film-catalog-movie", name: "Film Catalog", kind: "remote", itemTypes: ["Movie"],',
    '    async search(lookup, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (lookup.Name !== "Chamber" || lookup.Year !== 2026) return [];',
    '      return ["Matinee", "Evening"].map((show, i) => ({ Name: show + " performance",',
    '        ProductionYear: 2026, ProviderIds: { Imdb: "tt000051" + i } }));',
    '    },',
    '    async getMetadata(lookup, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (lookup.ProviderIds.Imdb !== "tt0000511") return { HasMetadata: false };',
    '      return { HasMetadata: true, Item: { Type: "Movie", Name: "Evening performance", ProductionYear: 2026,',
    '        ProviderIds: { Imdb: "tt0000511" }, Overview: "Recorded in a chamber hall." } };',
    '    },',
    '  }] });',
    '}',
  ].join('\n'));
  const { fixture, page, check } = await administrator(t, async server => {
    assert.equal((await server.application.plugins.install(directory)).status, 'active');
  }, 'collections', tab => tab.on('response', response => {
    const path = new URL(response.url()).pathname, method = response.request().method();
    if (method !== 'OPTIONS' && (/\/(?:ExternalIdInfos|RemoteSearch)(?:\/|$)/iu.test(path) || response.status() >= 400)) {
      calls.push({ method, path, status: response.status() });
    }
  }));
  const film = fixture.media?.item;
  assert.ok(film?.Id && film.Path);
  const original = await readFile(film.Path);
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const response = (path: string, method: string) => page.waitForResponse(row => {
    const url = new URL(row.url());
    return url.origin === fixture.origin && row.request().method() === method && url.pathname.toLowerCase() === path.toLowerCase();
  });
  step = 'open identification';
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  await paint();
  await shelf.click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a[title="Web feature"]').first();
  await link.waitFor();
  await paint();
  await link.click();
  const details = page.locator('#itemDetailPage:visible');
  await details.locator('.nameContainer').filter({ hasText: 'Web feature' }).waitFor();
  await paint();
  await details.locator('.btnMoreCommands').click();
  const [external] = await Promise.all([response('/Items/' + film.Id + '/ExternalIdInfos', 'GET'),
    page.locator('button[data-id="identify"]').click()]);
  assert.equal(external.status(), 200);
  await external.finished();
  await paint();
  step = 'search';
  const form = page.locator('.popupIdentifyForm:visible');
  await form.locator('#txtLookupName').fill('Chamber');
  await form.locator('#txtLookupYear').fill('2026');
  const [results] = await Promise.all([response('/Items/RemoteSearch/Movie', 'POST'), form.locator('button[type="submit"]').click()]);
  assert.equal(results.status(), 200);
  assert.equal(results.request().postDataJSON().ItemId, film.Id);
  const rows = await results.json();
  assert.deepEqual(rows.map((row: { Name: string }) => row.Name), ['Matinee performance', 'Evening performance']);
  step = 'apply the second result without replacing images';
  await page.locator('.identificationSearchResultList button.card').filter({ hasText: 'Evening performance' }).click();
  const options = page.locator('.identifyOptionsForm:visible');
  const replace = options.locator('#chkIdentifyReplaceImages');
  assert.ok(await replace.isChecked());
  await options.locator('label.checkboxContainer').click();
  assert.equal(await replace.isChecked(), false);
  const [applied] = await Promise.all([response('/Items/RemoteSearch/Apply/' + film.Id, 'POST'),
    options.locator('button[type="submit"]').click()]);
  assert.equal(applied.status(), 204);
  assert.equal(new URL(applied.url()).searchParams.get('ReplaceAllImages'), 'false');
  assert.deepEqual(applied.request().postDataJSON(), rows[1]);
  await options.waitFor({ state: 'detached' });
  step = 'read the identified item';
  await page.reload();
  await details.locator('.nameContainer').filter({ hasText: 'Evening performance' }).waitFor();
  const current = await fixture.administratorRequest('/Items/' + film.Id);
  assert.equal(current.status, 200);
  const saved = await current.json();
  assert.equal(saved.ProviderIds.Imdb, 'tt0000511');
  assert.equal(saved.Overview, 'Recorded in a chamber hall.');
  assert.deepEqual(await readFile(film.Path), original);
  check({ itemId: film.Id, matches: rows.length, chosen: saved.Name });
});

test('Jellyfin Web edits a scanned movie and reopens its saved metadata, tags and lock', { timeout: 240000 }, async t => {
  let step = 'sign in';
  const calls: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, calls })));
  const { fixture, page, check } = await administrator(t, undefined, 'collections', tab => tab.on('response', response => {
    const path = new URL(response.url()).pathname, method = response.request().method();
    if (method !== 'OPTIONS' && (/\/Items\/[a-f0-9]{32}(?:\/MetadataEditor|\/ContentType|\/Refresh)?$/iu.test(path) || response.status() >= 400)) {
      calls.push({ method, path, status: response.status() });
    }
  }));
  const items = await fixture.administratorRequest('/Items?Recursive=true&IncludeItemTypes=Movie');
  assert.equal(items.status, 200);
  const films: Array<{ Name: string; Id: string }> = (await items.json()).Items;
  assert.equal(films.length, 2);
  const film = films.find(row => row.Name === 'Web feature');
  assert.ok(film);
  const itemPath = '/Items/' + film.Id;
  const details = page.locator('#itemDetailPage:visible');
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const field = (id: string) => page.locator('.editItemMetadataForm:visible #' + id);
  const form = page.locator('.editItemMetadataForm:visible');
  const response = (path: string, method: string) => page.waitForResponse(row => {
    const url = new URL(row.url());
    return url.origin === fixture.origin && row.request().method() === method && url.pathname.toLowerCase() === path.toLowerCase();
  });
  async function edit(title: string) {
    await details.locator('.nameContainer').filter({ hasText: title }).waitFor();
    await paint();
    await details.locator('.btnMoreCommands').click();
    const [info] = await Promise.all([response(itemPath + '/MetadataEditor', 'GET'), page.locator('button[data-id="edit"]').click()]);
    assert.equal(info.status(), 200);
    const config = await info.json();
    assert.ok(config.Cultures.length && config.Countries.length && config.ParentalRatingOptions.length);
    await page.waitForFunction(value => document.querySelector<HTMLInputElement>('.editItemMetadataForm #txtName')?.value === value, title);
    await paint();
  }

  step = 'open scanned item';
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  await paint();
  await shelf.click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a[title="' + film.Name + '"]').first();
  await link.waitFor();
  await paint();
  await link.click();
  await details.locator('.nameContainer').filter({ hasText: film.Name }).waitFor();
  await paint();
  step = 'add a missing tagline to the local file';
  const filename = fixture.media?.item?.Path;
  assert.ok(filename && path.basename(filename) === 'Web feature (2026).mp4');
  const local = path.join(path.dirname(filename), 'movie.nfo');
  const before = await fixture.administratorRequest('/Users/' + fixture.userId + itemPath);
  assert.equal(before.status, 200);
  const prior = await before.json();
  assert.deepEqual(prior.Taglines, []);
  const line = 'The evening crossing';
  const xml = await readFile(local, 'utf8');
  await writeFile(local, xml.replace('</movie>', '<tagline>' + line + '</tagline></movie>'));
  step = 'search for missing metadata';
  await details.locator('.btnMoreCommands').click();
  await page.locator('button[data-id="refresh"]').click();
  const dialog = page.locator('form:has(#selectMetadataRefreshMode):visible');
  await dialog.locator('#selectMetadataRefreshMode').selectOption('missing');
  await dialog.locator('.fldReplaceExistingImages').waitFor();
  await paint();
  const [refresh] = await Promise.all([response(itemPath + '/Refresh', 'POST'), dialog.locator('.btnSubmit').click()]);
  assert.equal(refresh.status(), 204);
  const options = new URL(refresh.url()).searchParams;
  for (const [key, value] of Object.entries({ MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh',
    ReplaceAllImages: 'false', ReplaceAllMetadata: 'false', RegenerateTrickplay: 'false', Recursive: 'true' })) {
    assert.equal(options.get(key), value, key);
  }
  await dialog.waitFor({ state: 'hidden' });
  step = 'verify the completed metadata refresh';
  await fixture.application.metadata!.drain();
  const after = await fixture.administratorRequest('/Users/' + fixture.userId + itemPath);
  assert.equal(after.status, 200);
  const refreshed = await after.json();
  assert.deepEqual(refreshed.Taglines, [line]);
  assert.equal(refreshed.Name, prior.Name);
  assert.equal(refreshed.Overview, prior.Overview);
  assert.equal(refreshed.ImageTags.Primary, prior.ImageTags.Primary);
  assert.equal(calls.filter(row => row.method === 'POST' && row.path === itemPath + '/Refresh').length, 1);
  await page.reload();
  step = 'load editor choices';
  await edit(film.Name);
  assert.equal(await field('txtTagline').inputValue(), line);

  const title = 'Harbour at Dawn', tag = 'Festival shortlist', overview = 'A ferry returns before the tide turns.';
  const fields = {
    txtName: title, txtOriginalName: 'Porto', txtSortName: 'Dawn, Harbour at', txtOverview: overview,
    txtTagline: 'Last crossing', txtProductionYear: '2021', txtCommunityRating: '7.5', txtCriticRating: '82',
  };
  step = 'enter metadata';
  for (const [id, text] of Object.entries(fields)) {
    step = 'fill ' + id;
    await field(id).fill(text);
  }
  step = 'add tag and lock';
  await form.locator('#tagsCollapsible .btnAddTextItem').click();
  await page.locator('#txtInput:visible').fill(tag);
  await page.locator('form:has(#txtInput) .btnSubmit:visible').click();
  await field('listTags').getByText(tag, { exact: true }).waitFor();
  assert.equal(await field('chkLockData').isChecked(), false);
  await form.locator('label:has(#chkLockData)').click();
  assert.equal(await field('chkLockData').isChecked(), true);

  step = 'save editor form';
  const [submitted] = await Promise.all([response(itemPath, 'POST'), form.locator('.btnSave').click()]);
  if (submitted.status() === 400) {
    const problem = await submitted.json();
    t.diagnostic(JSON.stringify({ fields: Object.keys(problem.errors ?? {}), selector: submitted.request().postDataJSON().Video3DFormat }));
  }
  assert.equal(submitted.status(), 204);
  const expected = { Id: film.Id, Name: title, OriginalTitle: 'Porto', ForcedSortName: fields.txtSortName,
    Overview: overview, Taglines: [fields.txtTagline], ProductionYear: 2021, CommunityRating: 7.5, CriticRating: 82, LockData: true };
  const posted = submitted.request().postDataJSON();
  assert.equal(posted.Video3DFormat, '');
  assert.ok(posted.Tags.includes(tag));
  assert.equal(posted.LockData, true);
  await form.waitFor({ state: 'hidden' });
  await fixture.application.metadata!.drain();

  step = 'verify saved details and search';
  const saved = await fixture.administratorRequest('/Users/' + fixture.userId + itemPath);
  assert.equal(saved.status, 200);
  const result = await saved.json();
  for (const [name, value] of Object.entries(expected)) assert.deepEqual(result[name], value, name);
  assert.ok(result.Tags.includes(tag));
  const search = await fixture.administratorRequest('/Items?' + new URLSearchParams({
    UserId: fixture.userId, Recursive: 'true', SearchTerm: 'Harbour', Tags: tag, IncludeItemTypes: 'Movie',
  }));
  assert.equal(search.status, 200);
  assert.deepEqual((await search.json()).Items.map((row: { Id: string }) => row.Id), [film.Id]);
  step = 'reopen after a fresh page load';
  await page.reload();
  await edit(title);
  for (const [id, text] of Object.entries(fields)) assert.equal(await field(id).inputValue(), text, id);
  assert.equal(await field('chkLockData').isChecked(), true);
  await field('listTags').getByText(tag, { exact: true }).waitFor();
  await form.locator('.btnCancel').click();
  await form.waitFor({ state: 'hidden' });
  assert.equal(calls.filter(row => row.method === 'POST' && row.path === itemPath).length, 1);
  check({ itemId: film.Id, name: title, tag, lock: result.LockData });
});

test('Jellyfin Web searches, uploads, reopens and removes a subtitle on the scanned film', { timeout: 240000 }, async t => {
  let step = 'sign in';
  const calls: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, calls })));
  const { fixture, page, check } = await administrator(t, undefined, 'collections', tab => tab.on('response', response => {
    const path = new URL(response.url()).pathname, method = response.request().method();
    if (method !== 'OPTIONS' && (/\/Subtitles(?:\/|$)/iu.test(path) || response.status() >= 400)) {
      calls.push({ method, path, status: response.status() });
    }
  }));
  const film = fixture.media?.item;
  assert.ok(film?.Id && film.Path);
  const original = await readFile(film.Path);
  const route = '/Videos/' + film.Id + '/Subtitles';
  const editor = page.locator('.subtitleEditorDialog:visible');
  const details = page.locator('#itemDetailPage:visible');
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const response = (path: string, method: string) => page.waitForResponse(row => {
    const url = new URL(row.url());
    return url.origin === fixture.origin && row.request().method() === method && url.pathname.toLowerCase() === path.toLowerCase();
  });
  async function edit() {
    await details.locator('.nameContainer').filter({ hasText: 'Web feature' }).waitFor();
    await paint();
    await details.locator('.btnMoreCommands').click();
    await page.locator('button[data-id="editsubtitles"]').click();
    await editor.locator('.pathValue').filter({ hasText: 'Web feature (2026).mp4' }).waitFor();
    await editor.locator('#selectLanguage').selectOption('eng');
    await paint();
  }
  async function tracks() {
    const item = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + film!.Id);
    assert.equal(item.status, 200);
    const rows: Array<{ Type: string; Index: number; IsExternal: boolean; Path: string }> = (await item.json()).MediaStreams;
    return rows.filter(row => row.Type === 'Subtitle' && row.IsExternal);
  }
  step = 'open subtitles';
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  await paint();
  await shelf.click();
  const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a[title="Web feature"]').first();
  await link.waitFor();
  await paint();
  await link.click();
  await edit();
  assert.deepEqual(await tracks(), []);
  step = 'search without a provider';
  const [results] = await Promise.all([
    response('/Items/' + film.Id + '/RemoteSearch/Subtitles/eng', 'GET'),
    editor.locator('.btnSearchSubtitles').click(),
  ]);
  assert.equal(results.status(), 200);
  assert.deepEqual(await results.json(), []);
  await editor.locator('.noSearchResults').waitFor();
  step = 'upload through the SDK';
  await editor.locator('.btnOpenUploadMenu').click();
  const form = page.locator('.uploadSubtitleForm:visible');
  const buffer = Buffer.from('1\n00:00:00,000 --> 00:00:02,000\nOpening caption.\n');
  await form.locator('#uploadSubtitle').setInputFiles({ name: 'caption.srt', mimeType: 'application/x-subrip', buffer });
  await form.locator('#fldUpload').waitFor();
  assert.equal(await form.locator('#selectLanguage').inputValue(), 'eng');
  const [uploaded] = await Promise.all([response(route, 'POST'), form.locator('button[type="submit"]').click()]);
  assert.equal(uploaded.status(), 204);
  await form.waitFor({ state: 'hidden' });
  await fixture.application.metadata!.drain();
  const found = await tracks();
  assert.equal(found.length, 1);
  const track = found[0]!;
  assert.deepEqual(await readFile(track.Path), buffer);
  step = 'reopen after the queued refresh';
  await editor.locator('.btnCancel').click();
  await editor.waitFor({ state: 'hidden' });
  await page.reload();
  await edit();
  step = 'delete the exact stream index';
  const remove = editor.locator('.subtitleList button.btnDelete[data-index="' + track.Index + '"]');
  await remove.click();
  const [deleted] = await Promise.all([
    response(route + '/' + track.Index, 'DELETE'), page.locator('.btnOption.button-delete[data-id="ok"]').click(),
  ]);
  assert.equal(deleted.status(), 204);
  await remove.waitFor({ state: 'detached' });
  assert.deepEqual(await tracks(), []);
  await assert.rejects(readFile(track.Path), { code: 'ENOENT' });
  assert.deepEqual(await readFile(film.Path), original);
  check({ itemId: film.Id, index: track.Index, uploadBytes: buffer.length });
});
