import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProxyFetchHandler, stripMatroskaClusterBuffer, unsealUpstreamHeaders, verifyProxyTicket } from '@mediamanager/proxy';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { writeLocalFixtureStorage } from '../helpers/local-state-storage.ts';
import { metadataHttpRequest } from '../helpers/metadata-http-request.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

for (const configured of [false, true]) test('a local movie uses one sealed reverse range through '
  + (configured ? 'the published API prefix' : 'the actual listening port without a published URL'), {
  skip: !postgresTestConnectionString,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'matroska-relay-'));
  const database = await createPostgresTestDatabase(null, 'matroska_relay');
  const signingSecret = 'matroska-external-signing-secret', sealingSecret = 'matroska-external-sealing-secret';
  const serveProxy = createProxyFetchHandler();
  const gatewayPath = '/published%20path', relayPath = '/Playback/Matroska/Window';
  let base = '', proxyReads = 0;
  const ranges: (string | undefined)[] = [];
  const errors: unknown[] = [];
  // With an override, the proxy and the published API share a gateway.
  // Automatic LAN selection must instead reach the server listener directly.
  const gateway = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://' + req.headers.host);
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      let result: Response;
      if (url.pathname === '/edge/stream') {
        proxyReads++;
        result = await serveProxy(new Request(url, { method: req.method, headers }), {
          PROXY_SIGNING_SECRET: signingSecret, PROXY_SEALING_SECRET: sealingSecret, ALLOW_PRIVATE_UPSTREAM: true,
        });
      } else {
        assert.equal(url.pathname, gatewayPath + relayPath);
        assert.equal(url.search, '');
        for (const key of ['authorization', 'cookie', 'x-emby-token']) assert.equal(headers.has(key), false);
        ranges.push(req.headers.range);
        headers.delete('host');
        headers.delete('connection');
        result = await fetch(base + relayPath, { method: req.method, headers, redirect: 'manual', signal: t.signal });
      }
      const forwarded = new Headers(result.headers);
      for (const key of ['transfer-encoding', 'connection', 'keep-alive']) forwarded.delete(key);
      res.writeHead(result.status, Object.fromEntries(forwarded)).end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    gateway.closeAllConnections();
    gateway.close();
    try { await runtime?.close(); }
    finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); } }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const published = `http://127.0.0.1:${listeningPort(gateway)}`;
  const storageConfiguration = await writeLocalFixtureStorage(path.join(root, 'storage.json'), root);
  const Id = nativeGuid('80410000000000000000000000000001');
  const file = path.join(root, 'movie.mkv');
  const bytes = await readFile(new URL('../playback/fixtures/vobsub-delivery/source.mkv', import.meta.url));
  await writeFile(file, bytes);
  await database.insert('BaseItems', postgresTestRow('BaseItems', {
    Id, ChannelId: nativeGuid('0'.repeat(32)), Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    Name: 'Local movie', SortName: 'local movie', Path: file, MediaType: 'Video', IsMovie: true,
    PresentationUniqueKey: idKey(Id), Data: '{"VideoType":"VideoFile"}',
    DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE,
  }));
  runtime = await createTestRuntime({ database, storageConfiguration, publicAddress: configured ? published + gatewayPath + '/' : undefined,
    serverId: 'matroska-relay', programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config'),
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true } });
  base = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const admin = (await runtime.apiKeys.create('Matroska administrator')).AccessToken;
  await runtime.users.createUser({ Name: 'Viewer', Password: 'movie-viewer-password' });
  const token = (await runtime.authentication.login({ Username: 'Viewer', Pw: 'movie-viewer-password' },
    { Client: 'Playback', Device: 'Viewer', DeviceId: 'viewer', Version: '1' }, { remoteEndPoint: '127.0.0.1' })).AccessToken;
  const configure = metadataHttpRequest(base, admin, t.signal);
  const management = '/Storage/Management';
  const revision = async () => (await configure(management)).body.revision;
  const select = async (mode: 'disabled' | 'built-in' | 'external') => {
    const result = await configure('/Storage/Configuration', { method: 'PATCH', body: { revision: await revision(),
      matroskaProxy: mode === 'external' ? { mode, profile: 'window' } : { mode } } });
    assert.equal(result.status, 200);
  };
  // The first complete Cluster in the pinned VobSub file, including its
  // finite size field. All route comparisons use the original coordinates.
  const start = 1066, end = 110488;
  assert.equal(bytes.readUInt32BE(start), 0x1f43b675);
  assert.equal(bytes.readUInt32BE(end + 1), 0x1f43b675);
  const cluster = bytes.subarray(start, end + 1);
  const raw = base + '/Videos/' + idKey(Id) + '/stream?Static=true&streamDelivery=auto';
  const filter = raw + `&mkvWindow=${start}-${end}&mkvTracks=1,2,4`;
  const expectedRange = `bytes=${start}-${end}`;
  const headers = { 'X-Emby-Token': token };
  const initial = await fetch(raw, { headers: { ...headers, Range: 'bytes=0-63' } });
  assert.equal(initial.status, 206);
  assert.deepEqual(Buffer.from(await initial.arrayBuffer()), bytes.subarray(0, 64));
  const etag = initial.headers.get('etag');
  assert.ok(etag);
  const validated = { ...headers, 'If-Range': etag };
  const first = async (input = filter, method = 'GET') => fetch(input, { method, headers: validated, redirect: 'manual' });
  assert.equal((await fetch(filter)).status, 401);
  assert.equal((await fetch(filter, { headers: { 'X-Emby-Token': admin } })).status, 403);
  assert.equal((await first(filter + '&MediaSourceId=a&mediasourceid=b')).status, 400);
  assert.equal((await first(filter.replace('Static=true', 'Static=false'))).status, 400);
  for (const route of ['server', 'auto', 'proxy']) assert.equal((await first(filter.replace('auto', route))).status, 409);

  await select('built-in');
  const original = await first();
  assert.equal(original.status, 200);
  assert.equal(original.headers.get('x-stream-strip-mode'), 'server');
  assert.equal(original.headers.get('x-stream-source-etag'), etag);
  const filtered = Buffer.from(await original.arrayBuffer());
  assert.deepEqual(filtered, Buffer.from(stripMatroskaClusterBuffer(cluster, [1, 2, 4]).output));
  assert.ok(filtered.length < cluster.length);
  assert.equal(proxyReads, 0);

  const created = await configure(management, { method: 'POST', body: { action: 'create-proxy', revision: await revision(),
    id: 'window', url: published + '/edge', secrets: { signingSecret, sealingSecret } } });
  assert.equal(created.status, 200);
  await select('external');
  const issue = async (input = filter, method = 'GET') => {
    const response = await first(input, method);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('x-stream-strip-mode'), 'redirect-proxy');
    const location = new URL(response.headers.get('location')!);
    assert.equal(location.origin + location.pathname, published + '/edge/stream');
    const ticket = location.searchParams.get('ticket')!;
    const payload = Buffer.from(ticket.split('.')[0], 'base64url').toString('utf8');
    for (const secret of [token, admin, signingSecret, sealingSecret, published, relayPath, 'movie.mkv']) assert.ok(!payload.includes(secret));
    const grant = await verifyProxyTicket(ticket, signingSecret, undefined, sealingSecret);
    assert.equal(grant.url, (configured ? published + gatewayPath : base) + relayPath);
    assert.ok(grant.exp <= Math.floor(Date.now() / 1000) + 30);
    assert.equal(grant.mediaScope !== 'raw' && grant.mediaScope?.noRedirect, true);
    const sealed = await unsealUpstreamHeaders(grant.sealedHeaders!, sealingSecret);
    assert.deepEqual(Object.keys(sealed), ['x-mediamanager-window']);
    return { location, sealed };
  };
  const { location, sealed } = await issue();
  const restore = { ...sealed, Range: expectedRange, 'If-Range': etag };
  for (const wrong of [headers, sealed, { ...restore, Range: 'bytes=0-63' }, { ...restore, 'If-Range': '"changed"' }]) {
    assert.equal((await fetch(base + relayPath, { headers: wrong })).status, 404);
  }
  assert.equal((await fetch(base + relayPath, { method: 'HEAD', headers: restore })).status, 404);
  const read = () => fetch(location, { headers: { 'If-Range': etag } });
  const responses = await Promise.all([read(), read()]);
  assert.deepEqual(responses.map(value => value.status).sort(), [200, 404]);
  const accepted = responses.find(value => value.status === 200)!;
  assert.equal(accepted.headers.get('x-stream-source-etag'), etag);
  assert.deepEqual(Buffer.from(await accepted.arrayBuffer()), filtered);
  assert.deepEqual(ranges, configured ? [expectedRange, expectedRange] : []);

  const sparse = filter.replace('1,2,4', '1,3,4') + '&mkvLayout=sparse';
  const selected = Buffer.from(stripMatroskaClusterBuffer(cluster, [1, 3, 4], { preserveOffsets: true }).output);
  for (const method of ['GET', 'HEAD']) {
    const relayed = await first(sparse.replace('auto', 'server'), method);
    assert.equal(relayed.status, 200);
    assert.equal(relayed.headers.get('x-stream-strip-mode'), 'proxy-via-server');
    assert.equal(relayed.headers.get('x-stream-keep-tracks'), '1,3,4');
    assert.equal(relayed.headers.get('x-stream-window-layout'), 'sparse');
    assert.deepEqual(Buffer.from(await relayed.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : selected);
  }
  const pending = await issue(filter.replace('auto', 'proxy'));
  await select('disabled');
  assert.equal((await fetch(pending.location, { headers: { 'If-Range': etag } })).status, 404);
  const resumed = await fetch(raw, { headers: { ...validated, Range: expectedRange } });
  assert.equal(resumed.status, 206);
  assert.deepEqual(Buffer.from(await resumed.arrayBuffer()), cluster);
  await select('external');
  const stale = await issue();
  await writeFile(file, 'replaced movie');
  const replacement = await fetch(stale.location, { headers: { 'If-Range': etag } });
  assert.equal(replacement.status, 409);
  assert.equal((await replacement.arrayBuffer()).byteLength, 0);
  assert.deepEqual(errors, []);
});
