import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { browseRecommendations, watchAndFavorite } from './fixtures/movie-recommendations.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web opens movie suggestions from watched, favorite, director and actor shelves', {
  timeout: 240000,
}, async t => {
  const { fixture, page, check } = await administrator(t, undefined, 'recommendations');
  const movies = await watchAndFavorite(fixture);
  await page.locator('#indexPage a[aria-label="Web Movies"]').click();
  await page.locator('.libraryPage:visible .card[data-id="' + movies.next.Id + '"]').first().waitFor();
  const { next, card, headings } = await browseRecommendations(page, fixture, movies, 'Jellyfin');
  await card.click();
  await page.locator('#itemDetailPage:visible .nameContainer').filter({ hasText: next.Name }).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('id'), next.Id);
  check({ headings, next: next.Id });
});
