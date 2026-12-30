import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pluginActivationPath } from '../../src/plugins/repository.js';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { browseRecommendations, watchAndFavorite } from './fixtures/movie-recommendations.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web opens movie suggestions from watched, favorite, director and actor shelves', {
  timeout: 240000,
}, async t => {
  const { fixture, page, check } = await administrator(t, undefined, 'recommendations');
  const movies = await watchAndFavorite(fixture);
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await paint();
  await shelf.click();
  await page.locator('#moviesPage:visible .card[data-id="' + movies.next.Id + '"]:visible').first().waitFor();
  await paint();
  const calls: string[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === fixture.origin && calls.length < 30) calls.push(response.status() + ' ' + url.pathname);
  });
  page.on('pageerror', error => calls.push(error.name));
  const { next, card, headings } = await browseRecommendations(page, fixture, movies, 'Jellyfin').catch(async error => {
    const tabs = await page.locator('.emby-tab-button:visible, [role=tab]:visible').allTextContents();
    t.diagnostic(JSON.stringify({ route: new URL(page.url()).hash.split('?')[0], tabs, calls }));
    throw error;
  });
  await card.click();
  await page.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: next.Name }).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('id'), next.Id);
  check({ headings, next: next.Id });
});

test('Jellyfin Web orders an installed similarity provider and opens its catalog match', {
  timeout: 240000,
}, async t => {
  const packageId = 'festival-programme', provider = 'Festival programme', local = 'Local Genre/Tag';
  const { fixture, page, client, userRequest, check } = await administrator(t, async server => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'web-festival-provider-'));
    try {
      await writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: packageId, type: 'module', version: '1.0.0', license: 'GPL-2.0-only',
        mediamanager: { id: packageId, name: provider, entry: 'index.js' },
      }));
      await writeFile(path.join(root, 'index.js'), [
        'export async function activate(context) {',
        '  await context.register("similar", { kind: "remote", name: "Festival programme", itemTypes: ["Movie"],',
        '    async getReferences(item, query, signal) {',
        '      signal.throwIfAborted();',
        '      if (item.Name !== "Web feature" || !query.user?.Id || query.limit < 1) return [];',
        '      return [{ ProviderName: "Imdb", ProviderId: "tt0102024", Score: 1 }];',
        '    }',
        '  });',
        '}',
      ].join('\n'));
      assert.equal((await server.application.plugins.install(root)).status, 'active');
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 'similarity');

  const media = fixture.media;
  assert.ok(media?.item?.Id);
  const similar = '/Items/' + media.item.Id + '/Similar';
  const catalog = await userRequest('/Items?Recursive=true&IncludeItemTypes=Movie&Fields=ProviderIds');
  assert.equal(catalog.status, 200);
  const films: { Id: string; Name: string; ProviderIds: Record<string, string> }[] = (await catalog.json()).Items;
  const match = films.find(row => row.Name === 'Second showing');
  assert.ok(match);
  assert.ok(Object.entries(match.ProviderIds).some(([name, value]) => name.toLowerCase() === 'imdb' && value === 'tt0102024'));
  const observed = (method: string, pathname: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname === pathname && response.request().method() === method;
  });
  const [inventory] = await Promise.all([
    observed('GET', '/Library/VirtualFolders'), page.goto(client.origin + '/index.html#/dashboard/libraries'),
  ]);
  assert.equal(inventory.status(), 200);
  const folders: { Name: string; ItemId: string }[] = await inventory.json();
  const folder = folders.find(entry => entry.Name === media.libraryName);
  assert.ok(folder?.ItemId);
  const library = page.locator('.MuiCardContent-root').filter({ has: page.getByText(folder.Name, { exact: true }) });
  await library.getByRole('button').click();
  const [available] = await Promise.all([
    observed('GET', '/Libraries/AvailableOptions'), page.getByRole('menuitem', { name: 'Manage library' }).click(),
  ]);
  assert.equal(available.status(), 200);
  const movie = <Entry extends { Type: string }>(options: { TypeOptions: Entry[] }) => {
    const selected = options.TypeOptions.find(entry => entry.Type === 'Movie');
    assert.ok(selected);
    return selected;
  };
  type Available = { Name: string; DefaultEnabled: boolean };
  type Saved = { Type: string; SimilarItemProviders: string[]; SimilarItemProviderOrder: string[] };
  assert.deepEqual(movie<{ Type: string; SimilarItemProviders: Available[] }>(await available.json()).SimilarItemProviders,
    [{ Name: local, DefaultEnabled: true }, { Name: provider, DefaultEnabled: false }]);
  const dialog = page.locator('.dlg-libraryeditor:visible');
  const choices = dialog.locator('.similarItemProvider[data-type="Movie"] .similarItemProviderItem');
  const remote = choices.filter({ hasText: provider });
  await remote.waitFor();
  assert.equal(await choices.first().getAttribute('data-pluginname'), local);
  const enabled = remote.locator('.chkSimilarItemProvider');
  assert.equal(await enabled.isChecked(), false);
  await remote.locator('label').click();
  assert.equal(await enabled.isChecked(), true);
  await remote.locator('.btnSortableMoveUp').click();
  assert.equal(await choices.first().getAttribute('data-pluginname'), provider);
  const [updated] = await Promise.all([
    observed('POST', '/Library/VirtualFolders/LibraryOptions'), dialog.locator('.btnSubmit').click(),
  ]);
  assert.equal(updated.status(), 204);
  await dialog.waitFor({ state: 'hidden' });
  const posted = updated.request().postDataJSON();
  assert.equal(posted.Id, folder.ItemId);
  const selected = movie<Saved>(posted.LibraryOptions);
  assert.deepEqual(selected.SimilarItemProviderOrder, [provider, local]);
  assert.ok(selected.SimilarItemProviders.includes(provider));
  const persisted = await userRequest('/Library/VirtualFolders');
  assert.equal(persisted.status, 200);
  const saved = (await persisted.json()).find((entry: { ItemId: string }) => entry.ItemId === folder.ItemId);
  assert.deepEqual(movie<Saved>(saved.LibraryOptions).SimilarItemProviderOrder, selected.SimilarItemProviderOrder);
  assert.deepEqual(movie<Saved>(saved.LibraryOptions).SimilarItemProviders, selected.SimilarItemProviders);

  const activation = (id: string) => {
    const version = fixture.application.plugins.get(id).version;
    return async (enabled: boolean) => {
      const response = await userRequest(pluginActivationPath(id, version, enabled), { method: 'POST' });
      assert.equal(response.status, 204);
    };
  };
  const festival = activation(packageId);
  await activation('local-similarity')(false);
  const [matched] = await Promise.all([observed('GET', similar),
    page.goto(client.origin + '/index.html#/details?id=' + media.item.Id + '&serverId=' + fixture.source.serverId)]);
  assert.equal(matched.status(), 200);
  const items: { Id: string; Name: string }[] = (await matched.json()).Items;
  assert.deepEqual(items.map(item => item.Name), ['Second showing']);
  assert.equal(items[0].Id, match.Id);
  const card = page.locator('#itemDetailPage:visible #similarCollapsible .card[data-id="' + items[0].Id + '"]');
  await card.click();
  await page.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: items[0].Name }).waitFor();
  const read = async () => {
    const result = await userRequest(similar + '?UserId=' + fixture.userId + '&Limit=12');
    assert.equal(result.status, 200);
    return (await result.json()).Items.map((item: { Id: string }) => item.Id);
  };
  await festival(false);
  assert.deepEqual(await read(), []);
  await festival(true);
  assert.deepEqual(await read(), [items[0].Id]);
  check({ selected, match: items[0].Id });
});
