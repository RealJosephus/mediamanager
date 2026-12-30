import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { catalogMatchPlan, type CatalogIdentifiers } from '../../src/library/catalog-match.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { createTestApplication } from '../helpers/application.ts';
import { listeningPort } from '../helpers/listening-port.ts';

test('catalog IDs intersect the visible library before paging and reject conflicting identities', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const db = await createPostgresTestDatabase(t, 'catalog_match');
  const visible: string[] = [];
  for (const [Name, tmdb, imdb] of [
    ['A hidden', '3421', 'tt123'], ['B other cut', '3421', 'tt124'], ['C unrelated', '3422', 'tt124'],
    ['D local title', '3421', 'TT123'], ['E original title', '', 'tt123'], ['F international', '3421', ''],
  ] as const) {
    const Id = randomUUID();
    if (Name !== 'A hidden') visible.push(Id);
    await db.insert('BaseItems', {
      Id, Name, Type: 'MediaBrowser.Controller.Entities.Movies.Movie', PresentationUniqueKey: Id,
      CleanName: Name.toLowerCase(), SortName: Name.toLowerCase(), MediaType: 'Video', UnratedType: 'Movie',
      IsFolder: false, IsInMixedFolder: false, IsLocked: false, IsMovie: true, IsRepeat: false, IsSeries: false,
      IsVirtualItem: false, Path: '/' + Id + '.mkv', Genres: '', Studios: '', Tags: '', ProductionLocations: '', Data: '{}',
    });
    for (const [ProviderId, ProviderValue] of [['TmDb', tmdb], ['Imdb', imdb]] as const) {
      if (ProviderValue) await db.insert('BaseItemProviders', { ItemId: Id, ProviderId, ProviderValue });
    }
  }
  const read = (startindex: number, ids: CatalogIdentifiers) => queryPostgresItemPage(db,
    { includeitemtypes: ['Movie'], limit: 1, startindex, sortby: ['Name'] },
    { scope: { ids: visible }, itemIdsPlan: catalogMatchPlan(db.schemaName, ids) });
  for (const [index, title] of ['D local title', 'E original title', 'F international'].entries()) {
    const page = await read(index, [['tmdb', '3421'], ['imdb', 'tt123']]);
    assert.equal(page.total, 3);
    assert.deepEqual(page.rows.map(row => row.Name), [title]);
    assert.ok(!page.plan.text.includes('tt123'));
  }
  assert.equal((await read(0, [['imdb', "tt123' OR true"]])).total, 0);
  assert.equal((await read(0, [['tvdb', '3421']])).total, 0);
  assert.equal((await read(0, [['tmdb', '3421']])).total, 3);

  const [cut, unrelated, local, original, international] = visible;
  for (const [ItemId, ProviderId, ProviderValue] of [
    [cut, 'iMDB', 'tt123'], [unrelated, 'MusicBrainz', ' \tABcd\u00a0'],
    [local, 'IMDB', '\ufefftt123\n'], [local, 'Custom', 'A'], [local, 'custom', 'B'],
    [original, 'AniList', '77'], [original, 'ANILIST', '78'],
    [international, 'IMDb', ' \t\n'], [international, 'TvDB', '\u3000ABC '],
  ] as const) {
    await db.insert('BaseItemProviders', { ItemId, ProviderId, ProviderValue });
  }
  // Neither a second spelling of an ID nor unrelated plugin metadata can
  // duplicate a movie. A contradiction must be removed before LIMIT and COUNT.
  for (const [index, title] of ['D local title', 'F international'].entries()) {
    const page = await read(index, [['tmdb', '3421'], ['imdb', 'TT123']]);
    assert.equal(page.total, 2);
    assert.deepEqual(page.rows.map(row => row.Name), [title]);
  }
  assert.equal((await read(0, [['tmdb', '3421']])).total, 2);
  assert.equal((await read(0, [['imdb', 'tt123']])).total, 1);
  assert.equal((await read(0, [['tvdb', 'abc']])).total, 0);
  assert.equal((await read(0, [['tvdb', 'ABC']])).total, 1);
  assert.equal((await read(0, [['musicbrainz', 'abcd']])).total, 1);
});

test('provider lookup is private, scoped to the signed-in viewer and rejects an ambiguous or empty filter', async t => {
  const user = { Id: '1'.repeat(32), Policy: { EnableMediaPlayback: true, IsDisabled: false } };
  let apiKey = false, revoked = false, calls = 0;
  const app = await createTestApplication({
    configuration: { IsStartupWizardCompleted: true },
    authentication: {
      authenticate: async () => ({ IsAuthenticated: true, IsApiKey: apiKey, UserId: user.Id, User: user }),
      authorize() {},
    },
    users: { async getUser() { return revoked ? null : user; } },
    library: {
      async queryItems(input: unknown, options?: { user?: unknown; catalogIds?: CatalogIdentifiers }) {
        calls++;
        assert.ok(input instanceof URLSearchParams);
        assert.ok(options);
        assert.deepEqual(options.user, user);
        assert.deepEqual(options.catalogIds, [['tmdb', '45'], ['tvdb', '37']]);
        assert.equal(input.get('IncludeItemTypes'), 'Series');
        assert.equal(input.get('Fields'), 'ProviderIds');
        assert.equal(input.get('StartIndex'), '5');
        assert.equal(input.get('Limit'), '2');
        assert.equal(input.has('SearchTerm'), false);
        return { Items: [], TotalRecordCount: 0, StartIndex: 5 };
      },
    },
  });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => app.server.close(() => resolve())));
  const request = (query: string) => fetch('http://127.0.0.1:' + listeningPort(app.server) + '/Users/Me/Items/ByProviderIds?' + query);
  const selection = 'Domain=series&TVDB=37&Tmdb=45&StartIndex=5&Limit=2';
  for (const query of ['Domain=movie', 'Tmdb=45', 'Domain=person&Imdb=12', 'Domain=movie&Tmdb=%20',
    selection + '&tmdb=45', selection + '&UserId=' + user.Id, 'Domain=movie&Tmdb=1&Limit=101']) {
    assert.equal((await request(query)).status, 400, query);
  }
  assert.equal(calls, 0);
  const response = await request(selection);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
  assert.deepEqual(await response.json(), { Items: [], TotalRecordCount: 0, StartIndex: 5 });
  revoked = true;
  assert.equal((await request(selection)).status, 403);
  revoked = false;
  apiKey = true;
  assert.equal((await request(selection)).status, 403);
  apiKey = false;
  user.Policy.EnableMediaPlayback = false;
  assert.equal((await request(selection)).status, 403);
  assert.equal(calls, 2);
});
