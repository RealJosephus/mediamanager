import { fixtureArray, fixtureField, fixtureObject, fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { createTmdbPlugin } from '../../plugins/tmdb/plugin.js';
import { parseSeriesStatus, parseAirDays } from '../../src/metadata/television.js';
import { parseNfo } from '../../plugins/nfo/parser.js';
import { tmdbExternalUrls } from '../../plugins/tmdb/external.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';

// The recorded reference DLL uses Windows China Standard Time for local DateTime conversion.
process.env.TZ = 'Asia/Shanghai';

const inputs: typeof import('./fixtures/tmdb-provider-input.json') = JSON.parse(readFileSync(new URL('./fixtures/tmdb-provider-input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/tmdb-provider-oracle.json') = JSON.parse(readFileSync(new URL('./fixtures/tmdb-provider-oracle.json', import.meta.url), 'utf8'));
const searchKeys = ['Name', 'SearchProviderName', 'ImageUrl', 'Overview', 'PremiereDate', 'ProductionYear', 'ProviderIds', 'IndexNumber', 'ParentIndexNumber', 'IndexNumberEnd'];
const itemKeys = ['Type', 'Name', 'OriginalTitle', 'Overview', 'CommunityRating', 'Studios', 'Genres', 'Tags', 'HomePageUrl', 'RunTimeTicks', 'EndDate', 'PremiereDate', 'ProductionYear', 'ProviderIds', 'OfficialRating', 'RemoteTrailers', 'OriginalLanguage', 'IndexNumber', 'ParentIndexNumber', 'IndexNumberEnd', 'Status'];
const pick = (value: unknown, keys: readonly string[]) =>
  Object.fromEntries(keys.map(key => [key, fixtureField(value, key) ?? null] as const));
const dates = (item: ReturnType<typeof pick>) => {
  for (const key of ['PremiereDate', 'EndDate']) {
    const value = item[key];
    if (typeof value === 'string' && value.endsWith('Z')) item[key] = new Date(value).toISOString();
  }
  return item;
};
function project(result: unknown, operation: string) {
  if (operation === 'getImages') return result;
  if (operation === 'search') return fixtureArray(result).map(entry => dates(pick(entry, searchKeys)));
  const metadata = fixtureObject(result), source = metadata.Item;
  const item = source ? dates(pick(source, itemKeys)) : null;
  if (item) {
    for (const key of ['Studios', 'Genres', 'Tags', 'RemoteTrailers']) item[key] ??= [];
    if (item.RunTimeTicks != null) item.RunTimeTicks = String(item.RunTimeTicks);
    if (item.CommunityRating != null) item.CommunityRating = Math.fround(Number(item.CommunityRating));
    item.RemoteTrailers = fixtureArray(item.RemoteTrailers).map(trailer => pick(trailer, ['Url', 'Name']));
  }
  const people = metadata.People
    ? fixtureArray(metadata.People).map(person => pick(person, ['Name', 'Role', 'Type', 'SortOrder', 'ImageUrl', 'ProviderIds']))
    : null;
  return { HasMetadata: metadata.HasMetadata, QueriedById: metadata.QueriedById ?? false,
    ResultLanguage: metadata.ResultLanguage ?? null, Item: item, People: people };
}
function requestShape(value: string | URL) {
  const url = new URL(value, 'https://fixture.invalid');
  const query = Object.fromEntries(url.searchParams); delete query.api_key;
  if (query.append_to_response) query.append_to_response = query.append_to_response.split(',').sort().join(',');
  return { path: url.pathname, query };
}

test('TMDB new providers match actual DLL projection and outbound query semantics', async (t) => {
  for (const sample of inputs.cases) await t.test(sample.name, async () => {
    const requests: URL[] = [];
    const routes: Record<string, unknown> = { ...inputs.routes, ...sample.routes };
    const client = new TmdbClient({ configuration: { ...inputs.configuration, ...sample.configuration }, apiKey: 'fixture-key', fetch: async (value) => {
      const url = new URL((value as string | URL)); requests.push(url);
      assert.ok(Object.hasOwn(routes, url.pathname), `Unexpected request ${url.pathname}`);
      const response = routes[url.pathname]; return response == null ? new Response(null, { status: 404 }) : Response.json(response);
    } });
    const provider = createTmdbPlugin({ client, parseName: (Name) => ({ Name }) }).providers.find((entry) => entry.id === sample.provider);
    assert.ok(provider, sample.provider);
    let result: unknown;
    if (sample.operation === 'getImages') {
      assert.ok(provider.kind === 'image', sample.provider);
      result = await provider.getImages(sample.info);
    } else {
      assert.ok(provider.kind === 'remote', sample.provider);
      result = await (sample.operation === 'search' ? provider.search(sample.info) : provider.getMetadata(sample.info));
    }
    const expected = native.Cases.find((entry) => entry.Name === sample.name);
    const actualProjected = project(result, sample.operation);
    const expectedProjected = project(expected!.Result, sample.operation);
    // Current Jellyfin TmdbEpisodeProvider.cs sets ProviderIds.Tmdb when remote.id > 0 (D10-04).
    if (sample.provider === 'TmdbEpisodeProvider') {
      const episodeRequest = requests.find(url => /\/episode\//.test(url.pathname));
      const episodePayload = episodeRequest && routes[episodeRequest.pathname];
      const episodeId = fixtureField(episodePayload, 'id');
      if (typeof episodeId === 'number' && episodeId > 0) {
        if (sample.operation === 'getMetadata' && fixtureValue(expectedProjected, "Item")) {
          (fixtureValue(expectedProjected, "Item") as { ProviderIds: unknown }).ProviderIds = { Tmdb: String(episodeId), ...(fixtureValue(fixtureValue(expectedProjected, "Item"), "ProviderIds") as object) };
        } else if (sample.operation === 'search' && fixtureValue(expectedProjected, "0")) {
          (fixtureValue(expectedProjected, "0") as { ProviderIds: unknown }).ProviderIds = { Tmdb: String(episodeId), ...(fixtureValue(fixtureValue(expectedProjected, "0"), "ProviderIds") as object) };
        }
      }
    }
    assert.deepEqual(actualProjected, expectedProjected);
    assert.deepEqual(requests.map(requestShape), expected!.Requests.map(requestShape));
  });
});

test('NFO and TMDB SeriesStatus share the actual native alias and enum behavior', () => {
  for (const sample of native.Statuses) {
    assert.equal(parseSeriesStatus(sample.Input), sample.Output, sample.Input);
    const result = parseNfo(`<tvshow><status>${sample.Input}</status></tvshow>`, { type: 'Series' });
    assert.equal(result.Item.Status ?? null, sample.Output, sample.Input);
  }
  for (const sample of native.AirDays) {
    assert.deepEqual(parseAirDays(sample.Input), sample.Output, sample.Input);
    assert.deepEqual(parseNfo(`<tvshow><airs_dayofweek>${sample.Input}</airs_dayofweek></tvshow>`, { type: 'Series' }).Item.AirDays, sample.Output, sample.Input);
  }
});

test('TMDB external identities preserve the native collection and display order rules', () => {
  const registry = new MetadataRegistry(); registry.register(createTmdbPlugin({ client: testDouble<TmdbClient>({}) }));
  const discover = (Type: string, extra: { IsMovie?: boolean } = {}) => registry.discover({ item: { Type, ...extra }, kind: 'externalId', includeDisabled: true }).map((provider) => provider.getExternalIdInfo!());
  assert.deepEqual(discover('Movie'), [{ Name: 'TheMovieDb', Key: 'Tmdb', Type: 'Movie' }, { Name: 'TheMovieDb', Key: 'TmdbCollection', Type: 'BoxSet' }]);
  assert.deepEqual(discover('BoxSet'), []);
  assert.equal(discover('LiveTvProgram').length, 0); assert.equal(discover('LiveTvProgram', { IsMovie: true }).length, 1);
  const episode = { Type: 'Episode', SeriesProviderIds: { Tmdb: '10' }, SeasonIndexNumber: 2, IndexNumber: 3 };
  assert.deepEqual(tmdbExternalUrls(episode), ['https://www.themoviedb.org/tv/10/season/2/episode/3']);
  assert.deepEqual(tmdbExternalUrls({ ...episode, SeriesDisplayOrder: 'OriginalAirDate' }), tmdbExternalUrls(episode));
  assert.deepEqual(tmdbExternalUrls({ ...episode, SeriesDisplayOrder: 'originalAirDate' }), []);
  assert.deepEqual(tmdbExternalUrls({ ...episode, SeriesDisplayOrder: 'dvd' }), []);
  assert.deepEqual(tmdbExternalUrls({ ...episode, SeasonIndexNumber: null }), []);
  for (const sample of native.ExternalUrls) {
    assert.deepEqual(tmdbExternalUrls({ ...episode, SeriesDisplayOrder: sample.DisplayOrder }), sample.Episode);
    assert.deepEqual(tmdbExternalUrls({ Type: 'Season', SeriesProviderIds: { Tmdb: '10' }, IndexNumber: 2, SeriesDisplayOrder: sample.DisplayOrder }), sample.Season);
  }
  const types = ['Movie', 'Series', 'Season', 'Episode', 'Person', 'BoxSet', 'MusicVideo', 'Trailer'];
  for (const source of native.ExternalIds) {
    const provider = registry.plugins()[0].providers.find((entry) => entry.id === source.Id);
    assert.deepEqual(provider!.getExternalIdInfo!(), { Name: source.ProviderName, Key: source.Key, Type: source.Type });
    assert.deepEqual(types.filter((type) => provider!.itemTypes.includes(type)), source.Supported);
  }
});

test('registry uses native image configuration and full refresh locking independently of metadata', () => {
  const registry = new MetadataRegistry(); registry.register(createTmdbPlugin({ client: testDouble<TmdbClient>({}) }));
  const item = { Type: 'Movie', IsLocked: true };
  assert.equal(registry.discover({ item, kind: 'image' }).length, 0);
  assert.equal(registry.discover({ item, kind: 'image', imageRefreshMode: 'FullRefresh' }).length, 1);
  assert.equal(registry.discover({ item: { ...item, IsLocked: false, ExtraType: 'Trailer' }, kind: 'image' }).length, 0);
  for (const kind of ['remote', 'image']) {
    assert.equal(registry.discover({ item: { Type: 'Movie' }, kind, libraryOptions: { TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] } }).length, 0);
    assert.equal(registry.discover({ item, kind, includeDisabled: true }).length, 1);
  }
  assert.equal(registry.discover({ item, kind: 'externalId' }).length, 2);
});

test('a combined episode with one surviving response keeps null names and cached data unchanged', async () => {
  const remote = { id: 101, name: null, overview: null };
  const client = new TmdbClient({ apiKey: 'fixture-key', fetch: async (value) => {
    const url = new URL((value as string | URL));
    if (url.pathname.endsWith('/configuration')) return Response.json(inputs.routes['/3/configuration']);
    return url.pathname.endsWith('/episode/1') ? Response.json(remote) : new Response(null, { status: 404 });
  } });
  const provider = createTmdbPlugin({ client }).providers.find((entry) => entry.id === 'TmdbEpisodeProvider');
  const result = await provider!.getMetadata({ SeriesProviderIds: { Tmdb: '10' }, IndexNumber: 1, IndexNumberEnd: 2 });
  assert.ok('Item' in result && 'People' in result);
  assert.equal(result.Item.Name, null); assert.equal(result.Item.Overview, null); assert.equal(result.People, null);
  assert.deepEqual(await client.episode(10, 1, 1, undefined, undefined, 'null,en', undefined), remote);
});
