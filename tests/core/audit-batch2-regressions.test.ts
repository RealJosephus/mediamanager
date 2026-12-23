
import { observationVariants } from '../helpers/observation-variants.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { ImageProcessor } from '../../src/images/processor.js';
import { nextSplashscreenImage } from '../../src/images/splashscreen.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { safeOutboundFetch } from '../../src/metadata/outbound-fetch.js';
import { LiveTvCountriesClient, isSchedulesDirectUrl } from '../../plugins/schedules-direct/countries.js';
import { validateUserBody } from '../../src/http/user-binding.js';
import { createTestPlaybackService } from '../helpers/playback-service.ts';
import { SystemLifecycle } from '../../src/system/lifecycle.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { parseM3uText } from '../../plugins/m3u/parser.js';
import { testFileSystem } from '../storage/plugin-files.ts';

test('ImageProcessor rejects unsafe SVGs on transform and passthrough, handles extreme BlurHash ratios, and isolates cache keys', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-h2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const processor = new ImageProcessor({ fileSystem: testFileSystem, cachePath: path.join(root, 'cache') });
  t.after(() => processor.close());

  const badSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="http://169.254.169.254/latest"/></svg>');
  const badSvgPath = path.join(root, 'evil.svg');
  await writeFile(badSvgPath, badSvg);
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [root] });

  // Both resized and default-option passthrough reject unsafe SVGs rather than returning original.
  await assert.rejects(processor.process({
    image: { Path: badSvgPath, DateModified: '2026-01-01T00:00:00Z' },
    assets, Width: 100, SupportedOutputFormats: ['Png'],
  }), { code: 'unsafe-image' });
  await assert.rejects(processor.process({
    image: { Path: badSvgPath, DateModified: '2026-01-01T00:00:00Z' },
    assets, SupportedOutputFormats: ['Svg'],
  }), { code: 'unsafe-image' });

  // Extreme valid aspect ratio (10000x10) no longer crashes BlurHash with targetHeight=0.
  const banner = await sharp({ create: { width: 10000, height: 10, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } } }).png().toBuffer();
  const hash = await processor.getImageBlurHash(banner, 'banner.png', { Width: 10000, Height: 10 });
  assert.equal(typeof hash, 'string');
  assert.ok(hash.length > 0);

  // Cache keys cannot collide via delimiter injection in BackgroundColor vs ForegroundLayer.
  const pngPath = path.join(root, 'sample.png');
  await writeFile(pngPath, await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  const injected = await processor.process({
    image: { Path: pngPath, DateModified: '2026-01-01T00:00:00Z' },
    assets, Width: 8, Height: 8, BackgroundColor: '#ffffff,fl=0.5', SupportedOutputFormats: ['Png'],
  });
  const separate = await processor.process({
    image: { Path: pngPath, DateModified: '2026-01-01T00:00:00Z' },
    assets, Width: 8, Height: 8, BackgroundColor: '#ffffff', ForegroundLayer: '0.5', SupportedOutputFormats: ['Png'],
  });
  assert.notEqual(injected.path, separate.path);
});

test('PlaybackService attachment hardens active web MIME types while preserving safe font MIME types', async () => {
  const sendAttachment = async (mimeType: string) => {
    const headers: Record<string, unknown> = {};
    const service = createTestPlaybackService(testDouble<NonNullable<Parameters<typeof createTestPlaybackService>[0]>>({
      library: {
        getItemRecord: async () => ({ Id: '11111111-1111-1111-1111-111111111111', Path: '/media/video.mkv' }),
        getMediaSources: async () => [{
          Id: '11111111111111111111111111111111',
          Path: '/media/video.mkv',
          MediaAttachments: [{ Index: 3, Codec: 'bin', MimeType: mimeType }],
        }],
      },
      extraction: { attachment: async () => ({ bytes: Buffer.from('<script>alert(1)</script>') }) },
      vfs: { resolve: () => testDouble<import('../../src/storage/vfs.js').ResolvedStorageMount>(({})) },
      identityMap: { resolve: () => '/media/video.mkv' },
    }));
    const binary = observationVariants(await service.attachment('11111111-1111-1111-1111-111111111111', '11111111111111111111111111111111', 3));
    const request = { method: 'GET', headers: {}, aborted: false,
      once() { return this; }, removeListener() { return this; } };
    const response = {
      setHeader(name: string, value: string | number | readonly string[]) { headers[name.toLowerCase()] = value; return this; },
      write() { return true; }, end() { return this; }, once() { return this; }, removeListener() { return this; },
    };
    await binary.send!(testDouble<NonNullable<import('../../src/http/binary-result.js').BinaryRequest>>(request), testDouble<NonNullable<Parameters<NonNullable<typeof binary.send>>[1]>>(response));
    return headers;
  };

  const fontHeaders = await sendAttachment('application/x-truetype-font');
  assert.equal(fontHeaders['content-type'], 'application/x-truetype-font');
  assert.equal(fontHeaders['x-content-type-options'], 'nosniff');
  assert.equal(fontHeaders['content-disposition'], undefined);

  for (const dangerous of ['text/html; charset=utf-8', 'image/svg+xml', 'application/javascript']) {
    const h = await sendAttachment(dangerous);
    assert.equal(h['content-type'], 'application/octet-stream', dangerous);
    assert.equal(h['content-disposition'], 'attachment', dangerous);
    assert.equal(h['x-content-type-options'], 'nosniff', dangerous);
  }
});

test('safeOutboundFetch strips sensitive credentials on cross-origin redirects and retains them on same-origin redirects', async () => {
  const seen: Array<{ url: unknown; auth: null | string; cookie: null | string; ua: null | string }> = [];
  const fetchImpl = async <Value>(url: Value, init: { headers: HeadersInit | undefined }) => {
    const hdrs = new Headers(init.headers);
    seen.push({ url, auth: hdrs.get('authorization'), cookie: hdrs.get('cookie'), ua: hdrs.get('user-agent') });
    if (url === 'https://api.example.test/start') {
      return new Response(null, { status: 302, headers: { location: 'https://api.example.test/same-origin' } });
    }
    if (url === 'https://api.example.test/same-origin') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.other.test/final' } });
    }
    return new Response('ok', { status: 200 });
  };
  const response = await safeOutboundFetch('https://api.example.test/start', {
    fetch: fetchImpl,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'User-Agent': 'MediaManager-Test' },
  });
  assert.equal(response.status, 200);
  assert.equal(seen[0].auth, 'Bearer secret');
  assert.equal(seen[1].auth, 'Bearer secret');
  assert.equal(seen[1].cookie, 'sid=1');
  assert.equal(seen[2].auth, null);
  assert.equal(seen[2].cookie, null);
  assert.equal(seen[2].ua, 'MediaManager-Test');
});

test('Schedules Direct quota matches only schedulesdirect.org hosts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-sd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(isSchedulesDirectUrl('https://json.schedulesdirect.org/20141201/image/abc'), true);
  assert.equal(isSchedulesDirectUrl('https://schedulesdirect.org/image/abc'), true);
  assert.equal(isSchedulesDirectUrl('https://evil.example/schedulesdirect/image/abc'), false);
  assert.equal(isSchedulesDirectUrl('https://notschedulesdirect.org/image/abc'), false);
  const client = new LiveTvCountriesClient({ cachePath: root });
  t.after(() => client.close());
  for (let i = 0; i < 12; i++) {
    await client.reportImageFailure('https://evil.example/schedulesdirect/img.jpg', {});
  }
  assert.equal(await client.isImageDailyLimitActive(), false);
  assert.equal(await client.canDownloadImage('https://json.schedulesdirect.org/20141201/image/test.jpg'), true);
});

test('validateUserBody computes exact line and UTF-8 byte offsets in linear time without stack overflow', () => {
  const source = '{\n  "Name": "测试",\n  "RememberAudioSelections": 0\n}';
  const body = JSON.parse(source);
  body[Symbol.for('mediamanager.jsonSource')] = source;
  assert.throws(() => validateUserBody('configuration', body), error => {
    assert.equal((failureProperty(error, 'errors') as Record<string, string[]>)['$.RememberAudioSelections'][0],
      'The JSON value could not be converted to System.Boolean. Path: $.RememberAudioSelections | LineNumber: 2 | BytePositionInLine: 30.');
    return true;
  });

  const deep = `{"Name": ${'['.repeat(500)}1${']'.repeat(500)}}`;
  const deepBody = JSON.parse(deep);
  deepBody[Symbol.for('mediamanager.jsonSource')] = deep;
  assert.throws(() => validateUserBody('create', deepBody), (error: { errors: { "$.Name": Array<Array<unknown>> } }) => {
    assert.ok(((failureProperty(error, 'errors') as Record<string, unknown>)['$.Name'] as { "0": Array<unknown> })?.[0]?.includes('LineNumber: 0'));
    return true;
  });
});

test('parseM3uText handles many repeated attributes quickly with exact title extraction', () => {
  const attrs = Array.from({ length: 400 }, (_, i) => `k${i}="v${i}"`).join(' ');
  const text = `#EXTM3U\n#EXTINF:-1 tvg-id="42" ${attrs},Channel Title\nhttp://example.invalid/live.ts\n`;
  const start = performance.now();
  const [channel] = parseM3uText(text, { channelIdPrefix: 'm3u_', tunerHostId: 'host1' });
  assert.ok(performance.now() - start < 2000);
  assert.equal(channel.Name, 'Channel Title');
  assert.equal(channel.Number, '42');
});

test('splashscreen rejects ICO wrapping an oversized embedded PNG before decoding', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-ico-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Build a 1x1 ICO directory entry pointing to a PNG header claiming 30000x30000.
  const png = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(30000, 16);
  png.writeUInt32BE(30000, 20);
  const ico = Buffer.alloc(6 + 16 + png.length);
  ico.writeUInt16LE(0, 0);
  ico.writeUInt16LE(1, 2);
  ico.writeUInt16LE(1, 4);
  ico[6] = 1; ico[7] = 1;
  ico.writeUInt32LE(png.length, 6 + 8);
  ico.writeUInt32LE(22, 6 + 12);
  png.copy(ico, 22);
  const icoPath = path.join(root, 'bomb.ico');
  await writeFile(icoPath, ico);
  const assets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [root] });
  assert.equal((await nextSplashscreenImage([icoPath], 0, { assets })).image, null);
});

test('archive reader rejects GZip archives with oversized FNAME headers', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-audit-gz-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = gzipSync(Buffer.from('hello'));
  const bigName = Buffer.alloc(70_000, 0x61); // 'a' * 70000 + NUL
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0xff]);
  const crafted = Buffer.concat([header, bigName, Buffer.from([0]), body.subarray(10)]);
  const identityMap = new IdentityAccessMap();
  identityMap.bind('huge-gz', '/huge-name.gz');
  const vfs = {
    async openRead() {
      return { stream: (async function* () { yield crafted; })(), async close() {} };
    },
  };
  const service = new BookArchiveService({ vfs, identityMap, spoolPath: path.join(root, 'spool') });
  t.after(() => service.close());
  await assert.rejects(service.openArchive({ Id: 'huge-gz', Path: 'Z:\\huge-name.gz' }), { code: 'invalid-archive' });
});

test('SystemLifecycle closes every owner published during recursive backup-restore startup when shutdown interleaves', async () => {
  const closed: string[] = [];
  const firstReady = Promise.withResolvers<void>(), proceedSecond = Promise.withResolvers<void>();
  const lifecycle = new SystemLifecycle({
    async start({ onApplication }) {
      const owner1 = { close: async () => { closed.push('owner1'); } };
      onApplication(owner1);
      firstReady.resolve();
      await proceedSecond.promise;
      // Simulate recursive backup-restore publishing a second application owner after shutdown started.
      const owner2 = { close: async () => { closed.push('owner2'); } };
      onApplication(owner2);
      return owner2;
    },
  });
  const running = lifecycle.run();
  await firstReady.promise;
  const closing = lifecycle.close();
  proceedSecond.resolve();
  await Promise.all([running, closing]);
  assert.deepEqual(closed.sort(), ['owner1', 'owner2']);
});
