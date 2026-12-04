import { testFileSystem } from '../storage/plugin-files.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'state-asset-boundaries-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('state-asset-boundaries-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('state assets create absent directories and write within declared state roots', async t => {
  const directory = await temporary(t), state = path.join(directory, 'state');
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  stateRoots: [state] });
  const filename = path.join(state, 'collections', 'Created [boxset]', 'poster.png');
  const bytes = Buffer.from('isolated state image');
  const written = await assets.write(filename, bytes);
  assert.equal(written.kind, 'file'); assert.equal(written.size, BigInt(bytes.length));
  assert.deepEqual(await fs.readFile(filename), bytes);
  const created = await assets.createDirectory(path.join(state, 'metadata', 'new'));
  assert.equal(created.isDirectory(), true);
});

test('state assets resolve an absolute root below a host alias and reject CWD-relative identities', async t => {
  const directory = await temporary(t), physical = path.join(directory, 'physical'), alias = path.join(directory, 'alias');
  await fs.mkdir(path.join(physical, 'state'), { recursive: true });
  await fs.symlink(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const state = path.join(alias, 'state'), assets = new MetadataImageAssets({ fileSystem: fs, metadataPath: state });
  const filename = path.join(state, 'poster.png'), bytes = Buffer.from('poster');
  await assets.write(filename, bytes);
  assert.deepEqual(await fs.readFile(path.join(physical, 'state', 'poster.png')), bytes);
  await assert.rejects(assets.deleteDirectory(state), { code: 'permission-denied' });
  const cwdAssets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [process.cwd()] });
  await assert.rejects(cwdAssets.resolve('package.json'), { code: 'unmapped-path' });
});

test('state asset listing retains siblings when a listed file disappears', async t => {
  const directory = await temporary(t), filename = path.join(directory, 'present.png');
  await fs.writeFile(filename, 'present');
  const fileSystem = { ...fs, readdir: async () => ['present.png', 'removed.png'] };
  const assets = new MetadataImageAssets({ fileSystem, stateRoots: [directory] });
  assert.deepEqual((await assets.list(directory)).map(entry => entry.Path), [filename]);
});

test('state asset range reads deliver only the selected bytes and reject out-of-bounds requests', async t => {
  const directory = await temporary(t), assets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [directory] });
  const filename = path.join(directory, 'disc.img'), bytes = Buffer.from('0123456789abcdef');
  await assets.write(filename, bytes);
  const handle = await assets.openRead(filename, { range: { start: 4n, end: 8n } });
  try {
    assert.equal(handle.rangeHonored, true); assert.equal(handle.totalSize, 16n); assert.equal(handle.contentLength ?? handle.size, 5n);
    assert.deepEqual(handle.range, { start: 4n, end: 8n });
    const chunks = []; for await (const chunk of handle.stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), '45678');
  } finally { await handle.close(); }
  assert.equal((await assets.read(filename, { range: { suffix: 3n } })).toString(), 'def');
  await assert.rejects(assets.openRead(filename, { range: { start: 16n } }), { code: 'range-not-satisfiable' });
  const fallback = await assets.openRead(filename, { range: { start: 4n, end: 8n }, ifRange: 'stale-version' });
  try {
    assert.equal(fallback.rangeHonored, false); assert.equal(fallback.range, null);
    const chunks = []; for await (const chunk of fallback.stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), bytes);
  } finally { await fallback.close(); }
  assert.deepEqual(await assets.read(filename), bytes);
  await assert.rejects(assets.openRead(directory), { code: 'not-found' });
});

test('state assets reject an existing external directory link before writing', async t => {
  const directory = await temporary(t), state = path.join(directory, 'state'), external = path.join(directory, 'external');
  await fs.mkdir(state); await fs.mkdir(external);
  const bytes = Buffer.from('existing external image');
  const outside = path.join(external, 'poster.png'); await fs.writeFile(outside, bytes);
  const link = path.join(state, 'linked');
  await fs.symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  metadataPath: state });
  await assert.rejects(assets.write(path.join(link, 'poster.png'), Buffer.from('replacement')), { code: 'permission-denied' });
  await assert.rejects(assets.write(path.join(link, 'new', 'poster.png'), Buffer.from('new image')), { code: 'permission-denied' });
  assert.deepEqual(await fs.readFile(outside), bytes);
  assert.deepEqual(await fs.readdir(external), ['poster.png']);
});

test('state assets reject a dangling parent directory link before creating its target', async t => {
  const directory = await temporary(t), state = path.join(directory, 'state'), external = path.join(directory, 'absent-external');
  await fs.mkdir(state);
  const link = path.join(state, 'dangling');
  await fs.symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  stateRoots: [state] });
  await assert.rejects(assets.write(path.join(link, 'nested', 'poster.png'), Buffer.from('new image')), { code: 'permission-denied' });
  await assert.rejects(assets.createDirectory(path.join(link, 'new-directory')), { code: 'permission-denied' });
  await assert.rejects(fs.lstat(external), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(state), ['dangling']);
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  if (process.platform !== 'win32') {
    const fileLink = path.join(state, 'dangling-file.png'), outsideFile = path.join(directory, 'outside.png');
    await fs.symlink(outsideFile, fileLink, 'file');
    await assert.rejects(assets.write(fileLink, Buffer.from('new image')), { code: 'permission-denied' });
    await assert.rejects(fs.lstat(outsideFile), { code: 'ENOENT' });
    assert.equal((await fs.lstat(fileLink)).isSymbolicLink(), true);
  }
});

test('state asset paths beneath an ordinary file fail without modifying the file', async t => {
  const directory = await temporary(t), state = path.join(directory, 'state');
  await fs.mkdir(state);
  const blocker = path.join(state, 'file'); await fs.writeFile(blocker, 'blocker');
  const assets = new MetadataImageAssets({fileSystem: testFileSystem,  stateRoots: [state] });
  await assert.rejects(assets.write(path.join(blocker, 'poster.png'), Buffer.from('image')),
    error => ['ENOTDIR', 'EEXIST'].includes(error.code));
  assert.equal(await fs.readFile(blocker, 'utf8'), 'blocker');
  assert.deepEqual(await fs.readdir(state), ['file']);
});
