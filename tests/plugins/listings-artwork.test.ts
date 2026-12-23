import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { MetadataImages } from '../../src/metadata/images.js';
import { validateLiveTvExtension } from '../../src/plugins/live-tv-contract.js';
import { artworkSources } from '../helpers/listings-artwork.ts';
import { pluginFixture } from './fixture.ts';

const address = 'https://covers.guide.example/channel/17.png';
const png = await readFile(new URL('../images/fixtures/splashscreen/assets/portrait.png', import.meta.url));

test('a listings artwork registration needs a host and a valid credential declaration', () => {
  const provider = { name: 'Guide', type: 'custom', getPrograms() {}, getChannels() {}, validate() {}, getLineups() {} };
  assert.throws(() => validateLiveTvExtension('listings', { ...provider, downloadArtwork() {} }), /declared hosts/);
  for (const host of ['', 'example', 'guide.example:8080', '*.guide.example', 'https://guide.example', 'guide.example/path']) {
    assert.throws(() => validateLiveTvExtension('listings', { ...provider, artworkHosts: [host] }), /DNS names/);
  }
  assert.throws(() => validateLiveTvExtension('listings', { ...provider, artworkCredential: 'auth' }), /download handler/);
});

test('an independently installed guide owns only its accounts, downloads and cancellation', { timeout: 30000 }, async t => {
  const observed: string[][] = [];
  const fixture = await pluginFixture(t, { options: { example: { seen: (names: string[]) => observed.push(names) } } });
  const directory = path.join(fixture.root, 'independent');
  await mkdir(directory);
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@test/listings', version: '1.0.0', type: 'module',
    mediamanager: { id: 'example', name: 'External guide', entry: 'index.js' } }));
  await writeFile(path.join(directory, 'index.js'), `
    export async function activate(context) {
      await context.register('listings', {
        type: 'external', name: 'External guide', artworkHosts: ['guide.example'], artworkCredential: 'ticket',
        validate() {}, getChannels() { return []; }, getLineups() { return []; }, getPrograms() { return []; },
        async downloadArtwork(address, accounts, { download }) {
          context.options.seen(accounts.map(account => account.Username));
          const credential = accounts[0].Password;
          accounts[0].Password = 'edited copy';
          const result = await download(credential);
          if ('json' in result) throw Object.assign(new Error('Guide image rejected.'), { status: result.status, reason: result.json?.reason });
          return result;
        },
        canDownloadImage(url) { return !url.includes('expired'); },
        reportImageFailure(url, error) { return error.reason === 'gone'; },
      });
    }`);
  await fixture.host.install(directory);
  const records = [{ Type: 'other', Username: 'private' }, { Type: 'EXTERNAL', Username: 'owner', Password: 'current' }];
  const sources = artworkSources(fixture.host, records);
  t.after(() => sources.close());
  const requests: URL[] = [], entered = Promise.withResolvers<AbortSignal>();
  const images = new MetadataImages({
    resolveArtwork: url => sources.resolveArtwork(url),
    lookup: async () => ['93.184.216.34'],
    fetch: async (value, init) => {
      const url = new URL(value);
      requests.push(url);
      if (url.pathname === '/pending') {
        const signal = init?.signal;
        assert.ok(signal);
        entered.resolve(signal);
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (url.pathname === '/deleted') return Response.json({ reason: 'gone' });
      if (url.hostname === 'covers.guide.example') {
        return Response.redirect('https://cdn.example/cover?alias=current&ticket=old&size=100');
      }
      return new Response(png, { headers: { 'Content-Type': 'image/png' } });
    },
  });
  t.after(() => images.close());
  const stale = address + '?Ticket=old&ticket=older';
  assert.equal(sources.artworkAddress(stale), address);
  assert.equal(sources.artworkProvider('https://otherguide.example/cover'), undefined);
  assert.equal(await sources.artworkProvider(address)?.canDownloadImage?.(address + '?expired'), false);
  assert.deepEqual((await images.download(stale)).bytes, png);
  assert.deepEqual(observed, [['owner']]);
  assert.equal(records[1].Password, 'current');
  assert.deepEqual(requests.map(url => url.search), ['?ticket=current', '?size=100']);
  await assert.rejects(images.download('https://guide.example/deleted'), { status: 404, reason: 'gone' });
  assert.equal(await sources.artworkProvider(address)?.reportImageFailure?.(address, { reason: 'gone' }), true);
  await assert.rejects(images.download('http://guide.example/unsafe'), /HTTPS/);
  assert.equal(requests.length, 3);
  const pending = assert.rejects(images.download('https://guide.example/pending'), { name: 'AbortError' });
  const signal = await entered.promise;
  await fixture.host.setEnabled('example', false);
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(sources.artworkProvider(address), undefined);
  await fixture.host.setEnabled('example', true);
  await images.download(address);
  assert.equal(requests.length, 6);
});
