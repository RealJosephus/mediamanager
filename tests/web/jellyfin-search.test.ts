import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { installTitleIndex } from './fixtures/dashboard/title-index.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web searches a scanned film and its credits without widening a viewer’s search scope', {
  // Revisit the same indexed title in the same session after four policy changes.
  timeout: 240000 + 4 * 61000,
}, async t => {
  let phase = 'prepare';
  const calls: Array<{ term: string; path: string; status: number; types: string }> = [];
  t.after(() => t.diagnostic(JSON.stringify({ phase, calls })));
  const { fixture, client, page: admin, signIn, check, verifyParentalMusic, waitForQueryExpiry } =
    await administrator(t, undefined, 'search');
  const film = fixture.media?.item;
  assert.ok(film?.Id);
  const indexed = await installTitleIndex(fixture);
  const alias = await indexed(film.Name, film.Id);
  const folders = await (await fixture.administratorRequest('/Library/VirtualFolders')).json();
  const folder = folders.find((row: { Name: string }) => row.Name === fixture.media!.libraryName);
  assert.ok(folder?.ItemId);
  const setExcluded = async (exclude: boolean) => {
    const changed = await fixture.administratorRequest('/Library/VirtualFolders/LibraryOptions', {
      method: 'POST', body: { Id: folder.ItemId, LibraryOptions: { ...folder.LibraryOptions, ExcludeFromSearch: exclude } },
    });
    assert.equal(changed.status, 204);
  };
  const password = 'controlled-search-viewer';
  fixture.secrets.add(password);
  const response = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Search viewer', Password: password } });
  assert.equal(response.status, 200);
  const user = await response.json();
  const { page, userRequest } = await signIn(user.Name, password, user.Id);
  const account = '/Users/' + user.Id;
  const parental = client.origin + '/index.html#/dashboard/users/' + user.Id + '/parentalcontrol';
  const form = admin.locator('form.userParentalControlForm');
  const rating = form.locator('#selectMaxParentalRating');
  async function setRating(label: string, subScore: number) {
    phase = 'set parental rating ' + label;
    const blockMusic = subScore === 0;
    await rating.selectOption({ label });
    await form.locator('.blockUnratedItems').getByText('Music', { exact: true }).click();
    const [saved] = await Promise.all([
      admin.waitForResponse(entry => entry.request().method() === 'POST' &&
        new URL(entry.url()).pathname.toLowerCase() === (account + '/Policy').toLowerCase()),
      form.locator('button[type="submit"]').click(),
    ]);
    assert.equal(saved.status(), 204);
    const current = await fixture.administratorRequest(account);
    assert.equal(current.status, 200);
    for (const policy of [saved.request().postDataJSON(), (await current.json()).Policy]) {
      assert.equal(policy.MaxParentalRating, 7);
      assert.equal(policy.MaxParentalSubRating, subScore);
      assert.deepEqual(policy.BlockUnratedItems, blockMusic ? ['Music'] : []);
    }
    await admin.reload();
    await rating.locator('option:checked').filter({ hasText: new RegExp('^' + label + '$', 'u') }).waitFor({ state: 'attached' });
    await verifyParentalMusic(user.Id, blockMusic);
  }
  const lookup = (url: URL, name: string) => [...url.searchParams].find(([key]) => key.toLowerCase() === name)?.[1];
  page.on('response', entry => {
    const url = new URL(entry.url());
    const term = lookup(url, 'searchterm');
    if (url.origin === fixture.origin && term) calls.push({ term, path: url.pathname, status: entry.status(),
      types: lookup(url, 'includeitemtypes') ?? '' });
  });
  phase = 'open global search';
  const initial = page.waitForResponse(entry => {
    const url = new URL(entry.url());
    return url.origin === fixture.origin && url.pathname === '/Items' && lookup(url, 'sortby')?.includes('IsFavoriteOrLiked') === true;
  });
  await page.goto(client.origin + '/index.html#/search');
  assert.equal((await initial).status(), 200);
  const search = page.locator('#searchPage:visible');
  const input = search.locator('#searchTextInput');
  const results = search.locator('.searchResults');
  const empty = search.locator('.noItemsMessage');
  const match = (term: string, route: string) => page.waitForResponse(entry => {
    const url = new URL(entry.url());
    return url.origin === fixture.origin && url.pathname === route && lookup(url, 'searchterm') === term &&
      (route !== '/Items' || lookup(url, 'includeitemtypes')?.includes('Movie') === true);
  });
  async function query(term: string, visible: boolean) {
    phase = 'search ' + term;
    const entries = ['/Items', '/Persons', '/Studios', '/Artists'].map(route => match(term, route));
    await input.fill(term);
    const expected = term === alias ? [[film!.Name], [], [], []] : [[film!.Name], ['Web feature lead'], ['Web feature studio'], []];
    for (const [index, entry] of (await Promise.all(entries)).entries()) {
      const url = new URL(entry.url());
      assert.equal(entry.status(), 200, url.pathname);
      assert.equal(lookup(url, 'userid'), user.Id);
      const data = await entry.json();
      assert.deepEqual(data.Items.map((item: { Name: string }) => item.Name), visible ? expected[index] : [], url.pathname);
      if (index === 0 && visible) assert.equal(data.Items[0].Id, film!.Id);
    }
    if (visible) {
      await results.locator('.card[data-id="' + film!.Id + '"]').first().waitFor();
      for (const label of expected.slice(1).flat()) {
        await results.locator('.card').filter({ hasText: label }).first().waitFor();
      }
    } else {
      await empty.filter({ hasText: term }).waitFor();
      assert.ok((await empty.innerText()).includes(term));
      assert.equal(await results.locator('.card').count(), 0);
    }
  }
  let searchedAlias = false;
  async function searchIndex(visible: boolean) {
    phase = 'check immediate viewer access to the independently indexed movie';
    const options = new URLSearchParams({
      UserId: user.Id, SearchTerm: alias, IncludeItemTypes: 'Movie', Limit: '1',
    });
    const response = await userRequest('/Search/Hints?' + options);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.TotalRecordCount, Number(visible));
    const expected = visible ? [[film!.Id, film!.Name]] : [];
    assert.deepEqual(body.SearchHints.map(({ ItemId, Name }: { ItemId: string; Name: string }) => [ItemId, Name]), expected);
    const items = await userRequest('/Items?' + options + '&Recursive=true&EnableTotalRecordCount=true');
    assert.equal(items.status, 200);
    const result = await items.json();
    assert.equal(result.TotalRecordCount, Number(visible));
    assert.deepEqual(result.Items.map(({ Id, Name }: { Id: string; Name: string }) => [Id, Name]), expected);
    if (searchedAlias) {
      phase = 'expire the previous Jellyfin Web search for the same term';
      t.diagnostic(JSON.stringify(await waitForQueryExpiry()));
    }
    await query(alias, visible);
    searchedAlias = true;
  }
  await query('Web fe', true);
  await searchIndex(true);
  phase = 'exclude the library';
  await setExcluded(true);
  await query('Web feat', false);
  await searchIndex(false);
  phase = 'open the excluded film by identity';
  const direct = await userRequest('/Users/' + user.Id + '/Items/' + film.Id);
  assert.equal(direct.status, 200);
  const detail = await direct.json();
  assert.equal(detail.Name, film.Name);
  assert.equal(detail.OfficialRating, 'TV-Y7-FV');
  assert.equal(detail.People[0].Name, 'Web feature lead');
  assert.equal(detail.Studios[0].Name, 'Web feature studio');
  phase = 'restore the library';
  await setExcluded(false);
  await query('Web featu', true);
  await searchIndex(true);
  // Both choices have the same age score. Only the subscore changes. The
  // signed-in viewer must observe each policy without replacing the session.
  await admin.goto(parental);
  await verifyParentalMusic(user.Id, false);
  await setRating('TV-Y7', 0);
  await query('Web featur', false);
  await searchIndex(false);
  await indexed(film.Name, film.Id);
  const item = '/Items/' + film.Id;
  for (const [path, method] of [[account + item, 'GET'], [item + '/PlaybackInfo', 'GET'], [item + '/PlaybackInfo', 'POST'],
    [item + '/File', 'GET'], [item + '/File', 'HEAD']] as const) {
    const denied = await userRequest(path, { method, ...(method === 'POST' && { body: { UserId: user.Id } }) });
    assert.equal(denied.status, 404, path);
    assert.equal(denied.headers.get('Content-Range'), null);
    assert.equal(denied.headers.get('Accept-Ranges'), null);
    if (method === 'HEAD') assert.equal(await denied.text(), '');
    else {
      const { traceId, ...problem } = await denied.json();
      assert.ok(traceId);
      assert.deepEqual(problem, { type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', title: 'Not Found', status: 404 });
    }
  }
  assert.equal((await fixture.administratorRequest(item)).status, 200);
  await setRating('TV-Y7-FV', 1);
  const playback = await userRequest(item + '/PlaybackInfo');
  assert.equal(playback.status, 200);
  assert.ok((await playback.json()).MediaSources.some((source: { Id: string }) => source.Id === film.Id));
  assert.equal((await userRequest(item + '/File', { method: 'HEAD' })).status, 200);
  await query('Web feature', true);
  await searchIndex(true);
  phase = 'open search result';
  await results.locator('.card[data-id="' + film.Id + '"] .cardText a').first().click();
  await page.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: film.Name }).waitFor();
  assert.ok(page.url().includes(film.Id));
  check({ phase, film: film.Id, calls });
});
