import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import test, { type TestContext } from 'node:test';
import { createProxyFetchHandler, stripMatroskaClusterBuffer } from '@mediamanager/proxy';
import { AListAdapter } from '../../plugins/alist/adapter.js';
import { WebDavAdapter, type WebDavConfiguration } from '../../plugins/webdav/adapter.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { vfsStreamResult } from '../../src/http/binary-result.js';
import { remoteStaticRequestHeaders, remoteStaticStreamResult } from '../../src/playback/remote-static.js';
import { bindStreamDelivery, bindStreamDeliveryQuery, negotiateStreamDelivery, originalMediaDownload } from '../../src/playback/stream-delivery.js';
import type { MatroskaProxy } from '../../src/playback/stream-proxy.js';
import { BindingError } from '../../src/http/binding.js';
import { proxyMedia } from '../../src/playback/proxy-media.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { openHttpStorage } from '../storage/http-fixture.ts';
import { resource, sendXml } from '../storage/helpers/webdav-xml.ts';

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => { server.close(() => resolve()); });
  });
  return `http://127.0.0.1:${listeningPort(server)}`;
}

test('a stream request selects exactly one representation before opening storage or redirecting', () => {
  const bind = (query: string, range?: string) => bindStreamDeliveryQuery(new URLSearchParams(query), range);
  const compact = 'streamDelivery=auto&mkvWindow=8-40&mkvTracks=1,3';
  assert.equal(bind('static=true&tag=a&tag=b', 'bytes=8-40'), undefined);
  assert.deepEqual(bind('streamDelivery=server', 'bytes=8-40'), { route: 'server' });
  assert.deepEqual(bind(compact + '&MkvLayout=sparse'), {
    route: 'auto', window: { start: 8, end: 40, tracks: [1, 3], layout: 'sparse' },
  });
  assert.deepEqual(bind(compact + ',256,65540,4294967295,256')?.window?.tracks, [1, 3, 256, 65540, 4294967295]);
  for (const invalid of ['mkvWindow=8-40&mkvTracks=1', 'mkvLayout=sparse', 'mkvTracks=1',
    compact + '&mkvWindow=9-41', compact + '&MkvTracks=2', compact + '&StreamDelivery=server',
    compact + '&mkvLayout=sparse&MKVLAYOUT=sparse', compact + ',x', compact + ',0', compact + ',4294967296',
    compact + ',1.5', compact + ',+2', compact + ',1'.repeat(254)]) {
    assert.throws(() => bind(invalid), BindingError);
  }
  for (const suffix of ['', '&mkvLayout=sparse']) assert.throws(() => bind(compact + suffix, 'bytes=8-40'), BindingError);
  const start = 2 ** 32;
  for (const route of ['auto', 'server', 'proxy']) for (const layout of [undefined, 'sparse']) {
    const window = (size: number) => bindStreamDelivery(route, `${start}-${start + size - 1}`, '1', layout);
    for (const size of [4, 5, 6, 128 * 1024 * 1024 + 1]) assert.throws(() => window(size), BindingError);
    for (const size of [7, 128 * 1024 * 1024]) assert.equal(window(size)?.window?.end, start + size - 1);
    assert.deepEqual(bind('streamDelivery=' + route, 'bytes=0-4'), { route });
  }
});

test('original downloads preserve capped resume coordinates and reject successful storage error documents before attachment', async t => {
  const file = Buffer.from('abcdefghij'), tag = '"recorded-cut"';
  let contentType = 'video/mp4';
  const reads: string[][] = [];
  const origin = await listen(t, createServer((request, response) => {
    const range = request.headers.range;
    reads.push([range ?? '', String(request.headers['if-range'] ?? ''), request.headers['accept-encoding'] ?? '']);
    const start = range ? Number(/^bytes=(\d+)-$/u.exec(range)?.[1]) : 0;
    const end = range ? Math.min(file.length, start + 3) : file.length;
    response.writeHead(range ? 206 : 200, { 'Content-Type': contentType, ETag: tag,
      ...(range && { 'Content-Range': `bytes ${start}-${end - 1}/${file.length}` }) });
    response.end(file.subarray(start, end));
  }));
  const storage = await openHttpStorage();
  t.after(() => storage.close());
  const handle = originalMediaDownload(storage.vfs, storage.access(origin + '/movie.mp4'), 'video/mp4', 'movie.mp4');
  const app = await listen(t, createServer(async (req, res) => {
    try { await handle.send(req, res); }
    catch (error) {
      if (failureProperty(error, 'status') === 502 && !res.headersSent) res.writeHead(502).end();
      else res.destroy(error instanceof Error ? error : undefined);
    }
  }));
  const saved = [file.subarray(0, 3)];
  for (const offset of [3, 6, 9]) {
    const response = await fetch(app, { headers: { Range: 'bytes=' + offset + '-', 'If-Range': tag } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('etag'), tag);
    assert.equal(response.headers.get('content-range'), `bytes ${offset}-${Math.min(9, offset + 2)}/10`);
    assert.equal(response.headers.get('content-length'), String(Math.min(3, file.length - offset)));
    assert.match(response.headers.get('content-disposition') ?? '', /filename=movie\.mp4/u);
    assert.equal(response.headers.has('x-stream-strip-mode'), false);
    assert.equal(response.headers.has('x-stream-stripped-bytes'), false);
    saved.push(Buffer.from(await response.arrayBuffer()));
  }
  assert.deepEqual(Buffer.concat(saved), file);
  assert.deepEqual(reads, [3, 6, 9].map(offset => ['bytes=' + offset + '-', tag, 'identity']));
  for (contentType of ['text/html; charset=utf-8', 'application/problem+json', 'application/xml',
    'application/vnd.api+json; charset=UTF-8', 'text/json']) {
    for (const method of ['GET', 'HEAD']) for (const range of [false, true]) {
      const response = await fetch(app, { method, headers: range ? { Range: 'bytes=3-', 'If-Range': tag } : {} });
      assert.equal(response.status, 502);
      assert.equal(response.headers.has('content-disposition'), false);
      assert.equal(response.headers.has('etag'), false);
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    }
  }
});

test('AList and WebDAV downloads resume through capped storage reads until the original is complete', async t => {
  const file = Buffer.from('abcdefghij'), modified = 'Wed, 15 Nov 2023 12:00:00 GMT';
  const reads: string[][] = [];
  const origin = await listen(t, createServer((request, response) => {
    reads.push([request.method!, request.url!, String(request.headers.depth ?? ''), request.headers.range ?? '']);
    if (request.method === 'PROPFIND' && request.url === '/dav/movie.mp4') {
      sendXml(response, [resource(request.url, { size: file.length, modified, etag: null, contentType: 'video/mp4' })]);
      return;
    }
    if (request.url === '/api/fs/get') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ code: 200, message: 'success', data: { name: 'movie.mp4', is_dir: false, size: file.length,
        modified: '2023-11-15T12:00:00Z', raw_url: origin + '/raw' } }));
      return;
    }
    const start = /^bytes=(\d+)-$/u.exec(request.headers.range ?? '');
    if (!start || request.headers['if-range'] !== modified) { response.writeHead(400).end(); return; }
    const first = Number(start[1]), last = Math.min(file.length - 1, first + 2);
    response.writeHead(206, { 'Content-Range': `bytes ${first}-${last}/${file.length}`,
      'Content-Type': 'video/mp4; codecs="avc1,mp4a"', 'Last-Modified': modified, Date: 'Wed, 15 Nov 2023 13:00:00 GMT' });
    response.end(file.subarray(first, last + 1));
  }));
  const registry = new StorageRegistry();
  registry.registerType('alist', config => new AListAdapter(config as { baseUrl: string }));
  registry.registerType('webdav', (config: WebDavConfiguration) => new WebDavAdapter(config));
  t.after(() => registry.close());
  const storage = new VirtualFileSystem(registry);
  for (const id of ['alist', 'webdav']) {
    await registry.createInstance(id, id, { baseUrl: id === 'alist' ? origin : origin + '/dav/' });
    storage.mount({ path: '/' + id, instanceId: id, capabilities: {} });
    const result = originalMediaDownload(storage, '/' + id + '/movie.mp4', 'video/mp4', 'movie.mp4');
    const app = await listen(t, createServer((request, response) => {
      void result.send(request, response).catch(error => {
        t.diagnostic(id + ' ' + JSON.stringify(reads) + ' ' + String(error));
        response.destroy();
      });
    }));
    const saved = [file.subarray(0, 3)];
    for (const first of [3, 6, 9]) {
      const last = Math.min(9, first + 2);
      const reply = await fetch(app, { headers: { Range: 'bytes=' + first + '-', 'If-Range': modified } });
      assert.equal(reply.status, 206, id);
      assert.equal(reply.headers.get('Content-Range'), `bytes ${first}-${last}/10`);
      assert.equal(reply.headers.get('Content-Length'), String(last + 1 - first));
      assert.equal(reply.headers.get('Last-Modified'), modified);
      assert.equal(reply.headers.get('Date'), 'Wed, 15 Nov 2023 13:00:00 GMT');
      saved.push(Buffer.from(await reply.arrayBuffer()));
    }
    assert.deepEqual(Buffer.concat(saved), file);
    assert.deepEqual(reads.splice(0), [3, 6, 9].flatMap(first => [
      id === 'alist' ? ['POST', '/api/fs/get', '', ''] : ['PROPFIND', '/dav/movie.mp4', '0', ''],
      ['GET', id === 'alist' ? '/raw' : '/dav/movie.mp4', '', 'bytes=' + first + '-'],
    ]));
  }
});

test('HTTP Cluster reads use the original source user agent and HEAD releases the lease without pulling media', async t => {
  const bytes = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x8a, 0xe7, 0x81, 0, 0xa3, 0x85, 0x81, 0, 0, 0x80, 66]);
  const end = bytes.length - 1;
  const requests: unknown[] = [];
  const encodings: (string | undefined)[] = [];
  let fault = '';
  const origin = await listen(t, createServer((request, response) => {
    requests.push([request.headers['user-agent'], request.headers.range, request.headers['if-range'], request.headers.authorization]);
    encodings.push(request.headers['accept-encoding']?.toString());
    if (['eof', 'empty', 'transformed-eof', 'expired'].includes(fault)) {
      if (fault === 'transformed-eof') response.setHeader('X-Stream-Raw-Bytes', String(bytes.length));
      response.writeHead(416, { 'Content-Range': 'bytes */' + (fault === 'empty' ? 0 : bytes.length),
        'Last-Modified': 'Sun, 06 Nov 1994 08:49:37 GMT', ETag: fault === 'expired' ? '"expired"' : '"current"' });
      response.end('Private storage diagnostics');
      return;
    }
    if (['full', 'full-range', 'full-multipart', 'full-login'].includes(fault)) {
      if (fault === 'full-login') response.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (fault === 'full-range') response.setHeader('Content-Range', 'invalid');
      if (fault === 'full-multipart') response.setHeader('Content-Type', ['video/x-matroska', 'multipart/mixed']);
      response.writeHead(200, { 'Content-Length': bytes.length, ETag: '"replacement"' }).end(bytes);
      return;
    }
    if (fault.startsWith('duplicate-')) {
      const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
      const range = `bytes 0-${end}/${bytes.length}`;
      response.writeHead(206, { 'Content-Range': fault === 'duplicate-range' ? [range, range] : range,
        'Content-Type': fault === 'duplicate-type' ? ['video/x-matroska', 'audio/aac'] : 'video/x-matroska',
        ETag: fault === 'duplicate-tag' ? ['"current"', '"other"'] : '"current"',
        'Last-Modified': fault === 'duplicate-date' ? [date, date] : date }).end(bytes);
      return;
    }
    const body = fault === 'encoded' ? gzipSync(bytes) : bytes;
    if (fault === 'encoded') response.setHeader('Content-Encoding', 'gzip');
    response.setHeader('X-Stream-Stripped-Bytes', fault === 'stripped' ? '1' : '0');
    if (fault === 'window') response.setHeader('X-Stream-Window-Layout', 'sparse');
    if (fault === 'multipart') response.setHeader('Content-Type', 'Multipart/byteranges; boundary=multi');
    response.writeHead(206, { 'Content-Range': `Bytes 0-${end}/${fault === 'unknown-total' ? '*' : bytes.length}`,
      ...(fault === 'chunked' ? {} : { 'Content-Length': body.length }), ETag: '"current"' }).end(body);
  }));
  const storage = await openHttpStorage();
  t.after(() => storage.close());
  const path = storage.access(origin + '/movie.mkv');
  const source = new Map([['User-Agent', 'PrivateMediaClient/1'], ['Authorization', 'private-client-only']]);
  let pulls = 0, closes = 0;
  const reader: Pick<VirtualFileSystem, 'openResponse'> = {
    async openResponse(path, options) {
      const handle = await storage.vfs.openResponse(path, options);
      const headers = fault === 'adapter' ? { ...handle.headers, 'content-type': ['video/x-matroska', 'multipart/mixed'] }
        : fault === 'document' ? { ...handle.headers, 'content-type': 'application/problem+json' }
        : fault === 'conflict' ? { ...handle.headers, ETag: '"different-version"' }
        : fault === 'mixed-case' ? { ...handle.headers, 'Content-Encoding': 'gzip' }
        : fault === 'repeated' ? { ...handle.headers, 'Content-Range': handle.headers['content-range'] }
        : fault === 'tracks' ? { ...handle.headers, 'X-Stream-Keep-Tracks': ['1', '2'] } : handle.headers;
      return { ...handle, headers, stream: (async function* () { pulls++; yield* handle.stream; })(),
        async close() { closes++; await handle.close(); } };
    },
  };
  const original = remoteStaticStreamResult(reader, path, { headers: source, includeEntityTag: true });
  const app = await listen(t, createServer(async (req, res) => {
    try {
      const selection = req.url === '/raw' ? undefined : req.url === '/media' ? bindStreamDelivery('server') : bindStreamDelivery('server', '0-' + end, '1');
      const result = selection ? await negotiateStreamDelivery(reader, path, 'video/x-matroska', selection, undefined,
        { matroskaProxy: { mode: 'built-in' }, requestHeaders: remoteStaticRequestHeaders(source) }) : original;
      await result.send(req, res);
    } catch (error) {
      if (failureProperty(error, 'status') === 502 && !res.headersSent) res.writeHead(502).end();
      else res.destroy(error instanceof Error ? error : undefined);
    }
  }));
  const headers = { 'If-Range': '"current"' };
  const head = await fetch(app + '/window', { method: 'HEAD', headers });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('x-stream-source-etag'), '"current"');
  assert.equal(head.headers.has('content-length'), false);
  assert.equal(pulls, 0);
  const raw = await fetch(app + '/raw', { headers: { ...headers, Range: 'bytes=0-' + end } });
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
  const filtered = await fetch(app + '/window', { headers });
  assert.deepEqual(Buffer.from(await filtered.arrayBuffer()), Buffer.from(stripMatroskaClusterBuffer(bytes, [1]).output));
  assert.equal(pulls, 2);
  assert.equal(closes, 3);
  assert.deepEqual(requests, Array(3).fill(['PrivateMediaClient/1', 'bytes=0-' + end, '"current"', undefined]));
  assert.deepEqual(encodings.splice(0), ['identity', 'gzip, deflate, br', 'identity']);
  for (fault of ['multipart', 'encoded', 'adapter', 'stripped', 'window', 'tracks']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(app + '/window', { method, headers });
      assert.equal(response.status, 502, fault);
      assert.equal(response.headers.has('x-stream-window-range'), false);
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    }
  }
  assert.deepEqual(encodings.splice(0), Array(12).fill('identity'));
  assert.equal(pulls, 2);
  assert.equal(closes, 7);
  for (fault of ['multipart', 'stripped', 'window']) {
    await assert.rejects(storage.vfs.openRead(path, { range: { start: 0, end } }), { code: 'invalid-response' });
  }
  fault = 'encoded';
  const decoded = await fetch(app + '/raw', { headers: { Range: 'bytes=0-' + end } });
  assert.equal(decoded.status, 206);
  assert.deepEqual(Buffer.from(await decoded.arrayBuffer()), bytes);
  assert.equal(encodings.at(-1), 'gzip, deflate, br');
  assert.equal(pulls, 3);
  assert.equal(closes, 8);
  encodings.length = 0;
  const mediaStart = requests.length;
  for (const method of ['GET', 'HEAD']) {
    const read = (range: string, version = '"current"') => fetch(app + '/media',
      { method, headers: { Range: range, 'If-Range': version } });
    const range = 'bytes=0-' + end;
    for (fault of ['multipart', 'full-multipart', 'full-login', 'full-range', 'encoded', 'adapter', 'stripped', 'window', 'tracks', 'unknown-total']) {
      const rejected = await read(range);
      assert.equal(rejected.status, 502, method + ' ' + fault);
      assert.equal(rejected.headers.has('x-stream-strip-mode'), false);
      assert.equal((await rejected.arrayBuffer()).byteLength, 0);
    }
    fault = 'chunked';
    const slice = await read(range);
    assert.equal(slice.status, 206);
    assert.equal(slice.headers.get('x-stream-strip-mode'), 'server');
    assert.equal(slice.headers.get('content-length'), String(bytes.length));
    assert.equal(slice.headers.get('etag'), '"current"');
    assert.deepEqual(Buffer.from(await slice.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes);
    assert.equal((await read('bytes=1-' + end)).status, 502);
    assert.equal((await read(range, '"previous"')).status, 502);
    fault = 'full';
    const replacement = await read(range);
    assert.equal(replacement.status, 200);
    assert.equal(replacement.headers.get('etag'), '"replacement"');
    assert.equal(replacement.headers.get('content-range'), null);
    assert.deepEqual(Buffer.from(await replacement.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes);
    fault = 'eof';
    const beyond = 'bytes=' + bytes.length + '-';
    const eof = await read(beyond);
    assert.equal(eof.status, 416);
    assert.equal(eof.headers.get('content-range'), 'bytes */' + bytes.length);
    assert.equal(eof.headers.get('etag'), '"current"');
    assert.equal(eof.headers.get('last-modified'), 'Sun, 06 Nov 1994 08:49:37 GMT');
    assert.equal(await eof.text(), '');
    assert.equal((await read('bytes=1-')).status, 502);
    assert.equal((await read('bytes=-8192')).status, 502);
    fault = 'empty';
    const empty = await read('bytes=-8192');
    assert.equal(empty.status, 416);
    assert.equal(empty.headers.get('content-range'), 'bytes */0');
    assert.equal(await empty.text(), '');
    fault = 'transformed-eof';
    assert.equal((await read(beyond)).status, 502);
    fault = 'expired';
    assert.equal((await read(beyond)).status, 502);
  }
  assert.equal(pulls, 5, 'Only the verified partial and full GETs pull media');
  for (fault of ['conflict', 'mixed-case', 'repeated', 'duplicate-tag', 'duplicate-date', 'duplicate-range', 'duplicate-type', 'document']) {
    const before: number = closes;
    for (const method of ['GET', 'HEAD']) for (const route of ['/window', '/media']) {
      const response = await fetch(app + route, { method, headers: route === '/media' ? { Range: 'bytes=0-' + end } : {} });
      assert.equal(response.status, 502, method + ' ' + route + ' ' + fault);
      assert.equal(response.headers.has('x-stream-source-etag'), false);
      assert.equal(response.headers.has('etag'), false);
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    }
    assert.equal(pulls, 5);
    assert.equal(closes - before, fault.startsWith('duplicate-') ? 0 : 4);
  }
  assert.ok(encodings.every(value => value === 'identity'));
  assert.ok(requests.slice(mediaStart).every(row => Array.isArray(row) && row[0] === 'PrivateMediaClient/1' && row[3] === undefined));
});

test('the proxy must return an unknown-size Cluster and a payload before the response is committed', async t => {
  const cluster = [0x1f, 0x43, 0xb6, 0x75];
  const read = async (input: number[]) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of input) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const bytes = [];
    for await (const part of proxyMedia(new Response(body), { start: 17, end: 24, tracks: [1] }, t.signal)) bytes.push(...part);
    return bytes;
  };
  for (const width of [1, 2, 4, 8]) {
    const header = [...cluster, 0xff >>> (width - 1), ...Array<number>(width - 1).fill(0xff)];
    const complete = [...header, 0xe7, 0x81, 0x00];
    assert.deepEqual(await read(complete), complete);
    for (let length = 0; length <= header.length; length++) await assert.rejects(read(header.slice(0, length)));
  }
  for (const bad of [[0x18, 0x53, 0x80, 0x67, 0xff], [...cluster, 0], [...cluster, 0x83], [...cluster, 0x7f, 0xfe]]) {
    await assert.rejects(read([...bad, 0xe7, 0x81, 0x00]));
  }
});

test('a late unselected proxy block aborts the relay after a valid frame without mixing sources', async t => {
  const first = Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff, 0xe7, 0x81, 0,
    0xa3, 0x41, 0x04, 0x81, 0, 0, 0x80]), Buffer.alloc(256, 27)]);
  const next = Uint8Array.of(0xa3, 0x85, 0x82, 0, 0, 0x80, 90);
  let reads = 0, cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(++reads === 1 ? first : next); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const stream = proxyMedia(new Response(source), { start: 100, end: 1023, tracks: [1] }, t.signal);
  assert.deepEqual((await stream.next()).value, first);
  assert.equal(reads, 1);
  await assert.rejects(stream.next(), /Unexpected track/);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
});

test('a late sparse offset overflow releases the proxy immediately without forwarding the excess record', async t => {
  const header = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0xff, 0xe7, 0x81, 0]);
  const gap = Buffer.from([0xec, 0x84, 0, 0, 0, 2]);
  const first = Buffer.concat([header, Buffer.alloc(16384 * gap.length, gap)]);
  let reads = 0, cancelled = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(++reads === 1 ? first : gap); },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  const start = 123, end = start + header.length + 16385 * 2 - 1;
  const stream = proxyMedia(new Response(source), { start, end, layout: 'sparse', tracks: [1] }, t.signal);
  assert.deepEqual((await stream.next()).value, first);
  await assert.rejects(stream.next(), /sparse gap budget/);
  assert.equal(reads, 2);
  assert.equal(cancelled, 1);
});

test('server relays release stalled, malformed and abandoned bodies without expiring paused consumers', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['cancel', 'malformed', 'stalled', 'return']) {
    const lifetime = new AbortController();
    let released = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.of(17)); },
      cancel() { released++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 });
    const stream = proxyMedia(new Response(body), phase === 'malformed' ? { start: 0, end: 7, tracks: [1] } : undefined, lifetime.signal);
    if (phase === 'malformed') await assert.rejects(stream.next(), /Invalid proxy Cluster header/u);
    else {
      assert.deepEqual((await stream.next()).value, Uint8Array.of(17));
      t.mock.timers.tick(60000);
      assert.equal(released, 0);
      if (phase === 'return') await stream.return();
      else {
        const read = stream.next();
        await new Promise(resolve => setImmediate(resolve));
        if (phase === 'cancel') lifetime.abort();
        else t.mock.timers.tick(15000);
        await assert.rejects(read, { name: phase === 'cancel' ? 'AbortError' : 'TimeoutError' });
      }
    }
    assert.equal(body.locked, false);
    assert.equal(released, 1);
  }
});

test('direct storage releases raw and filtered reads on a stall or disconnect before committing HTTP headers', { timeout: 15000 }, async t => {
  let entered = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  let pulls = 0, closes = 0;
  const storage: Pick<VirtualFileSystem, 'openResponse'> = {
    async openResponse(path, options) {
      const release = Promise.withResolvers<void>();
      return { statusCode: 206, headers: { 'content-range': 'bytes 0-14/15', 'content-length': '15', etag: '"file"' },
        stream: (async function* () {
          pulls++;
          yield new Uint8Array();
          if (path === '/filtered') yield Uint8Array.of(0x1f, 0x43);
          entered.resolve();
          // A plugin may not observe cancellation until its lease is closed.
          await release.promise;
        })(),
        close() {
          assert.equal(options?.rangeHeader, 'bytes=0-14');
          closes++;
          release.resolve();
          closed.resolve();
        },
      };
    },
  };
  const source = await listen(t, createServer(async (req, res) => {
    try {
      const selection = req.url === '/filtered' ? bindStreamDelivery('server', '0-14', '1')! : bindStreamDelivery('server')!;
      const result = await negotiateStreamDelivery(storage, req.url!, 'video/x-matroska', selection, undefined,
        { matroskaProxy: { mode: 'built-in' } });
      await result.send(req, res);
    } catch (error) {
      if (failureProperty(error, 'status') === 504 && !res.headersSent) res.writeHead(504).end();
      else res.destroy();
    }
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const route of ['/raw', '/filtered']) {
    const headers = route === '/raw' ? { Range: 'bytes=0-14' } : undefined;
    for (const phase of ['head', 'stall', 'disconnect']) {
      entered = Promise.withResolvers<void>();
      closed = Promise.withResolvers<void>();
      const previous = { closes, pulls }, lifetime = new AbortController();
      const read = fetch(source + route, { headers, signal: lifetime.signal, method: phase === 'head' ? 'HEAD' : 'GET' });
      if (phase === 'head') {
        assert.equal((await read).status, route === '/raw' ? 206 : 200);
      } else {
        await entered.promise;
        t.mock.timers.tick(14999);
        assert.equal(closes, previous.closes);
        if (phase === 'disconnect') {
          lifetime.abort();
          await assert.rejects(read, { name: 'AbortError' });
        } else {
          t.mock.timers.tick(1);
          const response = await read;
          assert.equal(response.status, 504);
          for (const name of ['Content-Range', 'ETag', 'X-Stream-Window-Range', 'X-Stream-Source-ETag']) {
            assert.equal(response.headers.has(name), false);
          }
          assert.equal(await response.text(), '');
        }
      }
      await closed.promise;
      assert.equal(closes, previous.closes + 1);
      assert.equal(pulls, previous.pulls + (phase === 'head' ? 0 : 1));
    }
  }
});

test('a late proxy open and unused HEAD or rejected bodies are released without delaying storage', { timeout: 15000 }, async t => {
  const client = fetch;
  const late = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const released: string[] = [];
  const requests: string[] = [];
  let fallbacks = 0;
  const storage: Pick<VirtualFileSystem, 'resolveStreamDelivery' | 'openResponse'> = {
    async resolveStreamDelivery() {
      return { mode: 'proxy-via-server', source: { url: 'https://storage.example/movie.mkv', redirectAllowed: false } };
    },
    async openResponse() {
      fallbacks++;
      return { statusCode: 200, headers: { 'content-length': '5' }, stream: [Buffer.from('local')], close() {} };
    },
  };
  const source = await listen(t, createServer(async (req, res) => {
    try {
      const delivery = await negotiateStreamDelivery(storage, '/movie.mkv', 'video/x-matroska', { route: 'auto' },
        { url: 'https://edge.example/', signingSecret: 'stream-delivery-fixture-signing-key' });
      await delivery.send(req, res);
    } catch { res.destroy(); }
  }));
  const unused = (name: string) => new Response(new ReadableStream<Uint8Array>({
    cancel() { released.push(name); return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 }), { headers: { 'Content-Length': '5', 'X-Stream-Strip-Mode': name === 'invalid' ? 'unknown' : 'server-proxy' } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (_target: unknown, init: RequestInit) => {
    requests.push(init.method ?? '');
    if (requests.length === 1) {
      started.resolve();
      return late.promise;
    }
    return unused(init.method === 'HEAD' ? 'head' : 'invalid');
  });
  const opening = client(source);
  await started.promise;
  t.mock.timers.tick(10000);
  assert.equal(await (await opening).text(), 'local');
  assert.equal(await (await client(source)).text(), 'local');
  const head = await client(source, { method: 'HEAD' });
  assert.equal(head.headers.get('x-stream-strip-mode'), 'proxy-via-server');
  assert.equal(head.headers.get('content-length'), '5');
  assert.equal(await head.text(), '');
  late.resolve(unused('late'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ['invalid', 'head', 'late']);
  assert.deepEqual(requests, ['GET', 'GET', 'HEAD']);
  assert.equal(fallbacks, 2);
});

test('a stalled proxy falls back only before the first byte and disconnects abandoned reads', { timeout: 45000 }, async t => {
  const pending = Promise.withResolvers<void>(), abandoned = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>(), fail = Promise.withResolvers<void>();
  const closed = new Set<number>();
  const upstream = await listen(t, createServer(async (req, res) => {
    const start = Number(req.headers.range?.slice(6).split('-')[0]);
    res.once('close', () => { closed.add(start); if (start === 20) abandoned.resolve(); });
    if (start === 0) return;
    res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + (start + 4) + '/30',
      'X-Stream-Strip-Mode': 'server-proxy', ETag: '"edge"', 'Content-Length': 5 });
    res.flushHeaders();
    if (start === 20) { pending.resolve(); return; }
    if (start === 5) return;
    res.write('p');
    if (start === 10) { await release.promise; res.end('roxy'); }
    if (start === 15) { await fail.promise; res.destroy(); }
  }));
  const fallbacks: string[] = [];
  const storage: Pick<VirtualFileSystem, 'resolveStreamDelivery' | 'openResponse'> = {
    async resolveStreamDelivery() {
      return { mode: 'proxy-via-server', source: { url: 'https://storage.example/movie.mkv', redirectAllowed: false } };
    },
    async openResponse(_path, options) {
      const range = options?.rangeHeader ?? '';
      fallbacks.push(range);
      return { statusCode: 206, headers: { 'content-range': range.replace('=', ' ') + '/30', 'content-length': '5' },
        stream: [Buffer.from('local')], close() {} };
    },
  };
  const source = await listen(t, createServer(async (req, res) => {
    try {
      const result = await negotiateStreamDelivery(storage, '/movie.mkv', 'video/x-matroska', { route: 'auto' },
        { url: upstream, signingSecret: 'stream-delivery-fixture-signing-key' });
      await result.send(req, res);
    } catch { res.destroy(); }
  }));
  const read = (start: number, signal?: AbortSignal) =>
    fetch(source, { signal, headers: { Range: 'bytes=' + start + '-' + (start + 4) } });
  const playing = await read(10);
  assert.equal(playing.headers.get('x-stream-strip-mode'), 'proxy-via-server');
  const interrupted = await read(15);
  assert.equal(interrupted.headers.get('etag'), '"edge"');
  fail.resolve();
  await assert.rejects(interrupted.arrayBuffer());
  const controller = new AbortController();
  const gone = read(20, controller.signal);
  await pending.promise;
  controller.abort();
  await assert.rejects(gone, { name: 'AbortError' });
  await abandoned.promise;
  await Promise.all([0, 5].map(async start => {
    const result = await read(start);
    assert.equal(result.status, 206);
    assert.equal(result.headers.get('content-range'), 'bytes ' + start + '-' + (start + 4) + '/30');
    assert.equal(result.headers.get('x-stream-strip-mode'), 'server');
    assert.equal(result.headers.get('etag'), null);
    assert.equal(await result.text(), 'local');
  }));
  assert.deepEqual(fallbacks.sort(), ['bytes=0-4', 'bytes=5-9']);
  assert.equal(closed.has(10), false);
  release.resolve();
  assert.equal(await playing.text(), 'proxy');
});

test('VFS stream policy serves all four routes, refreshes direct URLs and keeps legacy byte offsets', async t => {
  // Keep Xiph and EBML frames, omit a fixed-size lace without shifting the sparse timeline.
  const payload = Buffer.from([0xe7, 0x81, 0x00,
    0xa3, 0x89, 0x81, 0, 0, 0x82, 1, 2, 0x24, 0x25, 0x26,
    0xa3, 0x8b, 0x81, 0, 1, 0x86, 2, 0x82, 0xbe, 0x30, 0x31, 0x32, 0x33,
    0xa3, 0x89, 0x41, 0x01, 0, 0, 0x84, 2, 0x77, 0x78, 0x79]);
  const bytes = Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x80 | payload.length]), payload]);
  const stripped = Buffer.from(stripMatroskaClusterBuffer(bytes, [1]).output);
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT';
  const sent = 'Sun, 06 Nov 1994 08:49:38 GMT';
  assert.ok(stripped.length < bytes.length);
  let version = 0;
  const originServer = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/api/fs/get') {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const { path } = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const query = path.includes('secret') ? '?key=trusted-fixture-credential'
        : '?sign=fixture' + (++version) + ':' + (Math.floor(Date.now() / 1000) + 60);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { name: 'movie.mkv', is_dir: false, size: bytes.length,
        raw_url: '/objects' + path + query } }));
      return;
    }
    const range = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0, end = range ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'video/x-matroska');
    if (!url.pathname.includes('dated')) res.setHeader('ETag', '"fixture"');
    res.setHeader('Last-Modified', modified);
    res.setHeader('Date', sent);
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
    res.setHeader('Content-Length', end - start + 1);
    res.writeHead(range ? 206 : 200).end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
  });
  const source = await listen(t, originServer);
  const signingSecret = 'stream-delivery-fixture-signing-key';
  const handleProxy = createProxyFetchHandler();
  let proxyReads = 0;
  let storageOrigin: string | null | undefined;
  let returnRawWindow = false;
  let windowFault = '';
  let staleWindow = false;
  let staleDate = false;
  let wrongLayout = false;
  let unknownTotal = false;
  const rawFaults = [undefined, 'offset', 'edition', 'length', 'encoding', 'ignored', 'shorter', 'unknown',
    'mode', 'multipart', 'ambiguous', 'login', 'chunked', 'stripped', 'tracks', 'before', 'retained', 'date'] as const;
  let rawFault: typeof rawFaults[number];
  const proxy = await listen(t, createServer(async (req, res) => {
    proxyReads++;
    try {
      if (rawFault === 'shorter') {
        res.writeHead(416, { 'Content-Range': 'bytes */5' }).end('Expired storage representation');
        return;
      }
      if (rawFault === 'ignored') {
        res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
        return;
      }
      if (returnRawWindow) {
        res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': bytes.length }).end(bytes);
        return;
      }
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      const result = await handleProxy(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers }),
        { PROXY_SIGNING_SECRET: signingSecret, ALLOW_PRIVATE_UPSTREAM: true });
      const forwarded = Object.fromEntries(result.headers);
      if (storageOrigin === null) delete forwarded['x-stream-storage-origin'];
      else if (storageOrigin !== undefined) forwarded['x-stream-storage-origin'] = storageOrigin;
      if (windowFault === 'framed') forwarded['x-stream-raw-bytes'] = '000' + bytes.length;
      if (windowFault === 'fraction') forwarded['x-stream-raw-bytes'] = bytes.length + '.0';
      if (windowFault === 'combined') forwarded['x-stream-raw-bytes'] = bytes.length + ', ' + bytes.length;
      if (windowFault === 'empty' || windowFault === 'oversized' || windowFault === 'framed') {
        await result.body?.cancel();
        const body = windowFault === 'framed' ? stripped : Buffer.alloc(windowFault === 'empty' ? 0 : 1024);
        res.writeHead(result.status, { ...forwarded, 'content-length': String(body.length) });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      if (windowFault.startsWith('x-stream-')) forwarded[windowFault] = '1';
      if (windowFault === 'ambiguous') forwarded['x-stream-source-etag'] = '"fixture", "other"';
      if (windowFault === 'date') forwarded['x-stream-source-last-modified'] = modified + ', ' + modified;
      if (unknownTotal) forwarded['x-stream-window-range'] = 'bytes 0-' + (bytes.length - 1) + '/*';
      if (staleWindow) forwarded['x-stream-source-etag'] = '"other-edition"';
      if (staleDate) forwarded['x-stream-source-last-modified'] = 'Sun, 06 Nov 1994 08:49:38 GMT';
      if (wrongLayout) {
        if (forwarded['x-stream-window-layout']) delete forwarded['x-stream-window-layout'];
        else forwarded['x-stream-window-layout'] = 'sparse';
      }
      if (rawFault === 'offset') forwarded['content-range'] = 'bytes 0-4/' + bytes.length;
      if (rawFault === 'unknown') forwarded['content-range'] = 'bytes 5-9/*';
      if (rawFault === 'mode') forwarded['x-stream-strip-mode'] = 'client-proxy';
      if (rawFault === 'stripped') forwarded['x-stream-stripped-bytes'] = '2';
      if (rawFault === 'tracks') forwarded['x-stream-stripped-tracks'] = '3';
      if (rawFault === 'before') forwarded['x-stream-raw-bytes'] = '8';
      if (rawFault === 'retained') forwarded['x-stream-retained-bytes'] = '5';
      if (rawFault === 'multipart') forwarded['content-type'] = 'multipart/byteranges; boundary=part';
      if (rawFault === 'ambiguous') forwarded['content-type'] = 'video/mp4; profile=main, video/webm';
      if (rawFault === 'login') forwarded['content-type'] = 'text/html; charset=utf-8';
      if (rawFault === 'chunked') delete forwarded['content-length'];
      if (rawFault === 'edition') forwarded.etag = '"another-file"';
      if (rawFault === 'date') forwarded['last-modified'] = modified + ', ' + modified;
      if (rawFault === 'length') forwarded['content-length'] = '4';
      if (rawFault === 'encoding') forwarded['content-encoding'] = 'gzip';
      res.writeHead(result.status, forwarded);
      if (['body', 'truncated', 'track', 'timestamp', 'unsafe-ticks', 'duration', 'duplicate-duration', 'lace', 'gap',
        'reserved-simple', 'reserved-group'].includes(windowFault)) {
        await result.body?.cancel();
        const damaged = Buffer.from(stripped);
        if (windowFault === 'track') damaged[17] = 0x82;
        if (windowFault === 'reserved-simple') damaged[20] = 0x90;
        if (windowFault === 'lace') { damaged[20] = 0x84; damaged[21] = 2; }
        if (windowFault === 'timestamp') damaged[12] = 0x9b;
        if (windowFault === 'reserved-group') {
          res.write(damaged.subarray(0, 15));
          res.write(Buffer.from([0xa0, 0x87, 0xa1, 0x85, 0x81, 0, 0]));
          res.end(Buffer.from([0x80, 0x24]));
        } else if (windowFault === 'duration' || windowFault === 'duplicate-duration') {
          // A complete, authorized frame and correct Cluster clock can still
          // carry an unrepresentable or conflicting display interval.
          const block = Buffer.from([0xa1, 0x85, 0x81, 0, 0, 0, 0x24]);
          const group = windowFault === 'duration'
            ? Buffer.concat([block, Buffer.from([0x9b, 0x87, 0x20, 0, 0, 0, 0, 0, 1])])
            : Buffer.concat([Buffer.from([0x9b, 0x81, 7]), block, Buffer.from([0x9b, 0x81, 8])]);
          res.end(Buffer.concat([damaged.subarray(0, 15), Buffer.from([0xa0, 0x80 | group.length]), group]));
        } else if (windowFault === 'unsafe-ticks') {
          res.write(damaged.subarray(0, 13));
          res.end(Buffer.concat([Buffer.from([0x88, 0, 0x20, 0, 0, 0, 0, 0, 1]), damaged.subarray(15)]));
        } else if (windowFault === 'gap') res.end(Buffer.concat([damaged, Buffer.from([0xec, 0x84, 0xff, 0xff, 0xff, 0xff])]));
        else res.end(windowFault === 'body' ? bytes : windowFault === 'truncated' ? stripped.subarray(0, 7) : damaged);
        return;
      }
      if (result.body) Readable.fromWeb(result.body as unknown as NodeReadableStream).pipe(res);
      else res.end();
    } catch (error) { res.destroy(error instanceof Error ? error : undefined); }
  }));
  const registry = new StorageRegistry();
  registry.registerType('alist', config => new AListAdapter(config as { baseUrl: string }));
  await registry.createInstance('cloud', 'alist', { baseUrl: source });
  t.after(() => registry.close());
  const vfs = new VirtualFileSystem(registry);
  vfs.mount({ path: '/media', instanceId: 'cloud', capabilities: {}, streamDelivery: [
    { pathPrefix: '/', mode: 'server' }, { pathPrefix: '/remote', mode: 'proxy-via-server' },
    { pathPrefix: '/remote/private', mode: 'server' }, { pathPrefix: '/direct', mode: 'redirect-302' },
    { pathPrefix: '/delegated', mode: 'redirect-proxy' },
  ] });
  const proxyConfiguration = { url: proxy, signingSecret };
  const external = { mode: 'external', proxy: proxyConfiguration } as const;
  const builtIn = { mode: 'built-in' } as const;
  let streamProxy = proxyConfiguration;
  let matroskaProxy: MatroskaProxy | undefined;
  const app = await listen(t, createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url!, 'http://localhost');
      const mimeType = 'video/x-matroska';
      const selection = bindStreamDelivery(searchParams.get('delivery') ?? undefined,
        searchParams.get('window') ?? undefined, searchParams.get('tracks') ?? undefined, searchParams.get('layout') ?? undefined);
      const result = selection ? await negotiateStreamDelivery(vfs, pathname, mimeType, selection, streamProxy, { matroskaProxy })
        : vfsStreamResult(vfs, pathname, { contentType: mimeType });
      await result.send(req, res);
    } catch (error) {
      if (failureProperty(error, 'status') === 409 && !res.headersSent) res.writeHead(409).end();
      else res.destroy(error instanceof Error ? error : undefined);
    }
  }));

  const window = `delivery=auto&window=0-${bytes.length - 1}&tracks=1`;
  async function unavailable(response: Response) {
    assert.equal(response.status, 409);
    for (const field of ['location', 'x-stream-strip-mode', 'x-stream-window-range', 'x-stream-raw-bytes', 'x-stream-source-etag']) {
      assert.equal(response.headers.get(field), null, field);
    }
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
  for (const policy of [undefined, { mode: 'disabled' } as const, builtIn]) {
    matroskaProxy = policy;
    for (const route of ['auto', 'server', 'proxy']) for (const mount of ['remote', 'delegated', 'direct', 'remote/private']) {
      const response = await fetch(`${app}/media/${mount}/movie.mkv?${window.replace('auto', route)}`, { redirect: 'manual' });
      if (policy !== builtIn) await unavailable(response);
      else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('x-stream-strip-mode'), 'server');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), stripped);
      }
    }
  }
  assert.equal(proxyReads, 0);
  for (const [prefix, mode] of [['/remote/private', 'server'], ['/remotely', 'server'], ['/remote', 'proxy-via-server']]) {
    matroskaProxy = mode === 'server' ? builtIn : external;
    const reply = await fetch(`${app}/media${prefix}/movie.mkv?${window}`);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('x-stream-strip-mode'), mode);
    assert.equal(reply.headers.get('x-stream-raw-bytes'), String(bytes.length));
    assert.equal(reply.headers.get('x-stream-source-etag'), '"fixture"');
    assert.equal(reply.headers.get('etag'), null);
    assert.equal(reply.headers.get('content-range'), null);
    assert.deepEqual(Buffer.from(await reply.arrayBuffer()), stripped);
  }
  assert.equal(proxyReads, 1);
  matroskaProxy = external;
  await unavailable(await fetch(app + '/media/remote/private/movie.mkv?' + window));
  // The selected window profile can differ from the ordinary stream proxy.
  streamProxy = { url: proxy, signingSecret: 'another-raw-profile-signing-key' };
  const tunnel = await fetch(app + '/media/delegated/movie.mkv?' + window.replace('auto', 'server'), { redirect: 'manual' });
  assert.equal(tunnel.headers.get('x-stream-strip-mode'), 'proxy-via-server');
  assert.deepEqual(Buffer.from(await tunnel.arrayBuffer()), stripped);
  const head = await fetch(app + '/media/remote/movie.mkv?' + window, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('x-stream-strip-mode'), 'proxy-via-server');
  assert.equal(head.headers.get('x-stream-window-range'), 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length);
  assert.equal(head.headers.get('etag'), null);
  assert.equal(head.headers.get('x-stream-source-etag'), '"fixture"');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  streamProxy = proxyConfiguration;
  const marker = 'A'.repeat(43);
  for (storageOrigin of [null, marker, marker + ', ' + marker, 'B'.repeat(43), 'https://storage.example/file']) {
    const accepted = storageOrigin === marker || storageOrigin === null;
    for (const filtered of [false, true]) {
      const result = await fetch(app + '/media/remote/movie.mkv?' + (filtered ? window : 'delivery=auto'),
        filtered ? {} : { headers: { Range: 'bytes=5-9' } });
      if (filtered && !accepted) { await unavailable(result); continue; }
      assert.equal(result.status, filtered ? 200 : 206);
      assert.equal(result.headers.get('x-stream-strip-mode'), accepted ? 'proxy-via-server' : 'server');
      assert.equal(result.headers.get('x-stream-storage-origin'), accepted ? storageOrigin : null);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), filtered ? stripped : bytes.subarray(5, 10));
    }
  }
  storageOrigin = undefined;
  returnRawWindow = true;
  const recovered = await fetch(app + '/media/remote/movie.mkv?' + window);
  await unavailable(recovered);
  const original = await fetch(app + '/media/remote/movie.mkv?delivery=server', { headers: { Range: 'bytes=0-' + (bytes.length - 1) } });
  assert.equal(original.status, 206);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
  returnRawWindow = false;
  for (windowFault of ['empty', 'oversized', 'framed']) {
    for (const method of ['GET', 'HEAD']) {
      const result = await fetch(app + '/media/remote/movie.mkv?' + window, { method });
      if (windowFault !== 'framed') { await unavailable(result); continue; }
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('x-stream-strip-mode'), 'proxy-via-server');
      assert.equal(result.headers.get('x-stream-raw-bytes'), String(bytes.length));
      assert.equal(result.headers.get('content-length'), String(stripped.length));
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : stripped);
    }
  }
  for (windowFault of ['body', 'truncated', 'track', 'timestamp', 'unsafe-ticks', 'duration', 'duplicate-duration', 'lace',
    'reserved-simple', 'reserved-group', 'fraction', 'combined', 'x-stream-retained-bytes', 'x-stream-stripped-tracks',
    'x-stream-stripped-bytes', 'ambiguous', 'date']) {
    const result = await fetch(app + '/media/remote/movie.mkv?' + window);
    await unavailable(result);
  }
  windowFault = '';
  staleWindow = true;
  const current = await fetch(app + '/media/remote/movie.mkv?' + window, { headers: { 'If-Range': '"fixture"' } });
  await unavailable(current);
  staleWindow = false;
  for (const method of ['GET', 'HEAD']) {
    const url = app + '/media/remote/dated.mkv?';
    const raw = await fetch(url + 'delivery=server', { method, headers: { Range: 'bytes=0-4' } });
    assert.equal(raw.status, 206);
    assert.equal(raw.headers.get('etag'), null);
    assert.equal(raw.headers.get('last-modified'), modified);
    assert.equal(raw.headers.get('date'), sent);
    await raw.arrayBuffer();
    const relayed = await fetch(url + 'delivery=auto', { method, headers: { Range: 'bytes=0-4' } });
    assert.equal(relayed.status, 206);
    assert.equal(relayed.headers.get('x-stream-strip-mode'), 'proxy-via-server');
    assert.equal(relayed.headers.get('date'), sent);
    assert.equal(relayed.headers.get('last-modified'), modified);
    await relayed.arrayBuffer();
    for (const stale of [false, true]) {
      staleDate = stale;
      const result = await fetch(url + window, { method, headers: { 'If-Range': modified } });
      if (stale) { await unavailable(result); continue; }
      assert.equal(result.headers.get('x-stream-strip-mode'), 'proxy-via-server');
      assert.equal(result.headers.get('x-stream-source-last-modified'), modified);
      assert.equal(result.headers.get('last-modified'), null);
      assert.equal(result.headers.get('x-stream-source-etag'), null);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : stripped);
    }
    staleDate = false;
  }
  const sparse = Buffer.concat([stripped, Buffer.from([0xec, 0x84, 0, 0, 0, 11])]);
  windowFault = 'gap';
  const badGap = await fetch(app + '/media/remote/movie.mkv?' + window + '&layout=sparse');
  await unavailable(badGap);
  windowFault = '';
  // Track 257 shares its low byte with track 1. Do not select by truncated IDs.
  for (const prefix of ['/remote/private', '/remote', '/direct', '/delegated']) {
    matroskaProxy = prefix === '/remote/private' ? builtIn : external;
    const response = await fetch(app + '/media' + prefix + '/movie.mkv?' + window.replace('tracks=1', 'tracks=257'));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-stream-keep-tracks'), '257');
    const result = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(result, Buffer.from(stripMatroskaClusterBuffer(bytes, [257]).output));
    assert.ok(result.includes(Buffer.from([0x77, 0x78, 0x79])));
    assert.equal(result.includes(Buffer.from([0x24, 0x25, 0x26])), false);
  }
  assert.throws(() => bindStreamDelivery('auto', undefined, undefined, 'sparse'));
  assert.throws(() => bindStreamDelivery('auto', '0-23', '1', 'other'));
  for (const size of [0xff, 0x80 | payload.length]) {
    bytes[4] = size;
    for (const [prefix, mode] of [['/remote/private', 'server'], ['/remote', 'proxy-via-server'],
      ['/direct', 'redirect-proxy'], ['/delegated', 'redirect-proxy']]) {
      matroskaProxy = mode === 'server' ? builtIn : external;
      const url = `${app}/media${prefix}/movie.mkv?${window}&layout=sparse`;
      for (const method of ['GET', 'HEAD']) {
        const result = await fetch(url, { method, headers: { 'If-Range': '"fixture"' } });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('x-stream-strip-mode'), mode);
        assert.equal(result.headers.get('x-stream-window-layout'), 'sparse');
        assert.equal(result.headers.get('x-stream-window-range'), `bytes 0-${bytes.length - 1}/${bytes.length}`);
        assert.equal(result.headers.get('x-stream-source-etag'), '"fixture"');
        assert.deepEqual(Buffer.from(await result.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : sparse);
      }
    }
  }
  unknownTotal = true;
  const verified = await fetch(app + '/media/remote/movie.mkv?' + window + '&layout=sparse');
  await unavailable(verified);
  unknownTotal = false;
  wrongLayout = true;
  for (const layout of ['', '&layout=sparse']) {
    const result = await fetch(app + '/media/remote/movie.mkv?' + window + layout);
    await unavailable(result);
  }
  wrongLayout = false;
  for (const fault of rawFaults) {
    rawFault = fault;
    for (const method of ['GET', 'HEAD']) {
      const slice = await fetch(app + '/media/remote/movie.mkv?delivery=auto', {
        method, headers: { Range: 'bytes=5-9', 'If-Range': '"fixture"' },
      });
      assert.equal(slice.status, 206, method + ' ' + fault);
      assert.equal(slice.headers.get('x-stream-strip-mode'), fault && fault !== 'chunked' ? 'server' : 'proxy-via-server');
      assert.equal(slice.headers.get('content-length'), '5');
      assert.equal(slice.headers.get('content-range'), 'bytes 5-9/' + bytes.length);
      assert.equal(slice.headers.get('etag'), '"fixture"', method + ' ' + fault);
      assert.deepEqual(Buffer.from(await slice.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes.subarray(5, 10));
    }
  }
  rawFault = undefined;
  const firstDirect = await fetch(`${app}/media/direct/movie.mkv?delivery=auto`, { redirect: 'manual' });
  const refreshed = await fetch(`${app}/media/direct/movie.mkv?delivery=auto`, { redirect: 'manual', headers: { Range: 'bytes=0-4' } });
  for (const response of [firstDirect, refreshed]) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('x-stream-strip-mode'), 'redirect-302');
  }
  assert.notEqual(firstDirect.headers.get('location'), refreshed.headers.get('location'));
  const offset = await fetch(refreshed.headers.get('location')!, { headers: { Range: 'bytes=0-4' } });
  assert.equal(offset.status, 206);
  assert.deepEqual(Buffer.from(await offset.arrayBuffer()), bytes.subarray(0, 5));

  const delegated = await fetch(`${app}/media/delegated/movie.mkv?${window}`, { redirect: 'manual' });
  assert.equal(delegated.status, 302);
  const delegatedBody = await fetch(delegated.headers.get('location')!);
  assert.equal(delegatedBody.headers.get('x-stream-source-etag'), '"fixture"');
  assert.deepEqual(Buffer.from(await delegatedBody.arrayBuffer()), stripped);
  const sealed = await fetch(`${app}/media/direct/secret.mkv?delivery=auto`, { redirect: 'manual' });
  assert.equal(sealed.headers.get('x-stream-strip-mode'), 'redirect-proxy');
  const ticket = new URL(sealed.headers.get('location')!).searchParams.get('ticket')!;
  assert.doesNotMatch(Buffer.from(ticket.split('.')[0], 'base64url').toString('utf8'), /trusted-fixture-credential|127\.0\.0\.1/);
  const received = await fetch(sealed.headers.get('location')!);
  assert.deepEqual(Buffer.from(await received.arrayBuffer()), bytes);

  const legacy = await fetch(`${app}/media/direct/movie.mkv`, { redirect: 'manual', headers: { Range: 'bytes=0-4' } });
  assert.equal(legacy.status, 206);
  assert.equal(legacy.headers.get('x-stream-strip-mode'), null);
  assert.equal(legacy.headers.get('etag'), null);
  assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), bytes.subarray(0, 5));
  const fallback = await fetch(`${app}/media/direct/movie.mkv?delivery=server`, { headers: { Range: 'bytes=0-4' } });
  assert.equal(fallback.status, 206);
  assert.equal(fallback.headers.get('x-stream-strip-mode'), 'server');
  assert.equal(fallback.headers.get('etag'), '"fixture"');
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), bytes.subarray(0, 5));
});
