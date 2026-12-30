import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('hosted Emby Web intersects movie genres, studios and tags and clears the library filters', {
  timeout: 180000,
}, async t => {
  const { page, fixture, origin, progress, settled, inspectOnFailure, check } = await embyDashboard(t,
    { populated: 'movie-filters', administrator: false });
  const media = fixture.media;
  assert.ok(media?.item);
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const filters = page.locator('.filterMenuDialog:visible');
  const sheet = page.locator('.actionSheetMenuItem:visible');
  const names = ['Web feature', 'Harbour lights', 'Second showing'];
  const calls: string[][] = [];
  inspectOnFailure(async () => t.diagnostic(JSON.stringify({ calls, menu: await sheet.allTextContents(),
    filters: await filters.locator('select:visible').evaluateAll(nodes => nodes.map(node => node.className)),
    buttons: await page.locator('.btnFilter:visible').count() })));
  const selected: string[] = [];
  let parent: string | undefined;
  const grid = () => page.waitForResponse(response => {
    const url = new URL(response.url());
    if (url.origin !== origin || response.request().method() !== 'GET'
      || !/^\/emby\/(?:Users\/[^/]+\/)?Items$/iu.test(url.pathname)) return false;
    const values = (field: string) => [...url.searchParams]
      .filter(([name]) => name.toLowerCase() === field).flatMap(([, value]) => value.split(',')).filter(Boolean);
    if (!values('includeitemtypes').includes('Movie') || !values('parentid').length) return false;
    const fields = ['genreids', 'studioids', 'tagids'].filter(name => values(name).length > 0);
    calls.push([url.pathname, ...fields]);
    if (fields.join() !== selected.join() || parent && values('parentid')[0] !== parent) return false;
    parent ??= values('parentid')[0];
    return true;
  });
  progress.phase = 'open the scanned movie library';
  await visible(media.libraryName).waitFor();
  await settled();
  const [initial] = await Promise.all([grid(), visible(media.libraryName).click()]);
  assert.equal(initial.status(), 200);
  const rows: { Name: string; Id: string }[] = (await initial.json()).Items;
  const ids = new Map(rows.map(row => [row.Name, row.Id]));
  assert.deepEqual([...ids.keys()].sort(), [...names].sort());
  assert.equal(ids.get('Web feature'), media.item.Id);
  const verify = async (result: typeof initial, expected: string[]) => {
    assert.equal(result.status(), 200);
    const body = await result.json();
    assert.deepEqual(body.Items.map((item: { Id: string }) => item.Id).sort(), expected.map(name => ids.get(name)).sort());
    for (const name of names) {
      await visible(name).waitFor({ state: expected.includes(name) ? 'visible' : 'hidden' });
    }
  };
  await verify(initial, names);
  const open = async () => {
    if (!await filters.isVisible()) await page.locator('.btnFilter:visible').first().click();
    await filters.waitFor();
  };
  const select = async (field: string, label: string, choice: string, expected: string[]) => {
    progress.phase = 'select ' + choice;
    await open();
    // Emby's multi-select opens its action sheet from the label. The nested
    // select is deliberately excluded from pointer hit testing.
    await filters.locator('label.selectLabel').filter({ has: page.locator('select.' + label) }).click();
    const item = sheet.filter({ hasText: choice }).first();
    await item.waitFor();
    selected.push(field);
    const [result] = await Promise.all([grid(), item.click()]);
    if (await item.isVisible()) await page.keyboard.press('Escape');
    await item.waitFor({ state: 'hidden' });
    await verify(result, expected);
  };
  await select('genreids', 'selectGenre', 'Drama', ['Web feature', 'Harbour lights']);
  await select('studioids', 'selectStudio', 'Harbour Films', ['Harbour lights']);
  await select('tagids', 'selectTags', 'Maritime', []);
  progress.phase = 'clear the three predicates and reload the library';
  await open();
  selected.length = 0;
  const [reset] = await Promise.all([grid(), filters.locator('.filterMenuClearButton').click()]);
  await filters.waitFor({ state: 'hidden' });
  await verify(reset, names);
  await check();
});
