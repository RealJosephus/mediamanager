import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web groups two movies from multi-select, switches editions and separates them from details', {
  timeout: 240000,
}, async t => {
  let step = 'read the movie library';
  const mutations: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, mutations })));
  const { fixture, page, check } = await administrator(t, undefined, 'collections', tab => tab.on('response', response => {
    const path = new URL(response.url()).pathname, method = response.request().method();
    if (path.startsWith('/Videos/') && ['POST', 'DELETE'].includes(method)) mutations.push({ method, path, status: response.status() });
  }));
  async function movies() {
    const response = await fixture.administratorRequest('/Items?Recursive=true&IncludeItemTypes=Movie&Fields=MediaSources&UserId=' + fixture.userId);
    assert.equal(response.status, 200);
    return (await response.json()).Items as Array<{ Id: string; Name: string; MediaSources: Array<{ Id: string; Type: string }> }>;
  }
  const items = await movies();
  const first = items.find(row => row.Name === 'Web feature'), second = items.find(row => row.Name === 'Second showing');
  assert.ok(first && second);
  const ids = [first.Id, second.Id].sort();
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const card = (id: string) => page.locator('.page:not(.hide) .card[data-id="' + id + '"]:visible').first();
  const response = (method: string, route: string) => page.waitForResponse(row =>
    row.request().method() === method && new URL(row.url()).pathname === route);
  const shelf = page.locator('#indexPage a[aria-label="Web Movies"]');
  await shelf.waitFor();
  await paint();
  await shelf.click();
  step = 'select both films';
  await card(first.Id).waitFor();
  await card(second.Id).waitFor();
  await paint();
  const library = page.url();
  await card(first.Id).hover();
  await page.mouse.down();
  try { await page.locator('.itemSelectionCount').filter({ hasText: /^1$/u }).waitFor(); }
  finally { await page.mouse.up(); }
  await card(second.Id).locator('.itemSelectionPanel').click();
  await page.locator('.itemSelectionCount').filter({ hasText: /^2$/u }).waitFor();
  await page.locator('.btnSelectionPanelOptions').click();
  step = 'group the selection';
  const [merge] = await Promise.all([response('POST', '/Videos/MergeVersions'),
    page.locator('button[data-id="groupvideos"]').click()]);
  assert.equal(merge.status(), 204);
  assert.deepEqual(new URL(merge.url()).searchParams.get('Ids')?.split(',').sort(), ids);
  await page.locator('.selectionCommandsPanel').waitFor({ state: 'detached' });
  const grouped = await movies();
  assert.equal(grouped.length, 1);
  const primary = grouped[0]!;
  assert.deepEqual(primary.MediaSources.map(source => source.Id).sort(), ids);
  const alternate = primary.MediaSources.find(source => source.Type === 'Grouping');
  assert.ok(alternate && alternate.Id !== primary.Id);
  step = 'read the group and switch versions';
  const link = card(primary.Id).locator('.cardText a[title="' + primary.Name + '"]');
  await link.waitFor();
  await paint();
  await link.click();
  const details = page.locator('#itemDetailPage:visible');
  const selector = details.locator('.selectSource');
  await selector.waitFor();
  assert.deepEqual((await selector.locator('option').evaluateAll(options => options.map(row => row.getAttribute('value')))).sort(), ids);
  await selector.selectOption(primary.Id);
  await selector.selectOption(alternate.Id);
  assert.equal(await selector.inputValue(), alternate.Id);
  step = 'separate the versions';
  await details.locator('.btnSplitVersions').click();
  const [split] = await Promise.all([response('DELETE', '/Videos/' + primary.Id + '/AlternateSources'),
    page.locator('.btnOption[data-id="ok"]').click()]);
  assert.equal(split.status(), 204);
  await details.locator('.btnSplitVersions').waitFor({ state: 'hidden' });
  const separate = await movies();
  assert.deepEqual(separate.map(item => item.Id).sort(), ids);
  for (const film of separate) assert.deepEqual(film.MediaSources.map(row => row.Id), [film.Id]);
  step = 'return to the library';
  await page.goto(library);
  for (const id of ids) await card(id).waitFor();
  check({ primary: primary.Id, alternate: alternate.Id, mutations });
});

test('Jellyfin Web creates, edits and deletes a collection without deleting either movie', {
  timeout: 240000,
}, async t => {
  let step = 'sign in';
  const mutations: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, mutations })));
  const { fixture, page, check } = await administrator(t, undefined, 'collections', tab => {
    tab.on('response', response => {
      const path = new URL(response.url()).pathname, method = response.request().method();
      if (/^\/Collections(?:\/|$)/iu.test(path) && ['POST', 'DELETE'].includes(method)
          || method === 'DELETE' && /^\/Items\/[\da-f-]+$/iu.test(path)) {
        mutations.push({ method, path, status: response.status() });
      }
    });
  });
  const result = await fixture.administratorRequest('/Items?Recursive=true&IncludeItemTypes=Movie');
  assert.equal(result.status, 200);
  const films: Array<{ Id: string; Name: string }> = (await result.json()).Items;
  assert.equal(films.length, 2);
  const first = films.find(item => item.Name === 'Web feature');
  const second = films.find(item => item.Name === 'Second showing');
  assert.ok(first && second && first.Id !== second.Id);
  const name = 'Double feature & encore';
  const itemPage = page.locator('#itemDetailPage:visible');
  const title = (text: string) => itemPage.locator('.nameContainer').filter({ hasText: text }).waitFor();
  const paint = () => page.evaluate(() =>
    new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const open = async (film: { Id: string; Name: string }) => {
    const link = page.locator('.page:not(.hide) .card[data-id="' + film.Id + '"] .cardText a[title="' + film.Name + '"]').first();
    await link.waitFor();
    await paint();
    await link.click();
    await title(film.Name);
  };
  const submit = async (method: string, path: string, movie: string, button: string) => {
    const [response] = await Promise.all([
      page.waitForResponse(row => new URL(row.url()).pathname === path && row.request().method() === method),
      page.locator(button).click(),
    ]);
    const query = new URL(response.url()).searchParams;
    assert.equal(query.get('Ids'), movie);
    assert.equal(response.status(), path === '/Collections' ? 200 : 204);
    return { response, query };
  };
  async function editor(id = '') {
    await itemPage.locator('.btnMoreCommands').click();
    await page.locator('button[data-id="addtocollection"]').click();
    await page.locator('#selectCollectionToAddTo').selectOption({ value: id });
  }

  step = 'movie library';
  const link = page.locator('#indexPage a[aria-label="Web Movies"]');
  await link.waitFor();
  await paint();
  await link.click();
  await page.locator('.page:not(.hide) .card[data-id="' + first.Id + '"]').first().waitFor();
  const movies = page.url();
  await open(first);
  step = 'new collection';
  await editor();
  await page.locator('#txtNewCollectionName').fill(name);
  assert.equal(await page.locator('#chkEnableInternetMetadata').isChecked(), false);
  const { response, query } = await submit('POST', '/Collections', first.Id, '.dialog .btnSubmit');
  assert.equal(query.get('Name'), name);
  assert.equal(query.get('IsLocked'), 'true');
  const id: string = (await response.json()).Id;
  assert.match(id, /^[\da-f]{32}$/iu);
  const path = '/Collections/' + id + '/Items';
  const card = (film: string) => itemPage.locator('.collectionItemsContainer .card[data-id="' + film + '"]');
  await page.waitForURL(url => url.hash.includes(id));
  await title(name);
  await card(first.Id).waitFor();
  const collection = page.url();

  async function members(expected: string[]) {
    const rows = await fixture.administratorRequest('/Items?ParentId=' + id + '&UserId=' + fixture.userId);
    assert.equal(rows.status, 200);
    const page: { Items: Array<{ Id: string }>; TotalRecordCount: number } = await rows.json();
    assert.equal(page.TotalRecordCount, expected.length);
    assert.deepEqual(page.Items.map(item => item.Id).sort(), expected.toSorted());
    for (const film of films) {
      const match = await fixture.administratorRequest('/Items/' + film.Id + '/Collections?UserId=' + fixture.userId);
      assert.equal(match.status, 200);
      const parents: Array<{ Id: string }> = (await match.json()).Items;
      assert.deepEqual(parents.map(parent => parent.Id), expected.includes(film.Id) ? [id] : []);
    }
  }
  await members([first.Id]);
  step = 'add to existing collection';
  await page.goto(movies);
  await open(second);
  await editor(id);
  await submit('POST', path, second.Id, '.dialog .btnSubmit');
  await page.locator('#selectCollectionToAddTo').waitFor({ state: 'hidden' });
  await members([first.Id, second.Id]);

  step = 'remove first member';
  await page.goto(collection);
  await title(name);
  await card(second.Id).waitFor();
  await card(first.Id).hover();
  await card(first.Id).locator('button[data-action="menu"]:visible').first().click();
  await submit('DELETE', path, first.Id, 'button[data-id="removefromcollection"]');
  await card(first.Id).waitFor({ state: 'hidden' });
  await card(second.Id).waitFor();
  await fixture.application.metadata!.drain();
  await members([second.Id]);

  step = 'navigate back from movie detail';
  await card(second.Id).locator('.cardText a[title="' + second.Name + '"]').first().click();
  await title(second.Name);
  await itemPage.locator('.collectionsContent .card[data-id="' + id + '"] .cardText a').first().click();
  await title(name);
  await card(second.Id).waitFor();
  assert.equal(await card(first.Id).count(), 0);
  const remove = async () => {
    await paint();
    await itemPage.locator('.btnMoreCommands').click();
    await page.locator('button[data-id="delete"]:visible').click();
    await page.locator('.btnOption.button-delete[data-id="ok"]').waitFor();
  };
  step = 'cancel collection deletion';
  await remove();
  await page.locator('.btnOption[data-id="cancel"]').click();
  await members([second.Id]);
  assert.equal(mutations.length, 3);
  step = 'confirm collection deletion';
  await remove();
  const [deleted] = await Promise.all([
    page.waitForResponse(row => new URL(row.url()).pathname === '/Items/' + id && row.request().method() === 'DELETE'),
    page.locator('.btnOption.button-delete[data-id="ok"]').click(),
  ]);
  assert.equal(deleted.status(), 204);
  assert.equal((await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + id)).status, 404);
  for (const film of films) {
    const retained = await fixture.administratorRequest('/Users/' + fixture.userId + '/Items/' + film.Id);
    assert.equal(retained.status, 200);
    assert.equal((await retained.json()).Name, film.Name);
    const parents = await fixture.administratorRequest('/Items/' + film.Id + '/Collections?UserId=' + fixture.userId);
    assert.equal(parents.status, 200);
    assert.deepEqual((await parents.json()).Items, []);
  }
  assert.deepEqual(mutations, [
    { method: 'POST', path: '/Collections', status: 200 },
    { method: 'POST', path, status: 204 },
    { method: 'DELETE', path, status: 204 },
    { method: 'DELETE', path: '/Items/' + id, status: 204 },
  ]);
  step = 'verified';
  check({ id, mutations, retained: films.map(film => film.Id) });
});
