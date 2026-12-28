import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { searchRemoteSubtitles, readRemoteSubtitle } from '../../src/playback/remote-subtitles.js';
import { copyLyricProviderResult } from '../../src/lyrics/contract.js';
import { searchRemoteLyrics } from '../../src/lyrics/providers.js';
import { fixturePackage, pluginFixture } from './fixture.ts';

async function provider(root: string, id: string, name: string, kinds: string[], duplicate = false) {
  const directory = await fixturePackage(root, { id });
  await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
    const name = ${JSON.stringify(name)};
    const bytes = id => Buffer.from(context.id + '/' + id);
    await Promise.all(${JSON.stringify(kinds)}.map(async kind => {
      const source = {
        name, order: kind === 'subtitle' && context.id === 'next-text' ? null : 2, supportedMediaTypes: ['Movie'],
        search() {
          const entry = { id: 'release_2', Name: 'Film', providerName: name,
            metadata: null, lyrics: {format: 'lrc', bytes: bytes('line')} };
          return ${duplicate} ? [entry, entry] : [entry];
        },
        getSubtitles(id) { return { format: 'srt', language: 'eng', bytes: bytes(id) }; },
        getLyrics(id) { return { format: 'lrc', bytes: bytes(id) }; }
      };
      await context.register(kind, source);
      source.name = 'Changed';
      source.order = -1;
      source.supportedMediaTypes[0] = 'Episode';
    }));
  }`);
  return directory;
}

test('independent packages retain the native timed text identity until their own registration closes', async t => {
  const { root, host } = await pluginFixture(t);
  await host.install(await provider(root, 'first-text', 'Evening', ['subtitle', 'lyric']));
  const replacement = await provider(root, 'next-text', 'EVENING', ['subtitle']);
  await assert.rejects(host.install(replacement), /duplicate subtitle provider name/i);
  await assert.rejects(host.install(await provider(root, 'next-lines', 'evening', ['lyric'])), /duplicate lyric provider name/i);
  assert.deepEqual(host.entries('lyric').map(p => [p.name, p.order]), [['Evening', 2]]);
  assert.deepEqual(host.entries('subtitle').map(p => [p.name, p.order, p.supportedMediaTypes]), [['Evening', 2, ['Movie']]]);
  const search = () => searchRemoteSubtitles(host.entries('subtitle'), { Type: 'Movie' },
    { language: 'eng' }, {}, { signal: t.signal, onError: error => assert.fail(String(error)) });
  const [original] = await search();
  assert.equal(original!.ProviderName, 'Evening');
  const read = async () => Buffer.from((await readRemoteSubtitle(host.entries('subtitle'), original!.Id)).bytes).toString();
  assert.equal(await read(), 'first-text/release_2');
  await host.setEnabled('first-text', false);
  await assert.rejects(read(), /not found/);
  await host.install(replacement);
  assert.equal(host.entries('subtitle')[0]!.order, null);
  assert.equal((await search())[0]!.Id, original!.Id);
  assert.equal(await read(), 'next-text/release_2');
});

test('concurrent lyric providers have independent requests, artists and lookup IDs', async t => {
  const { root, host } = await pluginFixture(t);
  for (const id of ['local-lyrics', 'other-lyrics']) {
    const directory = await fixturePackage(root, { id });
    await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
      const first = context.id === 'local-lyrics';
      await context.register('lyric', {
        name: context.id, order: first ? -1 : 0,
        async search(request) {
          if (first) {
            request.artistNames[0] = 'Changed';
            request.albumArtistsNames.push('Guest');
            request.providerIds.set('source', 'private');
            request.songName = 'Unrelated';
            request.isAutomated = false;
          } else {
            await Promise.resolve();
            if (request.artistNames.join() !== 'Artist' || request.albumArtistsNames.join() !== 'Ensemble'
              || request.songName !== 'Evening' || !request.isAutomated || request.providerIds.size) return [];
          }
          return [{ id: 'song', providerName: context.id, metadata: null,
            lyrics: {format: 'lrc', bytes: Buffer.from('[00:01.00]First line')} }];
        },
        getLyrics() { return null; }
      });
    }`);
    await host.install(directory);
  }
  const item = { Id: 'song', Name: 'Evening', Artists: ['Artist'], AlbumArtists: ['Ensemble'] };
  const results = await searchRemoteLyrics({ providers: () => host.entries('lyric') }, item, { isAutomated: true });
  assert.deepEqual(results.map(entry => entry.ProviderName), ['local-lyrics', 'other-lyrics']);
  assert.deepEqual(item, { Id: 'song', Name: 'Evening', Artists: ['Artist'], AlbumArtists: ['Ensemble'] });
});

test('one package can own an ordered native lyric chain and releases every member on disable', async t => {
  const { root, host } = await pluginFixture(t);
  const directory = await fixturePackage(root, { id: 'song-chain' });
  await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
    await Promise.all([7, -1].map(order => context.register('lyric', {
      name: 'Song', order, search() { return []; }, getLyrics() { return null; }
    })));
  }`);
  await host.install(directory);
  assert.deepEqual(host.entries('lyric').map(entry => entry.order).sort(), [-1, 7]);
  const replacement = await provider(root, 'other-song', 'Song', ['lyric']);
  await assert.rejects(host.install(replacement), /duplicate lyric provider name/i);
  await host.setEnabled('song-chain', false);
  await assert.rejects(host.install(await provider(root, 'tied-song', 'Song', ['lyric', 'lyric'])), /duplicate lyric provider name/i);
  await host.install(replacement);
  assert.deepEqual(host.entries('lyric').map(entry => entry.order), [2]);
});

test('parallel registration rolls back a duplicate reservation and bad results stay in the offending package', async t => {
  const { root, host } = await pluginFixture(t);
  await assert.rejects(host.install(await provider(root, 'twice', 'Studio', ['subtitle', 'subtitle'])), /duplicate subtitle provider name/i);
  assert.equal(host.entries('subtitle').length, 0);
  await host.install(await provider(root, 'studio', 'Studio', ['subtitle']));
  await host.install(await provider(root, 'ambiguous', 'Archive', ['subtitle'], true));
  const errors: unknown[] = [];
  const results = await searchRemoteSubtitles(host.entries('subtitle'), { Type: 'Movie' },
    { language: 'eng' }, {}, { signal: t.signal, onError: error => errors.push(error) });
  assert.deepEqual(results.map(row => row.ProviderName), ['Studio']);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /duplicate subtitle search/i);
  const line = { id: 'line', providerName: 'Artist', metadata: null, lyrics: { format: 'lrc', bytes: Buffer.from('line') } };
  assert.throws(() => copyLyricProviderResult('search', [line, line]), /duplicate lyric search/i);
  assert.throws(() => copyLyricProviderResult('search', [{ ...line, id: '' }]), /requires id/i);
});
