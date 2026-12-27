import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, link, mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createStatePackage, verifyStatePackage, restoreStatePackage, inventoryUnder, encodeStateControl,
  statePackageManifestLimit } from '../../src/migration/state-package.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { cloneStoppedInstance } from '../../src/migration/instance-copy.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { createIsolatedOfflineCopyCaptureSession } from '../../src/migration/capture-session.js';
import { seedAllTables } from '../database/fixtures.ts';
import { createInstanceFixture } from './instance-fixture.ts';

const reservedRestorePaths = ['mediamanager-state.json', 'mediamanager-state.json.tmp', 'COMMITTED', 'COMMITTED.tmp',
  'manifest.json', 'manifest.json.tmp', 'progress.json', 'progress.json.tmp'];

test('inventory preserves sorted depth-first paths through a 160,000-file subtree', async () => {
  const root = path.resolve('virtual-state');
  const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + String(i).padStart(3, '0'));
  const groups = names('group', 500), leaves = names('file', 320);
  const entry = (name: string, directory: boolean) => ({ name, isDirectory: () => directory, isFile: () => !directory });
  const tree = {
    realpath: async <Value>(filename: Value) => filename,
    lstat: async (filename: string) => ({ isSymbolicLink: () => false, isDirectory: () => !path.basename(filename).startsWith('file') }),
    async readdir(directory: string) {
      if (directory === root) return [entry('tree', true)];
      const parent = path.basename(directory) === 'tree';
      return (parent ? groups : leaves).map(name => entry(name, parent)).reverse();
    },
  };
  const { files, directories } = await inventoryUnder(root, tree);
  assert.deepEqual(directories, ['tree', ...groups.map(group => path.join('tree', group))]);
  assert.deepEqual(files, groups.flatMap(group => leaves.map(file => path.join('tree', group, file))));
});
const conflictingRestorePaths = [
  ...reservedRestorePaths.flatMap(value => [value, `${value.toUpperCase()}/jellyfin.db`]),
  'config/system.xml', 'CONFIG/SYSTEM.XML', 'config', 'config/system.xml/jellyfin.db',
];

async function resignManifest<Manifest extends { generation: string }>(directory: string, manifest: Manifest) {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(directory, 'manifest.json'), text);
  const commit = { generation: manifest.generation,
    manifestSha256: createHash('sha256').update(text).digest('hex') };
  await writeFile(path.join(directory, 'COMMITTED'), `${JSON.stringify(commit, null, 2)}\n`);
}

const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const captureStagingPath = (destination: string) => path.join(path.dirname(destination), `.${path.basename(destination)}.mediamanager-package-staging`);

test('measure manifest headroom for 160,000 metadata sidecars against the actual state package codec', async t => {
  const fixture = await createInstanceFixture(t);
  seedAllTables(fixture.database);
  const destination = path.join(fixture.directory, 'manifest-capacity');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination }));
  const captured = await readFile(path.join(destination, 'manifest.json'));
  assert.deepEqual(encodeStateControl('manifest.json', JSON.parse(captured.toString('utf8'))), captured);
  const file = manifest.instanceFiles.find(row => row.path === 'config/system.xml');
  const directory = manifest.directories.find(row => row.path === 'data/metadata');
  assert.ok(file && directory);
  const initial = manifest.instanceFiles.length;
  const assets = ['poster.jpg', 'backdrop.jpg', 'logo.png', 'movie.nfo', 'subtitles/en-US.srt'];
  const root = directory.path + '/library';
  manifest.directories.push({ ...directory, path: root });
  const prefixes = new Set<string>();
  for (let index = 0; index < 32000; index++) {
    const digest = createHash('sha256').update('media-' + index).digest('hex');
    const prefix = root + '/' + digest.slice(0, 2), folder = prefix + '/' + digest.slice(0, 32);
    if (!prefixes.has(prefix)) {
      prefixes.add(prefix);
      manifest.directories.push({ ...directory, path: prefix });
    }
    manifest.directories.push({ ...directory, path: folder }, { ...directory, path: folder + '/subtitles' });
    for (const [part, name] of assets.entries()) {
      manifest.instanceFiles.push({ ...file, path: folder + '/' + name, sha256: createHash('sha256').update(digest + name).digest('hex'),
        bytes: [128000, 1800000, 52000, 3900, 83200][part] + index });
    }
  }
  const bytes = encodeStateControl('manifest.json', manifest).byteLength;
  const headroomBytes = statePackageManifestLimit - bytes;
  t.diagnostic(JSON.stringify({ platform: process.platform, sidecars: manifest.instanceFiles.length - initial,
    directories: manifest.directories.length, capturedBytes: captured.length, bytes, limitBytes: statePackageManifestLimit, headroomBytes }));
  assert.equal(manifest.instanceFiles.length - initial, 160000);
  assert.ok(bytes > captured.length && headroomBytes > 0);
  // With the fixed manifest envelope still present this multibyte field exceeds
  // the byte budget even though its UTF-16 length is smaller than the margin.
  manifest.extensionState = { ...manifest.extensionState, note: '\u2606'.repeat(Math.ceil(headroomBytes / 3) + 32) };
  assert.throws(() => encodeStateControl('manifest.json', manifest), /manifest\.json exceeds its size limit/);
  assert.deepEqual(await readFile(path.join(destination, 'manifest.json')), captured);
});

test('capture reuse compares relation order in a sealed historical state package', async t => {
  const fixture = await createInstanceFixture(t), destination = path.join(fixture.directory, 'package');
  seedAllTables(fixture.database);
  const row = fixture.database.rows('ItemValuesMap')[0], value = fixture.database.rows('ItemValues')[0];
  const second = 'BBBBBBBB-0000-4000-8000-000000000002';
  fixture.database.insert('ItemValues', { ...value, ItemValueId: second, Value: 'Second', CleanValue: 'second' });
  fixture.database.insert('ItemValuesMap', { ...row, ItemValueId: second });
  const options = await fixture.packageOptions({ destination });
  const manifest = await createStatePackage(options), filename = path.join(destination, manifest.database.path);
  const packaged = new SqliteDatabase(filename);
  try {
    packaged.delete('ItemValuesMap', row);
    packaged.insert('ItemValuesMap', row);
  } finally { packaged.close(); }
  // Under R21 v1 unified digests, relation order is part of the sealed database content digest.
  manifest.database.sha256 = createHash('sha256').update(await readFile(filename)).digest('hex');
  await resignManifest(destination, manifest);
  await assert.rejects(verifyStatePackage(destination), /Database content digest mismatch/);
  await assert.rejects(createStatePackage(options), /Database content digest mismatch/);
});

test('state package captures complete instance roots and unknown assets, then detects tampering', async t => {
  const fixture = await createInstanceFixture(t, { baseline: 'fixture-baseline' });
  seedAllTables(fixture.database);
  await mkdir(path.join(fixture.root, 'config/plugins'));
  await writeFile(path.join(fixture.root, 'config/plugins/unknown.bin'), Buffer.from([0, 255, 0, 2]));
  const destination = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination, extensionState: { mount: '/媒体' } }));
  assert.equal(manifest.instanceFiles.some(file => file.path === 'config/plugins/unknown.bin'), true);
  assert.equal(manifest.remoteAssets.length, 0);
  assert.equal(manifest.directories.some(directory => directory.path === 'cache'), true);
  assert.equal(manifest.directories.some(directory => directory.path === 'log'), true);
  assert.equal(manifest.directories.some(directory => directory.path === 'data/metadata'), true);
  await verifyStatePackage(destination);

  const restored = await restoreStatePackage(destination, path.join(fixture.directory, 'restored'));
  assert.equal(restored.mediaAccessVerified, false);
  assert.equal(restored.resumed, false);
  assert.equal(restored.alreadyRestored, false);
  assert.match(await readFile(path.join(restored.destination, 'config/system.xml'), 'utf8'), /UICulture/u);
  assert.equal(await readFile(path.join(restored.destination, 'config/plugins/unknown.bin'), 'hex'), '00ff0002');
  for (const relative of ['cache', 'log', 'data/metadata']) assert.equal((await stat(path.join(restored.destination, relative))).isDirectory(), true);
  const restoredState = JSON.parse(await readFile(path.join(restored.destination, 'mediamanager-state.json'), 'utf8'));
  assert.equal(restoredState.stage, 'complete');
  assert.equal(restoredState.destination, restored.destination);
  assert.match(restoredState.manifestSha256, /^[a-f0-9]{64}$/u);

  await writeFile(path.join(destination, 'files/config/system.xml'), 'tampered');
  await assert.rejects(verifyStatePackage(destination), /checksum/u);
});

test('state restore repairs staged permission drift and restores execute access', async t => {
  const fixture = await createInstanceFixture(t);
  const plugin = path.join(fixture.root, 'config/plugins');
  const helper = 'config/plugins/helper';
  const script = '#!/bin/sh\nprintf "%s\\n" "restored plugin helper"\n';
  const posix = process.platform !== 'win32';
  await mkdir(plugin);
  await writeFile(path.join(fixture.root, helper), script);
  await writeFile(path.join(plugin, 'private.dat'), 'private data');
  await writeFile(path.join(plugin, 'group.dat'), 'group-readable data');
  if (posix) {
    await chmod(path.join(fixture.root, helper), 0o750);
    await chmod(path.join(plugin, 'private.dat'), 0o600);
    await chmod(path.join(plugin, 'group.dat'), 0o640);
    t.diagnostic(`Exercising POSIX restore permissions as uid ${process.getuid!()}`);
    const stale = await fixture.packageOptions({ destination: path.join(fixture.directory, 'stale') });
    await chmod(path.join(fixture.root, helper), 0o640);
    await assert.rejects(createStatePackage(stale), /complete state generation is no longer current/u);
    await chmod(path.join(fixture.root, helper), 0o750);
  }
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  const destination = path.join(fixture.directory, 'restored');
  const staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
  const controller = new AbortController();
  await assert.rejects(restoreStatePackage(packageDirectory, destination, {
    signal: controller.signal,
    onProgress: ({ path: relative }) => { if (relative === helper) controller.abort(); },
  }), /abort/iu);
  if (posix) await chmod(path.join(staging, helper), 0o600);

  const restored = await restoreStatePackage(packageDirectory, destination);
  assert.equal(restored.resumed, true);
  assert.equal(await readFile(path.join(destination, helper), 'utf8'), script);
  assert.equal(await readFile(path.join(destination, 'config/plugins/private.dat'), 'utf8'), 'private data');
  assert.equal(await readFile(path.join(destination, 'config/plugins/group.dat'), 'utf8'), 'group-readable data');
  if (posix) {
    for (const [file, mode] of [[helper, 0o750], ['config/plugins/private.dat', 0o600],
      ['config/plugins/group.dat', 0o640], ['data/data/jellyfin.db', 0o600]] satisfies [unknown, unknown][]) {
      assert.equal((await stat(path.join(destination, file))).mode & 0o777, mode);
    }
    await access(path.join(destination, helper), constants.X_OK);
    await chmod(path.join(destination, helper), 0o600);
    await assert.rejects(restoreStatePackage(packageDirectory, destination), /Restored asset permissions differ/u);
  }
});

test('state packages bind POSIX directory modes and seal nonempty directories after restore', async t => {
  const fixture = await createInstanceFixture(t);
  const parent = 'config/plugins', nested = `${parent}/private`, asset = `${nested}/settings.bin`;
  const archive = path.join(fixture.directory, 'package'), destination = path.join(fixture.directory, 'restored');
  const posix = process.platform !== 'win32';
  const directories = [[parent, 0o1550], [nested, 0o700]] satisfies [unknown, unknown][];
  let staging: ReturnType<typeof path.join> | undefined;
  try {
    await mkdir(path.join(fixture.root, nested), { recursive: true });
    await writeFile(path.join(fixture.root, asset), 'private plugin state');
    if (posix) {
      for (const [relative, mode] of directories) await chmod(path.join(fixture.root, relative), mode);
      const stale = await fixture.packageOptions({ destination: archive });
      await chmod(path.join(fixture.root, parent), 0o750);
      await assert.rejects(createStatePackage(stale), /complete state generation is no longer current/u);
      await chmod(path.join(fixture.root, parent), 0o1550);
    }
    const manifest = await createStatePackage(await fixture.packageOptions({ destination: archive }));
    for (const [relative, mode] of directories) {
      assert.equal(manifest.directories.find(entry => entry.path === relative)!.mode, posix ? mode : null);
    }
    const incomplete = structuredClone(manifest);
    Reflect.deleteProperty(incomplete.directories[0], 'mode');
    await resignManifest(archive, incomplete);
    await assert.rejects(restoreStatePackage(archive, destination), /Invalid state package directory declaration/u);
    await assert.rejects(stat(destination), { code: 'ENOENT' });
    await resignManifest(archive, manifest);
    staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
    const controller = new AbortController();
    await assert.rejects(restoreStatePackage(archive, destination, { signal: controller.signal,
      onProgress: ({ path: relative }) => { if (relative === asset) controller.abort(); },
    }), /abort/iu);
    await writeFile(path.join(staging, asset), 'Private plugin state');
    // A process can stop after sealing one directory in a restoring tree.
    if (posix) await chmod(path.join(staging, nested), 0o500);
    assert.equal((await restoreStatePackage(archive, destination)).resumed, true);
    assert.equal(await readFile(path.join(destination, asset), 'utf8'), 'private plugin state');
    if (posix) for (const [relative, mode] of directories) {
      assert.equal((await stat(path.join(destination, relative))).mode & 0o7777, mode);
    }
    assert.equal((await restoreStatePackage(archive, destination)).alreadyRestored, true);
    if (posix) {
      await chmod(path.join(destination, parent), 0o750);
      await assert.rejects(restoreStatePackage(archive, destination), /Restored directory permissions differ: config\/plugins/u);
    }
  } finally {
    if (posix) for (const root of [fixture.root, destination, staging].filter((value): value is NonNullable<typeof value> => Boolean(value))) for (const [relative] of directories) {
      try { await chmod(path.join(root!, relative), 0o700); }
      catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    }
  }
});

test('state restore repairs staged mtime drift and detects it in an already published destination', async t => {
  const fixture = await createInstanceFixture(t);
  const relative = 'config/stamped.bin', bytes = Buffer.from('unchanged asset bytes');
  const filename = path.join(fixture.root, relative);
  await writeFile(filename, bytes);
  await utimes(filename, 1_735_689_600.123456, 1_735_689_600.123456);
  const archive = path.join(fixture.directory, 'package'), destination = path.join(fixture.directory, 'restored');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: archive }));
  const expected = manifest.instanceFiles.find(file => file.path === relative)!.modifiedAt;
  assert.equal(expected, '2025-01-01T00:00:00.123Z');
  const staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
  const controller = new AbortController();
  await assert.rejects(restoreStatePackage(archive, destination, { signal: controller.signal,
    onProgress: ({ path: value }) => { if (value === relative) controller.abort(); },
  }), /abort/iu);
  const drift = new Date('2020-01-01T00:00:00Z');
  const stamp = async (file: string) => (await stat(file)).mtime.toISOString();
  const staged = path.join(staging, relative);
  assert.equal(await stamp(staged), expected);
  await utimes(staged, drift, drift);
  assert.deepEqual(await readFile(staged), bytes);
  const resumed = await restoreStatePackage(archive, destination, {
    onProgress: step => { if (step.path === relative) assert.equal(step.reused, false); },
  });
  const restored = path.join(destination, relative);
  assert.equal(resumed.resumed, true);
  assert.equal(await stamp(restored), expected);
  assert.deepEqual(await readFile(restored), bytes);
  assert.equal((await restoreStatePackage(archive, destination)).alreadyRestored, true);
  await utimes(restored, drift, drift);
  await assert.rejects(restoreStatePackage(archive, destination), /Restored asset modification time differs: config\/stamped\.bin/u);
  assert.equal(await stamp(restored), drift.toISOString());
  assert.deepEqual(await readFile(restored), bytes);
});

test('state packages preserve distinct filesystem spellings and never overwrite a case alias', async t => {
  const fixture = await createInstanceFixture(t);
  const metadata = path.join(fixture.root, 'data/metadata');
  await writeFile(path.join(metadata, 'Logo.png'), 'upper image');
  let distinctNames = true;
  try { await writeFile(path.join(metadata, 'logo.png'), 'lower image', { flag: 'wx' }); }
  catch (error) { if (failureProperty(error, 'code') !== 'EEXIST') throw error; distinctNames = false; }
  if (distinctNames) {
    for (const directory of ['People', 'people']) {
      await mkdir(path.join(metadata, directory));
      await writeFile(path.join(metadata, directory, 'photos.bin'), directory);
    }
  }
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  await verifyStatePackage(packageDirectory);
  const destination = path.join(fixture.directory, 'restored');
  const restored = await restoreStatePackage(packageDirectory, destination);
  assert.equal(await readFile(path.join(restored.destination, 'data/metadata/Logo.png'), 'utf8'), 'upper image');
  if (distinctNames) {
    assert.deepEqual((await readdir(path.join(restored.destination, 'data/metadata'))).sort(), ['Logo.png', 'People', 'logo.png', 'people']);
    assert.equal(await readFile(path.join(restored.destination, 'data/metadata/logo.png'), 'utf8'), 'lower image');
    for (const directory of ['People', 'people']) {
      assert.equal(await readFile(path.join(restored.destination, 'data/metadata', directory, 'photos.bin'), 'utf8'), directory);
    }
  } else {
    const target = path.join(fixture.directory, 'collision');
    const staging = path.join(fixture.directory, `.collision.mediamanager-restore-${manifest.generation}`);
    const alias = path.join(staging, 'data/metadata/logo.png');
    await assert.rejects(restoreStatePackage(packageDirectory, target, {
      onProgress: async ({ path: relative }) => {
        if (relative === manifest.database.restorePath) await writeFile(alias, 'independent image', { flag: 'wx' });
      },
    }), /collides with an existing filesystem name/u);
    assert.deepEqual(await readdir(path.dirname(alias)), ['logo.png']);
    assert.equal(await readFile(alias, 'utf8'), 'independent image');
    await assert.rejects(access(target), { code: 'ENOENT' });
    await unlink(alias);
    const retried = await restoreStatePackage(packageDirectory, target);
    assert.equal(retried.resumed, true);
    assert.deepEqual(await readdir(path.join(target, 'data/metadata')), ['Logo.png']);
    assert.equal(await readFile(path.join(target, 'data/metadata/Logo.png'), 'utf8'), 'upper image');
  }
});

test('Unicode system configuration survives cloning, packaging and restoration', async t => {
  for (const [encoding, customPaths] of [['utf-16le', false], ['utf-16le', true], ['utf-16be', true]] satisfies [unknown, unknown][]) {
    await t.test(`${encoding} with ${customPaths ? 'custom' : 'default'} paths`, async t => {
      const fixture = await createInstanceFixture(t);
      const metadata = path.join(fixture.directory, '外部 metadata & state');
      const cache = path.join(fixture.directory, '外部 cache');
      if (customPaths) {
        await mkdir(metadata);
        await mkdir(cache);
        await writeFile(path.join(metadata, 'asset.bin'), Buffer.from([0, 255, 2]));
      }
      const unknown = '<Extra xmlns="urn:future"><MetadataPath>preserve 中文</MetadataPath></Extra>';
      const paths = customPaths
        ? `<MetadataPath >${xml(metadata)}</MetadataPath><CachePath>${xml(cache)}</CachePath>`
        : '';
      const content = Buffer.from(`\uFEFF<?xml version="1.0" encoding="utf-16"?><ServerConfiguration>`
        + `<ServerName>Music 🎧 中文</ServerName>${unknown}${paths}</ServerConfiguration>`, 'utf16le');
      if (encoding === 'utf-16be') content.swap16();
      const system = path.join(fixture.root, 'config/system.xml');
      await writeFile(system, content);
      const source = await discoverInstanceState({ instanceRoot: fixture.root });
      assert.equal(source.pathBindings.metadata.configured, customPaths);
      assert.equal(source.pathBindings.cache.configured, customPaths);

      const clone = path.join(fixture.directory, 'clone $&');
      await cloneStoppedInstance({ instanceState: source, destination: clone });
      const packageDirectory = path.join(fixture.directory, 'package');
      await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
      await verifyStatePackage(packageDirectory);
      const restored = path.join(fixture.directory, 'restored $1 &');
      await restoreStatePackage(packageDirectory, restored);
      for (const destination of [clone, restored]) {
        const discovered = await discoverInstanceState({ instanceRoot: destination });
        assert.deepEqual(discovered.pathBindings, source.pathBindings);
        assert.equal(discovered.identity.serverId, source.identity.serverId);
        const bytes = await readFile(path.join(destination, 'config/system.xml'));
        const { configuration } = await readInstanceConfiguration(destination);
        assert.equal(configuration.ServerName, 'Music 🎧 中文');
        if (customPaths) {
          assert.equal(configuration.MetadataPath, path.join(destination, 'metadata-external'));
          assert.equal(configuration.CachePath, path.join(destination, 'cache-external'));
          assert.ok(bytes.toString('utf8').includes(unknown));
          assert.deepEqual(await readFile(path.join(discovered.paths.metadata, 'asset.bin')), Buffer.from([0, 255, 2]));
        } else {
          assert.deepEqual(bytes, content);
        }
      }
      assert.deepEqual(await readFile(system), content);
      assert.deepEqual(await readFile(path.join(packageDirectory, 'files/config/system.xml')), content);
    });
  }
});

test('external metadata and cache restore inside each destination without merging default roots or retaining source paths', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-external-' });
  const metadata = path.join(fixture.directory, 'source metadata & state');
  const cache = path.join(fixture.directory, 'source cache & state');
  await mkdir(metadata); await mkdir(cache);
  await writeFile(path.join(metadata, 'shared.bin'), 'external metadata');
  await writeFile(path.join(cache, 'shared.bin'), 'external cache');
  await writeFile(path.join(fixture.root, 'data/metadata/shared.bin'), 'default metadata');
  await writeFile(path.join(fixture.root, 'cache/shared.bin'), 'default cache');
  await writeFile(path.join(fixture.root, 'config/system.xml'), `<ServerConfiguration><MetadataPath>${xml(metadata)}</MetadataPath><CachePath>${xml(cache)}</CachePath></ServerConfiguration>`);
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  assert.deepEqual(manifest.instanceState.pathBindings, {
    metadata: { configured: true, root: 'metadata-external', relativePath: '' },
    cache: { configured: true, root: 'cache-external', relativePath: '' },
  });
  await rm(metadata, { recursive: true }); await rm(cache, { recursive: true });

  for (const name of ['restored-a', 'restored $1 $& $$ & final']) {
    const destination = path.join(fixture.directory, name);
    await restoreStatePackage(packageDirectory, destination);
    const settings = await readInstanceConfiguration(destination);
    assert.equal(settings.configuration.MetadataPath, path.join(destination, 'metadata-external'));
    assert.equal(settings.configuration.CachePath, path.join(destination, 'cache-external'));
    assert.equal(await readFile(path.join(destination, 'metadata-external/shared.bin'), 'utf8'), 'external metadata');
    assert.equal(await readFile(path.join(destination, 'cache-external/shared.bin'), 'utf8'), 'external cache');
    assert.equal(await readFile(path.join(destination, 'data/metadata/shared.bin'), 'utf8'), 'default metadata');
    assert.equal(await readFile(path.join(destination, 'cache/shared.bin'), 'utf8'), 'default cache');
    const state = await discoverInstanceState({ instanceRoot: destination });
    assert.equal(state.paths.metadata, path.join(destination, 'metadata-external'));
    assert.equal(state.paths.cache, path.join(destination, 'cache-external'));
    assert.deepEqual(Object.keys(state.roots), ['data', 'config', 'cache', 'log', 'metadata-external', 'cache-external']);
  }
});

test('configured paths already inside core roots are rebased to the restored destination', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-rebase-' });
  const metadata = path.join(fixture.root, 'data/metadata/custom');
  const cache = path.join(fixture.root, 'cache/custom');
  await mkdir(metadata, { recursive: true }); await mkdir(cache);
  await writeFile(path.join(metadata, 'metadata.bin'), 'metadata');
  await writeFile(path.join(cache, 'cache.bin'), 'cache');
  await writeFile(path.join(fixture.root, 'config/system.xml'), `<ServerConfiguration><MetadataPath>${xml(metadata)}</MetadataPath><CachePath>${xml(cache)}</CachePath></ServerConfiguration>`);
  const packageDirectory = path.join(fixture.directory, 'package');
  await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  const destination = path.join(fixture.directory, 'restored');
  await restoreStatePackage(packageDirectory, destination);
  const state = await discoverInstanceState({ instanceRoot: destination });
  assert.equal(state.paths.metadata, path.join(destination, 'data/metadata/custom'));
  assert.equal(state.paths.cache, path.join(destination, 'cache/custom'));
  assert.deepEqual(state.pathBindings, {
    metadata: { configured: true, root: 'data', relativePath: 'metadata/custom' },
    cache: { configured: true, root: 'cache', relativePath: 'custom' },
  });
});

test('local restore resumes verified staged files and publishes the destination atomically', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-resume-' });
  await mkdir(path.join(fixture.root, 'config/plugins'));
  await writeFile(path.join(fixture.root, 'config/plugins/unknown.bin'), Buffer.from([0, 1, 2, 255]));
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  const destination = path.join(fixture.directory, 'restored');
  const staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
  const controller = new AbortController();
  await assert.rejects(restoreStatePackage(packageDirectory, destination, {
    signal: controller.signal,
    onProgress: ({ completed }) => { if (completed === 1) controller.abort(); },
  }), /abort/iu);
  await assert.rejects(access(destination), { code: 'ENOENT' });
  await access(staging);
  const progress = JSON.parse(await readFile(path.join(staging, 'mediamanager-state.json'), 'utf8'));
  assert.equal(progress.stage, 'restoring');
  assert.equal(progress.generation, manifest.generation);

  const restored = await restoreStatePackage(packageDirectory, destination);
  assert.equal(restored.resumed, true);
  assert.equal(restored.alreadyRestored, false);
  assert.equal(restored.reusedFiles, 1);
  await assert.rejects(access(staging), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(destination, 'config/plugins/unknown.bin'), 'hex'), '000102ff');

  const replay = await restoreStatePackage(packageDirectory, destination);
  assert.equal(replay.resumed, true);
  assert.equal(replay.alreadyRestored, true);
  assert.equal(replay.reusedFiles, manifest.instanceFiles.length + 1);
});

test('local restore refuses unrelated destinations and unexpected staged entries', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-foreign-' });
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  const destination = path.join(fixture.directory, 'restored');
  await mkdir(destination); await writeFile(path.join(destination, 'foreign.txt'), 'owned elsewhere');
  await assert.rejects(restoreStatePackage(packageDirectory, destination), /Restore state/u);
  assert.equal(await readFile(path.join(destination, 'foreign.txt'), 'utf8'), 'owned elsewhere');
  await rm(destination, { recursive: true });

  const controller = new AbortController(); controller.abort();
  await assert.rejects(restoreStatePackage(packageDirectory, destination, { signal: controller.signal }), /abort/iu);
  const staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, 'foreign.txt'), 'do not publish');
  await assert.rejects(restoreStatePackage(packageDirectory, destination), /Unexpected file/u);
  assert.equal(await readFile(path.join(staging, 'foreign.txt'), 'utf8'), 'do not publish');
  await assert.rejects(access(destination), { code: 'ENOENT' });
});

test('cancelled package creation publishes no committed package and cannot be restored', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-abort-' });
  const destination = path.join(fixture.directory, 'package');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createStatePackage(await fixture.packageOptions({ destination, signal: controller.signal })),
    error => error === controller.signal.reason);
  await assert.rejects(access(destination), { code: 'ENOENT' });
  const staging = captureStagingPath(destination);
  await assert.rejects(access(path.join(staging, 'COMMITTED')), { code: 'ENOENT' });
  await assert.rejects(verifyStatePackage(staging));
  const restored = path.join(fixture.directory, 'restored');
  await assert.rejects(restoreStatePackage(staging, restored));
  await assert.rejects(access(restored), { code: 'ENOENT' });
});

test('package capture resumes one bound generation, repairs partial files and publishes only after verification', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-capture-resume-' });
  await mkdir(path.join(fixture.root, 'config/plugins'));
  await writeFile(path.join(fixture.root, 'config/plugins/resume.bin'), 'complete source bytes');
  const destination = path.join(fixture.directory, 'package');
  const base = await fixture.packageOptions({ destination });
  let interruptPost = true;
  const captureSession = createIsolatedOfflineCopyCaptureSession({
    instanceState: base.instanceState,
    ownerId: 'capture resume fixture',
    recordedAt: '2026-10-04T02:03:04.000Z',
    assertHeld: phase => {
      fixture.database.preflight();
      if (phase === 'post' && interruptPost) throw new Error('injected post-capture interruption');
    },
  });
  await assert.rejects(createStatePackage({ ...base, captureSession }), /injected post-capture interruption/u);
  await assert.rejects(access(destination), { code: 'ENOENT' });
  const staging = captureStagingPath(destination);
  const interrupted = JSON.parse(await readFile(path.join(staging, 'progress.json'), 'utf8'));
  assert.equal(interrupted.stage, 'database-captured');
  assert.match(interrupted.lastError, /injected post-capture interruption/u);
  await writeFile(path.join(staging, 'files/config/plugins/resume.bin'), 'partial');
  await writeFile(path.join(staging, 'files/config/plugins/.resume.bin.mediamanager-tmp-00000000-0000-4000-8000-000000000000'), 'interrupted copy');
  const exportFinal = path.join(staging, 'jellyfin.db.tmp');
  const exportStaging = path.join(staging, '.jellyfin.db.tmp.mediamanager-export-staging');
  await writeFile(exportFinal, 'published export bytes');
  await link(exportFinal, exportStaging);
  for (const suffix of ['-journal', '-wal', '-shm']) await writeFile(`${exportStaging}${suffix}`, `interrupted ${suffix}`);

  interruptPost = false;
  const manifest = await createStatePackage({ ...base, captureSession });
  assert.equal(manifest.generation, interrupted.generation);
  assert.equal(await readFile(path.join(destination, 'files/config/plugins/resume.bin'), 'utf8'), 'complete source bytes');
  await assert.rejects(access(staging), { code: 'ENOENT' });
  assert.deepEqual(await createStatePackage({ ...base, captureSession }), manifest);
});

test('state package capture lease rejects a concurrent writer without touching its active staging', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-capture-lease-' });
  const destination = path.join(fixture.directory, 'package');
  const base = await fixture.packageOptions({ destination });
  let reachedPost: (value?: unknown) => void, releasePost;
  const postReached = new Promise(resolve => { reachedPost = resolve; });
  const postRelease = new Promise(resolve => { releasePost = resolve; });
  const captureSession = createIsolatedOfflineCopyCaptureSession({
    instanceState: base.instanceState,
    ownerId: 'capture lease fixture',
    assertHeld: async phase => {
      fixture.database.preflight();
      if (phase === 'post') { reachedPost(); await postRelease; }
    },
  });
  const first = createStatePackage({ ...base, captureSession });
  await postReached;
  const staging = captureStagingPath(destination);
  try {
    await access(path.join(staging, 'jellyfin.db'));
    await assert.rejects(createStatePackage({ ...base, captureSession }), /State package capture is already active/u);
    await access(path.join(staging, 'jellyfin.db'));
  } finally { releasePost!(); }
  const manifest = await first;
  assert.equal(manifest.generation.length, 36);
  await assert.rejects(access(staging), { code: 'ENOENT' });
});

test('state package capture snapshots a mutable destination before awaiting its lease', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-capture-options-' });
  const originalDestination = path.join(fixture.directory, 'package-original');
  const mutatedDestination = path.join(fixture.directory, 'package-mutated');
  const options = await fixture.packageOptions({ destination: originalDestination });
  let reachedPost: (value?: unknown) => void, releasePost, holdFirstPost = true;
  const postReached = new Promise(resolve => { reachedPost = resolve; });
  const postRelease = new Promise(resolve => { releasePost = resolve; });
  options.captureSession = createIsolatedOfflineCopyCaptureSession({
    instanceState: options.instanceState,
    ownerId: 'mutable destination fixture',
    assertHeld: async phase => {
      fixture.database.preflight();
      if (phase === 'post' && holdFirstPost) {
        holdFirstPost = false;
        reachedPost();
        await postRelease;
      }
    },
  });

  const originalCapture = createStatePackage(options);
  options.destination = mutatedDestination;
  await postReached;
  let mutated: Awaited<ReturnType<typeof createStatePackage>>;
  try { mutated = await createStatePackage(options); }
  finally { releasePost!(); }
  const original = await originalCapture;

  assert.notEqual(original.generation, mutated.generation);
  await verifyStatePackage(originalDestination);
  await verifyStatePackage(mutatedDestination);
  await assert.rejects(access(captureStagingPath(originalDestination)), { code: 'ENOENT' });
  await assert.rejects(access(captureStagingPath(mutatedDestination)), { code: 'ENOENT' });
});

test('state package restore lease rejects a concurrent writer without deleting active output', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-restore-lease-' });
  const packageDirectory = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination: packageDirectory }));
  const destination = path.join(fixture.directory, 'restored');
  let reachedProgress: (value?: unknown) => void, releaseProgress;
  const progressReached = new Promise(resolve => { reachedProgress = resolve; });
  const progressRelease = new Promise(resolve => { releaseProgress = resolve; });
  let held = false;
  const first = restoreStatePackage(packageDirectory, destination, {
    onProgress: async ({ completed }) => {
      if (completed === 1 && !held) { held = true; reachedProgress(); await progressRelease; }
    },
  });
  await progressReached;
  const staging = path.join(fixture.directory, `.restored.mediamanager-restore-${manifest.generation}`);
  const activeFiles = (await readdir(staging)).sort();
  try {
    await assert.rejects(restoreStatePackage(packageDirectory, destination), /State package restore is already active/u);
    assert.deepEqual((await readdir(staging)).sort(), activeFiles);
  } finally { releaseProgress!(); }
  const restored = await first;
  assert.equal(restored.alreadyRestored, false);
  await access(path.join(destination, 'mediamanager-state.json'));
});

test('creation rejects caller-selected roots and database paths', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-api-' });
  const base = await fixture.packageOptions({ destination: path.join(fixture.directory, 'package') });
  for (const unsupported of [
    { roots: { config: path.join(fixture.root, 'config') } },
    { sourceDatabasePaths: [fixture.database.filename] },
    { databaseRestorePath: 'jellyfin.db' },
  ]) await assert.rejects(createStatePackage({ ...base, ...unsupported }), /Invalid state package creation options/u);
  const missingState = { ...base };
  Reflect.deleteProperty(missingState, 'instanceState');
  await assert.rejects(createStatePackage(missingState), /discovered Jellyfin instance state/u);
});

test('verification binds SQLite instance-state projection and forbids a media retarget declaration', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-sqlite-retarget-' });
  const destination = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination }));
  const alteredProjection = structuredClone(manifest);
  (alteredProjection.database.pathProjection as WritableTestDouble<typeof alteredProjection.database.pathProjection>).auditedPaths += 1;
  await resignManifest(destination, alteredProjection);
  await assert.rejects(verifyStatePackage(destination),
    /source database generation differs from its exported database/u);

  const alteredContract = structuredClone(manifest);
  alteredContract.database.portableMountContract = { mounts: [{
    mountId: 'media', identityRoot: 'Z:\\Media', accessRoot: '/media', pathStyle: 'windows',
    caseSensitive: false, returnPolicy: 'required'
  }] };
  await resignManifest(destination, alteredContract);
  await assert.rejects(verifyStatePackage(destination), /cannot declare a portable VFS mount retarget/u);
});

test('verification rejects re-signed database restore path collisions before creating a destination', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-collision-' });
  const destination = path.join(fixture.directory, 'package');
  const manifest = await createStatePackage(await fixture.packageOptions({ destination }));
  for (const [index, restorePath] of conflictingRestorePaths.entries()) {
    const altered = { ...structuredClone(manifest), database: { ...manifest.database, restorePath } };
    await resignManifest(destination, altered);
    await assert.rejects(verifyStatePackage(destination), /database restore path differs|Database restore path collides|directory collides/u, restorePath);
    const restored = path.join(fixture.directory, `restore-${index}`);
    await assert.rejects(restoreStatePackage(destination, restored), /database restore path differs|Database restore path collides|directory collides/u, restorePath);
    await assert.rejects(access(restored), { code: 'ENOENT' });
  }
  for (const checksum of [null, '', 'not-a-digest'] as const) {
    await resignManifest(destination, { ...manifest, database: { ...manifest.database, sha256: checksum } });
    await assert.rejects(verifyStatePackage(destination), /checksum/u);
  }
  for (const suffix of ['-WAL', '-shm', '-Journal']) {
    const directory = { path: manifest.database.restorePath + suffix, modifiedAt: null, mode: null };
    await resignManifest(destination, { ...manifest, directories: [...manifest.directories, directory] });
    await assert.rejects(verifyStatePackage(destination), /directory collides/u);
  }
});

test('verification rejects re-signed missing paths and reserved instance assets', async t => {
  const fixture = await createInstanceFixture(t, { prefix: 'mediamanager-state-reserved-' });
  const missingDestination = path.join(fixture.directory, 'missing-package');
  const missing = await createStatePackage(await fixture.packageOptions({ destination: missingDestination }));
  delete (missing.database as Partial<typeof missing.database>).restorePath;
  await resignManifest(missingDestination, missing);
  await assert.rejects(verifyStatePackage(missingDestination), /manifest has an invalid schema/u);

  for (const [index, assetPath] of reservedRestorePaths.flatMap(value => [value, `${value.toUpperCase()}/asset.bin`]).entries()) {
    const destination = path.join(fixture.directory, `reserved-package-${index}`);
    const manifest = await createStatePackage(await fixture.packageOptions({ destination }));
    const originalEntry = manifest.instanceFiles.find(file => file.path === 'config/network.xml');
    const original = path.join(destination, 'files', ...originalEntry!.path.split('/'));
    const replacement = path.join(destination, 'files', ...assetPath.split('/'));
    await mkdir(path.dirname(replacement), { recursive: true });
    await rename(original, replacement);
    originalEntry!.path = assetPath;
    await resignManifest(destination, manifest);
    await assert.rejects(verifyStatePackage(destination), /State asset path collides with reserved state path/u, assetPath);
  }
});
