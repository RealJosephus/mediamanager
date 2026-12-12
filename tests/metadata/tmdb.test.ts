import { fixtureValue } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import type { TmdbClientOptions } from '../../plugins/tmdb/client.js';
import { tmdbConfiguration } from '../../plugins/tmdb/configuration.js';
import { createTmdbPlugin } from '../../plugins/tmdb/plugin.js';
import { findBestMatch, mapCast, parentalRating } from '../../plugins/tmdb/utils.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { trySetProviderId } from '../../src/metadata/provider-ids.js';

const configuration = { images: { secure_base_url: 'https://images.invalid/', poster_sizes: ['w500', 'original'], backdrop_sizes: ['w780', 'original'] } };
function fixtureClient(handler: (url: URL, options?: RequestInit) => Response | Promise<Response>,
  options: Pick<TmdbClientOptions, 'now' | 'configuration'> = {}) {
  const calls: URL[] = [];
  const client = new TmdbClient({ apiKey: 'fixture-key', fetch: async (value, requestOptions) => {
    const url = new URL(value instanceof Request ? value.url : value); calls.push(url);
    if (url.pathname.endsWith('/configuration')) return Response.json(configuration);
    return handler(url, requestOptions);
  }, ...options });
  return { client, calls };
}

test('TMDB distinguishes missing configuration from a missing item and retries on the next lookup', async t => {
  const responses = [
    new Response(null, { status: 404 }),
    new Response('', { headers: { 'Content-Type': 'application/json' } }),
    Response.json(null),
    Response.json(configuration),
  ];
  const client = new TmdbClient({ apiKey: 'fixture-key', fetch: async () => responses.shift()! });
  t.after(() => client.close());
  await assert.rejects(client.getClientConfiguration(), { status: 404, message: 'TMDB request failed with HTTP 404.' });
  await assert.rejects(client.getClientConfiguration(), /HTTP 200, empty body/u);
  await assert.rejects(client.getClientConfiguration(), /HTTP 200, JSON null/u);
  assert.deepEqual(await client.getClientConfiguration(), configuration);
  assert.deepEqual(await client.getClientConfiguration(), configuration);
  assert.equal(responses.length, 0);
});

test('TMDB redacts the API key from response read errors', async t => {
  const failure = Object.assign(new Error('Read failed for fixture-key.', { cause: 'Transport context fixture-key.' }), { code: 'EIO' });
  const { client } = fixtureClient(() => new Response(new ReadableStream({ start: controller => controller.error(failure) }), {
    headers: { 'Content-Type': 'application/json' },
  }));
  t.after(() => client.close());
  await assert.rejects(client.request('movie/1'), { message: 'Read failed for REDACTED.', cause: 'Transport context REDACTED.', code: 'EIO' });
});

test('TMDB retains transport diagnostics while removing credentials throughout the error chain', async t => {
  const source = Object.assign(new Error('Connection closed'), { code: 'ECONNRESET' });
  source.stack = 'Diagnostic for fixture-key at transport';
  const group = new AggregateError([source, 'Retry for fixture-key'], 'Connection attempts');
  const failure = new Error('Fetch failed', { cause: new Error('Transport failed', { cause: group }) });
  const { client } = fixtureClient(() => { throw failure; });
  t.after(() => client.close());
  await assert.rejects(client.request('movie/1'), error => {
    assert.equal(failureProperty(error, 'message'), 'Fetch failed');
    const aggregate = (failureProperty(error, 'cause') as Record<string, unknown>).cause;
    assert.ok(aggregate instanceof AggregateError);
    assert.equal(aggregate.errors[0].code, 'ECONNRESET');
    assert.equal(aggregate.errors[0].stack, 'Diagnostic for REDACTED at transport');
    assert.equal(aggregate.errors[1], 'Retry for REDACTED');
    assert.equal(source.stack, 'Diagnostic for fixture-key at transport');
    return true;
  });
});

test('TMDB follows API redirects inside the configured endpoint and closes intermediate bodies', async t => {
  const visits: Array<Array<undefined | string>> = [], released: Array<string> = [];
  const { client } = fixtureClient((url, options) => {
    visits.push([url.pathname, options!.redirect]);
    if (url.pathname === '/3/movie/1') return new Response(new ReadableStream({ cancel() { released.push(url.pathname); } }),
      { status: 307, headers: { location: '2' } });
    return Response.json({ id: 2 });
  });
  t.after(() => client.close());
  assert.deepEqual(await client.request('movie/1'), { id: 2 });
  assert.deepEqual(visits, [['/3/movie/1', 'manual'], ['/3/movie/2', 'manual']]);
  assert.deepEqual(released, ['/3/movie/1']);
  for (const uri of ['https://other.example/3/movie/1', '/other/movie/1']) {
    await assert.rejects(client.request(uri), /outside the configured API endpoint/u);
  }
  assert.equal(visits.length, 2);
});

test('all cold TMDB lookups cancel the configuration transport before requesting details', async () => {
  const lookups: Array<(client: TmdbClient, options: { signal: AbortSignal }) => Promise<unknown>> = [
    (client, options) => client.movie(1, 'en', null, 'US', options),
    (client, options) => client.series(1, 'en', null, 'US', options),
    (client, options) => client.collection(1, 'en', null, 'US', options),
    (client, options) => client.person(1, 'en', 'US', options),
    (client, options) => client.season(1, 1, 'en', null, 'US', options),
    (client, options) => client.episode(1, 1, 1, 'dvd', 'en', null, 'US', options),
    (client, options) => client.episodeGroup(1, 'dvd', 'en', null, 'US', options),
    (client, options) => client.episodeGroup(1, 'dvd', 'en', null, 'US', { ...options, episodeGroupId: 'group' }),
    (client, options) => client.find('tt123', 'imdb_id', 'en', 'US', options),
    (client, options) => client.search('Movie', 'Title', 2001, 'en', 'US', options),
    (client, options) => client.recommendations('Movie', 1, 1, 'en', options),
  ];
  for (const lookup of lookups) {
    const started = Promise.withResolvers<AbortSignal>(), caller = new AbortController(), paths: string[] = [];
    const client = new TmdbClient({ apiKey: 'fixture', fetch: async (input, options) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const signal = options?.signal;
      assert.ok(signal);
      paths.push(url.pathname); started.resolve(signal);
      return await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    const pending = lookup(client, { signal: caller.signal });
    try {
      const transport = await started.promise;
      caller.abort();
      assert.equal(transport.aborted, true);
      await assert.rejects(pending, { name: 'AbortError' });
      assert.deepEqual(paths, ['/3/configuration']);
    } finally { client.close(); await Promise.allSettled([pending]); }
  }
});

test('TMDB client source cache key deliberately reuses raw language across countries', async () => {
  const { client, calls } = fixtureClient((url) => Response.json({ id: 1, title: url.searchParams.get('language') }));
  assert.equal(((await client.movie(1, 'es-419', 'es-AR,null,en', 'AR')) as Record<string, unknown>).title, 'es-AR');
  assert.equal(((await client.movie(1, 'es-419', 'es-MX,null,en', 'MX')) as Record<string, unknown>).title, 'es-AR');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get('append_to_response'), 'credits,releases,images,videos,keywords');
});

test('TMDB only caches nonempty search pages and expires details after one hour', async () => {
  let now = 0; let searchCount = 0;
  const { client, calls } = fixtureClient((url) => {
    if (url.pathname.includes('/search/')) { searchCount++; return Response.json({ results: [] }); }
    return Response.json({ id: 2 });
  }, { now: () => now });
  await client.search('Movie', 'Nothing', 2020, 'en', 'US'); await client.search('Movie', 'Nothing', 2020, 'en', 'US');
  assert.equal(searchCount, 2);
  await client.movie(2, 'en', null, 'US'); await client.movie(2, 'en', null, 'US');
  now = 3_600_000; await client.movie(2, 'en', null, 'US');
  assert.equal(calls.filter((url) => url.pathname.endsWith('/movie/2')).length, 2);
});

test('TMDB reclaims the weight of untouched expired movies when a full cache receives a new key', async () => {
  let now = 0;
  const cast = Array.from({ length: 99 }, (_, id) => ({ id }));
  const { client, calls } = fixtureClient((url) => Response.json({ id: Number(url.pathname.split('/').at(-1)), credits: { cast } }),
    { now: () => now });
  const movie = (id: number) => client.movie(id, 'en', null, 'US');
  try {
    for (let id = 1; id <= 1000; id++) await movie(id);
    await movie(1000);
    assert.equal(calls.length, 1001);
    now = 3_600_000;
    assert.equal(((await movie(1001)) as Record<string, unknown>).id, 1001);
    assert.equal(((await movie(1001)) as Record<string, unknown>).id, 1001);
    assert.equal(calls.filter(url => url.pathname.endsWith('/movie/1001')).length, 1);
  } finally { client.close(); }
});

test('TMDB concurrent responses for one key use one entry of cache capacity', async () => {
  const cast = Array(49_999).fill({ id: 1 });
  const both = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let requests = 0;
  const { client, calls } = fixtureClient(async (url) => {
    const id = Number(url.pathname.split('/').at(-1));
    if (id === 1) {
      if (++requests === 2) both.resolve();
      await release.promise;
    }
    return Response.json({ id, credits: { cast } });
  });
  const movie = (id: number) => client.movie(id, 'en', null, 'US');
  const pending = Promise.all([movie(1), movie(1)]);
  try {
    await both.promise;
    release.resolve();
    await pending;
    await movie(2); await movie(2);
    assert.equal(calls.filter(url => url.pathname.endsWith('/movie/2')).length, 1);
  } finally { release.resolve(); client.close(); await Promise.allSettled([pending]); }
});

test('TMDB returns missing detail as null while rate limits remain errors', async () => {
  const { client } = fixtureClient((url) => url.pathname.endsWith('/1') ? new Response(null, { status: 404 }) : new Response(null, { status: 429, headers: { 'retry-after': '3' } }));
  assert.equal(await client.movie(1, 'en', null, 'US'), null);
  await assert.rejects(client.movie(2, 'en', null, 'US'), (error) => failureProperty(error, 'status') === 429 && fixtureValue(error, "retryAfter") === '3' && !String(failureProperty(error, 'message')).includes('fixture-key'));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.movie(3, 'en', null, 'US', { signal: controller.signal }), { name: 'AbortError' });
});

test('TMDB missing/error responses release their network bodies', async () => {
  const cancelled: Array<404 | 429> = [];
  const { client } = fixtureClient((url) => {
    const status = url.pathname.endsWith('/1') ? 404 : 429;
    return new Response(new ReadableStream({ cancel() { cancelled.push(status); } }), { status });
  });
  assert.equal(await client.movie(1, 'en', null, 'US'), null);
  await assert.rejects(client.movie(2, 'en', null, 'US'), { status: 429 });
  assert.deepEqual(cancelled, [404, 429, 429]);
});

test('TMDB image configuration invalid preferences and localized backdrops follow source', async () => {
  const { client } = fixtureClient(() => Response.json({}), { configuration: { PosterSize: '', BackdropSize: 'w780' } });
  await client.getClientConfiguration();
  assert.equal(client.configuration.PosterSize, 'original');
  const images = client.convertImages([{ file_path: '/p.jpg', iso_639_1: 'en', width: 1920, height: 1080, vote_average: 8, vote_count: 2 }], 'Backdrop', 'en-US');
  assert.equal(images[0].Type, 'Thumb'); assert.equal(images[0].Language, 'en-US');
  assert.equal(images[0].Width, null); assert.equal(images[0].Url, 'https://images.invalid/w780/p.jpg');
});

test('TMDB group order changes requested physical episode but preserves display-order cache identity', async () => {
  const { client, calls } = fixtureClient((url) => {
    if (url.pathname.endsWith('/tv/1')) return Response.json({ episode_groups: { results: [{ type: 3, id: 'dvd-group' }] } });
    if (url.pathname.includes('/episode_group/')) return Response.json({ groups: [{ order: 2, episodes: [{ order: 0, season_number: 3, episode_number: 4 }] }] });
    return Response.json({ id: 99 });
  });
  const result = await client.episode(1, 2, 1, 'dvd', 'en', 'en,null', 'US');
  assert.equal((result as Record<string, unknown>).id, 99); assert.equal(calls.at(-1)!.pathname, '/3/tv/1/season/3/episode/4');
});

test('TMDB match scores title before year, keeps ties and maps aggregate cast roles', () => {
  const results = [{ title: 'Mulan', release_date: '1998-01-01' }, { title: 'Mulan', release_date: '2020-01-01' }];
  assert.equal(findBestMatch(results, 'Mulan', 2020), results[1]);
  assert.equal(findBestMatch(results, 'Mulan', 0), results[0]);
  const cast = mapCast([{ id: 2, name: ' A ', order: 0, roles: [{ character: 'Short', episode_count: 1 }, { character: 'Long', episode_count: 10 }] }], tmdbConfiguration(), () => null, true);
  assert.deepEqual(cast.map((person) => person.Role), ['Long', 'Short']);
  assert.equal(parentalRating('DE', '12'), 'FSK-12');
});

test('TMDB movie identification uses baseline name parsing and maps fixed remote fields', async () => {
  const remote = { id: 99, title: 'Movie', original_title: 'Original', overview: 'A\n\nB', imdb_id: 'tt1234567', release_date: '2020-01-02', vote_average: 8.1,
    releases: { countries: [{ iso_3166_1: 'DE', certification: '12' }] }, belongs_to_collection: { id: 5, name: 'Collection' },
    credits: { cast: [{ name: '', order: 0 }, { name: 'Actor', order: 1, id: 3 }], crew: [] }, videos: { results: [{ site: 'YouTube', type: 'Teaser', key: 'T' }] } };
  const { client, calls } = fixtureClient((url) => Response.json(url.pathname.includes('/search/') ? { results: [remote] } : remote), { configuration: { MaxCastMembers: 1 } });
  const plugin = createTmdbPlugin({ client }); const provider = plugin.providers.find((entry) => entry.id === 'TmdbMovieProvider');
  const identified = await provider!.getMetadata({ Name: 'Movie (2020)', ProviderIds: {}, MetadataLanguage: 'en', MetadataCountryCode: 'DE' });
  assert.equal(identified.HasMetadata, true); assert.equal(identified.Item?.ProviderIds.Tmdb, '99');
  assert.equal(calls.find(url => url.pathname.includes('/search/'))!.searchParams.get('query'), 'Movie');
  const result = await provider!.getMetadata({ ProviderIds: { Tmdb: '99' }, MetadataLanguage: 'en', MetadataCountryCode: 'DE' });
  assert.ok(result.Item && result.People);
  assert.equal(result.Item.OfficialRating, 'FSK-12'); assert.equal(result.Item.Overview, 'A\nB');
  assert.equal(result.Item.ProviderIds.TmdbCollection, '5'); assert.equal(result.Item.TmdbCollectionName, 'Collection');
  assert.equal(result.People.length, 0);
});

test('TMDB person keeps incoming name and season search is empty without a request', async () => {
  const { client } = fixtureClient(() => Response.json({ id: 2, name: 'Remote Name', biography: 'Bio', birthday: '1970-01-01' }));
  const plugin = createTmdbPlugin({ client });
  const person = plugin.providers.find((entry) => entry.id === 'TmdbPersonProvider');
  const personResult = await person!.getMetadata({ Name: 'Incoming Name', ProviderIds: { Tmdb: '2' }, MetadataLanguage: 'en' });
  assert.ok('Item' in personResult);
  assert.equal(personResult.Item.Name, 'Incoming Name');
  const season = plugin.providers.find((entry) => entry.id === 'TmdbSeasonProvider');
  assert.deepEqual(await season!.search(), []);
  assert.equal((await season!.getMetadata({})).HasMetadata, false);
});

test('metadata registry separates local and remote capabilities and explicit includeDisabled', () => {
  const registry = new MetadataRegistry();
  registry.register({ id: 'fixture', name: 'Fixture', providers: [
    { id: 'local', name: 'Nfo', kind: 'local', itemTypes: ['Movie'] },
    { id: 'remote', name: 'TheMovieDb', kind: 'remote', itemTypes: ['Movie'], order: 1 },
  ] });
  assert.throws(() => registry.register({ id: 'fixture', name: 'Fixture', providers: [] }), /already registered/);
  assert.deepEqual(registry.discover({ item: { Type: 'Movie', IsLocked: true } }).map((entry) => entry.id), ['local']);
  assert.equal(registry.discover({ item: { Type: 'Movie', IsLocked: true }, includeDisabled: true }).length, 2);
  assert.equal(registry.discover({ item: { Type: 'Movie', ExtraType: 'Trailer' }, kind: 'remote' }).length, 0);
  assert.equal(registry.discover({ item: { Type: 'Movie' }, kind: 'remote', libraryOptions: { TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['Other'] }] } }).length, 0);
});

test('provider ID normalization rejects invalid known IDs and preserves arbitrary providers', () => {
  const item = { ProviderIds: { Other: 'old' } };
  assert.equal(trySetProviderId(item, 'tmdb', 'tt1234567'), false);
  assert.equal(trySetProviderId(item, ' tmdb ', ' 005 '), true);
  assert.equal(trySetProviderId(item, 'other', 'new'), true);
  assert.equal(trySetProviderId(item, 'a=b', 'x'), false);
  assert.deepEqual(item.ProviderIds, { Other: 'new', Tmdb: '005' });
});
