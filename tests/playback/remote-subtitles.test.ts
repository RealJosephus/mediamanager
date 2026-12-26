import assert from 'node:assert/strict';
import test from 'node:test';
import { readRemoteSubtitle, searchRemoteSubtitles, type SubtitleExtension } from '../../src/playback/remote-subtitles.js';

const film = { Type: 'Movie', VideoType: 'VideoFile', Name: 'Harbour', ProviderIds: { Catalog: 'film-42' } };
const preferences = { DisabledSubtitleFetchers: ['ARCHIVE'], SubtitleFetcherOrder: ['Archive', 'Studio', 'Library'] };

function provider(name: string, order: number, search: SubtitleExtension['search']): SubtitleExtension {
  return {
    name, order, supportedMediaTypes: ['Movie'], search,
    getSubtitles(id) {
      return { bytes: Buffer.from(name + '/' + id), language: 'en', format: 'srt' };
    },
  };
}

test('manual subtitle search waits for every eligible provider in registration priority, preserving independent result IDs', {
  timeout: 5000,
}, async t => {
  const last = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const failure = new Error('One catalog is offline');
  const providers = [
    provider('Studio', 3, request => {
      last.resolve();
      return [{ id: 'release_2', Name: String(request.ProviderIds.Catalog) }];
    }),
    provider('Library', 2, () => { throw failure; }),
    provider('Archive', 1, async request => {
      request.ProviderIds.Catalog = 'private';
      await last.promise;
      return [{ id: 'release_2', Name: request.TwoLetterISOLanguageName }, { id: 'release_1', Name: 'Earlier copy' }];
    }),
    { ...provider('Episodes', 0, () => { throw Error('Wrong media type'); }), supportedMediaTypes: ['Episode'] },
  ];
  const results = await searchRemoteSubtitles(providers, film, { language: 'eng' }, preferences,
    { signal: t.signal, onError: error => errors.push(error) });
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(results.map(result => [result.ProviderName, result.Name]), [
    ['Archive', 'en'], ['Archive', 'Earlier copy'], ['Studio', 'film-42'],
  ]);
  assert.equal(film.ProviderIds.Catalog, 'film-42');
  assert.notEqual(results[0]!.Id, results[2]!.Id);
  assert.equal(Buffer.from((await readRemoteSubtitle(providers, results[2]!.Id)).bytes).toString(), 'Studio/release_2');
});

test('automatic subtitle discovery stops at the first library match and skips disabled providers', async t => {
  const calls: string[] = [];
  const providers = ['Archive', 'Extra', 'Library', 'Studio'].map((name, order) => provider(name, order, request => {
    calls.push(name);
    assert.equal(request.IsAutomated, true);
    return name === 'Studio' ? [] : [{ id: 'one' }];
  }));
  const results = await searchRemoteSubtitles(providers, film, { language: 'eng', isAutomated: true }, preferences,
    { signal: t.signal, onError: error => { throw error; } });
  assert.deepEqual(calls, ['Studio', 'Library']);
  assert.deepEqual(results.map(result => result.ProviderName), ['Library']);
});

test('a cancelled search discards a late provider result even if the provider ignores its signal', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<{ id: string }[]>();
  const pending = searchRemoteSubtitles([provider('Archive', 0, () => {
    started.resolve();
    return answer.promise;
  })], film, { language: 'eng' }, {}, { signal: controller.signal, onError: error => { throw error; } });
  await started.promise;
  controller.abort();
  answer.resolve([{ id: 'late' }]);
  await assert.rejects(pending, { name: 'AbortError' });
});
