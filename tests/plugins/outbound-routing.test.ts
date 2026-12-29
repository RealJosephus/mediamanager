import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { startMediaProcess } from '../../src/media-execution/process.js';
import { safeOutboundFetch } from '../../src/metadata/outbound-fetch.js';
import { OutboundProxyStore } from '../../src/network/outbound-proxy.js';
import { initialOutboundSettings, outboundSelector, parseOutboundSettings } from '../../src/network/outbound-settings.js';
import { LiveStreamReadBridge } from '../../src/playback/live-stream-bridge.js';
import { PluginHost } from '../../src/plugins/host.js';
import { StorageRegistry } from '../../src/storage/registry.js';
import { sourceUriPath } from '../../src/storage/uri.js';
import { ScheduledTaskWorker } from '../../src/tasks/refresh-library-task.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { readStorageHandle } from '../storage/helpers/http-source.ts';

const cert = await readFile(new URL('../playback/fixtures/localhost-tls.crt', import.meta.url));
const key = await readFile(new URL('../playback/fixtures/localhost-tls.key', import.meta.url));
const credentials = { Username: 'outbound', Password: 'media!state' };
const authorization = 'Basic ' + Buffer.from(credentials.Username + ':' + credentials.Password).toString('base64');

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return listeningPort(server);
}

interface Tunnel { target?: string; auth?: string }

// Each proxy has its own allowlist of loopback test ports. The synthetic
// public DNS answer is observed verbatim but is never used for a real dial.
function makeProxy(ports: Set<number>, secure: boolean) {
  const server = secure ? createSecureServer({ cert, key }) : createServer();
  const requests: Tunnel[] = [];
  const tunnels = new Set<Duplex>();
  const sourcePorts = new Set<number>();
  const proxy = { server, requests, tunnels, sourcePorts, reject: false, hold: false, handshake: Promise.withResolvers<Duplex>() };
  server.on('connect', (request, downstream, head) => {
    requests.push({ target: request.url, auth: request.headers['proxy-authorization'] });
    const port = Number(/^(?:127\.0\.0\.1|8\.8\.8\.8):(\d+)$/u.exec(request.url ?? '')?.[1]);
    if (proxy.reject || !ports.has(port)) {
      downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (proxy.hold) {
      tunnels.add(downstream);
      downstream.on('error', () => downstream.destroy());
      downstream.on('end', () => downstream.destroy());
      downstream.on('close', () => tunnels.delete(downstream));
      downstream.once('data', () => proxy.handshake.resolve(downstream));
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      return;
    }
    const upstream = connect(port, '127.0.0.1');
    const close = () => {
      tunnels.delete(downstream);
      upstream.destroy();
      downstream.destroy();
    };
    tunnels.add(downstream);
    for (const socket of [upstream, downstream]) {
      socket.on('error', close);
      socket.on('close', close);
    }
    upstream.on('connect', () => {
      // The origin can identify the tunnel without trusting client headers.
      const localPort = upstream.localPort!;
      sourcePorts.add(localPort);
      upstream.once('close', () => sourcePorts.delete(localPort));
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
  });
  return proxy;
}

async function network(t: TestContext, origin?: RequestListener) {
  const root = await mkdtemp(path.join(tmpdir(), 'outbound-http-'));
  const trusted = getCACertificates('default');
  setDefaultCACertificates([...trusted, cert.toString('utf8')]);
  const arrivals: { url?: string; host?: string; auth?: string; proxy?: string; range?: string }[] = [];
  const resume = Promise.withResolvers<void>();
  const handle: RequestListener = (request, response) => {
    const { host, authorization: auth, range } = request.headers;
    arrivals.push({ url: request.url, host, auth, proxy: request.headers['proxy-authorization'], range });
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: 'http://127.0.0.1/private' }).end();
    } else if (request.url === '/slow') {
      response.writeHead(200, { 'Content-Length': '5' }).write('me');
      void resume.promise.then(() => response.end('dia'));
    } else if (request.url === '/stream.m3u8') {
      response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n');
    } else if (range === 'bytes=1-3') {
      response.writeHead(206, { 'Content-Range': 'bytes 1-3/5', 'Content-Length': '3' }).end('edi');
    } else response.writeHead(200, { 'Content-Length': '5' }).end('media');
  };
  const plain = createServer(origin ?? handle), secure = createSecureServer({ cert, key }, handle);
  const ports = new Set<number>();
  const httpProxy = makeProxy(ports, false), httpsProxy = makeProxy(ports, true);
  const stores: OutboundProxyStore[] = [];
  t.after(async () => {
    try {
      resume.resolve();
      for (const store of stores) await store.close();
      for (const proxy of [httpProxy, httpsProxy]) for (const socket of proxy.tunnels) socket.destroy();
      for (const server of [plain, secure, httpProxy.server, httpsProxy.server]) {
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(resolve));
      }
    } finally {
      setDefaultCACertificates(trusted);
      await rm(root, { recursive: true, force: true });
    }
  });
  const httpPort = await listen(plain), httpsPort = await listen(secure);
  ports.add(httpPort);
  ports.add(httpsPort);
  const http = 'http://127.0.0.1:' + httpPort, https = 'https://127.0.0.1:' + httpsPort;
  const gateway = 'http://127.0.0.1:' + await listen(httpProxy.server);
  const secureGateway = 'https://127.0.0.1:' + await listen(httpsProxy.server);
  const open = async (directory: string, env: NodeJS.ProcessEnv = { HTTP_PROXY: gateway, HTTPS_PROXY: secureGateway }) => {
    const store = new OutboundProxyStore(env);
    stores.push(store);
    await store.initialize(path.join(root, directory));
    return store;
  };
  const manual = { Mode: 'manual', Bypass: [], Url: gateway, Credentials: credentials };
  return { root, arrivals, http, https, httpPort, httpsPort, httpProxy, httpsProxy, gateway, secureGateway, open, manual, resume };
}

test('system, direct and manual select distinct pools and do not alter unrelated fetch clients', async t => {
  const f = await network(t);
  const env = {
    HTTP_PROXY: f.gateway.replace('://', '://outbound:media%21state@'), HTTPS_PROXY: f.secureGateway, NO_PROXY: ''
  };
  const main = await f.open('main', env), parallel = await f.open('parallel');
  await parallel.save({ Mode: 'direct' });
  const read = async (url: string) => (await fetch(url, { signal: t.signal })).text();
  assert.deepEqual(await Promise.all([main.run(() => read(f.http)), main.run(() => read(f.https)),
    parallel.run(() => read(f.http)), read(f.http)]), ['media', 'media', 'media', 'media']);
  assert.deepEqual(f.httpProxy.requests, [{ target: new URL(f.http).host, auth: authorization }]);
  assert.deepEqual(f.httpsProxy.requests, [{ target: new URL(f.https).host, auth: undefined }]);
  await main.save(f.manual);
  await main.save({ Mode: 'manual', Url: f.gateway + '/', Bypass: ['127.0.0.1:' + f.httpPort] });
  assert.equal(await main.run(() => read(f.http)), 'media');
  assert.equal(await main.run(() => read(f.https)), 'media');
  assert.equal(f.httpProxy.requests.length, 2);
  assert.deepEqual(f.httpProxy.requests.at(-1), { target: new URL(f.https).host, auth: authorization });
  await main.close();
  const restored = await f.open('main', env);
  assert.equal(await restored.run(() => read(f.https)), 'media');
  assert.equal(f.httpProxy.requests.length, 3);
  assert.equal(f.httpProxy.requests.at(-1)?.auth, authorization);
  await restored.save({ Mode: 'manual', Url: f.secureGateway, Bypass: [] });
  assert.equal(await restored.run(() => read(f.http)), 'media');
  assert.equal(await restored.run(() => read(f.https)), 'media');
  assert.deepEqual(f.httpsProxy.requests.slice(1), [
    { target: new URL(f.http).host, auth: undefined }, { target: new URL(f.https).host, auth: undefined }
  ]);
  assert.ok(f.arrivals.every(item => !item.proxy));
  const received = f.arrivals.length;
  f.httpProxy.reject = true;
  await restored.save({ Mode: 'system', Url: '' });
  await assert.rejects(restored.run(() => read(f.http)));
  assert.equal(f.arrivals.length, received, 'a proxy failure must not retry directly');
  const excluded = await f.open('bypass', { http_proxy: f.gateway, no_proxy: '127.0.0.0/8' });
  assert.equal(await excluded.run(() => read(f.http)), 'media');
  await restored.save({ Mode: 'direct' });
  assert.equal(await restored.run(() => read(f.http)), 'media');
  assert.equal(f.httpProxy.requests.length, 4);
});

test('switching gateways drains an active body while new requests use the new pool', async t => {
  const f = await network(t);
  const store = await f.open('stream');
  await store.save(f.manual);
  const body = await store.run(() => fetch(f.http + '/slow', { signal: t.signal }));
  await store.save({ Mode: 'manual', Url: f.secureGateway, Bypass: [] });
  assert.equal(await store.run(async () => (await fetch(f.http, { signal: t.signal })).text()), 'media');
  assert.deepEqual(f.httpProxy.requests, [{ target: new URL(f.http).host, auth: authorization }]);
  assert.deepEqual(f.httpsProxy.requests, [{ target: new URL(f.http).host, auth: undefined }]);
  f.resume.resolve();
  assert.equal(await body.text(), 'media');
  assert.ok(f.arrivals.every(item => !item.proxy));
});

test('AList and WebDAV plugins retain their server request routes across concurrent proxy changes', async t => {
  const issued = new Map<string, string>();
  const arrivals: string[] = [];
  const linked = Promise.withResolvers<void>(), probed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const f = await network(t, (request, response) => {
    request.resume();
    const port = request.socket.remotePort!;
    const route = f.httpProxy.sourcePorts.has(port) ? 'manual' : f.httpsProxy.sourcePorts.has(port) ? 'system' : 'direct';
    const url = request.url ?? '';
    arrivals.push([route, request.method, url, request.headers.range].filter(Boolean).join(' '));
    // Completing a metadata response must force a fresh dial, even on a retiring pool.
    response.setHeader('Connection', 'close');
    const metadata = (status: number, type: string, body: string, pause?: typeof linked) => {
      response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
      if (!pause) return response.end(body);
      response.write(body.slice(0, -1));
      pause.resolve();
      void resume.promise.then(() => response.end(body.slice(-1)));
    };
    if (request.headers['proxy-authorization']) return response.writeHead(400).end();
    if (request.method === 'POST' && url === '/alist/api/fs/get') {
      const ticket = '/download/' + (issued.size + 1);
      issued.set(ticket, route);
      const data = { name: 'clip.mkv', is_dir: false, size: 5, raw_url: f.http + ticket };
      return metadata(200, 'application/json', JSON.stringify({ code: 200, data }), issued.size === 1 ? linked : undefined);
    }
    const dav = url === '/webdav/before.mkv' || url === '/webdav/after.mkv';
    if (request.method === 'PROPFIND' && dav) {
      const xml = '<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + url + '</d:href><d:propstat><d:prop>' +
        '<d:resourcetype/><d:getcontentlength>5</d:getcontentlength><d:getetag>"v1"</d:getetag>' +
        '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';
      return metadata(207, 'application/xml', xml, url === '/webdav/before.mkv' ? probed : undefined);
    }
    if (request.method === 'GET' && request.headers.range === 'bytes=1-3' && (issued.get(url) === route || dav)) {
      return response.writeHead(206, { 'Content-Range': 'bytes 1-3/5', 'Content-Length': '3', ETag: '"v1"' }).end('edi');
    }
    response.writeHead(409).end();
  });
  const env = { HTTP_PROXY: f.secureGateway, NO_PROXY: '' };
  const primary = await f.open('first', env), secondary = await f.open('second', env);
  await primary.save(f.manual);
  const hosts: PluginHost[] = [];
  const registry = new StorageRegistry();
  const install = async (owner: OutboundProxyStore, kind: 'alist' | 'webdav') => {
    const host = await owner.run(() => PluginHost.open({ directory: path.join(f.root, 'plugins-' + kind), preinstalled: false }));
    hosts.push(host);
    await owner.run(() => host.install(path.resolve('plugins', kind)));
    const provider = host.entries('storage').find(entry => entry.type === kind);
    assert.ok(provider);
    registry.registerType(provider.type, (config, options) => provider.create(config, options));
    return registry.createInstance('media-' + kind, kind, { baseUrl: f.http + '/' + kind + '/' }, { signal: t.signal });
  };
  let pending: Promise<string[]> | undefined;
  try {
    const alist = await install(primary, 'alist'), dav = await install(secondary, 'webdav');
    // Re-enter each plugin from the other server's scope. Its captured owner
    // must restore the right request snapshot for both metadata and bytes.
    const read = (owner: OutboundProxyStore, other: OutboundProxyStore, adapter: typeof alist, file: string) =>
      owner.runRequest(() => other.run(async () => {
        const handle = await adapter.openRead(file, { signal: t.signal, range: { start: 1n, end: 3n } });
        return (await readStorageHandle(handle)).toString();
      }));
    const pair = (file: string) => Promise.all([
      read(primary, secondary, alist, '/clip.mkv'), read(secondary, primary, dav, file)
    ]);
    pending = pair('/before.mkv');
    await Promise.race([Promise.all([linked.promise, probed.promise]), pending]);
    await Promise.all([primary.save({ Mode: 'system', Url: '' }), secondary.save({ Mode: 'direct' })]);
    assert.deepEqual(await pair('/after.mkv'), ['edi', 'edi']);
    resume.resolve();
    assert.deepEqual(await pending, ['edi', 'edi']);
    assert.deepEqual(arrivals.sort(), [
      'manual POST /alist/api/fs/get', 'manual GET /download/1 bytes=1-3',
      'system POST /alist/api/fs/get', 'system GET /download/2 bytes=1-3',
      'system PROPFIND /webdav/before.mkv', 'system GET /webdav/before.mkv bytes=1-3',
      'direct PROPFIND /webdav/after.mkv', 'direct GET /webdav/after.mkv bytes=1-3'
    ].sort());
    assert.ok(f.httpProxy.requests.every(request => request.auth === authorization));
    assert.ok(f.httpsProxy.requests.every(request => request.auth === undefined));
  } finally {
    resume.resolve();
    await pending?.catch(() => {});
    await registry.close();
    await Promise.all(hosts.map(host => host.close()));
  }
});

test('a proxy authentication rejection is final across all approved DNS answers', async t => {
  const f = await network(t);
  const store = await f.open('rejection');
  await store.save(f.manual);
  f.httpProxy.reject = true;
  await assert.rejects(store.run(() => safeOutboundFetch('http://provider.example:' + f.httpPort, {
    signal: t.signal, lookup: () => ['8.8.8.8', '8.8.4.4']
  })));
  assert.deepEqual(f.httpProxy.requests, [{ target: '8.8.8.8:' + f.httpPort, auth: authorization }]);
  assert.deepEqual(f.arrivals, []);
});

test('cancelling an approved fetch during the destination TLS handshake closes the CONNECT socket', { timeout: 15000 }, async t => {
  const f = await network(t);
  const store = await f.open('handshake');
  await store.save(f.manual);
  f.httpProxy.hold = true;
  const controller = new AbortController();
  const request = store.run(() => safeOutboundFetch('https://provider.example:' + f.httpsPort, {
    signal: controller.signal, lookup: () => ['8.8.8.8']
  }));
  const rejected = assert.rejects(request, { name: 'AbortError' });
  const peer = await f.httpProxy.handshake.promise;
  const closed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Aborted CONNECT tunnel remained open.')), 3000);
    peer.once('close', () => { clearTimeout(timer); resolve(); });
  });
  controller.abort();
  await Promise.all([rejected, closed]);
  assert.equal(f.httpProxy.tunnels.size, 0);
  assert.deepEqual(f.arrivals, []);
  f.httpProxy.hold = false;
  assert.equal(await store.run(async () => (await fetch(f.https, { signal: t.signal })).text()), 'media');
});

test('approved DNS stays pinned through CONNECT and redirects and TLS are still verified', async t => {
  const f = await network(t);
  const store = await f.open('pinned');
  await store.save(f.manual);
  const publicUrl = 'http://provider.example:' + f.httpPort;
  const lookups: string[] = [];
  const lookup = (host: string) => { lookups.push(host); return ['8.8.8.8']; };
  const result = await store.run(() => safeOutboundFetch(publicUrl + '/metadata', {
    signal: t.signal, lookup, headers: { Authorization: 'Bearer origin' }
  }));
  assert.equal(await result.text(), 'media');
  assert.deepEqual(lookups, ['provider.example']);
  assert.deepEqual(f.httpProxy.requests, [{ target: '8.8.8.8:' + f.httpPort, auth: authorization }]);
  assert.deepEqual(f.arrivals[0], { url: '/metadata', host: new URL(publicUrl).host, auth: 'Bearer origin',
    range: undefined, proxy: undefined });
  await assert.rejects(store.run(() => safeOutboundFetch(publicUrl, {
    signal: t.signal, lookup: () => ['8.8.8.8', '127.0.0.1']
  })), { status: 400 });
  await assert.rejects(store.run(() => safeOutboundFetch(publicUrl + '/redirect', { signal: t.signal, lookup })), { status: 400 });
  assert.equal(f.httpProxy.requests.length, 2);
  await assert.rejects(store.run(() => safeOutboundFetch('https://provider.example:' + f.httpsPort, {
    signal: t.signal, lookup
  })), (error: unknown) => error instanceof Error && error.cause instanceof Error
    && Reflect.get(error.cause, 'code') === 'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.equal(f.httpProxy.requests.at(-1)?.target, '8.8.8.8:' + f.httpsPort);
  assert.equal(f.arrivals.length, 2);
});

test('installed HTTP storage, detached work and the HLS loopback bridge retain their server route', { timeout: 45000 }, async t => {
  const f = await network(t);
  const store = await f.open('scoped');
  await store.save(f.manual);
  const host = await store.run(() => PluginHost.open({ directory: path.join(f.root, 'plugins'), preinstalled: false }));
  const bridge = store.run(() => new LiveStreamReadBridge());
  const delivered: string[] = [];
  const worker = store.run(() => new ScheduledTaskWorker({
    definition: { id: 'check-outbound', key: 'CheckOutbound', name: 'Outbound media check', defaultTriggers: [] },
    run: async ({ signal }) => { delivered.push(await (await fetch(f.http + '/background', { signal })).text()); }
  }));
  try {
    await store.run(() => host.install(path.resolve('plugins/http')));
    const provider = host.entries('storage').find(entry => entry.type === 'http');
    assert.ok(provider);
    const registry = new StorageRegistry();
    registry.registerType(provider.type, (config, options) => provider.create(config, options));
    try {
      const adapter = await registry.createInstance('media-source', 'http', { allowedPrivateHosts: ['127.0.0.1'] }, { signal: t.signal });
      for (const url of [f.http, f.https]) {
        const handle = await adapter.openRead(sourceUriPath(url + '/clip.mkv'), {
          signal: t.signal, range: { start: 1n, end: 3n }
        });
        assert.equal((await readStorageHandle(handle)).toString(), 'edi');
        assert.equal(f.arrivals.at(-1)?.range, 'bytes=1-3');
        assert.deepEqual(f.httpProxy.requests.at(-1), { target: new URL(url).host, auth: authorization });
      }
      const beforeHls = f.httpProxy.requests.length;
      const lease = await bridge.leaseRemoteHttp(f.http + '/stream.m3u8', {
        allowedPrivateOrigins: [f.http], headers: { Authorization: 'Bearer HLS' }, signal: t.signal
      });
      try {
        const playlist = await (await fetch(lease.url, { signal: t.signal })).text();
        assert.match(playlist, /^#EXTM3U/u);
        const resource = playlist.split('\n').find(line => line && !line.startsWith('#'));
        assert.ok(resource);
        assert.notEqual(resource, 'segment.ts');
        const segment = new URL(resource, lease.url);
        assert.equal(segment.origin, new URL(lease.url).origin);
        assert.equal(await (await fetch(segment, { signal: t.signal })).text(), 'media');
        assert.deepEqual(f.arrivals.slice(-2).map(item => [item.url, item.auth]), [
          ['/stream.m3u8', 'Bearer HLS'], ['/segment.ts', 'Bearer HLS']
        ]);
        assert.ok(f.httpProxy.requests.length > beforeHls);
        assert.ok(f.httpProxy.requests.slice(beforeHls).every(item => item.target === new URL(f.http).host));
      } finally { await lease.release(); }
      // Force a new pool so a preceding playlist connection cannot hide an
      // unscoped background request. The worker predates the settings edit.
      await store.save(f.manual);
      const beforeWorker = f.httpProxy.requests.length;
      await worker.initialize();
      await worker.execute();
      assert.deepEqual(delivered, ['media']);
      assert.equal(f.arrivals.at(-1)?.url, '/background');
      assert.equal(f.httpProxy.requests.length, beforeWorker + 1);
      assert.equal(f.httpProxy.requests.at(-1)?.target, new URL(f.http).host);
      assert.ok(f.httpProxy.requests.every(item => item.auth === authorization));
      assert.ok(f.arrivals.every(item => item.proxy === undefined));
      await store.save({ ...f.manual, Credentials: null });
      f.httpProxy.reject = true;
      const beforeRejection = f.arrivals.length;
      for (const url of [f.http, f.https]) {
        await assert.rejects(Promise.resolve(adapter.openRead(sourceUriPath(url + '/clip.mkv'), { signal: t.signal })),
          { code: 'unavailable' });
        assert.deepEqual(f.httpProxy.requests.at(-1), { target: new URL(url).host, auth: undefined });
      }
      f.httpProxy.reject = false;
      f.httpProxy.hold = true;
      const cancel = new AbortController();
      const cancelled = assert.rejects(Promise.resolve(adapter.openRead(sourceUriPath(f.https + '/clip.mkv'),
        { signal: AbortSignal.any([cancel.signal, t.signal]) })), { code: 'cancelled' });
      const peer = await f.httpProxy.handshake.promise;
      const closed = new Promise<void>(resolve => peer.once('close', () => resolve()));
      cancel.abort();
      await Promise.all([cancelled, closed]);
      assert.equal(f.httpProxy.tunnels.size, 0);
      assert.equal(f.arrivals.length, beforeRejection);
      await store.save({ Mode: 'direct' });
      const clip = await adapter.openRead(sourceUriPath(f.http + '/clip.mkv'), { signal: t.signal });
      assert.equal((await readStorageHandle(clip)).toString(), 'media');
    } finally { await registry.close(); }
  } finally {
    await worker.close();
    await bridge.close();
    await host.close();
  }
});

test('media subprocesses do not inherit credentials or apply an environment proxy to bridge URLs', async () => {
  const environment = { ...process.env, http_proxy: 'private', HTTPS_PROXY: 'private', All_proxy: 'private', NO_PROXY: '*',
    MEDIAMANAGER_MEDIA_SENTINEL: 'retained' };
  const child = startMediaProcess(process.execPath, ['-e',
    'process.stdout.write(JSON.stringify([process.env.MEDIAMANAGER_MEDIA_SENTINEL, Object.keys(process.env).filter(key => /^(?:https?|all|no)_proxy$/i.test(key))]))'
  ], { environment });
  const closed = once(child, 'close');
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) chunks.push(chunk);
  assert.equal((await closed)[0], 0);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), ['retained', []]);
  assert.equal(environment.http_proxy, 'private');
});

test('manual bypass matches host labels, literal IP networks and target ports without substring matches', () => {
  const settings = parseOutboundSettings({ Mode: 'manual', Url: 'http://gateway:8080', Bypass: [
    'media.example', '.objects.example', '*.cdn.example:443', '[::1]:8096', '192.168.10.0/24', '2001:db8::/32'
  ] }, initialOutboundSettings());
  const select = outboundSelector(settings, {});
  for (const name of ['MEDIA.EXAMPLE.', 'objects.example', 'a.objects.example', 'a.b.cdn.example', '192.168.10.99', '2001:db8::7']) {
    assert.equal(select('https:', name, 443), undefined);
  }
  for (const name of ['a.media.example', 'notobjects.example', 'objects.example.net', 'cdn.example', '192.168.11.99']) {
    assert.equal(select('https:', name, 443)?.origin, settings.Url);
  }
  assert.equal(select('http:', 'a.cdn.example', 80)?.origin, settings.Url);
  assert.equal(select('http:', '::1', 8096), undefined);
  assert.equal(select('http:', '::1', 80)?.origin, settings.Url);
});
