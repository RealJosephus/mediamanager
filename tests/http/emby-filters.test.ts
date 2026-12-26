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
    [ids.movie, 'Winter crossings', 2025, 'PG', ['Alpine', 'Snow', 'Snow country', 'Snow valley', 'Southern snow']],
    [ids.hidden, 'Summer roads', 2024, 'PG-13', ['secret', 'Coast', 'Snow', 'Country snowfall', 'Ice-Snow', 'Snow bloom']],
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
  const tags = async (tail = '', token = readerLogin.AccessToken) => {
    const response = await get('/Tags?IncludeItemTypes=Movie' + tail, token);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = JSON.parse(text);
    assert.deepEqual(Object.keys(data).sort(), ['Items', 'TotalRecordCount']);
    for (const row of data.Items) assert.match(row.Id, /^[a-f0-9]{32}$/u);
    return [data.TotalRecordCount, data.Items.map((row: { Name: string }) => row.Name)] as const;
  };
  const [total, names] = await tags();
  assert.equal(total, 10);
  const choices = await (await get('/Tags?IncludeItemTypes=Movie')).json() as { Items: { Name: string; Id: string }[] };
  const label = (name: string) => choices.Items.find(row => row.Name === name)!.Id;
  const two = '&Ids=' + [label('Coast'), label('Snow')].join(',') + '&SortBy=Name';
  assert.deepEqual(await tags(two + '&Limit=1'), [2, ['Coast']]);
  assert.deepEqual(await tags(two + '&StartIndex=1&Limit=1'), [2, ['Snow']]);
  assert.deepEqual(await tags(two, login.AccessToken), [1, ['Snow']]);
  assert.deepEqual(await tags('&Ids=' + label('Coast'), login.AccessToken), [0, []]);
  assert.deepEqual(names.slice(0, 5).sort(), ['Alpine', 'Snow', 'Snow country', 'Snow valley', 'Southern snow']);
  assert.deepEqual(await tags('&EnableTotalRecordCount=false'), [10, names]);
  assert.deepEqual(await tags('&Limit=0'), [10, []]);
  assert.deepEqual(await tags('&StartIndex=9&Limit=2'), [10, names.slice(-1)]);
  assert.deepEqual(await tags('&Limit=2&EnableTotalRecordCount=false'), [0, names.slice(0, 2)]);
  assert.deepEqual(await tags('&StartIndex=10&Limit=2'), [0, []]);
  assert.deepEqual(await tags('&SortOrder=Descending'), [10, names]);
  assert.deepEqual(await tags('&SortBy=Name&SortOrder=Descending&Limit=2'), [10, ['Southern snow', 'Snow valley']]);
  assert.deepEqual(await tags('&NameStartsWith=S&Limit=2'), [6, names.filter((name: string) => /^s/i.test(name)).slice(0, 2)]);
  assert.deepEqual(await tags('&SearchTerm=country%20sno'), [2, ['Snow country', 'Country snowfall']]);
  assert.deepEqual(await tags('&SearchTerm=snow%20c'), [2, ['Snow country', 'Country snowfall']]);
  assert.deepEqual(await tags('&SearchTerm=snow%20sno&EnableTotalRecordCount=false'),
    [7, names.filter((name: string) => /snow/i.test(name))]);
  assert.deepEqual(await tags('&SearchTerm=S'), [0, []]);
  assert.deepEqual(await tags('&SearchTerm=ice%20sn'), [1, ['Ice-Snow']]);
  assert.deepEqual(await tags('&SearchTerm=Ice', login.AccessToken), [0, []]);
  assert.deepEqual(await tags('&SearchTerm=Sn&Limit=10', login.AccessToken), [0, names.slice(0, 5).filter((name: string) => name !== 'Alpine')]);
  assert.deepEqual(await tags('&ParentId=' + ids.collection), [0, []]);
  assert.deepEqual(await tags('&ParentId=' + ids.collection + '&Recursive=true'), [10, names]);
  for (const scope of ['SearchTerm=now', 'Tags=Snow', 'Years=2025', 'OfficialRatings=PG', 'IsPlayed=true', 'Genres=Travel']) {
    assert.deepEqual(await tags('&' + scope), [0, []], scope);
  }
  assert.equal((await get('/OfficialRatings', readerLogin.AccessToken, false)).status, 404);
  const legacy = await get('/Items/Filters?IncludeItemTypes=Movie', login.AccessToken, false);
  assert.equal(legacy.status, 200);
  const filters = await legacy.json();
  assert.deepEqual(filters.OfficialRatings, ['PG']);
  assert.deepEqual(filters.Years, [2025]);
  const updated = await post(ids.movie, JSON.stringify({ Name: 'Winter crossings',
    Tags: ['S', '2025', 'été', '山', '林海雪原', '白雪', '雪山'] }), key.AccessToken);
  assert.equal(updated.status, 204, await updated.text());
  const search = (term: string) => tags('&SearchTerm=' + encodeURIComponent(term), login.AccessToken);
  for (const term of ['S', '2', '雪', '山', '雪原']) assert.deepEqual(await search(term), [0, []]);
  for (const term of ['ete', 'été']) assert.deepEqual(await search(term), [1, ['été']]);
  assert.deepEqual(await search('20'), [1, ['2025']]);
  assert.deepEqual(await search('林海'), [1, ['林海雪原']]);
});
