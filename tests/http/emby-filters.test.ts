import assert from 'node:assert/strict';
import test from 'node:test';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { ids, setupItemLibrary } from './library-media-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('Emby film facets page only the labels from the authorized media query', async t => {
  const { database, origin, post, login, key, readerLogin } = await setupItemLibrary(t, { saveLocal: false });
  await database.insertBatch('AncestorIds', [ids.movie, ids.hidden].map(ItemId =>
    postgresTestRow('AncestorIds', { ItemId, ParentItemId: ids.folder })));
  for (const [id, Name, ProductionYear, OfficialRating, Tags] of [
    [ids.movie, 'Winter crossings', 2025, 'PG', ['Alpine', 'Snow']],
    [ids.hidden, 'Summer roads', 2024, 'PG-13', ['secret', 'Coast']],
  ] as const) {
    const response = await post(id, JSON.stringify({ Name, ProductionYear, OfficialRating, Tags }), key.AccessToken);
    assert.equal(response.status, 204, await response.text());
  }
  const get = (path: string, token = readerLogin.AccessToken, emby = true) => fetch(origin + (emby ? '/emby' : '') + path, {
    signal: t.signal, headers: { Authorization: 'MediaBrowser Client="' + (emby ? 'Emby Web' : 'Jellyfin Web') +
      '", Device="Test", DeviceId="item-edit-device", Version="1", Token="' + token + '"' },
  });
  const expected = (names: string[], total = names.length) => ({ Items: names.map(Name => ({ Name })), TotalRecordCount: total });
  for (const [name, first, second] of [['Years', '2024', '2025'], ['OfficialRatings', 'PG', 'PG-13']] as const) {
    const url = '/' + name + '?IncludeItemTypes=Movie&Recursive=true';
    const page = async (tail = '', token = readerLogin.AccessToken) => {
      const result = await get(url + tail, token);
      const text = await result.text();
      assert.equal(result.status, 200, text);
      return JSON.parse(text);
    };
    assert.deepEqual(await page(), expected([first, second]));
    assert.deepEqual(await page('&Limit=1'), expected([first], 2));
    assert.deepEqual(await page('&StartIndex=1&Limit=1'), expected([second], 2));
    assert.deepEqual(await page('&StartIndex=9&Limit=1'), expected([]));
    assert.deepEqual(await page('&Limit=0'), expected([], 2));
    assert.deepEqual(await page('&SortOrder=Descending'), expected([first, second]));
    assert.deepEqual(await page('&SortBy=SortName&SortOrder=Descending'), expected([second, first]));
    assert.deepEqual(await page('&SortBy=SortName&SortOrder=Descending&StartIndex=1&Limit=1'), expected([first], 2));
    assert.deepEqual(await page('&EnableTotalRecordCount=false'), expected([first, second], 0));
    assert.deepEqual(await page('&ParentId=' + ids.collection), expected([first, second]));
    assert.deepEqual(await page('&Years=2024'), expected(name === 'Years' ? [first, second] : ['PG-13']));
    const visible = expected([name === 'Years' ? '2025' : 'PG']);
    assert.deepEqual(await page('&Tags=Alpine'), visible);
    assert.deepEqual(await page('&OfficialRatings=PG'), name === 'Years' ? visible : expected([first, second]));
    assert.deepEqual(await page('&Years=2024&OfficialRatings=PG'), name === 'Years' ? visible : expected(['PG-13']));
    assert.deepEqual(await page('&SearchTerm=Winter'), visible);
    assert.deepEqual(await page('&SearchTerm=13'), expected([]));
    assert.deepEqual(await page('&NameStartsWith=P'), expected([]));
    assert.deepEqual(await page('&IsPlayed=true'), expected([]));
    assert.deepEqual(await page('', login.AccessToken), visible);
    assert.deepEqual(await page('&Tags=Coast', login.AccessToken), expected([]));
    assert.equal((await get(url + '&StartIndex=-1')).status, 400);
    assert.equal((await get(url + '&Limit=-1')).status, 400);
  }
  assert.equal((await get('/OfficialRatings', readerLogin.AccessToken, false)).status, 404);
  const legacy = await get('/Items/Filters?IncludeItemTypes=Movie', login.AccessToken, false);
  assert.equal(legacy.status, 200);
  const filters = await legacy.json();
  assert.deepEqual(filters.OfficialRatings, ['PG']);
  assert.deepEqual(filters.Years, [2025]);
});
