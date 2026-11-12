import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import { openConfiguredPluginHost } from '../plugins/configuration-host.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { createTestApplication } from '../helpers/application.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';

const remoteConfiguration = {
  images: {
    backdrop_sizes: ['w300', 'original'],
    base_url: 'http://images.invalid/',
    logo_sizes: ['w45'],
    poster_sizes: ['w92'],
    profile_sizes: ['h632'],
    secure_base_url: 'https://images.invalid/',
    still_sizes: ['w185'],
    future_field: 'ignored',
  },
  change_keys: ['ignored'],
};

const expectedImages = {
  BackdropSizes: ['w300', 'original'],
  BaseUrl: 'http://images.invalid/',
  LogoSizes: ['w45'],
  PosterSizes: ['w92'],
  ProfileSizes: ['h632'],
  SecureBaseUrl: 'https://images.invalid/',
  StillSizes: ['w185'],
};

test('cold movie searches release upstream HTTP on client disconnect and runtime shutdown', async t => {
  const upstreamCalls = new EventEmitter(), held: Array<{ destroy: () => unknown }> = [];
  const { runtime, request, upstream } = await createMetadataHttpFixture(t, { onTmdbConfiguration(response) {
    held.push(response); upstreamCalls.emit('configuration', response);
  } });
  const movie = (signal?: AbortSignal) => request('/Items/RemoteSearch/Movie', { method: 'POST', signal,
    body: { SearchProviderName: 'TheMovieDb', SearchInfo: { ProviderIds: { Tmdb: '701' } } } });
  const pending: Promise<unknown>[] = [];
  async function hold<Result>(start: () => Promise<Result>) {
    const arrived = once(upstreamCalls, 'configuration', { signal: AbortSignal.timeout(5000) });
    const request = start();
    pending.push(request); request.catch(() => {});
    const [response] = await arrived;
    return { response, request };
  }
  const caller = new AbortController();
  try {
    const first = await hold(() => movie(caller.signal));
    const second = await hold(() => movie());
    const closed = once(first.response, 'close', { signal: AbortSignal.timeout(5000) });
    caller.abort();
    await Promise.all([closed, assert.rejects(first.request, { name: 'AbortError' })]);
    assert.equal(second.response.destroyed, false);
    const direct = await hold(() => request('/Tmdb/ClientConfiguration'));
    const drained = Promise.all([once(second.response, 'close'), once(direct.response, 'close'), runtime.close()]);
    await Promise.race([drained, delay(5000, undefined, { ref: false }).then(() => assert.fail('Shutdown waited for an upstream response'))]);
    assert.deepEqual(upstream.requests.map(request => request.path), Array(3).fill('/3/configuration'));
    t.diagnostic(JSON.stringify({ upstreamPaths: upstream.requests.map(request => request.path),
      closedAfterDisconnect: first.response.destroyed, closedOnShutdown: [second.response.destroyed, direct.response.destroyed] }));
  } finally {
    caller.abort();
    for (const response of held) response.destroy();
    await Promise.allSettled(pending);
  }
});

async function applicationFixture(tmdbClient: { getClientConfiguration(): Promise<{ images: typeof remoteConfiguration.images | null }> },
  onError: (error: unknown) => unknown = () => {}) {
  const plugins=await openConfiguredPluginHost({options:{tmdb:{fetch:async()=>Response.json(await tmdbClient.getClientConfiguration())}}});
  const application = await createTestApplication({
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
    authentication: {
      async authenticate(request) {
        if (request.headers['x-emby-token'] !== 'fixture-token') throw Object.assign(new Error('Unauthorized'), { status: 401 });
        return { IsAuthenticated: true, IsAdministrator: false, User: { Policy: { EnableRemoteAccess: true } } };
      },
      read() { return { IsAuthenticated: false }; },
      authorize(auth, { policy }) {
        assert.equal(policy, 'Default');
        if (!auth.IsAuthenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      },
    },
    plugins,
    onError,
  });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  return {
    application,
    origin: `http://127.0.0.1:${listeningPort(application.server)}`,
    close: async () => {await plugins!.close();await new Promise<Error | undefined>(resolve => application.server.close(resolve));},
  };
}

test('TMDB client configuration requires default authentication and returns only native image fields', async () => {
  let calls = 0;
  const fixture = await applicationFixture({ async getClientConfiguration() { calls++; return remoteConfiguration; } });
  try {
    assert.ok(fixture.application.implementedRoutes.includes('GET /Tmdb/ClientConfiguration'));
    assert.equal((await fetch(`${fixture.origin}/Tmdb/ClientConfiguration`)).status, 401);
    const response = await fetch(`${fixture.origin}/Tmdb/ClientConfiguration`, { headers: { 'X-Emby-Token': 'fixture-token' } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^application\/json/);
    assert.deepEqual(await response.json(), expectedImages);
    assert.equal(calls, 1, 'An unauthorized request must not call TMDB.');
  } finally { await fixture.close(); }
});

test('TMDB client configuration preserves native null and maps provider failures to 500', async t => {
  const successfulErrors: unknown[] = [], errors: unknown[] = [];
  t.after(() => t.diagnostic(inspect({ successfulErrors, errors }, { depth: null })));
  const nullFixture = await applicationFixture({ async getClientConfiguration() { return { images: null }; } },
    (error: unknown) => successfulErrors.push(error));
  try {
    const response = await fetch(`${nullFixture.origin}/Tmdb/ClientConfiguration`, { headers: { 'X-Emby-Token': 'fixture-token' } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'null');
  } finally { await nullFixture.close(); }

  const upstream = Object.assign(new Error('Synthetic TMDB throttling response.'), { status: 429 });
  const failedFixture = await applicationFixture({ async getClientConfiguration() { throw upstream; } }, error => errors.push(error));
  try {
    const response = await fetch(`${failedFixture.origin}/Tmdb/ClientConfiguration`, { headers: { 'X-Emby-Token': 'fixture-token' } });
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Error processing request.');
  } finally { await failedFixture.close(); }
  for (const error of errors) {
    const cause = failureProperty(error, 'cause');
    assert.deepEqual({ status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? 500,
      cause: { status: failureProperty(cause, 'status'), message: failureProperty(cause, 'message') } },
    { status: 500, cause: { status: upstream.status, message: upstream.message } });
  }
});

test('runtime manages the TMDB route and aborts owned transport on disable', async t => {
  let calls=0,wait=false;
  const started=Promise.withResolvers<void>();
  const runtime=await createTestRuntime({database:await createPostgresTestDatabase(t,'tmdb_http_runtime'),
    configuration:{UICulture:'en-US',IsStartupWizardCompleted:true},serverId:'tmdb-http-test',
    pluginOptions:{options:{tmdb:{fetch:async(_url: unknown,{signal}: { signal: { addEventListener: (arg1: string, arg2: () => void, arg3: { once: boolean; }) => unknown; reason: unknown } })=>{calls++;if(wait){started.resolve();await new Promise<never>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}return Response.json(remoteConfiguration);}}}}});
  t.after(()=>runtime.close());
  const apiKey=await runtime.apiKeys.create('TMDB HTTP tests');
  const url=`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.port}/Tmdb/ClientConfiguration?ApiKey=${apiKey.AccessToken}`;
  assert.deepEqual(await (await fetch(url)).json(),expectedImages);assert.equal(calls,1);
  await runtime.plugins.clearCache('tmdb');wait=true;
  const pending=fetch(url);await started.promise;
  await runtime.plugins.setEnabled('tmdb',false);assert.equal((await pending).status,500);
  assert.equal((await fetch(url)).status,404);
  assert.equal(runtime.implementedRoutes.includes('GET /Tmdb/ClientConfiguration'),false);
  wait=false;await runtime.plugins.setEnabled('tmdb',true);
  assert.deepEqual(await (await fetch(url)).json(),expectedImages);
});
