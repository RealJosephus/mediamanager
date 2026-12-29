import { fixtureValue } from '../helpers/required-fixture.ts';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebSocket } from 'ws';
import { createApplication } from '../../src/http/application.js';
import { loadWebClient } from '../../src/http/web-client.js';
import { registerClientDiscoveryRoutes } from '../../src/http/client-discovery-routes.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { nativeGuid } from '../../src/users/native.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

test('Prometheus collection follows the startup setting and never labels requests with user input', async t => {
  for (const enabled of [false, true]) {
    const configuration = { IsStartupWizardCompleted: true, EnableMetrics: enabled };
    const application = await createApplication(testDouble<import('../../src/http/application.js').ApplicationServices>({
      baseUrl: '/media', configuration, authentication: { authenticate: async () => ({}) },
    }));
    const server = createServer(application.handler);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(async () => { application.beginClose(); await application.drainRequests(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
    const origin = `http://127.0.0.1:${listeningPort(server)}`;
    configuration.EnableMetrics = !enabled;
    const endpoint = origin + '/media/metrics';
    assert.equal((await fetch(origin + '/metrics', { redirect: 'manual' })).status, 302);
    assert.equal((await fetch(origin + '/media/private-name?api_key=private-token')).status, 404);
    const response = await fetch(endpoint);
    assert.equal(response.status, enabled ? 200 : 404);
    if (!enabled) continue;
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/u);
    const body = await response.text();
    assert.match(body, /^# HELP http_requests_in_progress /mu);
    assert.match(body, /^http_requests_received_total\{method="GET",code="404"\} 1$/mu);
    assert.match(body, /^http_request_duration_seconds_bucket\{le="\+Inf"\} 2$/mu);
    assert.match(body, /^http_request_duration_seconds_count 2$/mu);
    assert.match(body, /^process_resident_memory_bytes [1-9]\d+$/mu);
    assert.doesNotMatch(body, /private-name|private-token/u);
    const head = await fetch(endpoint, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 405);
  }
});

test('the offline API reference uses the live route table and combines both login formats', async t => {
  const application = await createApplication(testDouble<import('../../src/http/application.js').ApplicationServices>({
    baseUrl: '/media', configuration: { IsStartupWizardCompleted: true }, authentication: {}, images: {}, liveTvSources: {}, playback: {},
  }));
  const server = createServer(application.handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { application.beginClose(); await application.drainRequests(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${listeningPort(server)}/media/api-docs`;
  for (const suffix of ['/swagger', '/redoc/']) {
    const response = await fetch(origin + suffix);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/u);
    const html = await response.text();
    assert.match(html, /href="\.\.\/openapi\.json"/u);
    assert.match(html, /POST \/Users\/AuthenticateByName/u);
    assert.match(html, /GET \/System\/Info\/Public/u);
    assert.match(html, /QueryResultBaseItemDto/u);
  }
  const response = await fetch(origin + '/openapi.json');
  assert.equal(response.status, 200);
  const spec = await response.json() as ReturnType<typeof import('../../src/http/api-docs.js').apiDocument>;
  assert.equal(spec.openapi, '3.0.3');
  assert.deepEqual(spec.servers, [{ url: '/media' }]);
  assert.ok(!spec.paths['/metrics']);
  const login = spec.paths['/Users/AuthenticateByName'].post;
  assert.deepEqual(login.security, []);
  assert.deepEqual(Object.keys(login.requestBody!.content), ['application/json', 'application/x-www-form-urlencoded']);
  const schemas = spec.components.schemas;
  assert.equal(login.responses['200'].content?.['application/json'].schema.$ref, '#/components/schemas/AuthenticationResult');
  assert.equal(schemas.AuthenticationResult.properties?.User.$ref, '#/components/schemas/UserDto');
  const items = spec.paths['/Items'].get;
  assert.equal(items.parameters.find(entry => entry.name === 'limit')?.schema.type, 'integer');
  assert.equal(items.parameters.find(entry => entry.name === 'canEditItems')?.schema.type, 'boolean');
  assert.equal(items.responses['200'].content?.['application/json'].schema.$ref, '#/components/schemas/QueryResultBaseItemDto');
  assert.equal(schemas.QueryResultBaseItemDto.properties?.Items.items?.$ref, '#/components/schemas/BaseItemDto');
  assert.equal(schemas.BaseItemDto.properties?.RunTimeTicks.format, 'int64');
  assert.equal(schemas.ChapterInfo.properties?.ImageTag.type, 'string');
  assert.equal(schemas.ChapterInfo.properties?.ChapterIndex.format, 'int32');
  assert.equal(schemas.ChapterInfo.properties?.MarkerType.type, 'string');
  assert.equal(schemas.MediaSourceInfo.properties?.DirectStreamUrl.type, 'string');
  assert.equal(spec.components.securitySchemes.EmbyApiKey.name, 'api_key');
  const stream = spec.paths['/Videos/{itemId}/stream.{container}'].get;
  assert.ok(stream.security.some(option => 'EmbyApiKey' in option));
  assert.equal(stream.responses['206'].content?.['application/octet-stream'].schema.format, 'binary');
  assert.ok(stream.responses['416']);
  const original = spec.paths['/Videos/{itemId}/original.{container}'];
  assert.ok(original.get.security.some(option => 'EmbyApiKey' in option));
  assert.ok(original.get.security.every(option => Object.keys(option).length > 0));
  assert.equal(original.get.responses['206'].content?.['application/octet-stream'].schema.format, 'binary');
  assert.equal(original.head.responses['206'].content, undefined);
  assert.ok(spec.paths['/Videos/{itemId}/original'].get.responses['416']);
  assert.equal(schemas.UserConfiguration.properties?.ResumeRewindSeconds.type, 'integer');
  assert.equal(schemas.LibraryOptions.properties?.MinResumePct.type, 'integer');
  assert.equal(schemas.LibraryOptions.properties?.ExcludeFromSearch.type, 'boolean');
  assert.equal(schemas.UserPolicy.properties?.IsTagBlockingModeInclusive.type, 'boolean');
  assert.equal(schemas.DeleteInfo.properties?.Paths.items?.type, 'string');
  assert.equal(spec.paths['/LiveTv/ListingProviders/Available'].get.responses['200'].content?.['application/json'].schema.type, 'array');
  assert.ok(spec.paths['/LiveTv/TunerHosts/Default/{type}'].get.responses['404']);
  for (const path of ['/LiveTv/TunerHosts', '/LiveTv/ListingProviders']) {
    assert.equal(spec.paths[path].get.responses['200'].content?.['application/json'].schema.type, 'array');
    assert.ok(spec.paths[path + '/Delete'].post.responses['204']);
  }
  assert.ok(spec.paths['/Items/Delete'].post.responses['204']);
  assert.ok(spec.paths['/Items/{itemId}/Images/{imageType}/Delete'].post.responses['204']);
  const singleDelete = spec.paths['/Items/{itemId}/Delete'].post;
  assert.ok(singleDelete.responses['204']);
  assert.equal(singleDelete.parameters.find(entry => entry.in === 'path')?.name, 'itemId');
  assert.equal(singleDelete.parameters.some(entry => entry.name === 'ids'), false);
  const image = spec.paths['/Items/{itemId}/Images/{imageType}/{imageIndex}'].get;
  assert.equal(image.responses['200'].content?.['application/octet-stream'].schema.format, 'binary');
  assert.equal(image.parameters.find(entry => entry.name === 'imageType')?.schema.$ref, '#/components/schemas/ImageType');
  assert.equal(image.parameters.find(entry => entry.name === 'imageIndex')?.schema.format, 'int32');
  assert.equal(schemas.CreateUserByName.properties?.UserCopyOptions.items?.$ref, '#/components/schemas/UserCopyOption');
  assert.equal(spec.paths['/Users/{userId}/HomeSections/Delete'].post.requestBody?.content['application/json'].schema.$ref,
    '#/components/schemas/HomeSectionChange');
  const section = spec.paths['/Users/{userId}/Sections/{sectionId}/Items'].get;
  assert.equal(section.parameters.find(entry => entry.name === 'sectionId')?.schema.type, 'string');
  assert.equal(section.parameters.find(entry => entry.name === 'randomSeed')?.schema.format, 'int32');
  assert.equal(section.responses['200'].content?.['application/json'].schema.$ref, '#/components/schemas/QueryResultBaseItemDto');
  const ids = Object.values(spec.paths).flatMap(path => Object.values(path).map(operation => operation.operationId));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(spec.paths['/Users/{userId}/Configuration/Partial'].post.responses['204'].content, undefined);
  for (const match of JSON.stringify(spec).matchAll(/"#\/components\/schemas\/(\w+)"/gu)) assert.ok(schemas[match[1]], match[1]);
  assert.deepEqual(spec.paths['/System/Configuration'].get.security, [{ MediaBrowser: [] }]);
  for (const registration of application.implementedRoutes) {
    const [method, path] = registration.split(' ');
    assert.ok(spec.paths[path]?.[method.toLowerCase()], registration);
  }
});

test('a bundled Web client shares the API base, worker isolation and single-range delivery without exposing host files', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mm-web-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const webClientDirectory = path.join(root, 'dist');
  assert.equal(await loadWebClient(undefined, root), undefined);
  await writeFile(path.join(root, 'release.json'), '{}');
  await assert.rejects(loadWebClient(undefined, root), /bundled Web Client is missing/);
  await assert.rejects(loadWebClient(webClientDirectory, root), { code: 'ENOENT' });
  await mkdir(path.join(webClientDirectory, 'assets'), { recursive: true });
  const index = '<!doctype html><title>MediaManager</title><script src="./assets/test.js"></script>';
  for (const [file, body] of Object.entries({ 'index.html': index, 'sw.js': 'self.skipWaiting()', 'manifest.webmanifest': '{}',
    'assets/test.js': 'self.loaded = true;', 'assets/engine.wasm': '01234567', '.env': 'private' })) {
    await writeFile(path.join(webClientDirectory, file), body);
  }
  const app = await createApplication(testDouble<import('../../src/http/application.js').ApplicationServices>({
    webClientDirectory, baseUrl: '/media', configuration: { IsStartupWizardCompleted: false },
    authentication: { authenticate: async () => ({}) },
  }));
  const server = createServer(app.handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { app.beginClose(); await app.drainRequests(); await new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + listeningPort(server) + '/media/web/';
  const navigation = await new Promise<string>((resolve, reject) => {
    get(base, { headers: { Accept: 'text/html,application/xhtml+xml', 'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document' } }, response => resolve(text(response))).on('error', reject);
  });
  assert.equal(navigation, index);
  const page = await fetch(base + 'index.html');
  assert.equal(await page.text(), index);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal((await fetch(base, { headers: { Accept: 'application/json' } }).then(r => r.json())).StartupWizardCompleted, false);
  const worker = await fetch(base + 'sw.js', { method: 'HEAD', headers: { 'User-Agent': 'Chrome/134' } });
  assert.equal(worker.headers.get('cross-origin-embedder-policy'), 'credentialless');
  assert.match(worker.headers.get('content-type')!, /javascript/);
  assert.equal(await worker.text(), '');
  const part = await fetch(base + 'assets/engine.wasm', { headers: { Range: 'bytes=3-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-type'), 'application/wasm');
  assert.equal(await part.text(), '345');
  assert.equal((await fetch(base + 'assets/engine.wasm', { headers: { Range: 'bytes=99-' } })).status, 416);
  assert.equal((await fetch(base + 'index.html', { headers: { 'If-None-Match': page.headers.get('etag')! } })).status, 304);
  for (const suffix of ['.env', 'assets/%2e%2e%5c.env', 'assets/%2F.env', 'assets/nothing.js', 'release.json'])
    assert.equal((await fetch(base + suffix)).status, 404);
  assert.equal((await fetch(base + 'sw.js', { method: 'POST' })).status, 405);
});

test('the configured Web entry redirects GET and HEAD only to the operator-supplied client URL', async t => {
  const client = 'https://web.example/client/index.html?theme=dark#login';
  const application = await createApplication(testDouble<NonNullable<import('../../src/http/application.js').ApplicationServices>>({ baseUrl: '/media', webClientUrl: client,
    configuration: { IsStartupWizardCompleted: true }, authentication: testDouble<NonNullable<NonNullable<Parameters<typeof createApplication>[0]>['authentication']>>({ authenticate: async () => ({}) }) }));
  const server = createServer(application.handler);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { application.beginClose(); await application.drainRequests(); await new Promise<Error | undefined>(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  for (const prefix of ['', '/emby', '/mediabrowser']) for (const entry of ['/web', '/web/']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${origin}/media${prefix}${entry}?ApiKey=private&returnUrl=ignored`,
        { method, redirect: 'manual', headers: { Host: 'incoming.example', 'X-Forwarded-Host': 'other.example' } });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), client);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(await response.text(), '');
    }
  }
  for (const webClientUrl of ['relative/path', 'file:///local/index.html', 'https://name:password@web.example']) {
    assert.throws(() => registerClientDiscoveryRoutes(() => {}, testDouble<NonNullable<Parameters<typeof registerClientDiscoveryRoutes>[1]>>({ webClientUrl })), /MEDIAMANAGER_WEB_CLIENT_URL/u);
  }
});

// Transport shapes are taken from the designated Jellyfin client and the
// official Emby Web 26.0.37 ApiClient/ConnectionManager. This is an HTTP consumer,
// not a claim that the complete Emby UI has run.
for (const baseUrl of ['', '/media']) test(`Jellyfin and Emby auth/info coexist with the native legacy switch disabled at ${baseUrl || '/'}`, {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-client-auth-')));
  const configuration = { IsStartupWizardCompleted: false, EnableLegacyAuthorization: false,
    ServerName: 'Jellyfin and Emby library', UICulture: 'en-US' };
  const errors: Array<{ message: unknown; status: unknown }> = [] as { message: unknown; status: unknown; }[], secrets = new Set([process.env.MEDIAMANAGER_TEST_POSTGRES].filter(value => value !== undefined));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>, socket: InstanceType<typeof WebSocket>;
  t.after(async () => {
    const failures = [];
    for (const action of [async () => {
      if (socket && socket.readyState !== WebSocket.CLOSED) { const closed = once(socket, 'close'); socket.terminate(); await closed; }
    }, () => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(directory), await realpath(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('mediamanager-client-auth-'));
      await rm(directory, { recursive: true, force: true });
    }]) try { await action(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Client authentication cleanup failed.');
  });
  try {
    await mkdir(path.join(directory, 'config'));
    await writeFile(path.join(directory, 'config/system.xml'), '<ServerConfiguration><IsStartupWizardCompleted>false</IsStartupWizardCompleted><EnableLegacyAuthorization>false</EnableLegacyAuthorization></ServerConfiguration>');
    database = await createPostgresTestDatabase(null, 'client_auth_info');
    runtime = await createTestRuntime({ database, configuration, networkConfiguration: { BaseUrl: baseUrl, EnablePublishedServerUriByRequest: true }, programDataPath: path.join(directory, 'data'),
      configurationDirectoryPath: path.join(directory, 'config'), serverId: randomUUID().replaceAll('-', ''),
      onError: error => errors.push({ message: failureProperty(error, 'message'), status: failureProperty(error, 'status') }) });
    const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
    const request = async (route: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: {}; body?: string } = {}) => {
      const response = await fetch(`${origin}${baseUrl}${route}`, { method, headers, body });
      assert.match(response.headers.get('x-response-time-ms') ?? '', /^\d+(?:\.\d+)?$/u);
      const text = await response.text();
      return { status: response.status, type: response.headers.get('content-type'), text,
        body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
    };
    const jellyfin = (token?: string) => ({ Authorization: `MediaBrowser Client="Jellyfin Web", Device="Browser", DeviceId="jellyfin-device", Version="13.0.0"${token ? `, Token="${token}"` : ''}` });
    for (const method of ['GET', 'HEAD']) {
      const initial = await fetch(`${origin}${baseUrl}/`, { method, redirect: 'manual' });
      assert.equal(initial.status, 302);
      assert.equal(initial.headers.get('location'), 'web/');
      for (const prefix of ['', '/emby', '/mediabrowser']) {
        const info = await request(`${prefix}/System/Info/Public`);
        for (const entry of ['/web', '/web/']) {
          const result = await fetch(`${origin}${baseUrl}${prefix}${entry}`, { method, redirect: 'manual' });
          assert.equal(result.status, 200);
          assert.equal(result.headers.get('location'), null);
          assert.equal(result.headers.get('content-type'), info.type);
          assert.match(result.headers.get('vary')!, /X-Emby-Client/iu);
          if (method === 'HEAD') assert.equal(await result.text(), '');
          else assert.deepEqual(await result.json(), info.body);
        }
      }
    }
    const publicHead = await fetch(`${origin}${baseUrl}/System/Info/Public`, { method: 'HEAD' });
    assert.equal(publicHead.status, 405);
    assert.equal(publicHead.headers.get('allow'), 'GET');
    assert.equal((await request('/Startup/User')).status, 200);
    const password = randomUUID(); secrets.add(password);
    const username = 'Dual client reader';
    const user = await runtime.users.createUser({ Name: username, Password: password });
    const login = await request('/Users/AuthenticateByName', { method: 'POST', headers: {
      ...jellyfin(), 'Content-Type': 'application/json', Accept: 'application/json',
    }, body: JSON.stringify({ Username: username, Pw: password }) });
    assert.equal(login.status, 200);
    assert.equal(login.body.User.Policy.IsAdministrator, false);
    secrets.add(login.body.AccessToken);
    assert.equal((await request('/Startup/Complete', { method: 'POST' })).status, 204);
    assert.equal(configuration.EnableLegacyAuthorization, false);
    const fields = new URLSearchParams({ 'X-Emby-Client': 'Emby Web', 'X-Emby-Device-Name': 'Browser / desktop',
      'X-Emby-Device-Id': 'emby-device', 'X-Emby-Client-Version': '26.0.37', 'X-Emby-Language': 'en-US' });
    const embyLogin = await request(`/emby/Users/authenticatebyname?${fields}`, { method: 'POST', headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Accept: 'application/json',
    }, body: new URLSearchParams({ Username: username, Pw: password }).toString() });
    assert.equal(embyLogin.status, 200);
    secrets.add(embyLogin.body.AccessToken);
    assert.equal(embyLogin.body.User.Id, login.body.User.Id);
    fields.set('X-Emby-Token', embyLogin.body.AccessToken);
    const nativeInfo = await request('/System/Info', { headers: jellyfin(login.body.AccessToken) });
    const embyInfo = await request(`/emby/System/Info?${fields}`);
    assert.equal(nativeInfo.status, 200); assert.equal(embyInfo.status, 200);
    assert.equal(nativeInfo.body.Version, '13.0.0');
    assert.ok(!Object.hasOwn(nativeInfo.body, 'HttpServerPortNumber'));
    assert.deepEqual(embyInfo.body, { ...nativeInfo.body, Version: '4.9.5.0',
      HttpServerPortNumber: Number(new URL(origin).port), HttpsPortNumber: runtime.networkHost.httpsPort });
    assert.equal(embyInfo.body.ServerName, configuration.ServerName);
    assert.equal(embyInfo.body.ProductName, 'MediaManager');
    assert.equal(embyInfo.body.LocalAddress, `${origin}${baseUrl}`);
    for (const prefix of ['', '/emby', '/mediabrowser', '/EMBY']) {
      const publicInfo = await request(`${prefix}/System/Info/Public`);
      assert.equal(publicInfo.status, 200);
      assert.equal(publicInfo.body.Id, runtime.serverId);
      assert.equal(publicInfo.body.ServerName, configuration.ServerName);
      assert.equal(publicInfo.body.OperatingSystem, '');
      assert.equal(publicInfo.body.Version, prefix ? '4.9.5.0' : '13.0.0');
      assert.equal((await request(`${prefix}/System/Info/Public`, { headers: jellyfin() })).body.Version, '13.0.0');
      const anonymous = await request(`${prefix}/System/Info`, { headers: { Accept: 'application/json' } });
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.text, prefix ? 'Access token is invalid or expired.' : '');
      if (prefix) assert.match(anonymous.type!, /^text\/plain/u);
      assert.equal((await request(`${prefix}/System/Info?api_key=${encodeURIComponent(embyLogin.body.AccessToken)}`)).status, 200);
      assert.equal((await request(`${prefix}/System/Info?X-Emby-Token=invalid-client-token`)).status, 401);
      const header = { 'X-Emby-Authorization': `Emby Client="Emby Web", Device="Browser", DeviceId="emby-device", Version="26.0.37", Token="${embyLogin.body.AccessToken}"` };
      const headerInfo = await request(`${prefix}/System/Info`, { headers: header });
      assert.equal(headerInfo.status, 200);
      assert.equal(headerInfo.body.Version, '4.9.5.0');
      for (const asset of ['manifest.json', 'index.html', 'strings/en-US.json']) {
        const resource = await request(`${prefix}/web/${asset}`);
        assert.equal(resource.status, 200);
        assert.ok(resource.text.includes('MediaManager'));
        assert.equal(resource.text.toLowerCase().includes('jellyfin'), false);
        assert.equal((await request(`${prefix}/web/${asset}`, { method: 'HEAD' })).text, '');
        if (asset === 'manifest.json') assert.equal(new URL(resource.body.start_url,
          `${origin}${baseUrl}${prefix}/web/manifest.json`).pathname, `${baseUrl}${prefix}/web/index.html`);
      }
    }
    assert.equal((await request('/System/Info/Public?X-Emby-Client=Emby%20Web')).body.Version, '4.9.5.0');
    assert.equal((await request('/System/Info/Public', { headers: { 'X-Emby-Client': 'Emby Web' } })).body.Version, '4.9.5.0');
    assert.equal((await request(`/System/Info?api_key=${encodeURIComponent(embyLogin.body.AccessToken)}`)).body.Version, '4.9.5.0');
    assert.equal((await request(`/emby/System/Info?${fields}`, { headers: jellyfin(login.body.AccessToken) })).body.Version, '13.0.0');
    assert.equal((await request('/emby/System/Info?X-Emby-Token=invalid-query-token', {
      headers: jellyfin(login.body.AccessToken),
    })).status, 200, 'An explicit valid Jellyfin token retains precedence.');
    const invalidJellyfin = await request(`/emby/System/Info?${fields}`, { headers: jellyfin('invalid-header-token') });
    assert.equal(invalidJellyfin.status, 401); assert.equal(invalidJellyfin.text, '');
    const capabilitiesUrl = `/emby/Sessions/Capabilities/Full?${fields}`;
    const commands = ['RefreshMediaSource', 'TriggerTranscodingFallback', 'SetSubtitleOffset', 'SetPlaybackRate', 'PluginAction'];
    const capabilities = JSON.stringify({ PlayableMediaTypes: ['Audio', 'Video'], SupportedCommands: commands, SupportsMediaControl: true });
    const plain = { 'Content-Type': 'text/plain; charset=UTF-8' };
    assert.equal((await request(capabilitiesUrl, { method: 'POST', headers: plain, body: capabilities })).status, 415);
    assert.equal((await request(capabilitiesUrl + '&reqformat=json', { method: 'POST', headers: plain, body: capabilities })).status, 204);
    assert.equal((await request(capabilitiesUrl + '&reqformat=xml', { method: 'POST', headers: plain, body: capabilities })).status, 415);
    assert.equal((await request(capabilitiesUrl + '&reqformat=json', { method: 'POST', headers: {
      ...plain, ...jellyfin(login.body.AccessToken),
    }, body: capabilities })).status, 415, 'An explicit Jellyfin client retains its native media type contract.');
    assert.equal((await request(capabilitiesUrl + '&reqformat=json', { method: 'POST', headers: plain, body: '{' })).status, 400);
    assert.equal((await request(capabilitiesUrl + '&reqformat=json', { method: 'POST', headers: plain,
      body: JSON.stringify({ SupportsMediaControl: 'invalid' }) })).status, 400, 'Emby representation selection preserves typed model validation.');
    const sessionList = await request(`/emby/Sessions?${fields}`);
    assert.equal(sessionList.status, 200);
    const session = sessionList.body.find((session: { Id: unknown }) => session.Id === embyLogin.body.SessionInfo.Id);
    assert.deepEqual(session.SupportedCommands, commands);
    const rejected = await request('/Sessions/Capabilities/Full', { method: 'POST', headers: {
      ...jellyfin(login.body.AccessToken), 'Content-Type': 'application/json',
    }, body: capabilities });
    assert.equal(rejected.status, 400, 'The native Jellyfin enum contract remains closed.');
    assert.equal((await request(`/Sessions/${login.body.SessionInfo.Id}/Command`, { method: 'POST', headers: {
      ...jellyfin(login.body.AccessToken), 'Content-Type': 'application/json',
    }, body: JSON.stringify({ Name: 'PluginAction', Arguments: {} }) })).status, 400);
    const embyItems = (native: { Items: Record<string, unknown>[]; TotalRecordCount: number; StartIndex: number }) => {
      const { StartIndex, ...expected } = native;
      assert.equal(StartIndex, 0, 'Jellyfin includes the page origin on both item endpoints.');
      // The empty library still exposes the manual playlists root. Jellyfin
      // emits native placeholders, unlike Emby containers (run 51906270404).
      expected.Items = native.Items.map(item => {
        if (item.Type !== 'ManualPlaylistsFolder') return item;
        const { MediaType, ChannelId, ...folder } = item;
        assert.equal(MediaType, 'Unknown');
        assert.equal(ChannelId, null);
        assert.equal(folder.IsFolder, true);
        return folder;
      });
      return expected;
    };
    for (const action of ['Items?Recursive=true', 'Items/Resume?MediaTypes=Video',
      ...['true', 'false', 'invalid'].map(value => `Items/Resume?MediaTypes=Video&Recursive=${value}`)]) {
      const response = await request(`/emby/Users/${user.Id}/${action}&${fields}`);
      const nativeResponse = await request(`/Users/${user.Id}/${action}`, { headers: jellyfin(login.body.AccessToken) });
      assert.equal(response.status, 200, 'Client authentication metadata must not become an item filter.');
      assert.equal(nativeResponse.status, 200);
      assert.deepEqual(response.body, embyItems(nativeResponse.body));
    }
    for (const action of ['Items?Recursive=true', 'Items/Resume?MediaTypes=Video']) {
      const bound = await request(`/Users/${user.Id}/${action}&Fields=Path`, { headers: jellyfin(login.body.AccessToken) });
      assert.equal(bound.status, 200);
      for (const headers of [jellyfin(login.body.AccessToken), { 'X-Emby-Token': embyLogin.body.AccessToken, 'X-Emby-Client': 'Emby Web' }]) {
        const unbound = await request(`/Users/${user.Id}/${action}&Fields=BasicSyncInfo,Path,UnknownClientField`, { headers });
        assert.equal(unbound.status, 200);
        const expected = fixtureValue(headers, 'X-Emby-Client') ? embyItems(bound.body) : bound.body;
        assert.deepEqual(unbound.body, expected, 'Unknown enum fields do not hide a valid requested field.');
      }
    }
    const devices = await runtime.store.run(db => db.rows('Devices', { where: { UserId: nativeGuid(user.Id) } }));
    assert.equal(devices.length, 2);
    const emby = devices.find(device => device.DeviceId === 'emby-device');
    assert.equal(emby!.AppName, 'Emby Web'); assert.equal(emby!.AppVersion, '26.0.37');
    assert.equal(emby!.DeviceName, 'Browser / desktop');
    assert.ok(devices.some(device => device.DeviceId === 'jellyfin-device' && device.AppName === 'Jellyfin Web'));
    const received: Array<{ MessageType: string; Data: { Name: string ; Arguments: { Offset: string; }; } }> = [];
    socket = new WebSocket(`${origin.replace(/^http/u, 'ws')}${baseUrl}/emby?api_key=${encodeURIComponent(embyLogin.body.AccessToken)}&deviceId=emby-device`);
    socket.on('message', data => received.push(JSON.parse(String(data))));
    await once(socket, 'open');
    const readyDeadline = Date.now() + 10000;
    while (!received.some(message => message.MessageType === 'ForceKeepAlive')) {
      assert.ok(Date.now() < readyDeadline, 'The socket must finish authenticated session registration.');
      await delay(10);
    }
    for (const name of ['SetSubtitleOffset', 'PluginAction']) {
      const response = await request(`/emby/Sessions/${session.Id}/Command?${fields}&reqformat=json`, {
        method: 'POST', headers: plain, body: JSON.stringify({ Name: name, Arguments: { Offset: '1.25' } }),
      });
      assert.equal(response.status, 204);
      const deadline = Date.now() + 10000;
      let observation: ReturnType<typeof received.find>;
      while (!(observation = received.find(message => message.MessageType === 'GeneralCommand' && message.Data.Name === name))) {
        assert.ok(Date.now() < deadline, 'The real socket must receive the unchanged Emby command.');
        await delay(10);
      }
      const message = observation.Data;
      assert.equal(message.Name, name); assert.deepEqual(message.Arguments, { Offset: '1.25' });
    }
    assert.ok(received.some(message => message.MessageType === 'ForceKeepAlive'));
  } catch (error) {
    let message = failureProperty(error, 'message');
    for (const secret of secrets) if (secret) message = (message as string).replaceAll(secret, '[credential redacted]');
    throw new Error((message as undefined | string));
  }
});
