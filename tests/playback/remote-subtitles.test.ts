import assert from 'node:assert/strict';
import test from 'node:test';
import { readRemoteSubtitle, searchRemoteSubtitles, type SubtitleExtension } from '../../src/playback/remote-subtitles.js';
import { downloadMissingSubtitles, hasMissingSubtitles } from '../../src/playback/automatic-subtitles.js';
import { StorageError } from '../../src/storage/errors.js';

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

test('fresh probe streams and stored streams apply the same language, text and default audio rules', async t => {
  const calls: (string | null | undefined)[] = [];
  const source = provider('Studio', 0, request => { calls.push(request.Language); return []; });
  const library = { options: {}, getCollectionFolders: () => [] };
  const options = { SubtitleDownloadLanguages: ['eng', 'fre', 'jpn', 'spa', 'ita'], SkipSubtitlesIfAudioTrackMatches: true };
  const streams = [
    { Type: 'Audio', Language: 'spa' },
    { Type: 'Audio', Language: 'eng', IsDefault: true },
    { Type: 'Subtitle', Language: 'fra', Codec: 'subrip', IsExternal: true },
    { Type: 'Subtitle', Language: 'jpn', Codec: 'PGSSUB' },
    { Type: 'Subtitle', Language: 'ita', IsTextSubtitleStream: true },
  ];
  assert.equal(hasMissingSubtitles({ ...options, SubtitleDownloadLanguages: ['spa'] }, streams), false);
  const run = (skip: boolean) => downloadMissingSubtitles({ library }, [source], { ...film, Id: 'film' },
    { ...options, SkipSubtitlesIfEmbeddedSubtitlesPresent: skip }, streams, t.signal, error => { throw error; });
  assert.equal(await run(false), false);
  assert.deepEqual(calls.splice(0), ['jpn', 'spa']);
  assert.equal(await run(true), false);
  assert.deepEqual(calls, ['spa']);
});

test('a replaced film stops automatic downloads after fetching bytes and before any subtitle write', async t => {
  const calls: string[] = [];
  const source = { ...provider('Studio', 0, () => { calls.push('search'); return [{ id: 'one' }]; }),
    getSubtitles() { calls.push('download'); return { format: 'srt', language: 'ja', bytes: Buffer.from('Evening') }; } };
  const library = { options: {}, getCollectionFolders() { calls.push('write'); return []; } };
  const stale = new StorageError('version-changed', 'Film replaced');
  await assert.rejects(downloadMissingSubtitles({ library }, [source], { ...film, Id: 'film' },
    { SubtitleDownloadLanguages: ['jpn', 'eng'] }, [], t.signal, () => calls.push('ignored'),
    async () => { calls.push('check'); throw stale; }), error => error === stale);
  assert.deepEqual(calls, ['search', 'download', 'check']);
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
