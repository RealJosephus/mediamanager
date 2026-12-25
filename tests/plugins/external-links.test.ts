import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginHost } from '../../src/plugins/host.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
import { projectExternalUrls } from '../../src/library/external-urls.js';

test('installed external links own their native configuration, overrides, and admission to DTO projection', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-external-links-'));
  const directory = path.join(root, 'plugins', 'configurations');
  const filename = path.join(directory, 'Jellyfin.Plugin.MusicBrainz.xml');
  const errors: unknown[] = [];
  let host: PluginHost | undefined;
  t.after(async () => {
    try { await host?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const externalUrlRegistry = new MetadataRegistry();
  async function open() {
    const active = await PluginHost.open({ programDataPath: root, preinstalled: false, onError(error) { errors.push(error); } });
    host = active;
    await active.bind('metadata', (extension, _id, admission) => {
      externalUrlRegistry.register(extension, admission?.isAdmitted);
      return () => externalUrlRegistry.unregister(extension.id);
    });
    await active.connect({});
    return active;
  }
  await mkdir(directory, { recursive: true });
  const xml = '<PluginConfiguration><Server>https://music.example.test/library///</Server></PluginConfiguration>';
  await writeFile(filename, xml);
  const album = { Type: 'MusicAlbum', ProviderIds: { musicbrainzalbum: '12345' } };
  const state = { byId: new Map<string, typeof album>(), ancestors: () => [], children: () => [] };
  const urls = () => projectExternalUrls(album, state, { externalUrlRegistry });
  const albumUrls = (base: string) => [{ Name: 'MusicBrainz Album', Url: base + '/release/12345' }];
  const plugin = 'external-links';
  const ids = (Type: string, IsMovie?: boolean) => {
    const item = { Type, IsMovie };
    return externalUrlRegistry.discover({ item, kind: 'externalId' }).map(provider => provider.getExternalIdInfo!());
  };
  const first = await open();
  assert.deepEqual(projectExternalUrls(album, state), []);
  assert.deepEqual(urls(), []);
  assert.deepEqual(ids('Book'), []);
  await first.install(path.resolve('plugins', plugin));
  assert.deepEqual(ids('Book').map(entry => entry.Key), ['ComicVine', 'GoogleBooks', 'ISBN']);
  assert.deepEqual(ids('LiveTvProgram', false), []);
  assert.deepEqual(ids('LiveTvProgram', true), [{ Name: 'IMDb', Key: 'Imdb', Type: null }]);
  assert.deepEqual(ids('Audio'), ids('AudioBook'));
  assert.deepEqual(ids('Audio').map(entry => entry.Type),
    ['Album', 'AlbumArtist', 'OtherArtist', 'Recording', 'ReleaseGroup', 'Track', 'Album', 'OtherArtist']);
  assert.deepEqual(urls(), albumUrls('https://music.example.test/library'));
  assert.deepEqual(first.configurationSnapshot(plugin).configuration, { MusicBrainzServer: 'https://music.example.test/library' });
  assert.equal(await readFile(filename, 'utf8'), xml);
  for (const MusicBrainzServer of ['file:///local', 'https://user@music.example.test', 'https://music.example.test/?query=1', 17]) {
    await assert.rejects(first.configure(plugin, { MusicBrainzServer }), /MusicBrainz|plugin setting/);
    assert.deepEqual(urls(), albumUrls('https://music.example.test/library'));
  }
  await first.configure(plugin, { MusicBrainzServer: 'https://alternate.example.test/42/' });
  assert.deepEqual(urls(), albumUrls('https://alternate.example.test/42'));
  await first.setEnabled(plugin, false);
  assert.deepEqual(urls(), []);
  assert.deepEqual(ids('Audio'), []);
  await first.close();
  const next = await open();
  assert.deepEqual(urls(), []);
  await next.setEnabled(plugin, true);
  assert.deepEqual(urls(), albumUrls('https://alternate.example.test/42'));
  assert.deepEqual(ids('Person').map(entry => entry.Key), ['ComicVine', 'Imdb']);
  await next.configure(plugin, { MusicBrainzServer: '' });
  assert.deepEqual(urls(), albumUrls('https://music.example.test/library'));
  await next.setEnabled(plugin, false);
  const before = errors.length;
  await writeFile(filename, '<!DOCTYPE xml><PluginConfiguration />');
  await next.setEnabled(plugin, true);
  assert.equal(errors.length, before + 1);
  assert.match(String(errors.at(-1)), /Invalid native MusicBrainz/);
  assert.deepEqual(urls(), albumUrls('https://musicbrainz.org'));
  await next.uninstall(plugin);
  assert.deepEqual(urls(), []);
  assert.deepEqual(externalUrlRegistry.plugins(), []);
});
