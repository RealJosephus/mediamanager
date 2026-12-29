import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { createWebServerFixture } from '../web-fixture.ts';

type Fixture = Awaited<ReturnType<typeof createWebServerFixture>>;
type Film = { Id: string; Name: string };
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
  return { played, liked, next };
}

export async function browseRecommendations(page: Page, fixture: Fixture, movies: Awaited<ReturnType<typeof watchAndFavorite>>,
  client: 'Jellyfin' | 'Emby') {
  const emby = client === 'Emby';
  const [response] = await Promise.all([
    page.waitForResponse(row => {
      const url = new URL(row.url());
      return row.request().method() === 'GET' && url.origin === fixture.origin &&
        url.pathname.toLowerCase() === (emby ? '/emby' : '') + '/movies/recommendations';
    }),
    page.getByText('Suggestions', { exact: true }).filter({ visible: true }).first().click(),
  ]);
  assert.equal(response.status(), 200);
  const params = new URL(response.url()).searchParams;
  const query = Object.fromEntries([...params].map(([key, value]) => [key.toLowerCase(), value]));
  assert.equal(query.categorylimit, '6');
  assert.equal(query.itemlimit, emby ? '12' : '20');
  if (emby) {
    assert.equal(query.parentid, undefined);
    assert.equal(query.userid, fixture.userId);
    assert.equal(query.groupprogramsbyseries, 'true');
  } else assert.match(query.parentid, /^[a-f0-9-]{32,36}$/iu);
  const fields = [...params].flatMap(([key, value]) => key.toLowerCase() === 'fields' ? value.split(',') : []);
  assert.ok(fields.includes('PrimaryImageAspectRatio'));
  assert.ok(fields.includes(emby ? 'ProductionYear' : 'MediaSourceCount'));
  const categories: Category[] = await response.json();
  const { played, liked, next } = movies;
  assert.deepEqual(categories.map(row => [row.RecommendationType, row.BaselineItemName]), [
    ['SimilarToRecentlyPlayed', played.Name], ['SimilarToLikedItem', liked.Name],
    ['HasDirectorFromRecentlyPlayed', 'Coral North'], ['HasActorFromRecentlyPlayed', 'Moss Vale'],
  ]);
  assert.equal(categories[0].CategoryId, played.Id);
  assert.equal(categories[1].CategoryId, liked.Id);
  const headings = ['Because you watched ' + played.Name, 'Because you like ' + liked.Name, 'Directed by Coral North', 'Starring Moss Vale'];
  const section = (title: string) => page.locator('.verticalSection:visible').filter({ has: page.getByText(title, { exact: true }) });
  for (const [index, category] of categories.entries()) {
    assert.ok(category.Items.every(item => item.Id !== played.Id && !item.UserData.Played && item.Type === 'Movie'));
    const film = category.Items.find(item => item.Id === next.Id);
    assert.equal(film?.Name, next.Name);
    assert.equal(film?.ProductionYear, 2025);
    await section(headings[index]).getByText(next.Name, { exact: true }).first().waitFor();
  }
  return { headings, next, card: section(headings[1]).getByText(next.Name, { exact: true }).first() };
}
