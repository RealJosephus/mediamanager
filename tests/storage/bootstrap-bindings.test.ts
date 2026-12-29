import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProxyFetchHandler } from '@mediamanager/proxy';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { withArchivedStorage } from '../../src/storage-bootstrap.js';
import { openStorageFixture } from './configured-fixture.ts';

async function fixtureDirectory(t: import('node:test').TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'storage-bindings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const childFirst of [true, false]) for (const [parentSensitive, childSensitive] of [[false, false], [true, false], [false, true]] satisfies [unknown, unknown][]) {
  test(`parent caseSensitive=${parentSensitive}, child caseSensitive=${childSensitive}, ${childFirst ? 'child' : 'parent'} bound first, across restart`, async t => {
    const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
    const instances = ['parent', 'child'].map(id => ({ id, type: 'local', config: { root: path.join(directory, id) } }));
    for (const { config } of instances) await mkdir(config.root);
    await mkdir(path.join(directory, 'parent', 'films'));
    await writeFile(path.join(directory, 'parent', 'films', 'Movie.mkv'), 'parent volume');
    await writeFile(path.join(directory, 'child', 'Movie.mkv'), 'child volume');
    await writeFile(filename, JSON.stringify({ instances, mounts: [], prefixes: [] }));
    const storage = await openStorageFixture(t, filename);
    const roots = [{ identityRoot: 'D:/Media', instanceId: 'parent', caseSensitive: parentSensitive },
      { identityRoot: 'D:/Media/Films', instanceId: 'child', caseSensitive: childSensitive }];
    for (const binding of childFirst ? roots.reverse() : roots) {
      await storage.bindPath({ ...binding, style: 'windows', returnAccess: 'Original media root', capabilities: {} });
    }
    const check = async (owner: Awaited<ReturnType<typeof import('./configured-fixture.ts').openStorageFixture>>) => {
      assert.equal(await owner.mediaFileSystem.readFile('D:/Media/Films/Movie.mkv', 'utf8'), 'child volume');
      const ownerName = childSensitive ? 'parent volume' : 'child volume';
      assert.equal(await owner.mediaFileSystem.readFile('D:/Media/films/Movie.mkv', 'utf8'), ownerName);
      if (!parentSensitive) assert.equal(await owner.mediaFileSystem.readFile('d:/MEDIA/films/Movie.mkv', 'utf8'), ownerName);
      else assert.throws(() => owner.mediaFileSystem.resolve('d:/MEDIA/films/Movie.mkv'), { code: 'not-found' });
      assert.equal(owner.mediaFileSystem.resolve('D:/Media/Other/Movie.mkv').mount.instanceId, 'parent');
    };
    await check(storage);
    await storage.close();
    await check(await openStorageFixture(t, filename));
  });
}

test('mount checks follow a live generation and rebinding preserves rules only for the same source', async t => {
  const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
  await mkdir(path.join(directory, 'other'));
  await writeFile(filename, JSON.stringify({
    instances: [{ id: 'disk', type: 'local', config: { root: directory, writable: true } }],
    mounts: [{ path: '/disk', instanceId: 'disk', capabilities: {}, streamDelivery: [{ pathPrefix: '/', mode: 'redirect-302' }] }],
    prefixes: [{ identityRoot: '/films', accessRoot: '/disk', style: 'posix', caseSensitive: false, returnAccess: 'Original root' }],
  }));
  const storage = await openStorageFixture(t, filename);
  const { mounts, revision } = storage.deliveryStatus();
  const mount = mounts.find(entry => entry.path === '/disk')!;
  assert.equal(mount.caseSensitive, false);
  assert.deepEqual(mount.writes, []);
  // Hold a real read on this generation. Plugin adapters expose their own scoped methods.
  const stat = storage.vfs.stat, finish = Promise.withResolvers<void>();
  let entered = false;
  storage.vfs.stat = async (...args) => {
    entered = true;
    const [entry] = await Promise.all([stat(...args), finish.promise]);
    return entry;
  };
  const pending = storage.checkMount('/disk', revision, t.signal);
  const binding = { identityRoot: '/films', style: 'posix', instanceId: 'disk', capabilities: { create: true },
    returnAccess: 'Original root' } as const;
  try { assert.equal(entered, true); await storage.bindPath(binding); }
  finally { finish.resolve(); }
  await assert.rejects(pending, { code: 'version-changed' });
  const current = storage.deliveryStatus().mounts.find(entry => entry.path === '/disk')!;
  assert.deepEqual(current.writes, ['create']);
  assert.deepEqual(current.streamDelivery, mount.streamDelivery);
  await storage.bindPath({ ...binding, root: '/other' });
  assert.deepEqual(storage.deliveryStatus().mounts.find(entry => entry.path === '/disk')!.streamDelivery, []);
  await storage.close();
  const reopened = await openStorageFixture(t, filename);
  await rm(path.join(directory, 'other'), { recursive: true });
  const checked = await reopened.checkMount('/disk', reopened.deliveryStatus().revision, t.signal);
  assert.equal(checked.result, 'not-found');
});

test('proxy changes stay with the admitted mount generation and retain sealed keys after restart', async t => {
  const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
  await writeFile(filename, JSON.stringify({ instances: [], mounts: [], prefixes: [] }));
  const storage = await openStorageFixture(t, filename);
  assert.equal(storage.deliveryStatus().streamProxy.selected, 'disabled');
  const first = await storage.manage({ action: 'create-proxy', revision: storage.deliveryStatus().revision, id: 'origin',
    url: 'https://origin.example', secrets: { signingSecret: 'original-signing-key' } });
  const second = await storage.manage({ action: 'create-proxy', revision: first.revision, id: 'EDGE',
    url: 'https://edge.example/proxy/', secrets: { signingSecret: 'alternate-signing-key', sealingSecret: 'alternate-sealing-key' } });
  const { revision, streamProxy } = await storage.updateDelivery({ revision: second.revision, mounts: [], streamProxy: 'origin' });
  assert.deepEqual(streamProxy.profiles, [
    { id: 'origin', url: 'https://origin.example/', separateKey: false },
    { id: 'EDGE', url: 'https://edge.example/proxy/', separateKey: true },
  ]);
  const previous = storage.getStreamProxy();
  assert.equal(previous?.url, 'https://origin.example/');
  await storage.withGeneration(async () => {
    const result = await storage.updateDelivery({ revision, mounts: [], streamProxy: 'EDGE' });
    assert.equal(result.streamProxy.selected, 'EDGE');
    assert.equal(storage.getStreamProxy(), previous);
  });
  assert.equal(storage.getStreamProxy()?.sealingSecret, 'alternate-sealing-key');
  const saved = await readFile(filename, 'utf8');
  assert.equal(JSON.parse(saved).streamProxy, 'EDGE');
  assert.doesNotMatch(saved, /original-signing-key|alternate-signing-key|alternate-sealing-key/u);
  await storage.close();
  const reopened = await openStorageFixture(t, filename);
  assert.equal(reopened.getStreamProxy()?.url, 'https://edge.example/proxy/');
  const off = await reopened.updateDelivery({ revision: reopened.deliveryStatus().revision, mounts: [], streamProxy: 'disabled' });
  assert.equal(reopened.getStreamProxy(), undefined);
  assert.equal(Object.hasOwn(reopened.configuration(), 'streamProxy'), false);
  await reopened.updateDelivery({ revision: off.revision, mounts: [], streamProxy: 'origin' });
  assert.deepEqual(reopened.getStreamProxy(), previous);
  assert.equal(reopened.configuration().streamProxy, 'origin');
  for (const streamProxy of ['UNKNOWN', { url: 'https://other.example' }]) {
    await assert.rejects(reopened.configure({ ...reopened.configuration(), streamProxy }), TypeError);
  }
});

test('checking the active filter distinguishes an obsolete relay from invalid keys without probing media', async t => {
  const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
  await writeFile(filename, JSON.stringify({ instances: [], mounts: [], prefixes: [] }));
  const storage = await openStorageFixture(t, filename);
  const key = 'window-service-signing-key';
  const profile = await storage.manage({ action: 'create-proxy', revision: storage.deliveryStatus().revision, id: 'tracks',
    url: 'https://edge.example/mount', secrets: { signingSecret: key } });
  const handler = createProxyFetchHandler(), probes: [string, string | null][] = [];
  let legacy = true, signingSecret = key, upstream = 0;
  t.mock.method(globalThis, 'fetch', (input: URL) => {
    const window = input.searchParams.get('window');
    probes.push([input.pathname, window]);
    if (legacy && window) return new Response(null, { status: 401 });
    return handler(new Request(input), { PROXY_SIGNING_SECRET: signingSecret,
      upstreamFetch: async () => { upstream++; throw Error('Unexpected upstream request'); } });
  });
  const check = async (revision: string) => (await storage.checkProxy('tracks', revision, t.signal)).result;
  const ordinary = ['/mount/health', null], scoped = ['/mount/health', '0-1023'];
  assert.equal(await check(profile.revision), 'verified');
  assert.deepEqual(probes.splice(0), [ordinary]);
  const { revision } = await storage.updateDelivery({ revision: profile.revision, matroskaProxy: { mode: 'external', profile: 'tracks' } });
  assert.equal(await check(revision), 'incompatible');
  assert.deepEqual(probes.splice(0), [scoped, ordinary]);
  legacy = false;
  assert.equal(await check(revision), 'verified');
  assert.deepEqual(probes.splice(0), [scoped]);
  signingSecret = 'different-signing-key';
  assert.equal(await check(revision), 'rejected');
  assert.deepEqual(probes, [scoped, ordinary]);
  assert.equal(upstream, 0);
});

test('Matroska delivery survives restart independently of VFS forwarding and only publishes committed selections', async t => {
  const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
  await writeFile(filename, JSON.stringify({ instances: [], mounts: [], prefixes: [] }));
  const storage = await openStorageFixture(t, filename);
  const disabled = { mode: 'disabled' }, builtIn = { mode: 'built-in' }, external = { mode: 'external', profile: 'tracks' };
  assert.deepEqual(storage.getMatroskaProxy(), disabled);
  assert.deepEqual(storage.management().matroskaProxy, disabled);
  assert.deepEqual(storage.deliveryStatus().matroskaProxy, disabled);
  const published: unknown[] = [];
  const unsubscribe = storage.matroskaProxy.subscribe(() => published.push(storage.matroskaProxy.current()));
  const relay = await storage.manage({ action: 'create-proxy', revision: storage.deliveryStatus().revision, id: 'relay',
    url: 'https://relay.example/', secrets: { signingSecret: 'relay-only-signing-key' } });
  const profile = await storage.manage({ action: 'create-proxy', revision: relay.revision, id: 'tracks',
    url: 'https://tracks.example/edge', secrets: { signingSecret: 'tracks-only-signing-key', sealingSecret: 'tracks-only-sealing-key' } });
  const vfs = await storage.updateDelivery({ revision: profile.revision, mounts: [], streamProxy: 'relay' });
  assert.deepEqual(published, []);
  const enabled = await storage.updateDelivery({ revision: vfs.revision, matroskaProxy: builtIn });
  assert.deepEqual(enabled.matroskaProxy, builtIn);
  const selected = await storage.withGeneration(async () => {
    const saved = await storage.updateDelivery({ revision: enabled.revision, matroskaProxy: external });
    assert.deepEqual(storage.getMatroskaProxy(), builtIn);
    assert.deepEqual(storage.matroskaProxy.current(), { mode: 'external', url: 'https://tracks.example/edge' });
    return saved;
  });
  assert.deepEqual(selected.matroskaProxy, external);
  assert.equal(storage.getStreamProxy()?.url, 'https://relay.example/');
  const resolved = storage.getMatroskaProxy();
  assert.deepEqual(resolved, { mode: 'external', proxy: { url: 'https://tracks.example/edge',
    signingSecret: 'tracks-only-signing-key', sealingSecret: 'tracks-only-sealing-key' } });
  const reject = storage.subscribe(() => {
    if (storage.getMatroskaProxy().mode === 'disabled') throw new Error('Rejected runtime reload');
  });
  await assert.rejects(storage.updateDelivery({ revision: selected.revision, matroskaProxy: disabled }), /Rejected runtime reload/u);
  reject();
  assert.deepEqual(storage.getMatroskaProxy(), resolved);
  assert.deepEqual(published, [builtIn, { mode: 'external', url: 'https://tracks.example/edge' }]);
  unsubscribe();
  await storage.close();
  const saved = await readFile(filename, 'utf8');
  assert.deepEqual(JSON.parse(saved).matroskaProxy, external);
  assert.doesNotMatch(saved, /relay-only|tracks-only/u);
  const reopened = await openStorageFixture(t, filename);
  assert.deepEqual(reopened.getMatroskaProxy(), resolved);
  assert.deepEqual(reopened.matroskaProxy.current(), { mode: 'external', url: 'https://tracks.example/edge' });
  const revision = reopened.deliveryStatus().revision;
  await assert.rejects(reopened.manage({ action: 'remove-proxy', revision, id: 'tracks' }), TypeError);
  const off = await reopened.updateDelivery({ revision, matroskaProxy: disabled });
  const removed = await reopened.manage({ action: 'remove-proxy', revision: off.revision, id: 'tracks' });
  assert.deepEqual(removed.matroskaProxy, disabled);
  assert.equal(removed.streamProxy.selected, 'relay');
  await reopened.close();
  const cold = await openStorageFixture(t, filename);
  assert.deepEqual(cold.getMatroskaProxy(), disabled);
  assert.equal(cold.getStreamProxy()?.url, 'https://relay.example/');
  await assert.rejects(cold.configure({ ...cold.configuration(), matroskaProxy: external }), TypeError);
});

test('narrowing the HTTPS default persists across a restart', async t => {
  const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
  const storage = await openStorageFixture(t, filename);
  const configuration = storage.configuration();
  configuration.prefixes.find(prefix => prefix.identityRoot === 'https:')!.identityRoot = 'https://media.example/';
  await storage.configure(configuration);
  await storage.close();
  const reopened = await openStorageFixture(t, filename);
  assert.equal(reopened.configuration().instances.filter(instance => instance.id === 'http:https').length, 1);
  assert.equal(reopened.mediaFileSystem.resolve('https://media.example/movie').mount.instanceId, 'http:https');
  assert.throws(() => reopened.mediaFileSystem.resolve('https://other.example/movie'), { code: 'not-found' });
});

test('archive bindings identify the root volume and each nested device by its mount point', async t => {
  const root = await fixtureDirectory(t);
  const stats = new Map<string, [bigint, bigint]>([['/root', [1n, 10n]], ['/root/sub', [1n, 20n]], ['/root/sub/file', [1n, 30n]]]);
  const adapter = new LocalAdapter({ root });
  adapter.fileStat = async name => {
    const identity = stats.get(name);
    if (!identity) throw Object.assign(new Error('missing'), { code: 'not-found' });
    const [dev, ino] = identity;
    return Object.assign(await stat(root, { bigint: true }), { dev, ino });
  };
  const definition = { instances: [{ id: 'volume', type: 'fixture', config: {} }],
    mounts: [{ path: '/v', instanceId: 'volume', root: '/root', capabilities: {} }],
    prefixes: [{ identityRoot: '/media', accessRoot: '/v', returnAccess: 'Original volume' }] };
  const plugins = { entries: () => [{ type: 'fixture', create: () => adapter }] };
  await withArchivedStorage(definition, { plugins }, async (_files, binding) => {
    const rootBinding = createHash('sha256').update(JSON.stringify(['volume', '/root/sub/file', ['1', '10']])).digest('hex');
    assert.equal(await binding('/media/sub/file'), rootBinding);
    stats.set('/root/sub', [2n, 1n]);
    stats.set('/root/sub/file', [2n, 3n]);
    const nested = await binding('/media/sub/file');
    assert.notEqual(nested, rootBinding);
    stats.delete('/root/sub/file');
    assert.equal(await binding('/media/sub/file'), nested);
    stats.set('/root/sub', [2n, 4n]);
    assert.notEqual(await binding('/media/sub/file'), nested);
    stats.set('/root/sub', [1n, 20n]);
    assert.equal(await binding('/media/sub/file'), rootBinding);
  });
});

for (const [parentSensitive, childSensitive] of [[true, false], [false, true], [false, false], [true, true]] as const) {
  test(`DATA-2/CI-05: nested mount write protection follows mount caseSensitive declarations (parent=${parentSensitive}, child=${childSensitive})`, async t => {
    const { VirtualFileSystem, StorageRegistry } = await import('../../src/storage/index.js');
    const { MemoryStorageAdapter } = await import('../../src/storage/testing/memory-adapter.js');
    const parentWrites: string[] = [], childWrites: string[] = [];
    const makeTrackingAdapter = (log: string[], writable: boolean) => {
      const base = new MemoryStorageAdapter();
      const origWrite = base.write.bind(base);
      const origDelete = base.delete.bind(base);
      base.write = async (target, data, options) => {
        log.push('write:' + target);
        return origWrite(target, data, options);
      };
      base.delete = async (target, options) => {
        log.push('delete:' + target);
        return origDelete(target, options);
      };
      if (!writable) {
        Object.defineProperty(base, 'capabilities', {
          value: Object.freeze({ ...base.capabilities, create: false, replace: false, mkdir: false, delete: false, rename: false, atomicReplace: false }),
        });
      }
      return base;
    };
    const registry = new StorageRegistry();
    registry.registerType('tracking', (config: { role: 'parent' | 'child' }) =>
      config.role === 'parent' ? makeTrackingAdapter(parentWrites, true) : makeTrackingAdapter(childWrites, false));
    await registry.createInstance('parent', 'tracking', { role: 'parent' });
    await registry.createInstance('child', 'tracking', { role: 'child' });
    const vfs = new VirtualFileSystem(registry);
    vfs.mount({
      path: '/media',
      instanceId: 'parent',
      root: '/',
      caseSensitive: parentSensitive,
      capabilities: { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true },
    });
    vfs.mount({
      path: '/media/Archive',
      instanceId: 'child',
      root: '/',
      caseSensitive: childSensitive,
      capabilities: {},
    });

    // Exact child path always resolves to read-only child and rejects writes.
    assert.equal(vfs.resolve('/media/Archive/item.txt').mount.instanceId, 'child');
    await assert.rejects(vfs.write('/media/Archive/item.txt', Buffer.from('blocked')), { code: 'not-supported' });
    assert.deepEqual(childWrites, []);

    // Unrelated parent path always writes to parent without touching child.
    await vfs.write('/media/other.txt', Buffer.from('ok'));
    assert.deepEqual(parentWrites, ['write:/other.txt']);
    assert.deepEqual(childWrites, []);

    // Case-aliased child path (/media/archive/...) must be rejected whenever either
    // parent or child is declared case-insensitive, even on Linux.
    if (!parentSensitive || !childSensitive) {
      await assert.rejects(vfs.write('/media/archive/item.txt', Buffer.from('escape')), { code: 'permission-denied' });
      await assert.rejects(vfs.delete('/media/archive'), { code: 'permission-denied' });
      assert.throws(() => vfs.mount({
        path: '/media/archive', instanceId: 'parent', root: '/', caseSensitive: true, capabilities: {},
      }), { code: 'already-exists' });
      assert.deepEqual(parentWrites, ['write:/other.txt']);
      assert.deepEqual(childWrites, []);
    } else {
      // Both parent and child explicitly declare caseSensitive: true -> distinct paths on parent are allowed.
      await vfs.mkdir('/media/archive');
      await vfs.write('/media/archive/item.txt', Buffer.from('distinct'));
      assert.deepEqual(parentWrites, ['write:/other.txt', 'write:/archive/item.txt']);
      assert.deepEqual(childWrites, []);
    }

    // Also verify configured bootstrap preserves prefix/mount caseSensitive across restart.
    const directory = await fixtureDirectory(t), filename = path.join(directory, 'storage.json');
    const parentRoot = path.join(directory, 'parent'), childRoot = path.join(directory, 'child');
    await mkdir(parentRoot); await mkdir(childRoot);
    await writeFile(filename, JSON.stringify({
      instances: [
        { id: 'parent', type: 'local', config: { root: parentRoot, writable: true } },
        { id: 'child', type: 'local', config: { root: childRoot, writable: false } },
      ],
      mounts: [
        { path: '/media', instanceId: 'parent', root: '/', caseSensitive: parentSensitive, capabilities: { create: true, replace: true, mkdir: true, delete: true } },
        { path: '/archive', instanceId: 'child', root: '/', caseSensitive: childSensitive, capabilities: {} },
      ],
      prefixes: [
        { identityRoot: '/mnt/media', accessRoot: '/media', style: 'posix', caseSensitive: parentSensitive, returnAccess: 'Parent media root' },
        { identityRoot: '/mnt/media/Archive', accessRoot: '/archive', style: 'posix', caseSensitive: childSensitive, returnAccess: 'Read-only archive' },
      ],
    }));
    const storage = await openStorageFixture(t, filename);
    const parentMount = storage.vfs.mountDefinitions().find(m => m.path === '/media');
    const childMount = storage.vfs.mountDefinitions().find(m => m.path === '/media/Archive');
    assert.equal(parentMount?.caseSensitive, parentSensitive);
    assert.equal(childMount?.caseSensitive, childSensitive);
    if (!parentSensitive || !childSensitive) {
      await assert.rejects(storage.vfs.write('/media/archive/item.txt', Buffer.from('escape')), { code: 'permission-denied' });
    }
    await storage.close();
  });
}
