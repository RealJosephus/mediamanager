import assert from 'node:assert/strict';
import test from 'node:test';
import type { Response } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web combines scanned movie genres, tags, studios, years and ratings and restores the grid on reset', {
  timeout: 180000,
}, async t => {
  const { fixture, page, check } = await administrator(t, undefined, 'movie-filters');
  const media = fixture.media;
  assert.ok(media?.item);
  const library = page.locator('#indexPage a[aria-label="' + media.libraryName + '"]').first();
  const href = new URL(await library.getAttribute('href') ?? '', page.url());
  const parent = new URLSearchParams(href.hash.split('?')[1]).get('topParentId');
  assert.ok(parent);
  const calls: string[][] = [];
  t.after(() => t.diagnostic(JSON.stringify({ parent, calls })));
  const selected: Record<string, string[]> = {};
  const wait = (path: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    if (response.request().method() !== 'GET' || url.origin !== fixture.origin || url.pathname.toLowerCase() !== path) return false;
    const values = (field: string, separator = ',') => [...url.searchParams]
      .filter(([name]) => name.toLowerCase() === field).flatMap(([, value]) => value.split(separator));
    if (!values('parentid').includes(parent) || !values('includeitemtypes').includes('Movie')) return false;
    calls.push([path, ...['genres', 'tags', 'studioids', 'years', 'officialratings'].map(key => values(key).join(','))]);
    if (path === '/items') {
      for (const [field, expected] of Object.entries(selected)) {
        const separator = field === 'studioids' || field === 'years' ? ',' : '|';
        assert.deepEqual(values(field, separator).sort(), [...expected].sort(), field);
      }
    }
    return true;
  });
  const [initial, facets, studios] = await Promise.all([
    wait('/items'), wait('/items/filters'), wait('/studios'), library.click(),
  ]);
  for (const response of [initial, facets, studios]) assert.equal(response.status(), 200);
  const choices = await facets.json();
  assert.deepEqual(choices.Genres.sort(), ['Comedy', 'Drama']);
  assert.deepEqual(choices.Tags.sort(), ['Maritime', 'Railway']);
  assert.deepEqual(choices.Years.sort(), [2024, 2025, 2026]);
  assert.deepEqual(choices.OfficialRatings.sort(), ['G', 'PG']);
  type Entry = { Name: string; Id: string };
  const studioList: Entry[] = (await studios.json()).Items;
  const studioIds = new Map(studioList.map(row => [row.Name, row.Id]));
  assert.deepEqual([...studioIds.keys()].sort(), ['Harbour Films', 'North Pictures']);
  const rows: Entry[] = (await initial.json()).Items;
  const ids = new Map(rows.map(row => [row.Name, row.Id]));
  assert.equal(ids.get('Web feature'), media.item.Id);
  assert.deepEqual([...ids.keys()].sort(), ['Harbour lights', 'Second showing', 'Web feature']);
  const grid = async (names: string[], response?: Response) => {
    const expected = names.map(name => ids.get(name)).sort();
    if (response) {
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.TotalRecordCount, names.length);
      assert.deepEqual(result.Items.map((item: Entry) => item.Id).sort(), expected);
    }
    for (const [name, id] of ids) {
      const card = page.locator('#moviesPage .card[data-id="' + id + '"]:visible').first();
      await card.waitFor({ state: names.includes(name) ? 'visible' : 'hidden' });
    }
  };
  await grid([...ids.keys()], initial);
  // AppLayout mounts the library toolbar above the page's main element.
  await page.locator('button[title="Filter"]:visible').click();
  const filters = page.locator('#filter-popover');
  const select = async (section: string, label: string, names: string[]) => {
    const header = filters.locator('#filters' + section + '-header');
    if (await header.getAttribute('aria-expanded') !== 'true') await header.click();
    const key = section === 'Studios' ? 'studioids' : section.toLowerCase();
    const value = section === 'Studios' ? studioIds.get(label) : label;
    assert.ok(value);
    (selected[key] ??= []).push(value);
    const option = filters.locator('input[type="checkbox"][value="' + value + '"]');
    const [response] = await Promise.all([wait('/items'), option.click()]);
    assert.equal(await option.isChecked(), true);
    await grid(names, response);
  };
  const both = ['Harbour lights', 'Web feature'];
  await select('Genres', 'Drama', both);
  await select('Tags', 'Maritime', ['Web feature']);
  await select('Tags', 'Railway', both);
  await select('Studios', 'Harbour Films', ['Harbour lights']);
  await select('Studios', 'North Pictures', both);
  await select('Years', '2025', ['Harbour lights']);
  await select('OfficialRatings', 'G', []);
  await select('OfficialRatings', 'PG', ['Harbour lights']);
  await filters.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await page.keyboard.press('Escape');
  await filters.waitFor({ state: 'hidden' });
  await grid([...ids.keys()]);
  check({ parent, movies: [...ids.values()], calls });
});
