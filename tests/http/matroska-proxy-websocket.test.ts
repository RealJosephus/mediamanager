import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createMetadataHttpFixture } from '../helpers/metadata-http-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('only opted-in playback sockets receive Matroska settings, including revocation and reconnection', {
  timeout: 120000,
}, async t => {
  const { runtime, request, reader } = await createMetadataHttpFixture(t);
  const port = runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port;
  const endpoint = '/Playback/MatroskaProxy';
  const sockets: WebSocket[] = [];
  const connect = async (token: string, capability = '&matroskaWindows=1') => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/socket?ApiKey=${encodeURIComponent(token)}${capability}`);
    sockets.push(socket);
    const settings: unknown[] = [];
    let ready = false, acknowledgements = 0;
    socket.on('message', bytes => {
      const { MessageType, Data } = JSON.parse(bytes.toString());
      if (MessageType === 'ForceKeepAlive') ready = true;
      if (MessageType === 'KeepAlive') acknowledgements++;
      if (MessageType === 'MatroskaProxyChanged') settings.push(Data);
    });
    const wait = async (received: () => boolean) => {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10000)]);
      while (!received()) await once(socket, 'message', { signal });
    };
    await wait(() => ready);
    return {
      socket,
      async read() {
        // A round trip fences earlier frames without sleeping or consuming other subscriptions.
        const before = acknowledgements;
        socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        await wait(() => acknowledgements > before);
        return settings.splice(0);
      },
    };
  };
  const edit = async (matroskaProxy: object) => {
    const response = await request('/Storage/Configuration', { method: 'PATCH', body: {
      revision: runtime.storage.deliveryStatus().revision, matroskaProxy,
    } });
    assert.equal(response.status, 200);
  };
  const save = async (action: string, id: string, url: string, signingSecret: string) => {
    const response = await request('/Storage/Management', { method: 'POST', body: {
      action, id, revision: runtime.storage.deliveryStatus().revision, url, secrets: { signingSecret },
    } });
    assert.equal(response.status, 200);
  };
  const user = (await request('/Users/Me', { token: reader })).body;
  const policy = async (enabled: boolean) => {
    const response = await request('/Users/' + user.Id + '/Policy', { method: 'POST',
      body: { ...user.Policy, EnableMediaPlayback: enabled } });
    assert.equal(response.status, 204);
  };
  const disabled = { Mode: 'Disabled' }, builtIn = { Mode: 'BuiltIn' };
  const external = { Mode: 'External', ProxyUrl: 'https://proxy.example/edge/' };
  try {
    const key = await runtime.apiKeys.create('No playback identity');
    const capable = await connect(reader);
    const legacy = await connect(reader, '');
    const declined = await connect(reader, '&matroskaWindows=0');
    const ambiguous = await connect(reader, '&matroskaWindows=1&matroskaWindows=0');
    const keyOnly = await connect(key.AccessToken);
    assert.deepEqual(await capable.read(), [disabled]);
    await save('create-proxy', 'tracks', external.ProxyUrl, 'private-track-proxy-key');
    await save('create-proxy', 'forward', 'https://private.example/', 'unrelated-proxy-secret');
    const select = { mode: 'external', profile: 'tracks' };
    await edit(select);
    assert.deepEqual(await capable.read(), [external]);
    assert.deepEqual((await request(endpoint, { token: reader })).body, external);
    await runtime.storage.updateDelivery({ revision: runtime.storage.deliveryStatus().revision, mounts: [], streamProxy: 'forward' });
    await save('update-proxy', 'forward', 'https://unrelated.example/', 'replacement-forward-key');
    await edit(select);
    assert.deepEqual(await capable.read(), []);
    await save('update-proxy', 'tracks', external.ProxyUrl, 'rotated-track-proxy-key');
    assert.deepEqual(await capable.read(), [external]);
    const next = { Mode: 'External', ProxyUrl: 'https://other.example/new/' };
    await save('update-proxy', 'tracks', next.ProxyUrl, 'replacement-track-proxy-key');
    assert.deepEqual(await capable.read(), [next]);
    await policy(false);
    assert.deepEqual(await capable.read(), [disabled]);
    assert.equal((await request(endpoint, { token: reader })).status, 403);
    const restricted = await connect(reader);
    await edit({ mode: 'built-in' });
    assert.deepEqual(await capable.read(), []);
    assert.deepEqual(await restricted.read(), []);
    await policy(true);
    assert.deepEqual(await capable.read(), [builtIn]);
    assert.deepEqual(await restricted.read(), [builtIn]);
    const closed = once(capable.socket, 'close');
    capable.socket.close();
    await closed;
    await edit(select);
    const joined = await connect(reader);
    assert.deepEqual(await joined.read(), [next]);
    await edit({ mode: 'disabled' });
    assert.deepEqual(await joined.read(), [disabled]);
    assert.deepEqual(await restricted.read(), [next, disabled]);
    for (const other of [legacy, declined, ambiguous, keyOnly]) assert.deepEqual(await other.read(), []);
  } finally {
    for (const socket of sockets) socket.terminate();
  }
});
