import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import test from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { stripMatroskaClusterBuffer } from '@mediamanager/proxy';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { postgresTestRow } from '../database/postgres-fixture.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

type Gateway = 'manual' | 'system';
type Exit = Gateway | 'direct';
const loopback = '127.0.0.1';
// Linux routes all of 127/8. The TCP ports identify the tunnel on hosts
// that need explicit interface aliases for additional loopback addresses.
function address(exit: Exit) {
  return process.platform !== 'linux' || exit === 'direct' ? loopback : exit === 'system' ? '127.0.0.2' : '127.0.0.3';
}

test('built-in Matroska windows and original ranges use the configured exit through an IP-bound redirect', {
  timeout: 90000,
}, async t => {
  const fixture = (name: string) => readFile(new URL('../playback/fixtures/' + name, import.meta.url));
  const [key, cert, movie] = await Promise.all([fixture('localhost-tls.key'), fixture('localhost-tls.crt'), fixture('vobsub-delivery/source.mkv')]);
  const ca = getCACertificates('default');
  setDefaultCACertificates([...ca, cert.toString('utf8')]);
  const servers: Server[] = [], sockets = new Set<Duplex>();
  const pause = () => ({ entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() });
  let suspended: ReturnType<typeof pause> | undefined;
  t.after(async () => {
    suspended?.resume.resolve();
    for (const socket of sockets) socket.destroy();
    try {
      for (const server of servers) {
        server.closeAllConnections();
        if (server.listening) await new Promise(resolve => server.close(resolve));
      }
    } finally { setDefaultCACertificates(ca); }
  });
  async function listen(server: Server) {
    servers.push(server);
    server.listen(0, loopback);
    await once(server, 'listening');
    return loopback + ':' + listeningPort(server);
  }

  const tag = '"movie-v1"';
  const peers = new Map<string, Gateway>();
  const visits: { hop: 'issuer' | 'cdn'; exit: Exit; ip?: string; range?: string; validator?: string | string[]; coding?: string; leaked: boolean }[] = [];
  function observe(hop: 'issuer' | 'cdn', request: IncomingMessage) {
    const { remoteAddress: ip, remotePort, localPort } = request.socket;
    const exit = peers.get(remotePort + ':' + localPort) ?? 'direct';
    const h = request.headers;
    visits.push({ hop, exit, ip, range: h.range, validator: h['if-range'], coding: h['accept-encoding'],
      leaked: ['authorization', 'proxy-authorization', 'cookie', 'x-emby-token', 'x-mediabrowser-token'].some(key => key in h) });
    return { exit, ip };
  }
  const links = new Map<string, ReturnType<typeof observe>>();
  const cdn = await listen(createSecureServer({ key, cert }, (req, res) => {
    const peer = observe('cdn', req);
    const link = links.get(req.url!);
    links.delete(req.url!);
    if (!link || link.ip !== peer.ip || link.exit !== peer.exit) { res.writeHead(403).end(); return; }
    const match = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? '');
    if (!match) { res.writeHead(416).end(); return; }
    const bytes = movie.subarray(Number(match[1]), Number(match[2]) + 1);
    res.writeHead(206, { 'Content-Range': `bytes ${match[1]}-${match[2]}/${movie.length}`, 'Content-Length': bytes.length,
      'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', ETag: tag }).end(bytes);
  }));
  const issuer = await listen(createServer(async (req, res) => {
    if (req.url !== '/movie.mkv') { res.writeHead(404).end(); return; }
    const location = '/video.mkv?lease=' + randomUUID();
    links.set(location, observe('issuer', req));
    if (suspended) {
      const current = suspended;
      suspended = undefined;
      current.entered.resolve();
      await current.resume.promise;
    }
    res.writeHead(302, { Location: 'https://' + cdn + location }).end();
  }));

  const connections: { exit: Gateway; target?: string; authenticated: boolean }[] = [];
  let refused: string | undefined;
  async function gateway(exit: Gateway, login: string) {
    const server = createServer();
    const authorization = 'Basic ' + Buffer.from(login).toString('base64');
    server.on('connect', (req, downstream, head) => {
      const authenticated = req.headers['proxy-authorization'] === authorization;
      if (req.url === issuer || req.url === cdn) connections.push({ exit, target: req.url, authenticated });
      if (!authenticated || req.url === refused || req.url !== issuer && req.url !== cdn) {
        downstream.once('error', () => downstream.destroy());
        downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const port = Number(req.url.split(':')[1]);
      const upstream = connect({ port, host: loopback, localAddress: address(exit) });
      let peer: string | undefined;
      const close = () => {
        if (peer) peers.delete(peer);
        sockets.delete(downstream);
        upstream.destroy();
        downstream.destroy();
      };
      sockets.add(downstream);
      for (const socket of [upstream, downstream]) {
        socket.on('error', close);
        socket.on('close', close);
      }
      upstream.once('connect', () => {
        peer = upstream.localPort + ':' + port;
        peers.set(peer, exit);
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        downstream.pipe(upstream).pipe(downstream);
      });
    });
    return 'http://' + await listen(server);
  }
  const system = (await gateway('system', 'service:system!')).replace('://', '://service:system%21@');
  const manual = { Mode: 'manual', Url: await gateway('manual', 'player:manual!'), Bypass: [],
    Credentials: { Username: 'player', Password: 'manual!' } };
  // The runtime uses the same environment to start its real FFmpeg probe.
  // Preserve the runner's toolchain while isolating all proxy aliases.
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:http|https|all|no)_proxy$/iu.test(name)));
  const { runtime, database, reader, request } = await createMetadataHttpFixture(t, {
    environment: { ...environment, HTTP_PROXY: system, HTTPS_PROXY: system, NO_PROXY: '' },
  });
  const origin = 'http://' + issuer;
  for (const identityRoot of [origin, 'https://' + cdn]) {
    await runtime.storage.bindPath({ identityRoot, instanceId: 'http:http', style: 'uri', capabilities: {},
      returnAccess: 'Isolated HTTP movie and its HTTPS storage redirect.' });
  }
  const Id = nativeGuid('80410000000000000000000000000002');
  await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, ChannelId: nativeGuid('0'.repeat(32)),
    Type: 'MediaBrowser.Controller.Entities.Movies.Movie', Name: 'Remote movie', SortName: 'remote movie',
    Path: origin + '/movie.mkv', MediaType: 'Video', IsMovie: true, PresentationUniqueKey: idKey(Id),
    Data: '{"VideoType":"VideoFile"}', DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE }));
  const mount = runtime.storage.configuration().prefixes.find(prefix => prefix.identityRoot === origin);
  assert.ok(mount);
  const enabled = await request('/Storage/Configuration', { method: 'PATCH', body: {
    revision: (await request('/Storage/Management')).body.revision, matroskaProxy: { mode: 'built-in' },
    mounts: [{ path: mount.accessRoot, streamDelivery: [{ pathPrefix: '/', mode: 'redirect-302' }] }],
  } });
  assert.equal(enabled.status, 200);
  async function configure(body: object) {
    const endpoint = '/System/Configuration/OutboundProxy';
    const revision = (await request(endpoint)).headers.get('etag');
    assert.ok(revision);
    assert.equal((await request(endpoint, { method: 'POST', headers: { 'If-Match': revision }, body })).status, 204);
  }

  const base = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const stream = `/Videos/${idKey(Id)}/stream?Static=true&streamDelivery=`;
  // An ordinary auto request can still leave the server on this mount.
  const direct = await fetch(base + stream + 'auto', { headers: { 'X-Emby-Token': reader }, redirect: 'manual', signal: t.signal });
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.get('location'), origin + '/movie.mkv');

  const start = 1066, end = 110488;
  const cluster = movie.subarray(start, end + 1);
  const filtered = Buffer.from(stripMatroskaClusterBuffer(cluster, [1, 3, 4], { preserveOffsets: true }).output);
  const query = `&mkvWindow=${start}-${end}&mkvTracks=1,3,4&mkvLayout=sparse`;
  const span = `bytes=${start}-${end}`;
  type Read = 'prefix' | 'window' | 'resume';
  const read = (part: Read, method = 'GET') => request(stream + 'server' + (part === 'window' ? query : ''), {
    token: reader, method, headers: part === 'prefix' ? { Range: 'bytes=0-63' }
      : part === 'window' ? { 'If-Range': tag } : { Range: span, 'If-Range': tag },
  });
  function check(part: Read, result: Awaited<ReturnType<typeof read>>) {
    assert.equal(result.status, part === 'window' ? 200 : 206);
    assert.equal(result.headers.get('x-stream-strip-mode'), 'server');
    assert.equal(result.headers.get(part === 'window' ? 'x-stream-source-etag' : 'etag'), tag);
    assert.equal(result.headers.get(part === 'window' ? 'x-stream-window-range' : 'content-range'),
      `bytes ${part === 'prefix' ? '0-63' : start + '-' + end}/${movie.length}`);
    assert.deepEqual(result.bytes, part === 'prefix' ? movie.subarray(0, 64) : part === 'window' ? filtered : cluster);
  }
  function hop(exit: Exit, part: Read, at: 'issuer' | 'cdn') {
    assert.deepEqual(visits.shift(), { hop: at, exit, ip: address(exit), range: part === 'prefix' ? 'bytes=0-63' : span,
      validator: part === 'prefix' ? undefined : tag, coding: 'identity', leaked: false });
    if (exit !== 'direct') assert.deepEqual(connections.shift(), { exit, target: at === 'issuer' ? issuer : cdn, authenticated: true });
  }
  async function play(exit: Exit) {
    for (const part of ['prefix', 'window', 'resume'] as const) {
      check(part, await read(part));
      hop(exit, part, 'issuer');
      hop(exit, part, 'cdn');
    }
    assert.deepEqual(visits, []);
    assert.deepEqual(connections, []);
  }
  async function changeDuringRedirect(part: Read, previous: Exit, body: object, next: Exit) {
    const gate = suspended = pause();
    const pending = read(part);
    try {
      await Promise.race([gate.entered.promise, pending.then(result => assert.fail('Read ended before redirect with HTTP ' + result.status))]);
      hop(previous, part, 'issuer');
      await configure(body);
      await play(next);
    } finally { gate.resume.resolve(); }
    check(part, await pending);
    hop(previous, part, 'cdn');
  }
  const probe = await read('prefix', 'HEAD');
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get('etag'), tag);
  assert.equal(probe.bytes.length, 0);
  hop('system', 'prefix', 'issuer');
  hop('system', 'prefix', 'cdn');
  await play('system');
  await changeDuringRedirect('window', 'system', manual, 'manual');
  await changeDuringRedirect('resume', 'manual', { Mode: 'system' }, 'system');
  // Excluding just the CDN demonstrates why this source needs a common
  // exit. Neither the rejected link nor its error body is a valid window.
  await configure({ ...manual, Bypass: [cdn] });
  assert.equal((await read('window')).status, 502);
  hop('manual', 'window', 'issuer');
  hop('direct', 'window', 'cdn');
  await configure({ ...manual, Bypass: [issuer, cdn] });
  await play('direct');
  await configure(manual);
  for (refused of [issuer, cdn]) {
    for (const part of ['prefix', 'window'] as const) {
      const denied = await read(part);
      assert.equal(denied.status, 502);
      if (refused === cdn) hop('manual', part, 'issuer');
      assert.deepEqual(connections.splice(0), [{ exit: 'manual', target: refused, authenticated: true }]);
      assert.deepEqual(visits, [], 'A rejected tunnel must not be retried directly.');
    }
  }
  await configure({ Mode: 'direct' });
  await play('direct');
});
