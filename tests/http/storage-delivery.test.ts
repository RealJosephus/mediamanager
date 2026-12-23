import assert from 'node:assert/strict';
import test from 'node:test';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('only elevated users can inspect or change provisioned stream proxies with a current storage revision', async t => {
  const secret = 'fixture-proxy-key-never-returned';
  const { runtime, request, reader } = await createMetadataHttpFixture(t);
  const management = '/Storage/Management', status = '/Storage/Status', config = '/Storage/Configuration';
  const page = await request(management);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  const body = { action: 'create-proxy', id: 'EDGE', revision: page.body.revision,
    url: 'https://proxy.example/edge/', secrets: { signingSecret: secret } };
  for (const token of [null, reader]) {
    const expected = token ? 403 : 401;
    assert.equal((await request(management, { token })).status, expected);
    assert.equal((await request(management, { token, method: 'POST', body })).status, expected);
  }
  const created = await request(management, { method: 'POST', body });
  assert.equal(created.status, 200);
  assert.equal(created.headers.get('cache-control'), 'private, no-store');
  assert.equal(created.bytes.includes(secret), false);
  assert.equal((await request(management, { method: 'POST', body })).status, 409);
  const { revision, streamProxy } = (await request(status)).body.delivery;
  assert.equal(streamProxy.selected, 'disabled');
  assert.ok(streamProxy.profiles.some((entry: { id: string }) => entry.id === 'EDGE'));
  const mounts = [{ path: '/fixture-media', streamDelivery: [{ pathPrefix: '/', mode: 'redirect-proxy' }] }];
  const check = (id: string) => status + '?' + new URLSearchParams({ checkProxy: id, revision });
  const edit = (streamProxy: unknown, token?: string | null) => request(config, {
    method: 'PATCH', body: { revision, mounts, streamProxy }, ...(token !== undefined && { token }),
  });
  for (const token of [null, reader]) {
    const expected = token ? 403 : 401;
    assert.equal((await request(status, { token })).status, expected);
    assert.equal((await request(check('EDGE'), { token })).status, expected);
    assert.equal((await edit('EDGE', token)).status, expected);
  }
  const before = runtime.storage.configuration();
  for (const invalid of ['missing', 'https://proxy.example/', 'PATH', null, { signingSecret: secret }]) {
    assert.equal((await edit(invalid)).status, 400);
    assert.deepEqual(runtime.storage.configuration(), before);
    assert.equal(runtime.storage.deliveryStatus().revision, revision);
  }
  assert.equal((await request(check('unlisted'))).status, 400);
  assert.equal((await request(check('EDGE') + '&checkMount=/fixture-media')).status, 400);
  assert.equal((await request(check('EDGE') + '&CheckProxy=EDGE')).status, 400);
  const saved = await edit('EDGE');
  assert.equal(saved.status, 200);
  assert.equal(saved.body.streamProxy.selected, 'EDGE');
  assert.equal((await request(check('EDGE'))).status, 409);
  assert.equal((await edit('disabled')).status, 409);
  assert.equal(runtime.storage.getStreamProxy()?.url, 'https://proxy.example/edge/');
  for (const value of [streamProxy, saved.body, (await request(status)).body, (await request(config)).body]) {
    assert.ok(!JSON.stringify(value).includes(secret));
  }
});

test('elevated storage checks and conditional delivery edits stay within configured mounts', async t => {
  const { runtime, request, reader, programDataPath } = await createMetadataHttpFixture(t);
  const path = '/fixture-media', config = '/Storage/Configuration';
  const original = runtime.storage.configuration();
  const status = await request('/Storage/Status');
  assert.equal(status.status, 200);
  const { revision, mounts } = status.body.delivery;
  assert.ok(revision);
  assert.ok(!JSON.stringify(status.body.delivery).includes(JSON.stringify(programDataPath).slice(1, -1)));
  assert.deepEqual(mounts.find((mount: { path: string }) => mount.path === path).writes,
    ['create', 'replace', 'mkdir', 'delete', 'rename']);
  const check = (target: string) => '/Storage/Status?' + new URLSearchParams({ checkMount: target, revision });
  const changes = [{ path, streamDelivery: [{ pathPrefix: '/Rare', mode: 'redirect-proxy' }] }];
  const edit = (value: unknown) => request(config, { method: 'PATCH', body: { revision, mounts: value } });
  for (const token of [null, reader]) {
    const expected = token ? 403 : 401;
    assert.equal((await request(check(path), { token })).status, expected);
    assert.equal((await request(config, { token, method: 'PATCH', body: { revision, mounts: changes } })).status, expected);
  }
  assert.deepEqual((await request(check(path))).body, { revision, path, result: 'directory' });
  assert.equal((await request(check(path + '/Initial.m2ts'))).status, 400);
  assert.equal((await request(check(path) + '&CheckMount=/other')).status, 400);
  for (const invalid of [[], [...changes, ...changes], [{ ...changes[0], capabilities: { delete: false } }],
    [...changes, { path: '/other', streamDelivery: [] }], [{ path, streamDelivery: [{ mode: 'server', pathPrefix: '/../' }] }],
    [{ path, streamDelivery: [{ mode: 'unknown', pathPrefix: '/' }] }]]) {
    assert.equal((await edit(invalid)).status, 400);
    assert.deepEqual(runtime.storage.configuration(), original);
    assert.equal(runtime.storage.deliveryStatus().revision, revision);
  }
  const responses = await Promise.all([edit(changes), edit(changes)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const committed = responses.find(response => response.status === 200)!.body;
  assert.notEqual(committed.revision, revision);
  assert.deepEqual(committed, (await request('/Storage/Status')).body.delivery);
  assert.equal((await request(check(path))).status, 409);
  assert.equal((await edit([{ path, streamDelivery: [] }])).status, 409);
  original.mounts.find(mount => mount.path === path)!.streamDelivery = [{ pathPrefix: '/Rare', mode: 'redirect-proxy' }];
  assert.deepEqual(runtime.storage.configuration(), original);
  assert.equal((await runtime.storage.vfs.resolveStreamDelivery(path + '/Rare/movie')).mode, 'redirect-proxy');
  assert.equal((await runtime.storage.vfs.resolveStreamDelivery(path + '/Rarest/movie')).mode, 'server');
});
