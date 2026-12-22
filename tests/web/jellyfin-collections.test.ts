import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web creates and edits a collection and follows its surviving member in both directions', {
  timeout: 240000,
}, async t => {
  let step = 'sign in';
  const mutations: Array<{ method: string; path: string; status: number }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ step, mutations })));
  const { fixture, page, check } = await administrator(t, undefined, 'collections', tab => {
    tab.on('response', response => {
      const path = new URL(response.url()).pathname, method = response.request().method();
      if (/^\/Collections(?:\/|$)/iu.test(path) && ['POST', 'DELETE'].includes(method)) {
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
  assert.deepEqual(mutations, [
    { method: 'POST', path: '/Collections', status: 200 },
    { method: 'POST', path, status: 204 },
    { method: 'DELETE', path, status: 204 },
  ]);
  step = 'verified';
  check({ id, mutations, remaining: second.Id });
});
