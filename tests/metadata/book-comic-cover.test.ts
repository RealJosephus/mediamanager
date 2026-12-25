import { requireFixture } from '../helpers/required-fixture.ts';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createBookComicPlugin } from '../../plugins/book-metadata/book-comic-provider.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { captureCurrentComic, input, hash, recordCandidate } from './fixtures/book-comic-current/capture.mts';

interface NativeComicCover {
  name: string;
  path?: string;
  culture?: string;
  hasImage: boolean;
  format?: string | null;
  bytes?: number;
  sha256?: string;
}
let native: { covers: NativeComicCover[]; assets: Array<{ path: string; sha256: ReturnType<typeof hash> }> };
before(async () => { ({ native } = await captureCurrentComic()); });
const sourceRoot = 'Z:\\ComicCoverOriginals';
const mimes: Readonly<Record<string, string | undefined>> = { Png: 'image/png', Jpg: 'image/jpeg', Bmp: 'image/bmp', Gif: 'image/gif', Webp: 'image/webp' };

test('Comic covers copy the actual native selected archive stream through real media VFS', async t => {
  const storage = new StorageRegistry(); storage.registerType('memory', () => new MemoryStorageAdapter());
  await storage.createInstance('media', 'memory', {});
  const vfs = new VirtualFileSystem(storage); vfs.mount({ path: '/media', instanceId: 'media', capabilities: { create: true, mkdir: true } });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: sourceRoot, accessRoot: '/media', style: 'windows', returnAccess: 'actual original archive bytes' });
  const spoolPath = await mkdtemp(path.join(os.tmpdir(), 'mm-comic-covers-'));
  const archives = new BookArchiveService({ vfs, identityMap, spoolPath });
  t.after(async () => { await archives.close(); assert.deepEqual(await readdir(spoolPath), []); await storage.close(); await rm(spoolPath, { recursive: true }); });
  for (const expected of native.covers) await t.test(expected.name, async () => {
    const sample = requireFixture(input.coverCases.find(row => row.name === expected.name), expected.name);
    const name = 'book' + (sample.extension ?? '.cbz');
    await vfs.mkdir('/media/' + sample.name);
    if (!sample.missing) {
      const asset = native.assets.find((row) => row.path === expected.path);
      const bytes = await readFile(requireFixture(expected.path, 'original comic archive path'));
      assert.equal(hash(bytes), requireFixture(asset, 'original comic archive checksum').sha256);
      await vfs.write('/media/' + sample.name + '/' + name, bytes, { overwrite: false });
    }
    const logs: string[] = [], [, provider] = createBookComicPlugin({ openArchive: archives.openArchive, culture: expected.culture,
      logger: { error() { logs.push('Error'); } } }).providers;
    const request = { type: sample.imageType ?? 'Primary', signal: sample.cancelled ? AbortSignal.abort() : undefined };
    const result = await provider.getImage({ Id: sample.name, Path: path.win32.join(sourceRoot, sample.name, name) }, request);
    await recordCandidate('covers', sample.name, { hasImage: Boolean(result), logs,
      ...(result ? { mimeType: result.mimeType, bytes: result.bytes.length, sha256: hash(result.bytes) } : {}) });
    assert.equal(Boolean(result), expected.hasImage);
    if (result) { assert.equal(result.mimeType, mimes[requireFixture(expected.format, 'native cover format')]); assert.equal(result.bytes.length, expected.bytes); assert.equal(hash(result.bytes), expected.sha256); }
    assert.deepEqual(await readdir(spoolPath), []);
  });
});

test('Comic cover closes its operation-owned archive after selection, read failure and cancellation', async () => {
  for (const failure of ['no-image', 'read', 'cancel', 'cancel-after-read', 'none'] as const) {
    const events: string[] = [], entry = { key: failure === 'no-image' ? 'text.xml' : 'cover.png', size: 4, isDirectory: false };
    const signal = new AbortController();
    const [, provider] = createBookComicPlugin({ openArchive: async () => ({ entries: [entry], comment: Buffer.alloc(0),
      findEntry(key) { return key === entry.key ? entry : null; },
      async read(value, options) { assert.equal(value, entry); events.push('read');
        if (failure === 'read') throw new Error('Injected archive read failure.');
        if (failure === 'cancel') { signal.abort(); options!.signal!.throwIfAborted(); }
        if (failure === 'cancel-after-read') signal.abort();
        return Buffer.from('copy'); },
      async close() { events.push('close'); return 0; } }) }).providers;
    const result = await provider.getImage({ Path: 'Z:\\missing-mapping\\book.cbz' }, { signal: signal.signal });
    assert.equal(Boolean(result), failure === 'none');
    assert.equal(events.at(-1), 'close'); assert.equal(events.filter(event => event === 'close').length, 1);
  }
});
