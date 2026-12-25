import { fixtureField } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { testFileSystem } from '../storage/plugin-files.ts';
import { PlaylistFileWriter, preparePlaylistFile, serializePlaylistFile } from '../../src/library/playlist-file.js';
import { parsePlaylist } from '../../plugins/playlist-items/index.js';

const failureValue = (error: unknown): unknown => {
  const errorFields = error as Record<string, unknown> & { errors: readonly unknown[] };
  return error == null ? error : {
  message: errorFields.message, code: errorFields.code, status: errorFields.status,
  cause: errorFields.cause === undefined ? undefined : failureValue(errorFields.cause),
  errors: errorFields.errors === undefined ? undefined : Array.from(errorFields.errors, failureValue),
};
};
const failure = (message: string, code: string, status: number) => Object.assign(new Error(message), { code, status });
const emptySelection = { count: async () => 0n, page: async () => ({ entries: [], release: async () => {} }) };

async function spoolFixture(t: import('node:test').TestContext, { closeFailure, removeFailure, beforeRemove }: { closeFailure?: Error & { code: string; status: number; }; removeFailure?: Error & { code: string; status: number; }; beforeRemove?: () => Promise<void> } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'playlist-file-lifecycle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const handles: Array<fs.FileHandle & { writeSync?(bytes: Uint8Array): number; }> = [];
  const fileSystem = {
    open: new Proxy(testFileSystem.open, {
      async apply(open, _receiver, args: Parameters<typeof testFileSystem.open>) {
        const handle = await open.apply(testFileSystem, args);
        assert.ok('stat' in handle, 'The local adapter opens a native file handle.');
        handles.push(handle);
        const close = handle.close.bind(handle);
        return new Proxy(handle, {
          get(target, key) {
            if (key === 'close') return async () => {
              await close();
              if (closeFailure) throw closeFailure;
            };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      },
    }),
    createReadStream: (...args: Parameters<typeof testFileSystem.createReadStream>) => testFileSystem.createReadStream(...args),
    async rm(...args: Parameters<typeof testFileSystem.rm>) {
      await beforeRemove?.();
      if (removeFailure) throw removeFailure;
      await testFileSystem.rm(...args);
    },
  };
  return { root, fileSystem, assertClosed: async () => {
    assert.ok(handles.length > 0);
    for (const handle of handles) await assert.rejects(async () => handle.stat(), { code: 'closed' });
  } };
}

test('playlist preparation removes its actual spool after a selection and handle-close failure', async t => {
  const selected = failure('The playlist selection failed.', 'selection-failed', 500);
  const closed = failure('The spool close failed after closing the file.', 'EIO', 500);
  const f = await spoolFixture(t, { closeFailure: closed });
  await assert.rejects(preparePlaylistFile(path.join(f.root, 'mix.m3u'), {
    ...emptySelection, count: async () => { throw selected; },
  }, { fileSystem: f.fileSystem, spoolRoot: f.root }), error => {
    assert.deepEqual(failureValue(error), failureValue(Object.assign(
      new AggregateError([selected, closed], selected.message, { cause: selected }), { code: selected.code, status: selected.status })));
    return true;
  });
  await f.assertClosed();
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('external playlist writers preserve distinct member paths across formatting and readback', async t => {
  const { root, fileSystem } = await spoolFixture(t);
  const names = ['PartOne.mp3', 'Part\tOne.mp3', 'Part+One%0A.mp3', '#Part +\rOne.mp3', 'Part+One\nTwo.mp3'];
  for (const ext of ['.m3u', '.m3u8', '.wpl', '.zpl', '.pls'] as const) {
    const playlist = '/library/lists/mix' + ext;
    const members = ext === '.pls' ? names.slice(0, 3) : names;
    const items = members.map(name => ({ Type: 'Audio', Name: 'Track', Path: '/library/lists/' + name }));
    const rows = items.map((item, index) => ({ item, Ordinal: BigInt(index + 1) }));
    const selection = { count: async () => BigInt(rows.length),
      page: async ({ after }: { after: bigint }) => ({ entries: after === 0n ? rows : [], release() {} }) };
    const prepared = await preparePlaylistFile(playlist, selection, { fileSystem, spoolRoot: root });
    try {
      const chunks: Array<Buffer<ArrayBuffer>> = [];
      for await (const chunk of prepared!.stream()) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.deepEqual(bytes, serializePlaylistFile(playlist, items), ext);
      assert.deepEqual(parsePlaylist(bytes, ext), members, ext);
    } finally { await prepared!.close(); }
  }
  for (const name of ['Part\rOne.mp3', 'Part\nOne.mp3', 'Part.mp3\t'] as const) {
    const item = { Type: 'Audio', Path: '/library/lists/' + name };
    const playlist = '/library/lists/mix.pls';
    const selection = { count: async () => 1n,
      page: async ({ after }: { after: bigint }) => ({ entries: after === 0n ? [{ item, Ordinal: 1n }] : [], release() {} }) };
    assert.throws(() => serializePlaylistFile(playlist, [item]), /PLS member path/u);
    await assert.rejects(preparePlaylistFile(playlist, selection, { fileSystem, spoolRoot: root }), /PLS member path/u);
  }
  assert.deepEqual(await fs.readdir(root), []);
});

test('playlist preparation preserves selection, close and removal failure values in order', async t => {
  const selected = failure('The playlist selection was cancelled.', 'selection-cancelled', 499);
  const closed = failure('The spool handle failed to close.', 'EIO', 500);
  const removed = failure('The spool could not be removed.', 'EACCES', 403);
  const f = await spoolFixture(t, { closeFailure: closed, removeFailure: removed });
  await assert.rejects(preparePlaylistFile(path.join(f.root, 'mix.m3u'), {
    ...emptySelection, count: async () => { throw selected; },
  }, { fileSystem: f.fileSystem, spoolRoot: f.root }), error => {
    assert.deepEqual(failureValue(error), failureValue(Object.assign(
      new AggregateError([selected, closed, removed], selected.message, { cause: selected }), { code: selected.code, status: selected.status })));
    return true;
  });
  await f.assertClosed();
  const [spool] = await fs.readdir(f.root);
  assert.match(spool, /^playlist-.+\.tmp$/u);
  assert.equal((await fs.stat(path.join(f.root, spool))).isFile(), true);
});

test('playlist page release cannot replace a serialization failure or prevent spool cleanup', async t => {
  const released = failure('The selected page failed to release.', 'XX001', 500);
  const f = await spoolFixture(t);
  const item = { Type: 'Movie', Path: path.join(f.root, 'movie.mkv'), Name: 'Invalid\u0001title' };
  await assert.rejects(preparePlaylistFile(path.join(f.root, 'mix.wpl'), {
    count: async () => 1n,
    page: async () => ({ entries: [{ Ordinal: 1n, item }], release: async () => { throw released; } }),
  }, { fileSystem: f.fileSystem, spoolRoot: f.root }), error => {
    assert.equal(fixtureField(failureProperty(error, 'cause'), 'message'), 'A playlist XML attribute contains an invalid character.');
    assert.deepEqual(Array.from((failureProperty(error, 'errors') as Iterable<unknown> | ArrayLike<unknown>), (entry) => (entry as Record<string, unknown>).message), [(failureProperty(error, 'cause') as Record<string, unknown>).message, released.message]);
    assert.deepEqual(failureValue((failureProperty(error, 'errors') as unknown[])[1]), failureValue(released));
    return true;
  });
  await f.assertClosed();
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('external playlist delivery retains its network failure when spool removal also fails', async t => {
  const delivered = failure('The external playlist upload failed.', 'ECONNRESET', 502);
  const removed = failure('The spool could not be removed.', 'EACCES', 403);
  const f = await spoolFixture(t, { removeFailure: removed });
  const writer = new PlaylistFileWriter({ fileSystem: f.fileSystem, spoolRoot: f.root,
    vfs: testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>({ async write(_filename, stream) { for await (const _part of stream) { /* Consume the real spool. */ } throw delivered; } }) });
  await assert.rejects(writer.write({ identityPath: path.join(f.root, 'mix.m3u'), accessPath: '/external/mix.m3u' }, emptySelection), error => {
    assert.deepEqual(failureValue(error), failureValue(Object.assign(
      new AggregateError([delivered, removed], delivered.message, { cause: delivered }), { code: delivered.code, status: delivered.status })));
    return true;
  });
  await f.assertClosed();
  assert.equal((await fs.readdir(f.root)).length, 1);
});

test('every playlist close waits for the actual spool removal', async t => {
  const started = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const f = await spoolFixture(t, { beforeRemove: async () => { started.resolve(); await proceed.promise; } });
  const prepared = await preparePlaylistFile(path.join(f.root, 'mix.m3u'), emptySelection,
    { fileSystem: f.fileSystem, spoolRoot: f.root });
  let settled = false;
  const first = prepared!.close();
  let second: Promise<void> | undefined;
  try {
    await Promise.race([started.promise, first.then(() => {
      throw new Error('The spool closed without entering the removal boundary.');
    })]);
    second = prepared!.close().finally(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal((await fs.readdir(f.root)).length, 1);
    assert.throws(() => prepared!.stream(), /released/u);
  } finally {
    proceed.resolve();
    await Promise.all([first, second]);
  }
  await f.assertClosed();
  assert.deepEqual(await fs.readdir(f.root), []);
  await prepared!.close();
});
