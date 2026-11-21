import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setHostFileTimes } from '../../packages/plugin-sdk/storage/host-file-times.js';
import { renameExclusive } from '../../packages/plugin-sdk/storage/rename-exclusive.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';

async function temporary(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'mediamanager-native-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('exclusive rename has a single winner and moves a directory with its contents', async t => {
  const root = await temporary(t);
  const sources = ['first', 'second'].map(name => path.join(root, name));
  const destination = path.join(root, 'café');
  for (const source of sources) await writeFile(source, path.basename(source));

  const results = await Promise.allSettled(sources.map(source => renameExclusive(source, destination)));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  const loser = 1 - winner;
  assert.equal(results[loser].status, 'rejected');
  assert.equal(results[loser].reason.code, 'EEXIST');
  assert.equal(await readFile(destination, 'utf8'), path.basename(sources[winner]));
  assert.equal(await readFile(sources[loser], 'utf8'), path.basename(sources[loser]));
  await assert.rejects(stat(sources[winner]), { code: 'ENOENT' });

  const directory = path.join(root, 'old-directory');
  const moved = path.join(root, 'new-directory');
  await mkdir(directory);
  await writeFile(path.join(directory, 'content'), 'retained');
  await renameExclusive(directory, moved);
  assert.equal(await readFile(path.join(moved, 'content'), 'utf8'), 'retained');
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('native file timestamps retain exact access and modification values across 2038', async t => {
  const root = await temporary(t);
  const filename = path.join(root, 'timed');
  const accessed = BigInt(Date.UTC(2026, 11, 4)) * 1_000_000n + 901200n;
  const modified = BigInt(Date.UTC(2041, 3, 5)) * 1_000_000n + 234500n;
  await writeFile(filename, 'data');
  if (process.platform === 'win32') {
    await setHostFileTimes(undefined, filename, modified, accessed);
  } else {
    const handle = await open(filename, 'r');
    try { await setHostFileTimes(handle.fd, filename, modified, accessed); }
    finally { await handle.close(); }
  }
  const adapter = await LocalAdapter.open({ root });
  t.after(() => adapter.close());
  const stored = await adapter.fileStat('/timed', { bigint: true });
  assert.ok('atimeNs' in stored);
  assert.equal(stored.atimeNs, accessed);
  assert.equal(stored.mtimeNs, modified);
  const entry = await adapter.stat('/timed');
  assert.equal(entry.modified, '2041-04-05T00:00:00.0002345Z');
  assert.ok(typeof entry.version === 'string');
  const snapshot = await adapter.openRead('/timed', { ifMatch: entry.version });
  try { assert.equal(snapshot.modified, entry.modified); }
  finally { await snapshot.close(); }
});
