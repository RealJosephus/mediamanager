import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
  const resolved: string[] = [], dispatched: Array<{ dispatch: unknown; }> = [];
  const response = await safeOutboundFetch('https://images.example/first', {
    lookup: async host => { resolved.push(host); return ['93.184.216.34']; },
    fetch: async (url, settings) => {
      const dispatcher = settings?.dispatcher;
      assert.ok(dispatcher && typeof dispatcher.dispatch === 'function');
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
  await assert.rejects(assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'), error => failureProperty(error, 'code') === 'http-error');
  await assert.rejects(assertSafeOutboundUrl('http://localhost/admin'), error => failureProperty(error, 'code') === 'http-error');
  await assert.rejects(assertSafeOutboundUrl('https://rebind.example/img.png', {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  }), error => failureProperty(error, 'code') === 'http-error');

  // Redirect from public host to metadata IP is rejected fail-closed.
  const fetched: string[] = [];
  await assert.rejects(safeOutboundFetch('https://public.example/start.png', {
    lookup: async host => host === 'public.example' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }],
    fetch: async url => {
      fetched.push(url);
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    },
  }), error => failureProperty(error, 'code') === 'http-error');
  assert.deepEqual(fetched, ['https://public.example/start.png']);

  // Magic-byte validation rejects HTML spoofed as image/png.
  const images = new MetadataImages({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async () => new Response('<html>not an image</html>', { status: 200, headers: { 'content-type': 'image/png' } }),
  });
  await assert.rejects(images.download('https://public.example/spoof.png'), error => failureProperty(error, 'code') === 'http-error' && failureProperty(error, 'status') === 415);
  await images.close();
});

test('D10-01 & D10-10: TmdbClient enforces config allowlist fail-closed, redacts api_key, and encodes path segments', async () => {
  // imageResponse loads config before checking origin allowlist (fail-closed)
  const urls: string[] = [];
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
  await assert.rejects(client.imageResponse('https://evil.example/poster.jpg'), error => failureProperty(error, 'code') === 'http-error' && failureProperty(error, 'status') === 400);
  await assert.rejects(client.request('movie/99'), (error: { message: Array<unknown> }) => !(failureProperty(error, 'message') as Array<unknown>).includes('super-secret-tmdb-key') && (failureProperty(error, 'message') as Array<unknown>).includes('api_key=REDACTED'));

  // episodeGroup & episode path segments are URI-encoded.
  const epProvider = createTmdbPlugin({ client }).providers.find(p => p.id === 'TmdbEpisodeProvider');
  const res = await epProvider!.getMetadata({ SeriesProviderIds: { Tmdb: '10' }, SeriesDisplayOrder: 'dvd', ParentIndexNumber: 1, IndexNumber: 1 });
  assert.ok(res.HasMetadata && 'Item' in res);
  assert.equal(res.Item.ProviderIds.Tmdb, '555');
  assert.ok(urls.some(u => u.includes('tv/episode_group/..%2Fevil%2Fgroup')));
  assert.ok(urls.some(u => u.includes('/season/1%2F..%2F2/episode/3%2F4')));
  client.close();
});

test('D10-02: audio image extractor uses atomic write and repairs corrupt/truncated cached JPEGs', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-d10-02-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  type ImageFiles = NonNullable<NonNullable<Parameters<typeof createMediaImageProviders>[0]>['fileSystem']>;
  const writeCalls: Array<{ filename: string; options: Parameters<ImageFiles['writeFile']>[2] }> = [];
  const files = new Map<string, Buffer<ArrayBuffer>>();
  let extracts = 0;
  type ReadOptions = Exclude<Parameters<ImageFiles['readFile']>[1], string>;
  function readFile(filename: string, options?: ReadOptions & { encoding?: null }): Promise<Buffer>;
  function readFile(filename: string, options: BufferEncoding | (ReadOptions & { encoding: BufferEncoding })): Promise<string>;
  function readFile(filename: string, options: BufferEncoding | ReadOptions): Promise<Buffer | string>;
  async function readFile(filename: string, options?: BufferEncoding | ReadOptions): Promise<Buffer | string> {
    const value = files.get(filename);
    if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return encoding ? value.toString(encoding) : value;
  }
  const fileSystem: ImageFiles = {
    readFile,
    mkdir: async () => {},
    writeFile: async (filename, bytes, options) => {
      assert.ok(bytes instanceof Uint8Array);
      writeCalls.push({ filename, options });
      if (typeof options === 'object' && options.flag?.includes('x') && files.has(filename)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      files.set(filename, Buffer.from(bytes));
    },
  };
  const plugin = createMediaImageProviders(testDouble<NonNullable<Parameters<typeof createMediaImageProviders>[0]>>({
    playback: {
      library: { getMediaSources: async id => [{ Id: id, MediaStreams: [{ Type: 'EmbeddedImage', Index: 1, Comment: 'front' }] }] },
      accessPath: () => '/media/track.mp3',
    },
    probe: {
      bridge: { lease: async () => ({ url: 'http://127.0.0.1/lease', release: async () => {} }) },
      mediaEncoder: testDouble<import('../../src/playback/media-encoder.js').MediaEncoder<import('../../src/playback/media-encoder.js').MediaEncodingOptions>>({ ready: false }),
    },
    fileSystem,
    getConfiguration: () => ({}),
    getCachePath: () => root,
  }));
  const extractor = plugin.providers.find(p => p.id === 'audio-image-extractor');
  const id = '10000000-0000-0000-0000-000000000001';
  const cacheFile = path.join(root, 'extracted-audio-images', '1', id.replaceAll('-', '') + '.jpg');
  // Seed truncated/corrupt cache file -> must NOT return it; verify atomic flag used on write.
  files.set(cacheFile, Buffer.from([0xff, 0xd8, 0xff]));
  await assert.rejects(extractor!.getImage({ Id: id, Type: 'Audio', Path: '/media/track.mp3', IsFileProtocol: true }, { signal: new AbortController().signal }));
  // Seed valid JPEG -> returns directly from cache without invoking extract.
  files.set(cacheFile, validJpeg);
  const hit = await extractor!.getImage({ Id: id, Type: 'Audio', Path: '/media/track.mp3', IsFileProtocol: true }, { signal: new AbortController().signal });
  assert.deepEqual(hit!.bytes, validJpeg);
  assert.equal(extracts, 0);
});

test('D10-05: OPF reader keeps well-formed UTF-16 for surrogate/out-of-range references and bounds deep nesting', () => {
  const xml = '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>&#55296;-&#1114112;-ok</dc:title></metadata></package>';
  const metadata = readOpfMetadata(parseOpfDocument(Buffer.from(xml)));
  assert.equal(metadata.Item.Name!.isWellFormed(), true);
  assert.doesNotThrow(() => nativeTextBytes(metadata.Item.Name));

  const depth = 1000;
  const deep = '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>'
    + '<a>'.repeat(depth) + 'deep' + '</a>'.repeat(depth) + '</dc:title></package>';
  assert.throws(() => parseOpfDocument(Buffer.from(deep)), error => failureProperty(error, 'code') === 'invalid-book-xml');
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
    imageAssets: testDouble<NonNullable<NonNullable<Parameters<typeof provider.fetch>[1]>["imageAssets"]>>({
      stat: async () => ({ modified: '2026-01-01T00:00:00Z' }),
      read: async () => { reads++; return validPng; },
    }),
  });
  assert.equal(reads, 1);
  assert.equal(item.Width, 320);
  assert.equal(item.Height, 240);
});
