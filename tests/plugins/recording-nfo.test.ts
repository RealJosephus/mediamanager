import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { saveRecordingAssets } from '../../src/library/live-tv-recording-assets.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { IdentityAccessMap, StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { openConfiguredPluginHost } from './configuration-host.ts';
import { fixturePackage, readPluginEntry } from './fixture.ts';
import type { RecordingControls } from './fixtures/recording-nfo.mts';

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recording-nfo-'));
  const registry = new StorageRegistry();
  const controls: RecordingControls = { opened: Promise.withResolvers(), release: Promise.withResolvers(), seen: [] };
  const initialized = await openConfiguredPluginHost({ directory: path.join(root, 'host'), options: { fixture: controls } });
  assert.ok(initialized);
  const host = initialized;
  const vfs = new VirtualFileSystem(registry), identityMap = new IdentityAccessMap();
  const fileSystem = new StorageFileSystem({ vfs, identityMap });
  t.after(async () => {
    controls.release.resolve();
    try { await host.close(); } finally {
      try { await fileSystem.close(); await registry.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  });
  registry.registerType('local', config => LocalAdapter.open(config));
  await registry.createInstance('local', 'local', { root, writable: true });
  vfs.mount({ path: '/recordings', instanceId: 'local', capabilities: { create: true, mkdir: true, replace: true } });
  identityMap.addPrefix({ identityRoot: root, accessRoot: '/recordings', caseSensitive: false,
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'DVR fixture' });
  assert.equal(host.entries('recordingNfo').length, 1);
  const source = await fixturePackage(root);
  await writeFile(path.join(source, 'index.js'), await readPluginEntry(new URL('./fixtures/recording-nfo.mts', import.meta.url)));
  await host.install(source);
  assert.equal(host.entries('recordingNfo').length, 2);
  const destination = path.join(root, 'media');
  const file = (name: string) => path.join(destination, name + '.nfo');
  const read = (name: string) => readFile(file(name), 'utf8');
  const artwork = Buffer.from([1, 2, 3]);
  function write(Name: string, series = false, enabled = true, signal?: AbortSignal) {
    const timer = { ProgramId: 'guide-program', Name, IsSeries: series, EpisodeTitle: 'Part one',
      Tags: ['Kids'], Genres: ['Adventure'], RecordingPath: 'private-path', SeriesProviderIds: { Tvdb: '91' } };
    const guide = {
      Name: 'A & B', IsSeries: series, ProviderIds: new Map([['Imdb', 'tt120']]), Overview: '<p>Programme</p>',
      ImageInfos: [{ Type: 'Primary', Path: 'https://private.example/guide' }], Studios: ['Studio'], Path: 'private-guide',
    };
    return saveRecordingAssets({ filename: path.join(destination, Name + '.ts'), timer, fileSystem,
      seriesPath: series ? destination : undefined, recordingNfo: host.entries('recordingNfo'), signal,
      configuration: { SaveRecordingNFO: enabled, SaveRecordingImages: Name === 'Images' },
      library: { itemCreation: { getItemById: () => guide } },
      downloadImage: async () => ({ bytes: artwork, mimeType: 'image/png' }) });
  }
  return { host, controls, read, write, destination, artwork };
}

test('the installed DVR renderer receives detached metadata and the NFO package is an ordinary lower priority provider', async t => {
  const { host, controls, read, write, destination, artwork } = await setup(t);
  await write('Disabled', false, false);
  assert.equal(controls.seen.length, 0);
  await write('Documentary', true);
  assert.equal(await read('Documentary'), '<episodedetails><title>Guest</title></episodedetails>');
  assert.equal(await read('tvshow'), '<tvshow/>');
  const [input] = controls.seen;
  assert.ok(input);
  assert.equal(input.program.ProviderIds?.Imdb, 'tt120');
  assert.ok([input, input.timer, input.timer.Tags, input.timer.SeriesProviderIds, input.program,
    input.program.ProviderIds, input.program.Studios].every(Object.isFrozen));
  assert.doesNotMatch(JSON.stringify(input), /private|Path|ImageInfos/u);
  await write('Decline');
  const original = await read('Decline');
  assert.match(original, /<title>A &amp; B<\/title>/u);
  assert.match(original, /<genre>Children<\/genre>/u);
  assert.match(original, /<imdbid>tt120<\/imdbid>/u);
  await host.setEnabled('fixture', false);
  await write('Documentary', true);
  assert.equal(await read('tvshow'), '<tvshow/>');
  assert.match(await read('Documentary'), /Guest/u);
  await write('Film');
  assert.match(await read('Film'), /<title>A &amp; B<\/title>/u);
  await host.setEnabled('nfo', false);
  assert.deepEqual(host.entries('recordingNfo'), []);
  await write('Images');
  await assert.rejects(read('Images'), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(destination, 'poster.png')), artwork);
  await host.setEnabled('fixture', true);
  await write('Return');
  assert.match(await read('Return'), /Guest/u);
});

test('a provider cannot publish a malformed pair, write after disable or override cancellation', { timeout: 30000 }, async t => {
  const { host, controls, write, destination } = await setup(t);
  await assert.rejects(write('Invalid', true), /episodedetails/);
  await assert.rejects(write('Unexpected'), /Unexpected series/);
  await assert.rejects(write('Unsafe'), /DTD/);
  await assert.rejects(write('Oversized'), /movie recording/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(write('Cancelled', false, true, controller.signal), { name: 'AbortError' });
  const pending = assert.rejects(write('Pending'), { name: 'AbortError' });
  const signal = await controls.opened.promise;
  const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  let closed = false;
  const stopped = host.setEnabled('fixture', false).then(() => { closed = true; });
  try { await aborted; assert.equal(closed, false); } finally { controls.release.resolve(); }
  await Promise.all([pending, stopped]);
  assert.deepEqual(await readdir(destination), []);
});
