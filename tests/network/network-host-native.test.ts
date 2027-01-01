import { fixtureField, fixtureObject, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';

import type { IncomingHttpHeaders } from 'node:http';
import type { Server } from 'node:net';
import { TLSSocket } from 'node:tls';
import { failureProperty } from '../../src/core/operation-failure.js';

import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createServer as createTcpServer, connect as connectTcp } from 'node:net';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { once } from 'node:events';
import { NetworkHost, type BoundListener } from '../../src/network/host.js';
import { NetworkService } from '../../src/network/network-service.js';
import { ServerConfigurationStore } from '../../src/core/server-configuration-store.js';
import { NamedConfigurationStore } from '../../src/core/named-configuration-store.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { readConfigurationFile, writeConfigurationFile } from '../../src/core/configuration-file.js';
import { createApplication } from '../../src/http/application.js';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import { currentNetworkListeners, type ListenerResponse } from './network-listener-current.ts';
import { configurationJson } from '../core/fixtures/configuration/observations.mts';
import { parseLosslessJson } from '../../src/core/json.js';
import { namedError, namedHash } from '../core/named-configuration-current.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { describeFile } from '../../tools/validation/inventory.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const settings = { skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 300000 };
const listenerCapture = declareFileTestResource('native-network-listener-capture', { enabled: !settings.skip });
const nativeCallback = <Result>(operation: (arg: test.TestContext) => Result) => (t: import('node:test').TestContext) => listenerCapture.run(() => operation(t), { signal: t.signal });
const payload = (value: unknown): unknown => value == null || typeof value !== 'object' ? value : Array.isArray(value) ? value.map(payload)
  : Object.fromEntries(Object.getOwnPropertyNames(value).filter(name => !(value instanceof Error && ['name', 'stack'].includes(name)))
    .map(name => [name, payload(Reflect.get(value, name))] as const));
const bytesValue = (bytes: Buffer) => ({ bytes: bytes.length, sha256: namedHash(bytes), base64: bytes.toString('base64') });
const mime = (value: string | null | undefined) => value?.split(';')[0].toLowerCase();
const header = (wire: ListenerResponse, name: string) => Object.entries(wire.headers ?? {})
  .find(([key]) => key.toLowerCase() === name)?.[1]?.[0] ?? null;
const snapshotValue = (value: null | import('../../src/core/configuration-contract.js').ConfigurationValues) =>
  fixtureObject(parseLosslessJson(configurationJson(value)));

interface ListenerRelease {
  scheme: BoundListener['scheme'];
  address: string;
  port: number | undefined;
  connected: boolean;
  connectionFailure: ReturnType<typeof namedError> | null;
  rebound: boolean;
  failures?: ReturnType<typeof namedError>[];
}

interface NetworkFixtureSnapshot {
  label: string;
  captured: { HttpPort: NetworkHost['httpPort']; HttpsPort: NetworkHost['httpsPort'] };
  ListenWithHttps: boolean;
  HasPendingRestart: boolean;
  configuration: ReturnType<typeof snapshotValue>;
  system: ReturnType<typeof snapshotValue>;
  localUrl: ReturnType<NetworkService['getLocalApiUrl']>;
  files: Record<string, ReturnType<typeof bytesValue> & { filename: string; value: ReturnType<typeof snapshotValue> }>;
}

type CapturedListeners = Awaited<ReturnType<typeof currentNetworkListeners>>;
type WireState = { report: { requests: unknown[] }; signal: AbortSignal; captured: CapturedListeners };

async function closeServer(server: Server | undefined) {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function ports() {
  const servers = [] as Server[], errors = [], selected: Array<number> = [];
  try {
    for (let index = 0; index < 3; index++) {
      const server = createTcpServer(); servers.push(server);
      const listening = once(server, 'listening'); server.listen(0, '127.0.0.1'); await listening;
      selected.push(listeningPort(server));
    }
  } catch (error) { errors.push(error); }
  finally { for (const server of servers) try { await closeServer(server); } catch (error) { errors.push(error); } }
  if (errors.length) throw new AggregateError(errors, 'Controlled listener input ports could not be prepared.', { cause: errors[0] });
  return selected;
}

async function released(entry: BoundListener, report: { release: ListenerRelease[] }) {
  const { address, scheme } = entry, port = requireFixture(entry.port, 'bound listener port');
  const observation: ListenerRelease = { scheme, address, port, connected: false, connectionFailure: null, rebound: false };
  report.release.push(observation);
  let socket: ReturnType<typeof connectTcp> | undefined, rebound: ReturnType<typeof createTcpServer> | undefined;
  const errors = [];
  try {
    await new Promise<void>(resolve => {
      socket = connectTcp({ host: address, port });
      socket.once('connect', () => { observation.connected = true; resolve(); });
      socket.once('error', error => { observation.connectionFailure = namedError(error); resolve(); });
    });
    assert.equal(observation.connected, false); assert.ok(observation.connectionFailure);
    rebound = createTcpServer();
    const listening = once(rebound, 'listening'); rebound.listen(port, address); await listening;
    observation.rebound = true;
  } catch (error) { errors.push(error); }
  finally {
    if (socket) try {
      const closed = socket.closed ? Promise.resolve() : new Promise<void>(resolve => socket!.once('close', resolve)); socket.destroy(); await closed;
    } catch (error) { errors.push(error); }
    try { await closeServer(rebound); } catch (error) { errors.push(error); }
    observation.failures = errors.map(namedError);
  }
  if (errors.length) throw new AggregateError(errors, 'The actual listener endpoint was not completely released.', { cause: errors[0] });
}

async function fixture(t: import('node:test').TestContext, label: string, httpPort: number, httpsPort: number, { enableHttps = true, requireHttps = true }: { enableHttps?: boolean; requireHttps?: boolean } = {}) {
  const captured = await currentNetworkListeners({ signal: t.signal });
  const root = path.join(captured.output, 'production-host-' + label); await fs.mkdir(root);
  const initialReport = { schemaVersion: 1, scope: 'Partial production Node NetworkService/NetworkHost, real Server/Named stores and Local metadata I/O, createApplication and controlled administrator authorization. Actual HTTP/TLS, XML and resource ownership. No PostgreSQL, full Runtime/FindParts/FFmpeg/UDP, real authentication graph or whole Native server claim.',
    nativeCapture: captured.output, requests: [] as unknown[], states: [] as NetworkFixtureSnapshot[],
    diagnostics: [] as unknown[], diagnosticValidationFailures: [] as ReturnType<typeof namedError>[],
    release: [] as ListenerRelease[],
    cleanup: [] as Array<{ owner: string; completed: boolean } | { owner: string; error: ReturnType<typeof namedError> }>,
    phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    originalsAfter?: Awaited<ReturnType<typeof describeFile>>[];
    cleanupFailures?: ReturnType<typeof namedError>[];
    failure?: ReturnType<typeof namedError>;
    nativeReferences?: unknown;
    startupResource?: unknown;
    occupiedInput?: unknown;
    startupFailure?: ReturnType<typeof namedError>;
    failedListeners?: unknown;
    failureBoundary?: string;
  } = initialReport;
  const owners: {
    storage?: Awaited<ReturnType<typeof localStateStorage>>;
    network?: NetworkService;
    host?: NetworkHost;
    named?: NamedConfigurationStore;
    server?: ServerConfigurationStore;
    application?: Awaited<ReturnType<typeof createApplication>>;
    expectedDiagnostic?: unknown;
  } = {};
  const diagnose = (source: string) => (error: unknown, detail?: unknown) => {
    const request = fixtureField(detail, 'request'), phase = fixtureField(detail, 'phase');
    const method = fixtureField(request, 'method'), url = fixtureField(request, 'url');
    report.diagnostics.push({ source, error: namedError(error), comparisonPayload: payload(error),
      context: { phase, filename: fixtureField(detail, 'filename'),
        request: request ? { method, url, headers: fixtureField(request, 'headers') } : null } });
    try {
      assert.ok(owners.expectedDiagnostic);
      assert.deepEqual(payload(error), payload(owners.expectedDiagnostic));
      if (source === 'http') {
        assert.equal(phase, 'action'); assert.equal(method, 'POST');
        assert.equal(url, '/a/System/Configuration/network');
      } else assert.equal(source, 'server-configuration-event');
    } catch (failure) { report.diagnosticValidationFailures.push(namedError(failure)); }
  };
  t.after(async () => {
    const errors: unknown[] = [];
    const attempt = async (owner: string, operation: () => unknown) => {
      try { await operation(); report.cleanup.push({ owner, completed: true }); }
      catch (error) { report.cleanup.push({ owner, error: namedError(error) }); errors.push(error); }
    };
    await attempt('application-admission', () => owners.application?.beginClose());
    await attempt('application-requests', () => owners.application?.drainRequests());
    await attempt('websocket-owner', () => owners.application?.webSockets?.close());
    await attempt('named-store', () => owners.named?.close());
    await attempt('server-store', () => owners.server?.close());
    await attempt('network-host', () => owners.host?.close());
    if (owners.host) for (const entry of owners.host.listeners) {
      if (!entry.bound) continue;
      await attempt('released-' + entry.scheme, () => released(entry, report));
    }
    await attempt('network-service', () => owners.network?.close());
    await attempt('local-storage', () => owners.storage?.close());
    await attempt('original-native-certificate-bytes', async () => {
      report.originalsAfter = [];
      for (const original of requireFixture(captured.report.prepare, 'prepared native certificates').material) {
        const after = await describeFile(original.filename); report.originalsAfter.push(after);
        assert.equal(after.available, true); assert.equal(after.bytes, original.size); assert.equal(after.sha256, original.sha256);
      }
    });
    await attempt('diagnostic-ownership', () => assert.deepEqual(report.diagnosticValidationFailures, []));
    report.cleanupFailures = errors.map(namedError);
    try { await fs.writeFile(path.join(root, 'report.json'), configurationJson(report), { flag: 'wx' }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Network host component cleanup failed.', { cause: errors[0] });
  });
  try {
    const config = path.join(root, 'config'); await fs.mkdir(config);
    const programDataPath = path.join(root, 'data');
    const paths = { programDataPath, defaultMetadataPath: path.join(programDataPath, 'metadata'),
      metadataPath: path.join(programDataPath, 'metadata'), cachePath: path.join(programDataPath, 'cache') };
    const storage = owners.storage = await localStateStorage(root);
    const configuration = { ...defaultConfiguration('server'), UICulture: 'en-US', ServerName: 'Network host component',
      IsStartupWizardCompleted: true, IsPortAuthorized: true };
    const networkConfiguration = { ...defaultConfiguration('network'), BaseUrl: '/a', EnableIPv4: true, EnableIPv6: false,
      LocalNetworkAddresses: ['127.0.0.1'], KnownProxies: ['127.0.0.1'], AutoDiscovery: false,
      InternalHttpPort: httpPort, InternalHttpsPort: httpsPort, EnableHttps: enableHttps, RequireHttps: requireHttps,
      CertificatePath: captured.preparedCertificates.a.file.filename, CertificatePassword: captured.preparedCertificates.password };
    await writeConfigurationFile(path.join(config, 'system.xml'), 'server', configuration);
    await writeConfigurationFile(path.join(config, 'network.xml'), 'network', networkConfiguration);
    const server = owners.server = new ServerConfigurationStore({ configuration, configurationDirectoryPath: config,
      applicationPaths: paths, metadataFileSystem: storage.fileSystem, onError: diagnose('server-configuration-event') });
    await server.initialize();
    const named = owners.named = new NamedConfigurationStore({ configurationDirectoryPath: config, onError: diagnose('named-store') });
    await named.getConfiguration('network');
    const getNetworkConfiguration = () => requireFixture(named.getCurrentConfiguration('network'), 'initialized network configuration');
    const network = owners.network = new NetworkService({ getNetworkConfiguration, namedConfiguration: named,
      getApplicationHost: () => owners.host, getInterfaces: () => [{ address: '127.0.0.1', prefixLength: 8, name: 'lo', index: 1 }],
      logger: { error: diagnose('network-service') } });
    await network.initialize();
    const host = owners.host = new NetworkHost({ network, getNetworkConfiguration,
      getSystemConfiguration: () => server.configuration, configurationStore: server, namedConfiguration: named,
      onError: diagnose('network-host') });
    await host.initialize();
    const application = owners.application = await createApplication(testDouble<import('../../src/http/application.js').ApplicationServices>({
      get configuration() { return server.configuration; },
      getNetworkConfiguration, configurationStore: server, namedConfiguration: named, applicationPaths: paths,
      network, networkHost: host, baseUrl: host.baseUrl, serverId: 'network-host-component',
      getSmartApiUrl: request => network.getSmartApiUrl(request), onError: diagnose('http'),
      authentication: { async authenticate() { return { IsAuthenticated: true, IsAdministrator: true, IsApiKey: true }; }, authorize() {} } }));
    const snapshot = async (label: string) => {
      const current: NetworkFixtureSnapshot = { label, captured: { HttpPort: host.httpPort, HttpsPort: host.httpsPort },
        ListenWithHttps: host.listenWithHttps, HasPendingRestart: host.hasPendingRestart,
        configuration: snapshotValue(getNetworkConfiguration()), system: snapshotValue(server.configuration),
        localUrl: network.getLocalApiUrl('127.0.0.1'), files: {} };
      for (const [name, kind] of [['system.xml', 'server'], ['network.xml', 'network']] as const) {
        const filename = path.join(config, name), bytes = await fs.readFile(filename);
        current.files[name] = { filename, ...bytesValue(bytes), value: snapshotValue(await readConfigurationFile(filename, kind)) };
      }
      report.states.push(current); return current;
    };
    return { root, captured, report, signal: t.signal, named, network, host, application, snapshot,
      expectDiagnostic(error: unknown) { owners.expectedDiagnostic = error; } };
  } catch (error) { report.failure = namedError(error); throw error; }
}

async function wire(state: WireState, entry: BoundListener, route: string,
  { body, forwardedHttps = false }: { body?: unknown; forwardedHttps?: boolean } = {}) {
  const initialObservation = { scheme: entry.scheme, address: entry.address, port: entry.port, route, method: body === undefined ? 'GET' : 'POST',
    requestBody: body === undefined ? null : configurationJson(body), requestHeaders: { Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(forwardedHttps ? { 'X-Forwarded-Proto': 'https' } : {}) } };
  const observation: typeof initialObservation & {
    peer: (ReturnType<typeof bytesValue> & { authorized: boolean; authorizationError: ReturnType<typeof namedError> }) | null;
    contentType?: string;
    json?: ReturnType<typeof parseLosslessJson>;
    error?: ReturnType<typeof namedError>;
    status?: number;
    text?: string;
    headers?: IncomingHttpHeaders;
  } = { ...initialObservation, peer: null };
  state.report.requests.push(observation);
  try {
    await new Promise<void>((resolve, reject) => {
      const request = (entry.scheme === 'https' ? requestHttps : requestHttp)({ host: entry.address, port: requireFixture(entry.port, 'bound request listener port'), path: route,
        method: observation.method, headers: observation.requestHeaders, agent: false, rejectUnauthorized: false, servername: 'localhost', signal: state.signal }, response => {
        const chunks: Uint8Array<ArrayBufferLike>[] = []; response.on('data', bytes => chunks.push(bytes)); response.once('error', reject);
        response.once('end', () => {
          try {
            const bytes = Buffer.concat(chunks); Object.assign(observation, { status: response.statusCode, headers: response.headers,
              contentType: response.headers['content-type'], ...bytesValue(bytes), text: bytes.toString('utf8') });
            if (mime(observation.contentType!) === 'application/json' && bytes.length) observation.json = parseLosslessJson(bytes.toString());
            resolve();
          } catch (error) { reject(error); }
        });
      });
      request.once('error', reject);
      request.once('socket', socket => {
        if (entry.scheme !== 'https') return;
        if (!(socket instanceof TLSSocket)) { reject(new TypeError('Expected a real TLS socket.')); return; }
        socket.once('secureConnect', () => {
          const certificate = socket.getPeerCertificate();
          observation.peer = { ...bytesValue(certificate.raw),
            authorized: socket.authorized, authorizationError: namedError(socket.authorizationError) };
        });
      });
      if (observation.requestBody !== null) request.write(observation.requestBody);
      request.end();
    });
    if (entry.scheme === 'https') {
      const peer = requireFixture(observation.peer, 'TLS peer certificate');
      assert.equal(peer.sha256, state.captured.preparedCertificates.a.derSha256);
      assert.deepEqual(Buffer.from(peer.base64, 'base64'), await fs.readFile(state.captured.preparedCertificates.a.certificate.filename));
    }
    return observation;
  } catch (error) { observation.error = namedError(error); throw error; }
}

test('production host serves Native certificate A and preserves redirect, captured ports and a failed named-update save prefix', settings, nativeCallback(async (t) => {
  const [httpPort, httpsPort, nextPort] = await ports();
  const state = await fixture(t, 'wire-and-update', httpPort, httpsPort), { captured, report, host } = state;
  try {
    const nativeInitial = requireFixture(captured.native.cases.find(row => row.name === 'startup-required-redirect-survives-hot-disable'), 'native initial listener');
    const repeatInitial = requireFixture(captured.repeat.cases.find(row => row.name === nativeInitial.name), 'repeated native initial listener');
    const nativePrefix = requireFixture(captured.native.cases.find(row => row.name === 'port-and-missing-certificate-retain-saved-prefix'), 'native failed save');
    const repeatPrefix = requireFixture(captured.repeat.cases.find(row => row.name === nativePrefix.name), 'repeated native failed save');
    report.nativeReferences = { initial: nativeInitial, repeatInitial, failedPrefix: nativePrefix, repeatPrefix,
      boundary: 'The Node scenario composes the recorded startup-required redirect and fixed-port missing-certificate save-prefix contracts. Native prefix case RequireHttps=false; the Node POST uses TLS, so startup redirect does not alter that action. No unrecorded whole Native combination is claimed.' };
    await host.start(state.application);
    const http = host.listeners.find((entry: { scheme: string }) => entry.scheme === 'http'), https = host.listeners.find((entry: { scheme: string }) => entry.scheme === 'https');
    assert.ok(http?.bound); assert.ok(https?.bound);
    assert.equal(host.httpPort, httpPort); assert.equal(host.httpsPort, httpsPort);
    const build = await verifyNativeBuild(), resourcePath = 'Emby.Server.Implementations/Localization/Core/en-US.json';
    assert.equal(build.identitySha256, requireFixture(captured.report.build, 'native build descriptor').identitySha256);
    const manifest = JSON.parse(await fs.readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    const resource = await describeFile(path.join(build.root, 'source', resourcePath));
    assert.equal(resource.sha256, manifest.files.find((entry: { path: string }) => entry.path === resourcePath).sha256);
    const loading = JSON.parse(await fs.readFile(resource.filename, 'utf8')).StartupEmbyServerIsLoading;
    report.startupResource = { relative: resourcePath, original: resource, value: loading, boundary: 'Actual sealed Native en-US resource; Native listener fixture omits the startup-message gate.' };
    const blocked = await wire(state, https, '/a/System/Info');
    assert.equal(blocked.status, 503); assert.equal(mime(blocked.contentType!), 'text/html'); assert.equal(blocked.text, loading);
    assert.equal((await wire(state, https, '/a/System/Ping')).status, 200);
    host.completeStartup();
    const rawPath = '/a/System/Ping?source=listener%2Fraw&x=1';
    const redirect = await wire(state, http, rawPath);
    assert.equal(redirect.status, 307); assert.equal(redirect.headers!.location, 'https://127.0.0.1:' + httpsPort + rawPath);
    for (const row of [nativeInitial, repeatInitial]) {
      const original = requireFixture(row.probes.find(probe => probe.label === 'initial' && probe.address.startsWith('http:')), 'initial HTTP probe');
      assert.equal(redirect.status, original.ping.status);
      const nativeRedirect = new URL(requireFixture(header(original.ping, 'location'), 'native redirect location'));
      assert.equal(nativeRedirect.pathname + nativeRedirect.search, rawPath);
      assert.equal((await wire(state, http, '/a/System/Ping?forwarded=true', { forwardedHttps: true })).status, original.forwardedHttps.status);
    }
    const info = await wire(state, https, '/a/System/Info');
    assert.equal(info.status, 200); assert.equal((info.json! as Record<string, unknown>).WebSocketPortNumber, httpPort); assert.equal((info.json! as Record<string, unknown>).HasPendingRestart, false);
    for (const row of [nativeInitial, repeatInitial]) {
      const original = requireFixture(row.probes.find(probe => probe.label === 'initial' && probe.address.startsWith('https:')), 'initial HTTPS probe');
      assert.equal(info.status, original.info.status); assert.equal(mime(info.contentType!), mime(original.info.contentType));
      const systemInfo = requireFixture(original.info.json, 'native system info');
      assert.equal(systemInfo.WebSocketPortNumber, requireFixture(row.afterInit, 'native initial state').captured.HttpPort);
      assert.equal(fixtureField(info.json, 'HasPendingRestart'), systemInfo.HasPendingRestart);
    }
    const before = await state.snapshot('before-named-update');
    const missing = path.join(state.root, 'missing.pfx'); let missingCause;
    try { await fs.stat(missing); assert.fail('The controlled next certificate must actually be absent.'); } catch (error) { assert.equal(failureProperty(error, 'code'), 'ENOENT'); missingCause = error; }
    state.expectDiagnostic(Object.assign(new Error(`Certificate file '${missing}' does not exist.`, { cause: missingCause }), { code: 'ENOENT', status: 404 }));
    const next = { ...before.configuration, InternalHttpPort: nextPort, CertificatePath: missing };
    const saved = await wire(state, https, '/a/System/Configuration/network', { body: next });
    const after = await state.snapshot('failed-named-update-prefix');
    for (const row of [nativePrefix, repeatPrefix]) {
      const nativeSave = requireFixture(row.steps[0].response, 'native save failure response');
      assert.equal(saved.status, nativeSave.status); assert.equal(mime(saved.contentType), mime(nativeSave.contentType));
      assert.equal(after.system.IsPortAuthorized, row.steps[0].state.system.IsPortAuthorized);
      assert.equal(after.HasPendingRestart, row.steps[0].state.HasPendingRestart);
      assert.equal(row.steps[0].state.configuration.InternalHttpPort, row.tokens.$nextHttp);
    }
    assert.equal(saved.status, 404); assert.equal(after.system.IsPortAuthorized, false); assert.equal(after.HasPendingRestart, false);
    assert.equal(after.files['system.xml'].value.IsPortAuthorized, false);
    assert.equal(after.configuration.InternalHttpPort, nextPort); assert.equal(after.configuration.CertificatePath, missing);
    assert.equal(after.files['network.xml'].value.InternalHttpPort, nextPort); assert.equal(after.files['network.xml'].value.CertificatePath, missing);
    assert.equal(host.httpPort, httpPort); assert.equal(host.httpsPort, httpsPort); assert.equal(host.listenWithHttps, true);
    assert.equal((await wire(state, https, '/a/System/Ping')).status, 200);
    const oldInfo = await wire(state, https, '/a/System/Info'); assert.equal((oldInfo.json! as Record<string, unknown>).WebSocketPortNumber, httpPort);
    assert.equal(fixtureField(oldInfo.json, 'HasPendingRestart'), false);
    assert.equal((await wire(state, http, rawPath)).headers!.location, redirect.headers!.location);
  } catch (error) { report.failure = namedError(error); throw error; }
}));

test('a valid port change schedules a restart without rebinding the current HTTP listener', settings, nativeCallback(async t => {
  const [httpPort, httpsPort, nextPort] = await ports();
  const state = await fixture(t, 'accepted-port-change', httpPort, httpsPort);
  const nativeCase = 'ports-change-saves-authorization-before-pending';
  await state.host.start(state.application);
  state.host.completeStartup();
  const https = requireFixture(state.host.listeners.find(entry => entry.scheme === 'https'), 'original HTTPS listener');
  const before = await state.snapshot('before-port-change');
  assert.equal(before.HasPendingRestart, false);
  const saved = await wire(state, https, '/a/System/Configuration/network', {
    body: { ...before.configuration, InternalHttpPort: nextPort },
  });
  const after = await state.snapshot('accepted-port-change');
  assert.equal(saved.status, 204);
  assert.equal(after.HasPendingRestart, true);
  assert.equal(after.files['system.xml'].value.IsPortAuthorized, false);
  assert.equal(after.files['network.xml'].value.InternalHttpPort, nextPort);
  for (const reference of [state.captured.native, state.captured.repeat]) {
    const sample = requireFixture(reference.cases.find(row => row.name === nativeCase), 'native port change');
    assert.equal(after.HasPendingRestart, sample.steps[0].state.HasPendingRestart);
    assert.equal(after.system.IsPortAuthorized, sample.steps[0].state.system.IsPortAuthorized);
  }
  const info = await wire(state, https, '/a/System/Info');
  assert.equal(info.status, 200);
  assert.equal(fixtureField(info.json, 'WebSocketPortNumber'), httpPort);
  assert.equal(fixtureField(info.json, 'HasPendingRestart'), true);
}));

test('internal callback URLs keep using the real listener after HTTPS is enabled at runtime', settings, nativeCallback(async (t) => {
  const [httpPort, httpsPort] = await ports();
  const state = await fixture(t, 'hot-https-callback', httpPort, httpsPort, { enableHttps: false, requireHttps: false });
  const [reservation] = await state.host.reserve();
  assert.ok(reservation);
  const pending = await fetch(state.host.getListeningApiUrl('127.0.0.1') + '/System/Ping', { signal: t.signal });
  assert.equal(pending.status, 503);
  assert.equal(pending.headers.get('retry-after'), '1');
  assert.equal(pending.headers.get('cache-control'), 'no-store');
  assert.equal(await pending.text(), '');
  const [http] = await state.host.start(state.application);
  assert.equal(http.server, reservation.server);
  state.host.completeStartup();
  const next = { ...state.named.getCurrentConfiguration('network'), EnableHttps: true };
  assert.equal((await wire(state, http, '/a/System/Configuration/network', { body: next })).status, 204);
  assert.equal(new URL(state.network.getLocalApiUrl('127.0.0.1')).protocol, 'https:');
  const callback = state.host.getListeningApiUrl('127.0.0.1');
  assert.equal(callback, `http://127.0.0.1:${http.port}/a`);
  const ping = await fetch(callback + '/System/Ping', { signal: t.signal });
  assert.equal(ping.status, 200);
  await ping.text();
}));

test('a second TLS bind failure keeps the original EADDRINUSE and releases the first real HTTP listener', settings, nativeCallback(async (t) => {
  const blocker = createTcpServer();
  t.after(() => closeServer(blocker));
  const listening = once(blocker, 'listening'); blocker.listen(0, '127.0.0.1'); await listening;
  const occupied = blocker.address(), state = await fixture(t, 'second-bind-failure', 0, (fixtureValue(occupied, "port") as number));
  state.report.occupiedInput = occupied;
  try {
    await assert.rejects(state.host.start(state.application), error => {
      state.report.startupFailure = namedError(error);
      assert.equal(failureProperty(error, 'code'), 'EADDRINUSE'); assert.equal(failureProperty(error, 'syscall'), 'listen'); assert.equal((error as Record<string, unknown>).port, fixtureValue(occupied, "port")); return true;
    });
    const first = state.host.listeners.find((entry: { scheme: string }) => entry.scheme === 'http');
    assert.ok(first?.bound); assert.ok(first.port !== undefined && first.port > 0); assert.equal(first.server.listening, false);
    state.report.failedListeners = state.host.listeners.map((entry) => ({ scheme: entry.scheme, address: entry.address, port: entry.port, bound: entry.bound, listening: entry.server.listening }));
    await released(first, state.report);
    assert.equal(blocker.listening, true, 'The foreign listener used to cause the bind failure retains its own lifecycle.');
    state.report.failureBoundary = 'Actual Node second-listener EADDRINUSE and first-listener rollback. No Native occupied-port capture or full Runtime startup is inferred.';
  } catch (error) { state.report.failure = namedError(error); throw error; }
}));
