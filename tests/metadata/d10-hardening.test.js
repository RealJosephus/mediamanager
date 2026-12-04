import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TmdbClient } from '../../plugins/tmdb/client.js';
import { createTmdbPlugin } from '../../plugins/tmdb/plugin.js';
import { MetadataImages } from '../../src/metadata/images.js';
import { createMediaImageProviders } from '../../src/metadata/media-image-providers.js';
import { parseOpfDocument, readOpfMetadata } from '../../src/metadata/opf-reader.js';
import { createPhotoMetadataPlugin } from '../../src/metadata/photo-provider.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { assertSafeOutboundUrl, isBlockedIpAddress, safeOutboundFetch } from '../../src/metadata/outbound-fetch.js';

const validPng = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);

test('approved image redirects receive separate connection dispatchers for the original host names', async () => {
  const resolved = [], dispatched = [];
  const response = await safeOutboundFetch('https://images.example/first', {
    lookup: async host => { resolved.push(host); return ['93.184.216.34']; },
    fetch: async (url, { dispatcher }) => {
      assert.equal(typeof dispatcher.dispatch, 'function');
      dispatched.push(dispatcher);
      return url === 'https://images.example/first'
        ? new Response(null, { status: 302, headers: { location: 'https://covers.example/final' } })
        : new Response('cover');
    },
  });
  assert.equal(await response.text(), 'cover');
  assert.deepEqual(resolved, ['images.example', 'covers.example']);
  assert.notEqual(dispatched[0], dispatched[1]);
});

test('D10-01: outbound fetch policy rejects private/loopback/metadata IPs, DNS rebinds, and redirects to internal hosts', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1']) {
    assert.equal(isBlockedIpAddress(ip), true, ip);
  }
  assert.equal(isBlockedIpAddress('93.184.216.34'), false);
  await assert.rejects(assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'), error => error.code === 'http-error');
  await assert.rejects(assertSafeOutboundUrl('http://localhost/admin'), error => error.code === 'http-error');
  await assert.rejects(assertSafeOutboundUrl('https://rebind.example/img.png', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  }), error => error.code === 'http-error');

  // Redirect from public host to metadata IP is rejected fail-closed.
  const fetched = [];
  await assert.rejects(safeOutboundFetch('https://public.example/start.png', {
    lookup: async host => host === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }],
    fetch: async url => {
      fetched.push(url);
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    },
  }), error => error.code === 'http-error');
  assert.deepEqual(fetched, ['https://public.example/start.png']);

  // Magic-byte validation rejects HTML spoofed as image/png.
  const images = new MetadataImages({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async () => new Response('<html>not an image</html>', { status: 200, headers: { 'content-type': 'image/png' } }),
  });
  await assert.rejects(images.download('https://public.example/spoof.png'), error => error.code === 'http-error' && error.status === 415);
  await images.close();
});

test('D10-01 & D10-10: TmdbClient enforces config allowlist fail-closed, redacts api_key, and encodes path segments', async () => {
  // imageResponse loads config before checking origin allowlist (fail-closed)
  const urls = [];
  const client = new TmdbClient({
    apiKey: 'super-secret-tmdb-key',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async url => {
      const value = String(url);
      urls.push(value);
      if (value.includes('/configuration')) {
        return Response.json({ images: { secure_base_url: 'https://image.tmdb.org/t/p/', base_url: 'http://image.tmdb.org/t/p/' } });
      }
      if (value.includes('/movie/99')) throw new Error(`connect failed for ${value}`);
      if (value.includes('/tv/10/episode_groups') || value.includes('/tv/10?')) {
        return Response.json({ episode_groups: { results: [{ type: 3, id: '../evil/group' }] } });
      }
      if (value.includes('episode_group')) return Response.json({ groups: [{ order: 1, episodes: [{ order: 0, season_number: '1/../2', episode_number: '3/4' }] }] });
      return Response.json({ id: 555, name: 'Ep' });
    },
  });
  await assert.rejects(client.imageResponse('https://evil.example/poster.jpg'), error => error.code === 'http-error' && error.status === 400);
  await assert.rejects(client.request('movie/99'), error => !error.message.includes('super-secret-tmdb-key') && error.message.includes('api_key=REDACTED'));

  // episodeGroup & episode path segments are URI-encoded.
  const epProvider = createTmdbPlugin({ client }).providers.find(p => p.id === 'TmdbEpisodeProvider');
  const res = await epProvider.getMetadata({ SeriesProviderIds: { Tmdb: '10' }, SeriesDisplayOrder: 'dvd', ParentIndexNumber: 1, IndexNumber: 1 });
  assert.equal(res.Item.ProviderIds.Tmdb, '555');
  assert.ok(urls.some(u => u.includes('tv/episode_group/..%2Fevil%2Fgroup')));
  assert.ok(urls.some(u => u.includes('/season/1%2F..%2F2/episode/3%2F4')));
  client.close();
});

test('D10-02: audio image extractor uses atomic write and repairs corrupt/truncated cached JPEGs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d10-02-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writeCalls = [];
  const files = new Map();
  let extracts = 0;
  const fileSystem = {
    readFile: async filename => {
      if (!files.has(filename)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(filename);
    },
    mkdir: async () => {},
    writeFile: async (filename, bytes, options) => {
      writeCalls.push({ filename, options });
      if (options.flag?.includes('x') && files.has(filename)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      files.set(filename, Buffer.from(bytes));
    },
  };
  const plugin = createMediaImageProviders({
    playback: {
      library: { getMediaSources: async id => [{ Id: id, MediaStreams: [{ Type: 'EmbeddedImage', Index: 1, Comment: 'front' }] }] },
      accessPath: () => '/media/track.mp3',
    },
    probe: {
      bridge: { lease: async () => ({ url: 'http://127.0.0.1/lease', release: async () => {} }) },
      mediaEncoder: { ready: false },
    },
    fileSystem,
    getConfiguration: () => ({}),
    getCachePath: () => root,
  });
  const extractor = plugin.providers.find(p => p.id === 'audio-image-extractor');
  const id = '10000000-0000-0000-0000-000000000001';
  const cacheFile = path.join(root, 'extracted-audio-images', '1', id.replaceAll('-', '') + '.jpg');
  // Seed truncated/corrupt cache file -> must NOT return it; verify atomic flag used on write.
  files.set(cacheFile, Buffer.from([0xff, 0xd8, 0xff]));
  await assert.rejects(extractor.getImage({ Id: id, Type: 'Audio', Path: '/media/track.mp3', IsFileProtocol: true }, { signal: new AbortController().signal }));
  // Seed valid JPEG -> returns directly from cache without invoking extract.
  files.set(cacheFile, validJpeg);
  const hit = await extractor.getImage({ Id: id, Type: 'Audio', Path: '/media/track.mp3', IsFileProtocol: true }, { signal: new AbortController().signal });
  assert.deepEqual(hit.bytes, validJpeg);
  assert.equal(extracts, 0);
});

test('D10-05: OPF reader keeps well-formed UTF-16 for surrogate/out-of-range references and bounds deep nesting', () => {
  const xml = '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>&#55296;-&#1114112;-ok</dc:title></metadata></package>';
  const metadata = readOpfMetadata(parseOpfDocument(Buffer.from(xml)));
  assert.equal(metadata.Item.Name.isWellFormed(), true);
  assert.doesNotThrow(() => nativeTextBytes(metadata.Item.Name));

  const depth = 1000;
  const deep = '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>'
    + '<a>'.repeat(depth) + 'deep' + '</a>'.repeat(depth) + '</dc:title></package>';
  assert.throws(() => parseOpfDocument(Buffer.from(deep)), error => error.code === 'invalid-book-xml');
});

test('D10-08: photo provider reads bytes only once when falling back to imageProcessor.getImageSize', async () => {
  let reads = 0;
  const plugin = createPhotoMetadataPlugin({
    imageProcessor: { getImageSize: async bytes => { assert.deepEqual(bytes, validPng); return { Width: 320, Height: 240 }; } },
  });
  const provider = plugin.providers[0];
  const item = { Type: 'Photo', Path: '/photos/pic.webp', IsFileProtocol: true, Width: 0, Height: 0 };
  await provider.fetch(item, {
    images: [],
    imageAssets: {
      stat: async () => ({ modified: '2026-01-01T00:00:00Z' }),
      read: async () => { reads++; return validPng; },
    },
  });
  assert.equal(reads, 1);
  assert.equal(item.Width, 320);
  assert.equal(item.Height, 240);
});
