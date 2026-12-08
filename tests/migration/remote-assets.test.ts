import type { StorageWriteOptions } from '../../src/storage/contracts.js';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { StatePackageManifest } from '../../src/migration/state-package.js';
import type { BinaryLike } from 'node:crypto';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { StorageWriteData } from '../../src/storage/contracts.js';
import type { StorageAdapter } from '../../src/storage/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, readdir, access, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tableDefinition } from '../../src/database/model.js';
import { createStatePackage, verifyStatePackage, restoreStatePackage, restoreRemoteStatePackage } from '../../src/migration/state-package.js';
import { StorageRegistry, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { createInstanceFixture } from './instance-fixture.ts';

const itemId = '71717171-7171-7171-7171-717171717171';
const nfoBytes = Buffer.from('<movie><title>Current 中文</title></movie>');
const subtitleModified = '2018-02-03T04:05:06.789Z';
const sha = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const emptyRow = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false : column.type === 'TEXT' ? '' : 0] as const));

async function fixture(t: import('node:test').TestContext, { linkedNfo = false, weakVersion = false }: { linkedNfo?: boolean; weakVersion?: boolean } = {}) {
  const instance = await createInstanceFixture(t, { prefix: 'remote-state-' });
  const { directory, database } = instance;
  const registry = new StorageRegistry(); registry.registerType('fixture', () => new MemoryStorageAdapter());
  const source = await registry.createInstance('source', 'fixture', {});
  const target = await registry.createInstance('target', 'fixture', {});
  if (weakVersion) (source as WritableTestDouble<typeof source>).capabilities = Object.freeze({ ...source.capabilities, reliableVersion: false });
  await source.write!('/movie.nfo', nfoBytes);
  await source.write!('/movie.srt', Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nUpdated captions\n'), { modified: subtitleModified });
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/source', instanceId: 'source', capabilities: {} });
  vfs.mount({ path: '/target', instanceId: 'target', capabilities: {
    create: true, replace: true, conditionalWrite: true, atomicReplace: true
  } });
  const destination = path.join(directory, 'package');
  const mediaAccess = { scope: 'explicit-items', items: [] as Array<{ itemId: string; identityRoot: string; identityPath: string; enumeration: { kind: string; root: string; }; read: { kind: string; }; expected: { bytes: string; sha256: string; range: { start: string; end: string; sha256: string; }; }; sidecars: unknown }> };
  if (linkedNfo) {
    database.insert('BaseItems', { ...emptyRow('BaseItems'), Id: itemId, Path: 'Z:\\Media\\feature.mkv', Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
      MediaType: 'Video', IsInMixedFolder: false, Data: '{"VideoType":"VideoFile"}' });
    mediaAccess.items.push({ itemId, identityRoot: 'Z:\\Media', identityPath: 'Z:\\Media\\feature.mkv', enumeration: { kind: 'native-filesystem', root: 'Z:\\Media' },
      read: { kind: 'native-local-media-proxy' }, expected: { bytes: '10', sha256: sha(Buffer.alloc(10)), range: { start: '0', end: '0', sha256: sha(Buffer.alloc(1)) } },
      sidecars: [{ kind: 'nfo', identityPath: 'Z:\\Media\\movie.nfo', read: { kind: 'native-filesystem-sidecar' }, stateAssetId: 'movie-nfo',
        expected: { bytes: String(nfoBytes.length), sha256: sha(nfoBytes) } }] });
  }
  const options = { destination, mediaAccess, remoteState: { vfs, assets: [
    { assetId: 'movie-nfo', virtualPath: '/source/movie.nfo', restorePath: 'movie.nfo', kind: 'nfo' },
    { assetId: 'movie-subtitle', virtualPath: '/source/movie.srt', restorePath: 'movie.srt', kind: 'subtitle' },
  ] } };
  t.after(async () => { await registry.close(); });
  const create = async () => createStatePackage(await instance.packageOptions(options));
  return { directory, source, target, vfs, database, destination, options, create };
}

async function resignManifest(directory: string, manifest: StatePackageManifest ) {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(directory, 'manifest.json'), text);
  await writeFile(path.join(directory, 'COMMITTED'), `${JSON.stringify({ generation: manifest.generation,
    manifestSha256: createHash('sha256').update(text).digest('hex') }, null, 2)}\n`);
}
async function content(adapter: StorageAdapter, name: string) {
  const handle = await adapter.openRead(name);
  try { const chunks: Array<Buffer<ArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); }
  finally { await handle.close(); }
}
const targets = { 'movie-nfo': '/target/movie.nfo', 'movie-subtitle': '/target/movie.srt' };
const captureStagingPath = (destination: string) => path.join(path.dirname(destination), `.${path.basename(destination)}.mediamanager-package-staging`);

test('current remote NFO and subtitles join the database generation and restore to a separate backend', async t => {
  const { source, target, vfs, create, destination } = await fixture(t, { linkedNfo: true });
  const manifest = (await create() as (StatePackageManifest) & { mediaAccess: { items: Array<{ sidecars: Array<{ stateAssetId: string }> }> } });
  assert.equal(manifest.remoteAssets.length, 2);
  assert.deepEqual(await verifyStatePackage(destination), manifest);
  const local = await restoreStatePackage(destination, path.join(path.dirname(destination), 'restored-instance'));
  await assert.rejects(access(path.join(local.destination, 'remote-assets')), { code: 'ENOENT' });
  await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets: { ...targets, 'movie-nfo': undefined, 'MOVIE-NFO': '/target/movie.nfo' } }), /canonical manifest asset IDs/u);
  const restored = await restoreRemoteStatePackage(destination, { vfs, targets });
  assert.equal(restored.complete, true);
  assert.deepEqual(await content(target, '/movie.nfo'), await content(source, '/movie.nfo'));
  assert.deepEqual(await content(target, '/movie.srt'), await content(source, '/movie.srt'));
  assert.equal((await target.stat('/movie.srt')).modified, subtitleModified);
  const retry = await restoreRemoteStatePackage(destination, { vfs, targets });
  assert.equal(retry.completed.every(item => item.reused), true);
  await target.write!('/movie.nfo', Buffer.from('newer independent edit'));
  await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets }), /overwrite|bound generation/u);
  assert.equal((await content(target, '/movie.nfo')).toString(), 'newer independent edit');
  const invalidVersion = structuredClone(manifest); invalidVersion.remoteAssets[0].remote.version = '';
  await resignManifest(destination, invalidVersion);
  await assert.rejects(verifyStatePackage(destination), /Invalid remote state asset declaration/u);
  manifest.mediaAccess.items[0].sidecars[0].stateAssetId = 'missing-nfo'; await resignManifest(destination, manifest);
  await assert.rejects(verifyStatePackage(destination), /state asset is missing/u);
});

test('remote restore never reports completion when a timestamp-capable target discards modification time', async (t) => {
  const { target, vfs, create, destination } = await fixture(t);
  await create();
  const write = target.write!.bind(target);
  const attempts: Array<unknown[]> = [];
  const writable: StorageAdapter & { write: NonNullable<StorageAdapter['write']> } = Object.assign(target, { write: target.write! });
  t.mock.method(writable, 'write', (filename: string, data: StorageWriteData, options: StorageWriteOptions = {}) => {
    attempts.push([filename, options.modified]);
    return write!(filename, data, { ...options, modified: undefined });
  });
  for (const reused of [false, true]) {
    await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets }), error => {
      assert.match(failureProperty(error, 'message') as string, /modification time does not match the manifest/u);
      assert.equal((fixtureValue(error, "remoteRestoreProgress") as Record<string, unknown>).complete, false);
      assert.deepEqual((fixtureValue(error, "remoteRestoreProgress", "completed") as Array<Record<string, unknown>>).map((value) => [value.assetId, value.reused]), [['movie-nfo', reused]]);
      return true;
    });
  }
  assert.deepEqual(attempts, [['/movie.nfo', undefined], ['/movie.srt', subtitleModified]]);
  assert.equal((await target.stat('/movie.srt')).modified, null);
});

test('remote restore applies symmetric 1 microsecond modification time tolerance and rejects out-of-range offsets', async t => {
  const cases: ReadonlyArray<readonly [label: string, observed: string, allowed: boolean]> = [
    ['-2 us', '2018-02-03T04:05:06.788998Z', false],
    ['-1 us', '2018-02-03T04:05:06.788999Z', true],
    ['0 us', '2018-02-03T04:05:06.789000Z', true],
    ['+1 us', '2018-02-03T04:05:06.789001Z', true],
    ['+2 us', '2018-02-03T04:05:06.789002Z', false],
  ];
  for (const [label, observed, allowed] of cases) await t.test(label, async t => {
    const { target, vfs, create, destination } = await fixture(t);
    await create();
    const stat = target.stat.bind(target);
    const statTarget: StorageAdapter = target;
    t.mock.method(statTarget, 'stat', async (filename: string, options?: Parameters<StorageAdapter['stat']>[1]) => {
      const result = await stat(filename, options);
      return filename === '/movie.srt' ? { ...result, modified: observed } : result;
    });
    if (allowed) {
      const restored = await restoreRemoteStatePackage(destination, { vfs, targets });
      assert.equal(restored.complete, true);
    } else {
      await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets }),
        /modification time does not match the manifest/u);
    }
  });
});

test('remote restore accepts ISO string, epoch number, and Date timestamps for the same millisecond and records partial progress on mismatches', async t => {
  const expectedMs = Date.parse(subtitleModified);
  const accepted: ReadonlyArray<readonly [label: string, observed: string | number | Date]> = [
    ['ISO string', subtitleModified],
    ['epoch millisecond number', expectedMs],
    ['Date instance', new Date(expectedMs)],
    ['fractional epoch number (+1 us)', expectedMs + 0.001],
  ];
  for (const [label, observed] of accepted) await t.test(`accepts ${label}`, async t => {
    const { target, vfs, create, destination } = await fixture(t);
    const manifest = await create();
    const expectedSubtitle = manifest.remoteAssets.find(asset => asset.remote.assetId === 'movie-subtitle')!;
    const stat = target.stat.bind(target);
    const statTarget: StorageAdapter = target;
    t.mock.method(statTarget, 'stat', async (filename: string, options?: Parameters<StorageAdapter['stat']>[1]) => {
      const result = await stat(filename, options);
      return filename === '/movie.srt' ? { ...result, modified: observed } : result;
    });
    const restored = await restoreRemoteStatePackage(destination, { vfs, targets });
    assert.equal(restored.complete, true);
    assert.equal(restored.completed.find(entry => entry.assetId === 'movie-subtitle')?.sha256, expectedSubtitle.sha256);
    assert.equal(sha(await content(target, '/movie.srt')), expectedSubtitle.sha256);
  });

  const rejected: ReadonlyArray<readonly [label: string, observed: string | number | Date | null]> = [
    ['epoch number +1 ms', expectedMs + 1],
    ['fractional epoch number +500 us', expectedMs + 0.5],
    ['Date instance -1 ms', new Date(expectedMs - 1)],
    ['NaN number', Number.NaN],
    ['invalid Date', new Date(Number.NaN)],
    ['missing timestamp', null],
  ];
  for (const [label, observed] of rejected) await t.test(`rejects ${label}`, async t => {
    const { target, vfs, create, destination } = await fixture(t);
    await create();
    const stat = target.stat.bind(target);
    const statTarget: StorageAdapter = target;
    t.mock.method(statTarget, 'stat', async (filename: string, options?: Parameters<StorageAdapter['stat']>[1]) => {
      const result = await stat(filename, options);
      return filename === '/movie.srt' ? { ...result, modified: observed } : result;
    });
    await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets }), error => {
      assert.match(failureProperty(error, 'message') as string, /modification time does not match the manifest/u);
      const progress = fixtureValue(error, 'remoteRestoreProgress') as { complete: boolean; completed: Array<{ assetId: string }> };
      assert.equal(progress.complete, false);
      assert.deepEqual(progress.completed.map(item => item.assetId), ['movie-nfo']);
      return true;
    });
  });
});

test('linked NFO state assets reject missing, wrong-kind and mismatched captures before commit', async t => {
  for (const [name, change, pattern] of [
    ['missing association', (options: Awaited<ReturnType<typeof fixture>>['options']) => { (fixtureValue(options.mediaAccess.items[0].sidecars, "0") as { stateAssetId: string }).stateAssetId = 'missing-nfo'; }, /state asset is missing/u],
    ['wrong association', (options: Awaited<ReturnType<typeof fixture>>['options']) => { (fixtureValue(options.mediaAccess.items[0].sidecars, 0) as { stateAssetId: string }).stateAssetId = 'movie-subtitle'; }, /wrong kind/u],
    ['wrong digest', (options: Awaited<ReturnType<typeof fixture>>['options']) => { (fixtureValue(options.mediaAccess.items[0].sidecars, 0, 'expected') as { sha256: string }).sha256 = sha(Buffer.alloc(nfoBytes.length)); }, /content differs/u],
  ] satisfies [unknown, unknown, unknown][]) await t.test(name, async t => {
    const { options, create, destination } = await fixture(t, { linkedNfo: true }); change(options);
    await assert.rejects(create(), pattern);
    await assert.rejects(access(path.join(destination, 'COMMITTED')));
  });
});

test('remote capture rejects duplicate canonical virtual paths and asset IDs', async t => {
  type RawDeclaration = { assetId: string; virtualPath: string; restorePath: string; kind: 'nfo'; note?: string };
  const cases: [name: string, declaration: RawDeclaration, failure: RegExp][] = [
    ['virtual path', { assetId: 'duplicate-source', virtualPath: '/source//movie.nfo', restorePath: 'copy.nfo', kind: 'nfo' }, /virtual path/u],
    ['asset ID', { assetId: 'movie-nfo', virtualPath: '/source/other.nfo', restorePath: 'copy.nfo', kind: 'nfo' }, /asset ID/u],
    ['non-canonical asset ID', { assetId: 'MOVIE-NFO', virtualPath: '/source/other.nfo', restorePath: 'copy.nfo', kind: 'nfo' }, /canonical asset ID/u],
    ['unknown declaration field', { assetId: 'copy-nfo', virtualPath: '/source/other.nfo', restorePath: 'copy.nfo', kind: 'nfo', note: 'unexpected' }, /only a canonical asset ID/u],
  ];
  for (const [name, duplicate, pattern] of cases) await t.test(name, async t => {
    const { options, create, destination } = await fixture(t);
    options.remoteState.assets.push(duplicate);
    await assert.rejects(create(), pattern);
    await assert.rejects(access(path.join(destination, 'COMMITTED')));
  });
});

test('remote package paths keep case-sensitive names and cannot alias identical staged content', async t => {
  const { source, target, create, destination, options, vfs } = await fixture(t);
  const parent = path.dirname(destination), probe = path.join(parent, 'Name.probe');
  await writeFile(probe, 'case probe', { flag: 'wx' });
  let caseFolds = false;
  try {
    await access(path.join(parent, 'name.probe'));
    caseFolds = true;
  } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  await unlink(probe);

  await source.write!('/another.nfo', nfoBytes);
  options.remoteState.assets = [
    { assetId: 'first', virtualPath: '/source/movie.nfo', restorePath: 'Logo.nfo', kind: 'nfo' },
    { assetId: 'second', virtualPath: '/source/another.nfo', restorePath: 'logo.nfo', kind: 'nfo' },
  ];
  if (caseFolds) {
    await assert.rejects(create(), error => {
      assert.match((failureProperty(error, 'message') as string), /target differs from the bound generation/u);
      assert.match((failureProperty(error, 'cause') as Error).message, /collides with an existing filesystem name/u);
      return true;
    });
    const staging = path.join(captureStagingPath(destination), 'files/remote-assets');
    assert.deepEqual(await readdir(staging), ['Logo.nfo']);
    assert.deepEqual(await readFile(path.join(staging, 'Logo.nfo')), nfoBytes);
    await assert.rejects(access(destination), { code: 'ENOENT' });
  } else {
    await create();
    assert.deepEqual((await readdir(path.join(destination, 'files/remote-assets'))).sort(), ['Logo.nfo', 'logo.nfo']);
    const result = await restoreRemoteStatePackage(destination, {
      vfs, targets: { first: '/target/Logo.nfo', second: '/target/logo.nfo' },
    });
    assert.equal(result.complete, true);
    assert.deepEqual(await content(target, '/Logo.nfo'), nfoBytes);
    assert.deepEqual(await content(target, '/logo.nfo'), nfoBytes);
  }
});

test('one remote asset cannot be linked to multiple media access NFO sidecars', async t => {
  const { options, create, database, destination } = await fixture(t, { linkedNfo: true });
  const secondId = '72727272-7272-7272-7272-727272727272';
  database.insert('BaseItems', { ...emptyRow('BaseItems'), Id: secondId, Path: 'Z:\\Media\\feature2.mkv', Type: 'MediaBrowser.Controller.Entities.Movies.Movie',
    MediaType: 'Video', IsInMixedFolder: false, Data: '{"VideoType":"VideoFile"}' });
  const second = structuredClone(options.mediaAccess.items[0]); second.itemId = secondId; second.identityPath = 'Z:\\Media\\feature2.mkv';
  options.mediaAccess.items.push(second);
  await assert.rejects(create(), /linked by more than one media access sidecar/u);
  await assert.rejects(access(path.join(destination, 'COMMITTED')));
});

test('a remote sidecar change during database export prevents generation commit', async t => {
  const { source, database, destination, create } = await fixture(t);
  const originalRows = database.rows.bind(database);
  let changed = false;
  database.rows = new Proxy(originalRows, { async apply(readRows, receiver, args) {
    if (!changed) { changed = true; await source.write!('/movie.nfo', Buffer.from('concurrent remote edit')); }
    return Reflect.apply(readRows, receiver, args);
  } });
  await assert.rejects(create(), /Remote state changed/);
  await assert.rejects(access(path.join(destination, 'COMMITTED')));
  const progress = JSON.parse(await readFile(path.join(captureStagingPath(destination), 'progress.json'), 'utf8'));
  assert.equal(progress.stage, 'preflight');
  assert.match(progress.lastError, /Remote state changed/u);
});

test('remote capture binds sources without a reliable version by their bytes', async t => {
  const { create, destination, vfs, target } = await fixture(t, { weakVersion: true });
  const manifest = await create();
  assert.ok(manifest.remoteAssets.every(file => file.remote.version === null));
  assert.deepEqual(await verifyStatePackage(destination), manifest);
  await restoreRemoteStatePackage(destination, { vfs, targets });
  assert.deepEqual(await content(target, '/movie.nfo'), nfoBytes);
});

test('remote restore reports partial writes and resumes only matching completed assets', async t => {
  const { target, vfs, destination, create } = await fixture(t);
  await create();
  const write = target.write!.bind(target);
  target.write = async (name, ...args) => { if (name === '/movie.srt') throw new Error('injected remote failure'); return write!(name, ...args); };
  await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets }), error => {
    assert.equal((fixtureValue(error, "remoteRestoreProgress") as Record<string, unknown>).complete, false);
    assert.equal(fixtureValue(error, "remoteRestoreProgress", "completed", "length"), 1);
    return /injected/.test((failureProperty(error, 'message') as string));
  });
  target.write = write;
  const result = await restoreRemoteStatePackage(destination, { vfs, targets });
  assert.deepEqual(result.completed.map(item => item.reused), [true, false]);
});

test('remote restore rejects target aliases after VFS normalization without rejecting remote names', async t => {
  const { target, vfs, destination, create } = await fixture(t);
  await create();
  await assert.rejects(restoreRemoteStatePackage(destination, { vfs, targets: {
    'movie-nfo': '/target//shared.nfo',
    'movie-subtitle': '/target/shared.nfo/',
  } }), /Duplicate remote restore target/u);
  await assert.rejects(Promise.resolve(target.stat('/shared.nfo')), { code: 'not-found' });

  const restored = await restoreRemoteStatePackage(destination, { vfs, targets: {
    'movie-nfo': '/target/CON.txt',
    'movie-subtitle': '/target/caption.srt.',
  } });
  assert.equal(restored.complete, true);
  assert.deepEqual(await content(target, '/CON.txt'), nfoBytes);
  assert.match((await content(target, '/caption.srt.')).toString(), /Updated captions/u);
});

test('state-package restore paths preserve literal trailing dots and device-like names', async t => {
  const { vfs, destination, options, create } = await fixture(t);
  options.remoteState.assets[0].restorePath = 'COM¹.nfo';
  options.remoteState.assets[1].restorePath = 'LPT³.srt.';
  const manifest = await create();
  assert.deepEqual(manifest.remoteAssets.map(file => file.path), [
    'remote-assets/COM¹.nfo',
    'remote-assets/LPT³.srt.',
  ]);
  await verifyStatePackage(destination);
  const restored = await restoreRemoteStatePackage(destination, { vfs, targets });
  assert.equal(restored.complete, true);
});
