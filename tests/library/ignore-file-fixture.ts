import type { VirtualFileSystem } from '../../src/storage/index.js';
import type { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import path from 'node:path';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { DotIgnoreRule } from '../../src/library/dot-ignore-rule.js';
import { encodeIgnoreFile } from './dot-ignore-fixture.ts';
import { fixturePathStyle } from './fixture-state-path.ts';

type Fixture = Awaited<ReturnType<typeof setupChildrenFixture>>;
export interface IgnoreFile { path: string; text: string; encoding?: string }
interface IgnoreFilePaths { identityPath: string; accessPath: string }
export interface IgnoreFixtureState {
  ignoreRule: DotIgnoreRule;
  ignoreFilePaths: IgnoreFilePaths[];
}

export async function ensureFixtureDirectory(fixture: { vfs: Pick<VirtualFileSystem, 'stat' | 'mkdir'> }, accessPath: string) {
  const pending: Array<string> = [];
  for (let current = accessPath;; current = path.posix.dirname(current)) {
    try {
      if ((await fixture.vfs.stat(current)).kind !== 'directory') throw new Error('Fixture parent is not a directory.');
      break;
    } catch (error) {
      if (failureProperty(error, 'code') !== 'not-found' || current === '/') throw error;
      pending.push(current);
    }
  }
  for (const current of pending.reverse()) await fixture.vfs.mkdir(current);
}

// Only ignore searches see the known ancestor namespace. Instance state files
// continue using their real local paths through the original identity map.
export async function prepareIgnoreFileFixture(fixture: Pick<Fixture, 'vfs' | 'identityMap' | 'stateRoot' | 'storage'> & Partial<IgnoreFixtureState>, ignoreFiles: readonly IgnoreFile[] = []) {
  const identityMap = new IdentityAccessMap(), exported = fixture.identityMap.exportState();
  for (const prefix of exported.prefixes) identityMap.addPrefix(prefix);
  for (const binding of exported.bindings) identityMap.bind(binding.itemId, binding.accessPath);
  await fixture.storage.createInstance('state-ignore-ancestors', 'memory', {});
  fixture.vfs.mount({ path: '/state-ignore-ancestors', instanceId: 'state-ignore-ancestors',
    capabilities: { create: true, replace: true, mkdir: true, delete: true } });
  identityMap.addPrefix({ identityRoot: path.parse(fixture.stateRoot).root, accessRoot: '/state-ignore-ancestors', style: fixturePathStyle,
    returnAccess: 'Known empty ancestors of the controlled native state namespace.' });
  fixture.ignoreRule = new DotIgnoreRule({ vfs: fixture.vfs, identityMap });
  fixture.ignoreFilePaths = [];
  for (const file of ignoreFiles) {
    const identityPath = path.join(fixture.stateRoot, file.path), accessPath = identityMap.resolve({ identityPath, style: fixturePathStyle });
    await ensureFixtureDirectory(fixture, path.posix.dirname(accessPath));
    await fixture.vfs.write(accessPath, encodeIgnoreFile(file.text, file.encoding ?? 'utf8'), {
      modified: '2025-01-03T04:05:06.0000000Z'
    });
    if (!file.path.startsWith('media/')) fixture.ignoreFilePaths.push({ identityPath, accessPath });
  }
}

export async function projectAncestorIgnoreFiles(fixture: Pick<Fixture, 'vfs'> & Partial<IgnoreFixtureState>, hashFile: (identityPath: string, bytes: Buffer) => void) {
  for (const file of fixture.ignoreFilePaths ?? []) {
    const handle = await fixture.vfs.openRead(file.accessPath), chunks: Array<Buffer<ArrayBuffer>> = [];
    try { for await (const bytes of handle.stream) chunks.push(Buffer.from(bytes)); }
    finally { await handle.close(); }
    hashFile(file.identityPath, Buffer.concat(chunks));
  }
}
