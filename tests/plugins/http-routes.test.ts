import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PluginRouteExtension } from '@mediamanager/plugin-sdk/plugin-context';
import type { ApplicationServices } from '../../src/http/application.js';
import type { RouteAuthentication } from '../../src/http/route-contracts.js';
import { createTestApplication } from '../helpers/application.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixturePackage, pluginFixture } from './fixture.ts';

async function serve(t: TestContext, routes: PluginRouteExtension[]) {
  const { root, host } = await pluginFixture(t, { options: { notebook: { routes } } });
  const diagnostics: unknown[] = [];
  const authentication = {
    authenticate: async (request: IncomingMessage) => testDouble<RouteAuthentication>({
      IsAuthenticated: Boolean(request.headers['x-role']), IsAdministrator: request.headers['x-role'] === 'admin',
      UserId: request.headers['x-role'] === 'guest' ? 'b'.repeat(32) : 'a'.repeat(32),
    }),
    authorize(auth: RouteAuthentication, { policy }: { policy?: string | readonly string[] } = {}) {
      if (!auth.IsAuthenticated) throw Object.assign(new Error(), { status: 401 });
      if (policy === 'RequiresElevation' && !auth.IsAdministrator) throw Object.assign(new Error(), { status: 403 });
    },
  };
  const app = await createTestApplication(testDouble<ApplicationServices>({
    configuration: { IsStartupWizardCompleted: true }, plugins: host, authentication,
    onError: error => diagnostics.push(error),
  }));
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    app.beginClose();
    app.server.closeAllConnections();
    await app.drainRequests();
    await new Promise(resolve => app.server.close(resolve));
  });
  const directory = await fixturePackage(root, { id: 'notebook' });
  await writeFile(path.join(directory, 'index.js'), `
    export async function activate(context) {
      for (const route of context.options.routes) await context.register('route', route);
    }
  `);
  await host.connect({});
  await host.install(directory);
  const base = 'http://127.0.0.1:' + listeningPort(app.server);
  return { host, root, diagnostics, request: (method: string, url: string, options: {
    role?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal;
  } = {}) => fetch(base + url, {
    method, signal: options.signal,
    headers: { ...(options.role !== '' && { 'x-role': options.role ?? 'admin' }),
      ...(options.body !== undefined && { 'Content-Type': 'application/json' }), ...options.headers },
    body: JSON.stringify(options.body),
  }) };
}

test('installed HTTP extensions serve conditional JSON, protect patches and withdraw both methods on disable', async t => {
  const template = '/Notebook/{id}', route = '/Notebook/chapter';
  let title = 'Opening', writes = 0;
  const revision = () => ({ title, writes });
  const { host, root, diagnostics, request } = await serve(t, [
    ...(['GET', 'HEAD'] as const).map((method): PluginRouteExtension => ({
      method, path: template,
      handle({ params }, reply) {
        assert.ok(Object.isFrozen(reply));
        return reply.snapshot(params.id!, { title }, revision());
      },
    })),
    {
      method: 'PATCH', path: template, policy: 'RequiresElevation', body: true,
      handle({ params, body }, reply) {
        reply.checkRevision(params.id!, revision(), { requireMatch: true });
        if (typeof body !== 'string') return reply.json(422, { message: 'A title is required.' });
        title = body;
        writes++;
        return reply.noContent();
      },
    },
    { method: 'POST', path: template, handle: (_input, reply) => reply.json(201, { status: 409, body: 'created' }) },
    { method: 'PUT', path: template, body: true, handle: ({ body }, reply) => reply.json(200, { received: body }) },
    { method: 'GET', path: '/Notebook', handle: () => ({ status: 201, body: 'ordinary JSON', owner: null }) },
  ]);
  const origin = 'https://reader.example';
  const first = await request('GET', route, { headers: { Origin: origin } });
  const tag = first.headers.get('etag');
  assert.ok(tag);
  assert.match(first.headers.get('access-control-expose-headers')!, /ETag/);
  assert.deepEqual(await first.json(), { title });
  const head = await request('HEAD', route);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('etag'), tag);
  assert.equal(await head.text(), '');
  const conditional = { 'If-None-Match': 'W/' + tag };
  for (const method of ['GET', 'HEAD']) {
    const cached = await request(method, route, { headers: conditional });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('etag'), tag);
    assert.equal(await cached.text(), '');
  }
  assert.equal((await request('HEAD', route, { role: '' })).status, 401);
  for (const [url, role] of [[route, 'guest'], ['/Notebook/other', 'admin']]) {
    const different = await request('GET', url, { role, headers: conditional });
    assert.equal(different.status, 200);
    assert.notEqual(different.headers.get('etag'), tag);
    await different.arrayBuffer();
  }
  for (const body of [null, true, 0, 'Next', ['notes', 1, { tag: null }], { title: 'value', details: { author: null } }]) {
    const echoed = await request('PUT', route, { body });
    assert.equal(echoed.status, 200);
    assert.deepEqual(await echoed.json(), { received: body });
  }
  assert.equal((await request('PUT', route, { body: 1, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  const patch = (headers: Record<string, string>, body: unknown = 'Next', role = 'admin') =>
    request('PATCH', route, { headers, body, role });
  const match = { 'If-Match': tag };
  assert.equal((await patch(match, 'Denied', 'guest')).status, 403);
  assert.equal((await patch({})).status, 428);
  assert.equal((await patch({ 'If-Match': 'invalid' })).status, 400);
  assert.equal((await patch({ 'If-Match': 'W/' + tag })).status, 412);
  assert.equal((await patch({ ...match, ...conditional })).status, 412);
  const invalid = await patch(match, { wrong: 'value' });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await invalid.json(), { message: 'A title is required.' });
  assert.equal(writes, 0);
  const competing = await Promise.all(['One', 'Two'].map(value => patch(match, value)));
  assert.deepEqual(competing.map(response => response.status).sort(), [204, 412]);
  assert.equal(writes, 1);
  const changed = await request('GET', route, { headers: conditional });
  assert.notEqual(changed.headers.get('etag'), tag);
  assert.deepEqual(await changed.json(), { title: competing[0].status === 204 ? 'One' : 'Two' });
  const created = await request('POST', route);
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { status: 409, body: 'created' });
  const plain = await request('GET', '/Notebook');
  assert.equal(plain.status, 200);
  assert.deepEqual(await plain.json(), { status: 201, body: 'ordinary JSON', owner: null });
  const denied = await request('DELETE', route);
  assert.equal(denied.status, 405);
  assert.deepEqual(denied.headers.get('allow')!.split(', ').sort(), ['GET', 'HEAD', 'PATCH', 'POST', 'PUT']);
  await assert.rejects(host.install(await fixturePackage(root, { id: 'collision', routes: [
    { method: 'PATCH', path: '/notebook/{other}/' },
  ] })), /conflicting plugin HTTP route/);
  await assert.rejects(host.install(await fixturePackage(root, { id: 'invalid', routes: [
    { method: 'TRACE', path: '/Inspect' },
  ] })), /Invalid plugin HTTP route/);
  await host.setEnabled('notebook', false);
  for (const method of ['GET', 'HEAD', 'PATCH', 'PUT']) assert.equal((await request(method, route)).status, 404);
  await host.setEnabled('notebook', true);
  assert.equal((await request('HEAD', route)).status, 200);
  assert.deepEqual(diagnostics, []);
});

test('plugin revisions distinguish an absent key from an explicit null across reads and writes', async t => {
  const path = '/Nullable';
  let state: { owner?: null } = {};
  const { request } = await serve(t, [
    { method: 'GET', path, handle: (_input, reply) => reply.snapshot(path, state) },
    { method: 'PATCH', path, handle: (_input, reply) => {
      reply.checkRevision(path, state, { requireMatch: true });
      state = 'owner' in state ? {} : { owner: null };
      return reply.noContent();
    } },
  ]);
  const first = await request('GET', path);
  assert.deepEqual(await first.json(), {});
  const missing = first.headers.get('etag')!;
  const edit = (tag: string) => request('PATCH', path, { headers: { 'If-Match': tag } });
  assert.equal((await edit(missing)).status, 204);
  const second = await request('GET', path, { headers: { 'If-None-Match': missing } });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { owner: null });
  const cleared = second.headers.get('etag')!;
  assert.notEqual(cleared, missing);
  assert.equal((await edit(missing)).status, 412);
  assert.equal((await edit(cleared)).status, 204);
  assert.equal((await request('GET', path, { headers: { 'If-None-Match': missing } })).status, 304);
});

test('disconnecting a plugin route cancels only its own request and a retired handler cannot publish a late result',
  { timeout: 30000 }, async t => {
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const stopped = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { host, request, diagnostics } = await serve(t, [{
      method: 'GET', path: '/Pending/{index}',
      async handle({ params, signal }) {
        const index = Number(params.index);
        started[index].resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        stopped[index].resolve();
        if (!index) signal.throwIfAborted();
        return { late: true };
      },
    }]);
    const client = new AbortController();
    const first = request('GET', '/Pending/0', { signal: client.signal });
    const second = request('GET', '/Pending/1');
    await Promise.all(started.map(wait => wait.promise));
    client.abort();
    await assert.rejects(first, { name: 'AbortError' });
    await stopped[0].promise;
    assert.equal(host.entries('route').length, 1);
    await host.setEnabled('notebook', false);
    await stopped[1].promise;
    const result = await second;
    assert.equal(result.status, 503);
    assert.equal(await result.text(), '');
    assert.deepEqual(diagnostics, []);
  });
