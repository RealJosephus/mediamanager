import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { temporaryStateDirectory } from './state-asset-directory.ts';

test('state assets resolve an absolute root below a host alias and reject CWD-relative identities', async t => {
  const directory = await temporaryStateDirectory(t), physical = path.join(directory, 'physical'), alias = path.join(directory, 'alias');
  await fs.mkdir(path.join(physical, 'state'), { recursive: true });
  await fs.symlink(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const state = path.join(alias, 'state'), assets = new MetadataImageAssets({ fileSystem: { ...fs, openRead: testFileSystem.openRead.bind(testFileSystem) }, metadataPath: state });
  const filename = path.join(state, 'poster.png'), bytes = Buffer.from('poster');
  await assets.write(filename, bytes);
  assert.deepEqual(await fs.readFile(path.join(physical, 'state', 'poster.png')), bytes);
  await assert.rejects(assets.deleteDirectory(state), { code: 'permission-denied' });
  const cwdAssets = new MetadataImageAssets({ fileSystem: testFileSystem, stateRoots: [process.cwd()] });
  await assert.rejects(cwdAssets.resolve('package.json'), { code: 'unmapped-path' });
});

test('state asset listing retains siblings when a listed file disappears', async t => {
  const directory = await temporaryStateDirectory(t), filename = path.join(directory, 'present.png');
  await fs.writeFile(filename, 'present');
  const fileSystem = { ...fs, openRead: testFileSystem.openRead.bind(testFileSystem), readdir: async () => ['present.png', 'removed.png'] };
  const assets = new MetadataImageAssets({ fileSystem, stateRoots: [directory] });
  assert.deepEqual((await assets.list(directory)).map(entry => entry.Path), [filename]);
});
