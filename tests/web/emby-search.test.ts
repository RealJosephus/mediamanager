import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';
import { installTitleIndex } from './fixtures/dashboard/title-index.mts';
import { trackEmbyView } from './fixtures/emby-connection.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web keeps top results and type counts in sync across search plugin activation', {
  timeout: 180000,
}, async t => {
  const { page, fixture, origin, progress, settled, inspectOnFailure, check } = await embyDashboard(t,
    { populated: true, administrator: false });
  const film = fixture.media?.item;
  assert.ok(film?.Id);
  const indexed = await installTitleIndex(fixture);
  const alias = await indexed(film.Name, film.Id);
  const calls: string[][] = [];
  const searchSettled = trackEmbyView(page, origin, /\/(?:ItemTypes|Items|Search\/Hints)$/iu);
  const input = page.locator('.searchfields-txtSearch:visible');
  const search = page.locator('.headerSearchButton:visible, .drawer-search:visible').first();
  const drawer = page.locator('.txtNavDrawerSearch:visible').first();
  const cards = page.locator('.card:visible').filter({ hasText: film.Name });
  const empty = page.getByText('No items matching your search criteria were found.', { exact: true }).filter({ visible: true });
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({ calls, inputs: await input.count(),
    cards: await cards.count(), empty: await empty.count(), search: await search.count(), drawer: await drawer.count() })));
  page.on('response', entry => {
    const url = new URL(entry.url());
    if (url.origin !== origin || entry.request().method() !== 'GET') return;
    const term = url.searchParams.get('SearchTerm');
    if (term) calls.push([url.pathname, term, url.searchParams.get('IncludeItemTypes') ?? '', String(entry.status())]);
  });
  const query = async (term: string, visible: boolean) => {
    const match = (types: boolean) => page.waitForResponse(response => {
      const url = new URL(response.url());
      if (url.origin !== origin || response.request().method() !== 'GET' || url.searchParams.get('SearchTerm') !== term) return false;
      return types ? /^\/emby\/ItemTypes$/iu.test(url.pathname)
        : /^\/emby\/(?:Users\/[^/]+\/)?Items$/iu.test(url.pathname) && !url.searchParams.has('IncludeItemTypes');
    });
    const [top, types] = await Promise.all([match(false), match(true), input.fill(term)]);
    assert.equal(top.status(), 200);
    assert.equal(types.status(), 200);
    const results = await top.json();
    assert.deepEqual(results.Items.map(({ Id, Name, Type }: { Id: string; Name: string; Type: string }) => [Id, Name, Type]),
      visible ? [[film.Id, film.Name, 'Movie']] : []);
    assert.deepEqual(await types.json(), { Items: visible ? [{ Name: 'Movie', Count: 1 }] : [], TotalRecordCount: Number(visible) });
    if (visible) {
      await cards.first().waitFor();
      await empty.waitFor({ state: 'hidden' });
    } else {
      await empty.waitFor();
    }
    await searchSettled();
    assert.equal(await cards.count() > 0, visible);
  };
  progress.phase = 'search by the alternate title of a scanned movie';
  await cards.first().waitFor();
  await settled();
  // The expanded navigation drawer replaces the header button on wide layouts.
  if (await search.isVisible()) await search.click();
  else if (await drawer.isVisible()) await drawer.press('Enter');
  else await page.keyboard.press('Control+s');
  await input.first().waitFor();
  await query(alias, true);
  progress.phase = 'withdraw the index and verify built-in search in the same session';
  await fixture.application.plugins.setEnabled('alternate-title-index', false);
  await query(film.Name, true);
  await query(alias, false);
  progress.phase = 'rebuild the independent index and display its movie again';
  await fixture.application.plugins.setEnabled('alternate-title-index', true);
  await indexed(film.Name, film.Id);
  await query('No such harbour', false);
  await query(alias, true);
  await check();
});
