import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
