import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { createWebServerFixture } from '../web-fixture.ts';

type Fixture = Awaited<ReturnType<typeof createWebServerFixture>>;
type Film = { Id: string; Name: string };
const resumeTicks = 450000000;
type Category = { RecommendationType: string; CategoryId: string; BaselineItemName: string;
  Items: Array<Film & { Type: string; ProductionYear: number; UserData: { Played: boolean } }> };

export async function watchAndFavorite(fixture: Fixture) {
  const path = '/Users/' + fixture.userId;
  const listing = await fixture.administratorRequest(path + '/Items?Recursive=true&IncludeItemTypes=Movie');
  assert.equal(listing.status, 200);
  const movies: Film[] = (await listing.json()).Items;
  const played = movies.find(item => item.Name === 'Web feature');
  const liked = movies.find(item => item.Name === 'Second showing');
  const next = movies.find(item => item.Name === 'Harbour lights');
  assert.ok(played && liked && next);
  const watched = await fixture.administratorRequest(path + '/PlayedItems/' + played.Id, { method: 'POST' });
  assert.equal(watched.status, 200);
  assert.equal((await watched.json()).Played, true);
  const favorite = await fixture.administratorRequest(path + '/FavoriteItems/' + liked.Id, { method: 'POST' });
  assert.equal(favorite.status, 200);
  assert.equal((await favorite.json()).IsFavorite, true);
  const partial = await fixture.administratorRequest(path + '/Items/' + liked.Id + '/UserData', {
    method: 'POST', body: { PlaybackPositionTicks: resumeTicks, LastPlayedDate: new Date().toISOString(), PlayCount: 1, Played: false },
  });
  assert.equal(partial.status, 200);
  const history = await partial.json();
  assert.equal(history.PlaybackPositionTicks, resumeTicks);
  assert.equal(history.IsFavorite, true);
  return { played, liked, next };
}

export async function browseRecommendations(page: Page, fixture: Fixture, movies: Awaited<ReturnType<typeof watchAndFavorite>>,
  client: 'Jellyfin' | 'Emby') {
  const emby = client === 'Emby';
  const legacy = !emby && await page.locator('#moviesPage:visible #suggestionsTab').count() === 1;
  const modern = !emby && !legacy;
  if (modern) await page.locator('button[aria-controls="library-view-menu"]:visible').click();
  const suggestions = modern ? page.locator('#library-view-menu').getByRole('menuitem', { name: 'Suggestions', exact: true })
    : legacy ? page.locator('.emby-tab-button[data-index="1"]:visible').filter({ hasText: 'Suggestions' })
    : page.getByText('Suggestions', { exact: true }).filter({ visible: true }).first();
  await suggestions.waitFor();
  const library = (emby ? '/emby' : '') + '/users/' + fixture.userId.toLowerCase() + '/items';
  const read = (path: string) => page.waitForResponse(row => {
    const url = new URL(row.url());
    return row.request().method() === 'GET' && url.origin === fixture.origin && url.pathname.toLowerCase() === path;
  });
  const [response, resume, latest] = await Promise.all([
    read((emby ? '/emby' : '') + '/movies/recommendations'),
    read(emby ? library + '/resume' : legacy ? library : '/useritems/resume'),
    read(emby || legacy ? library + '/latest' : '/items/latest'),
    suggestions.click(),
  ]);
  if (modern) assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('tab'), '1');
  for (const result of [response, resume, latest]) assert.equal(result.status(), 200, new URL(result.url()).pathname);
  const parameters = (url: string) => Object.fromEntries([...new URL(url).searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  const params = new URL(response.url()).searchParams;
  const query = parameters(response.url()), resumeQuery = parameters(resume.url()), latestQuery = parameters(latest.url());
  assert.match(resumeQuery.parentid, /^[a-f0-9-]{32,36}$/iu);
  assert.equal(latestQuery.parentid, resumeQuery.parentid);
  assert.equal(resumeQuery.includeitemtypes, 'Movie');
  assert.equal(query.categorylimit, '6');
  // The legacy grid sizes its row to the viewport. The React section uses
  // the SDK and requests twenty items independently of the viewport.
  assert.equal(query.itemlimit, emby ? '12' : legacy ? '6' : '20');
  assert.equal(query.parentid, resumeQuery.parentid);
  if (emby) {
    assert.equal(query.userid, fixture.userId);
    assert.equal(query.groupprogramsbyseries, 'true');
    assert.equal(latestQuery.limit, '12');
  } else if (legacy) {
    assert.equal(resumeQuery.filters, 'IsResumable');
    assert.equal(resumeQuery.sortby, 'DatePlayed');
    assert.equal(resumeQuery.sortorder, 'Descending');
    assert.equal(resumeQuery.limit, '3');
    assert.equal(resumeQuery.enabletotalrecordcount, 'false');
    assert.equal(latestQuery.limit, '18');
    assert.equal(latestQuery.includeitemtypes, 'Movie');
  } else {
    assert.equal(query.userid, fixture.userId);
    assert.equal(resumeQuery.userid, fixture.userId);
    assert.equal(latestQuery.userid, fixture.userId);
    assert.equal(resumeQuery.enabletotalrecordcount, 'false');
    assert.equal(latestQuery.includeitemtypes, 'Movie');
  }
  const fields = [...params].flatMap(([key, value]) => key.toLowerCase() === 'fields' ? value.split(',') : []);
  assert.ok(fields.includes('PrimaryImageAspectRatio'));
  assert.ok(fields.includes(emby ? 'ProductionYear' : 'MediaSourceCount'));
  const categories: Category[] = await response.json();
  const { played, liked, next } = movies;
  const resumable = (await resume.json()).Items;
  assert.deepEqual(resumable.map((row: Film) => row.Id), [liked.Id]);
  assert.equal(resumable[0].UserData.PlaybackPositionTicks, resumeTicks);
  assert.equal(resumable[0].UserData.IsFavorite, true);
  const additions: Film[] = await latest.json();
  assert.deepEqual(additions.map(row => row.Id).sort(), [liked.Id, next.Id].sort());
  assert.deepEqual(categories.map(row => [row.RecommendationType, row.BaselineItemName]), [
    ['SimilarToRecentlyPlayed', played.Name], ['SimilarToLikedItem', liked.Name],
    ['HasDirectorFromRecentlyPlayed', 'Coral North'], ['HasActorFromRecentlyPlayed', 'Moss Vale'],
  ]);
  assert.equal(categories[0].CategoryId, played.Id);
  assert.equal(categories[1].CategoryId, liked.Id);
  const headings = ['Because you watched ' + played.Name, 'Because you like ' + liked.Name, 'Directed by Coral North', 'Starring Moss Vale'];
  const section = (title: string) => page.locator('.verticalSection:visible').filter({ has: page.getByText(title, { exact: true }) });
  const watching = 'Continue Watching', recentlyAdded = emby ? 'Latest Movies' : 'Recently Added Movies';
  await section(watching).getByText(liked.Name, { exact: true }).first().waitFor();
  await section(recentlyAdded).getByText(next.Name, { exact: true }).first().waitFor();
  for (const [index, category] of categories.entries()) {
    assert.ok(category.Items.every(item => item.Id !== played.Id && !item.UserData.Played && item.Type === 'Movie'));
    const film = category.Items.find(item => item.Id === next.Id);
    assert.equal(film?.Name, next.Name);
    assert.equal(film?.ProductionYear, 2025);
    await section(headings[index]).getByText(next.Name, { exact: true }).first().waitFor();
  }
  return { headings: [watching, recentlyAdded, ...headings], next, card: section(headings[1]).getByText(next.Name, { exact: true }).first() };
}
