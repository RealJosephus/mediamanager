import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { OutboundProxyStore } from '../../src/network/outbound-proxy.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { fixtureField } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';

const endpoint = '/System/Configuration/OutboundProxy';
const credentials = { Username: 'private-proxy-user', Password: 'not-for-a-response' };
const hidden = /private-proxy-user|not-for-a-response/u;
const environment = { HTTP_PROXY: 'http://private-proxy-user:not-for-a-response@system.example' };

test('outbound proxy is administrator-only, write-only for credentials and serialized by strong revision', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'server-outbound-'));
  const failures: string[] = [];
  const authentication = new AuthenticationService({
    store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}),
    users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>['users']>>({}),
    serverId: 'outbound-proxy', isLocalNetwork: () => true
  });
  authentication.authenticate = async request => {
    const role = fixtureField(request.headers, 'x-role');
    return fixtureAuthentication(authentication, request, {
      IsAuthenticated: role !== 'anonymous', IsAdministrator: role === 'admin', IsApiKey: role === 'admin',
      User: { Policy: { EnableRemoteAccess: true }, AccessSchedules: [] }
    });
  };
  const outboundProxy = new OutboundProxyStore(environment);
  const application = await createTestApplication({ authentication, outboundProxy,
    configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true },
    onError: error => failures.push(inspect(error, { depth: null })) });
  t.after(async () => {
    application.beginClose();
    await application.drainRequests();
    if (application.server.listening) await new Promise(resolve => application.server.close(resolve));
    await outboundProxy.close();
    await rm(root, { recursive: true, force: true });
  });
  await outboundProxy.initialize(root);
  application.server.listen(0, '127.0.0.1');
  await once(application.server, 'listening');
  const base = 'http://127.0.0.1:' + listeningPort(application.server);
  async function request({ url = endpoint, role = 'admin', body, headers = {} }:
    { url?: string; role?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const response = await fetch(base + url, {
      method: body === undefined ? 'GET' : 'POST', signal: t.signal,
      headers: { 'X-Role': role, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
    });
    const text = await response.text();
    assert.doesNotMatch(text + JSON.stringify([...response.headers]), hidden);
    return { status: response.status, tag: response.headers.get('etag') ?? '',
      exposed: response.headers.get('access-control-expose-headers'), cache: response.headers.get('cache-control'),
      data: response.status === 200 ? JSON.parse(text) : text };
  }
  for (const prefix of ['', '/emby', '/jellyfin']) {
    for (const body of [undefined, { Mode: 'direct' }]) {
      assert.equal((await request({ url: prefix + endpoint, role: 'anonymous', body })).status, 401);
      assert.equal((await request({ url: prefix + endpoint, role: 'user', body })).status, 403);
    }
  }
  const initial = await request();
  assert.deepEqual(initial.data, { Mode: 'system', Url: '', Bypass: [], HasCredentials: false });
  const spec = (await request({ url: '/api-docs/openapi.json' })).data;
  assert.ok(spec.paths[endpoint].post.responses['204']);
  assert.equal(spec.components.schemas.OutboundProxySettings.properties.Credentials, undefined);
  assert.equal(spec.components.schemas.OutboundProxyUpdate.properties.Credentials.$ref, '#/components/schemas/OutboundProxyCredentials');
  assert.match(initial.tag, /^"[0-9a-f]{64}"$/u);
  assert.equal((await request({ headers: { 'If-None-Match': 'W/' + initial.tag } })).status, 304);
  const bypass = ['*.media.example:443', '.store.test', '[::1]:8096', '192.168.10.0/24'];
  const draft = { Mode: 'manual', Url: 'https://Gateway.Example:443/', Bypass: bypass, Credentials: credentials };
  for (const patch of [
    { Mode: 'unknown' }, { Url: '' }, { Url: environment.HTTP_PROXY }, { Url: 'https://proxy.example/?query' },
    { Url: 'http://proxy.example/path' }, { Url: 'socks://proxy.example' }, { Url: 'http://proxy.example:0' },
    { Url: 'http://proxy.example:' },
    { Credentials: { ...credentials, Username: 'invalid:username' } }, { Credentials: { ...credentials, Password: 'x\r\n' } },
    { Credentials: { Username: credentials.Username } }, { Bypass: ['.site.example:65536'] }, { Bypass: ['10.0.0.0/33'] },
    { Bypass: ['https://proxy.example'] }, { Bypass: ['*.'] }, { mode: 'direct' }
  ]) assert.equal((await request({ body: { ...draft, ...patch } })).status, 400);
  assert.equal((await request()).tag, initial.tag);
  assert.equal((await request({ body: draft, headers: { 'If-Match': 'W/' + initial.tag } })).status, 412);
  const attempts = await Promise.all(['', '/emby'].map(prefix =>
    request({ url: prefix + endpoint, body: draft, headers: { 'If-Match': initial.tag } })));
  assert.deepEqual(attempts.map(result => result.status).sort(), [204, 412]);
  const saved = await request({ url: '/jellyfin' + endpoint });
  assert.equal(attempts.find(result => result.status === 204)?.tag, saved.tag);
  assert.equal(attempts.find(result => result.status === 412)?.tag, '');
  assert.deepEqual(saved.data, { Mode: 'manual', Url: 'https://gateway.example', Bypass: bypass, HasCredentials: true });
  assert.notEqual(saved.tag, initial.tag);
  const camel = await request({ url: '/emby' + endpoint, headers: { Accept: 'application/json;profile=CamelCase' } });
  assert.deepEqual(camel.data, { mode: 'manual', url: saved.data.Url, bypass, hasCredentials: true });
  const passwordEdit = await request({ body: { ...saved.data, Credentials: { ...credentials, Password: '' } },
    headers: { 'If-Match': saved.tag, Origin: 'https://player.example' } });
  assert.equal(passwordEdit.status, 204);
  assert.equal(passwordEdit.data, '');
  assert.match(passwordEdit.exposed ?? '', /\betag\b/iu);
  assert.match(passwordEdit.cache ?? '', /\bno-store\b/u);
  const changed = await request();
  assert.deepEqual(changed.data, saved.data);
  assert.equal(passwordEdit.tag, changed.tag);
  assert.notEqual(changed.tag, saved.tag);
  assert.equal((await request({ headers: { 'If-Match': saved.tag } })).status, 412);
  assert.deepEqual((await request({ headers: { 'If-Match': passwordEdit.tag } })).data, saved.data);
  const simultaneous = await Promise.all(['first', 'second'].map(Password => request({
    body: { ...saved.data, Credentials: { ...credentials, Password } }
  })));
  assert.ok(simultaneous.every(result => result.status === 204 && result.tag && result.tag !== changed.tag));
  assert.notEqual(simultaneous[0].tag, simultaneous[1].tag);
  const effective = await request();
  assert.deepEqual(effective.data, saved.data);
  assert.equal(simultaneous.filter(result => result.tag === effective.tag).length, 1);
  assert.equal((await request({ body: saved.data, headers: { 'If-Match': saved.tag } })).status, 412);
  assert.equal((await request({ body: { ...camel.data, mode: 'direct' } })).status, 204);
  assert.equal((await request()).data.HasCredentials, true);
  assert.equal((await request({ body: { Mode: 'system', Url: '' } })).status, 204);
  assert.equal((await request()).data.HasCredentials, false);
  assert.equal((await request({ body: draft })).status, 204);
  assert.equal((await request({ body: { ...saved.data, Url: 'http://other.example' } })).status, 204);
  assert.equal((await request()).data.HasCredentials, false);
  assert.equal((await request({ body: draft })).status, 204);
  assert.equal((await request({ body: { ...saved.data, Credentials: null } })).status, 204);
  assert.equal((await request()).data.HasCredentials, false);
  assert.equal((await request({ body: draft })).status, 204);
  const ordinary = await request({ url: '/System/Configuration' });
  assert.equal(ordinary.status, 200);
  assert.doesNotMatch(JSON.stringify(ordinary.data), /gateway\.example|system\.example|OutboundProxy/iu);
  assert.doesNotMatch(failures.join('\n'), hidden);
  const file = path.join(root, 'private', 'outbound-proxy.json');
  assert.deepEqual(await readdir(path.dirname(file)), ['outbound-proxy.json']);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  const restored = new OutboundProxyStore(environment);
  try {
    await restored.initialize(root);
    assert.deepEqual(restored.snapshot, outboundProxy.snapshot);
  } finally { await restored.close(); }
  await writeFile(file, '{"version": 1, "password": not-for-a-response }');
  const corrupted = new OutboundProxyStore(environment);
  try {
    await assert.rejects(corrupted.initialize(root), error => {
      assert.doesNotMatch(inspect(error), hidden);
      return /Invalid persisted/u.test(String(error));
    });
  } finally { await corrupted.close(); }
});
