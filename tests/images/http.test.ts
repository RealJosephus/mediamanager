import { fixtureField, requireFixture } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, request, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { BinaryResult } from '../../src/http/binary-result.js';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Readable } from 'node:stream';
import { createTestRuntime } from '../helpers/runtime.ts';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { nativeGuid } from '../../src/users/native.js';
import { rawHttp } from './http-client.ts';
import { imageHeaderProjection } from './header-projection.ts';
import { observeComparison } from '../comparison-observations.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';
import { currentImageCacheTagOracle, currentImageInfoResponse } from './cache-tag-oracle.ts';
import sharp from 'sharp';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

const fixture = new URL('./fixtures/http/', import.meta.url);
const input = parseLosslessJson(await readFile(new URL('input.json', fixture), 'utf8')) as typeof import('./fixtures/http/input.json');
const native = parseLosslessJson(await readFile(new URL('native.json', fixture), 'utf8')) as typeof import('./fixtures/http/native.json');
const significantHeaders = ['content-type', 'content-length', 'content-language', 'content-disposition', 'etag', 'cache-control', 'pragma', 'last-modified', 'vary', 'transfermode.dlna.org', 'realtimeinfo.dlna.org'];

test('PostgreSQL image HTTP reproduces native originals, conditions, binding, chapters, profiles and info', async t => {
  const oracle = await currentImageCacheTagOracle();
  const expectedResponses = native.map(expected => currentImageInfoResponse(expected, input, oracle));
  const records: Array<{ compatible?: boolean }> = [];
  t.after(() => writeFile(path.join(oracle.output, 'image-http.json'), stringifyNativeJson({ records }) + '\n', { flag: 'wx' }));
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'image-http-'));
  const schema = `image_http_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const registry = new StorageRegistry(); registry.registerType('memory', () => new MemoryStorageAdapter());
  const adapter = await registry.createInstance('images', 'memory', {});
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/images', instanceId: 'images', capabilities: { create: true, replace: true, delete: true } });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: path.win32.join(input.reference, 'media'), accessRoot: '/images', style: 'windows', returnAccess: 'isolated image test' });
  const runtime = await createTestRuntime({ database, vfs, identityMap, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'image-http', imageOptions: { cachePath: temporary } });
  t.after(async () => { await registry.close(); await database.client.query(`DROP SCHEMA "${schema}" CASCADE`); await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`); await runtime.close(); await rm(temporary, { recursive: true, force: true }); });
  for (const name of ['poster.png', 'backdrop.jpg', 'animation.gif', 'vector.svg']) await adapter.write!('/' + name, await readFile(new URL(name, fixture)), { modified: input.fsDate });
  for (const item of input.items) await database.insert('BaseItems', item);
  for (const image of input.imageRows) await database.insert('BaseItemImageInfos', image);
  for (const chapter of input.chapters) await database.insert('Chapters', chapter);
  const user = await runtime.users.createUser({ Name: 'Image test', Password: 'isolated-image-password' });
  await runtime.users.updatePolicy(user.Id, { ...requireFixture(await runtime.users.getUser(user.Id), 'persisted test user').Policy, IsAdministrator: true });
  await database.insert('ImageInfos', { UserId: nativeGuid(user.Id), Path: path.win32.join(input.reference, 'media/poster.png'), LastModified: '2024-04-03 04:13:14' });
  const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.port}`;
  const authBase = 'MediaBrowser Client="Images", Device="Test", DeviceId="image-test", Version="1"';
  const login = await rawHttp(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { Authorization: authBase, 'Content-Type': 'application/json' }, body: JSON.stringify({ Username: 'Image test', Pw: 'isolated-image-password' }) });
  const token = JSON.parse((login.bytes).toString('utf8')).AccessToken; assert.ok(token);
  const blocked = await runtime.users.createUser({ Name: 'Image blocked', Password: 'isolated-blocked-password' });
  await runtime.users.updatePolicy(blocked.Id, { ...requireFixture(await runtime.users.getUser(blocked.Id), 'persisted test user').Policy, BlockedTags: ['hidden-image'] });
  const blockedLogin = await rawHttp(origin + '/Users/AuthenticateByName', { method: 'POST', headers: { Authorization: authBase, 'Content-Type': 'application/json' }, body: JSON.stringify({ Username: 'Image blocked', Pw: 'isolated-blocked-password' }) });
  const blockedToken = JSON.parse((blockedLogin.bytes).toString('utf8')).AccessToken; assert.ok(blockedToken);
  let opens = 0;
  const originalOpen = vfs.openRead.bind(vfs);
  vfs.openRead = (...args) => { opens++; return originalOpen(...args); };
  const failures = [];
  for (const [index, expected] of expectedResponses.entries()) {
    const pathname = expected.request.pathname.replaceAll(input.userId, user.Id);
    const previousOpens = opens;
    const selectedToken = expected.request.authRole === 'blocked' ? blockedToken : expected.request.authenticated ? token : undefined;
    const actual = await rawHttp(origin + pathname, { method: expected.request.method, headers: { ...expected.request.headers, ...(selectedToken ? { Authorization: `${authBase}, Token="${selectedToken}"` } : {}) } });
    let body: ReturnType<typeof actual.bytes.toString> | ReturnType<typeof parseLosslessJson> | undefined;
    if (!actual.headers['content-type']?.startsWith('image/')) { body = actual.bytes.toString(); try { body = parseLosslessJson(body); } catch {} }
    const comparable = (response: ReturnType<typeof import('./cache-tag-oracle.ts').currentImageInfoResponse> | typeof record | typeof native[number]) => ({ status: response.status, headers: Object.fromEntries(significantHeaders.filter(key => fixtureField(response.headers, key) != null).map(key => [key, fixtureField(response.headers, key)] as const)),
      ...(response.body === undefined ? { length: response.length, sha256: response.sha256 } : { body: projectProblemTrace(response.body, response.status) }) });
    const initialRecord = { name: expected.name, status: actual.status, headers: actual.headers, body, length: actual.bytes.length, sha256: createHash('sha256').update(actual.bytes).digest('hex') };
    const record: typeof initialRecord & {
      historicalExpected?: ReturnType<typeof comparable>;
      expected?: typeof completeLeft;
      actual?: typeof completeRight;
     compatible?: boolean; } = initialRecord;
    const left = comparable(expected), right = comparable(record);
    const completeLeft = { ...left, headers: imageHeaderProjection(left.headers) },
      completeRight = { ...right, headers: imageHeaderProjection(right.headers) };
    if (expected.name === 'type-composite') { delete completeLeft.headers['last-modified']; delete completeRight.headers['last-modified']; }
    record.compatible = isDeepStrictEqual(completeLeft, completeRight);
    record.historicalExpected = comparable(native[index]);
    record.expected = completeLeft; record.actual = completeRight; records.push(record);
    observeComparison(t, expected.name + ' image response headers', actual.headers, expected.headers);
    if (expected.request.method !== 'HEAD' && actual.status !== 304 && actual.headers['content-length'] != null)
      assert.equal(Number(actual.headers['content-length']), actual.bytes.length, 'Content-Length matches the delivered body');
    // Processed-file creation time differs between isolated runs; bytes remain compared.
    try { assert.deepEqual(completeRight, completeLeft, expected.name); } catch (error) { failures.push(error); }
    if (expected.name === 'head' || actual.status === 304) assert.equal(opens, previousOpens, `${expected.name} must not read original bytes`);
    if (actual.headers.age != null && expected.name !== 'type-composite') assert.ok(Math.abs(Number(actual.headers.age) - (Date.now() - Date.parse(input.fsDate)) / 1000) < 3, expected.name);
  }
  const images = await database.rows('BaseItemImageInfos', { where: { ItemId: input.id } });
  assert.equal(images.some(image => image.ImageType === 4), false, 'native image info removes missing files');
  assert.ok(images.every(image => image.Blurhash != null));
  if (process.env.MEDIAMANAGER_IMAGE_HTTP_EVIDENCE) await writeFile(path.join(process.env.MEDIAMANAGER_IMAGE_HTTP_EVIDENCE, 'postgres-report.json'), JSON.stringify({ compatible: records.every(record => record.compatible), matched: records.filter(record => record.compatible).length, total: records.length, records }, null, 2));
  assert.equal(failures.length, 0, failures.map(error => failureProperty(error, 'message')).join('\n'));
  const headerLayouts: Array<{ name: unknown; normal: { status: undefined | number; headers: Record<string, unknown>; body: string }; alternate: { status: undefined | number; headers: Record<string, unknown>; body: string } }> = [];
  let alternateLayout = false;
  const rewriteHeaders = (_request: unknown, response: import('node:http').ServerResponse) => {
    const originalSet = response.setHeader.bind(response);
    response.setHeader = (name, value) => {
      if (alternateLayout && name.toLowerCase() === 'cache-control') value = String(value).split(',')
        .map(directive => directive.trim().toUpperCase().replace('=', ' = ')).reverse().join(',  ');
      if (alternateLayout && name.toLowerCase() === 'content-disposition' && value === 'attachment') value = 'ATTACHMENT';
      return originalSet(name, value);
    };
  };
  runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.server.prependListener('request', rewriteHeaders);
  for (const [name, requestHeaders] of [['tag', {}], ['no-cache', { 'Cache-Control': 'no-cache' }],
    ['mixed-case-request', { 'Cache-Control': 'No-Cache' }], ['combined-request', { 'Cache-Control': 'no-cache, max-age=0' }]] satisfies [unknown, unknown][]) {
    const url = origin + `/Items/${input.id}/Images/Primary?tag=provided`;
    alternateLayout = false;
    const normal = await rawHttp(url, { headers: requestHeaders });
    alternateLayout = true;
    const alternate = await rawHttp(url, { headers: requestHeaders });
    const select = (response: { headers: Record<string, unknown> }) => Object.fromEntries(significantHeaders.filter(key => response.headers[key] != null)
      .map(key => [key, response.headers[key]] as const));
    headerLayouts.push({ name, normal: { status: normal.status, headers: normal.headers, body: normal.bytes.toString('base64') },
      alternate: { status: alternate.status, headers: alternate.headers, body: alternate.bytes.toString('base64') } });
    observeComparison(t, name + ' delivered header layouts', select(alternate), select(normal));
    assert.equal(alternate.status, normal.status);
    assert.deepEqual(imageHeaderProjection(select(alternate)), imageHeaderProjection(select(normal)));
    assert.deepEqual(alternate.bytes, normal.bytes);
    assert.equal(Number(alternate.headers['content-length']), alternate.bytes.length);
    assert.equal(requireFixture(alternate.headers['content-disposition'], "fixture value").trim().toLowerCase(), 'attachment');
    const saved = path.join(temporary, name + '-download.png');
    await writeFile(saved, alternate.bytes);
    const decoded = await sharp(await readFile(saved)).raw().toBuffer({ resolveWithObject: true });
    assert.ok(decoded.info.width > 0 && decoded.info.height > 0);
    if (name === 'no-cache') {
      assert.deepEqual(imageHeaderProjection(select(alternate))['cache-control'],
        [['must-revalidate', null], ['no-cache', null], ['no-store', null]]);
      assert.equal(alternate.headers.pragma, normal.headers.pragma);
    } else {
      assert.equal(alternate.headers.etag, '"provided"');
      const previousOpens = opens;
      const conditional = await rawHttp(url, { headers: { ...requestHeaders, 'If-None-Match': alternate.headers.etag } });
      assert.equal(conditional.status, 304); assert.equal(conditional.bytes.length, 0);
      assert.equal(conditional.headers.etag, '"provided"'); assert.equal(opens, previousOpens);
      const weak = await rawHttp(url, { headers: { ...requestHeaders, 'If-None-Match': 'W/"provided"' } });
      assert.equal(weak.status, 200); assert.deepEqual(weak.bytes, normal.bytes);
    }
  }
  alternateLayout = false;
  runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.server.removeListener('request', rewriteHeaders);
  const imageUrl = origin + `/Items/${input.id}/Images/Primary`;
  // The Web client can leave a series before the image lookup completes.
  // A full GET body can be complete even when its response is already gone.
  const socket = new Socket();
  const incoming = new IncomingMessage(socket);
  incoming.method = 'GET';
  const abandoned = new ServerResponse(incoming);
  abandoned.assignSocket(socket);
  const disconnected = once(abandoned, 'close', { signal: t.signal });
  abandoned.destroy();
  await disconnected;
  assert.equal(incoming.aborted, false);
  assert.equal(abandoned.destroyed, true);
  const delayed = await runtime.images.item({ itemId: input.id, imageType: 'Primary' }, { query: new URLSearchParams() });
  assert.ok(delayed instanceof BinaryResult);
  const beforeAbandon = opens;
  await delayed.send(incoming, abandoned);
  assert.equal(opens, beforeAbandon, 'A response that already closed must not start a VFS read');
  assert.equal(abandoned.listenerCount('drain'), 0);
  assert.equal(abandoned.headersSent, false);
  const untagged = await rawHttp(imageUrl);
  assert.equal(untagged.headers['access-control-allow-origin'], '*');
  const poster = imageUrl + '?tag=provided';
  for (const headers of [{}, { Origin: 'https://player.example' }]) {
    const cached = await rawHttp(poster, { headers });
    assert.equal(cached.status, 200);
    assert.equal(cached.headers['access-control-allow-origin'], '*');
    assert.equal(cached.headers['access-control-allow-credentials'], undefined);
    assert.match(requireFixture(cached.headers['cache-control'], 'cache-control'), /immutable/);
    const unchanged = await rawHttp(poster, { headers: { ...headers, 'If-None-Match': '"provided"' } });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers['access-control-allow-origin'], '*');
  }
  for (const tag of ['海报', 'multiple words', 'trailing newline\n']) {
    const invalidTag = await rawHttp(`${imageUrl}?tag=${encodeURIComponent(tag)}`);
    assert.equal(invalidTag.status, 200);
    assert.equal(invalidTag.headers.etag, undefined);
    assert.equal(invalidTag.headers['cache-control'], 'public');
    assert.deepEqual(invalidTag.bytes, untagged.bytes);
  }
  runtime.configuration.CorsHosts = ['https://app.emby.media', 'https://another-client.invalid'];
  for (const headers of [{}, { Origin: 'https://denied.invalid' }]) {
    const denied = await rawHttp(poster, { headers });
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    assert.match(requireFixture(denied.headers.vary, 'vary'), /\bOrigin\b/);
  }
  const corsImage = await rawHttp(origin + `/Items/${input.id}/Images/Primary?tag=provided`, {
    headers: { Origin: 'https://app.emby.media' }
  });
  assert.equal(corsImage.status, 200);
  assert.equal(corsImage.headers['access-control-allow-origin'], 'https://app.emby.media');
  assert.equal(corsImage.headers['access-control-allow-credentials'], 'true');
  assert.deepEqual(requireFixture(corsImage.headers.vary, "vary").split(',').map((value) => value.trim()).sort(), ['Accept', 'Origin']);
  const corsUnchanged = await rawHttp(origin + `/Items/${input.id}/Images/Primary?tag=provided`, {
    headers: { Origin: 'https://app.emby.media', 'If-None-Match': corsImage.headers.etag }
  });
  assert.equal(corsUnchanged.status, 304);
  assert.equal(corsUnchanged.bytes.length, 0);
  assert.equal(corsUnchanged.headers['access-control-allow-origin'], 'https://app.emby.media');
  assert.deepEqual(requireFixture(corsUnchanged.headers.vary, "vary").split(',').map((value) => value.trim()).sort(), ['Accept', 'Origin']);
  runtime.configuration.CorsHosts = ['*'];
  for (const value of ['public, private', 'max-age=1, max-age=2', 'public, extension=1', 'no-cache="field"'])
    assert.equal(imageHeaderProjection({ 'cache-control': value })['cache-control'], value);
  const filename = 'Attachment; filename="Case.png"';
  assert.equal(imageHeaderProjection({ 'content-disposition': filename })['content-disposition'], filename);
  if (process.env.MEDIAMANAGER_IMAGE_HTTP_EVIDENCE) await writeFile(path.join(process.env.MEDIAMANAGER_IMAGE_HTTP_EVIDENCE, 'header-layouts.json'),
    JSON.stringify({ compatible: true, records: headerLayouts }, null, 2), { flag: 'wx' });
  for (const stop of ['disconnect', 'shutdown']) {
    const closed = Promise.withResolvers<void>();
    let aborted = false;
    vfs.openRead = async (_, options) => {
      const signal = requireFixture(options?.signal, 'image HTTP read signal');
      return {
        stream: Readable.from((async function* () {
          yield Buffer.alloc(16);
          await new Promise<never>((_, reject) => {
            const abort = () => { aborted = true; reject(signal.reason); };
            if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
          });
        })()),
        close: async () => { closed.resolve(); },
      };
    };
    const started = Promise.withResolvers();
    const req = request(origin + `/Items/${input.id}/Images/Primary`, response => {
      response.on('error', () => {}); response.once('data', () => started.resolve(response));
    }); req.on('error', () => {}); req.end();
    const response = await started.promise as { destroy: () => unknown };
    if (stop === 'disconnect') response.destroy(); else await runtime.images.close();
    await Promise.race([closed.promise, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error(`${stop} left an image read active`)), 2000); timer.unref(); })]);
    assert.equal(aborted, true, `${stop} cancels the VFS read`);
    req.destroy();
  }
});
