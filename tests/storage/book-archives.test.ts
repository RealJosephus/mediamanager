import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BookArchiveService } from '../../src/storage/archive-reader.js';
import { IdentityAccessMap } from '../../src/storage/identity-mapping.js';
import { Worker } from 'node:worker_threads';
import { captureCurrentNative, manifest, assetBytes } from '../metadata/fixtures/book-opf-current/capture.mts';

const fixture = new URL('../metadata/fixtures/book-opf-epub/assets/archive/', import.meta.url);
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
async function setup<Options extends object = {}>(t: import('node:test').TestContext, options: Options = {} as Options) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'book-archives-'));
  const identityMap = new IdentityAccessMap();
  const locations = new Map<string, string>();
  const counts = { opened: 0, closed: 0 };
  const vfs = { async openRead(access: string, { signal }: { signal?: unknown } = {}) {
    counts.opened++;
    const stream = createReadStream(locations.get(access)!, { signal: signal as undefined | null | AbortSignal, highWaterMark: 32768 }); let closed = false;
    return { stream, async close() { if (!closed) { closed = true; counts.closed++; stream.destroy(); } } };
  } };
  const service = new BookArchiveService({ vfs, identityMap, spoolPath: path.join(directory, 'spool'), ...options });
  t.after(async () => {
    try {
      await service.close();
      assert.equal(counts.opened, counts.closed);
      try { assert.deepEqual(await fs.readdir(path.join(directory, 'spool')), []); }
      catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
    } finally {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('book-archives-'));
      await fs.rm(directory, { recursive: true });
    }
  });
  const bind = (filename: string) => { identityMap.bind('book-archive', '/book-archive'); locations.set('/book-archive', filename); return { Id: 'book-archive', Path: 'Z:\\OriginalBooks\\not-the-host-path.epub' }; };
  return { service, bind, counts };
}

test('original-media archive access preserves the native ZIP directory, first lookup and selected bytes', async t => {
  const { native: capture } = await captureCurrentNative();
  const native = capture.groups.main;
  const { service, bind } = await setup(t);
  for (const scenario of native.archiveResults) {
    await t.test(scenario.name, async () => {
      const filename = new URL(scenario.name + '.zip', fixture);
      const input = manifest.groups.main.assets.find(entry => entry.path === 'archive/' + scenario.name + '.zip');
      assert.ok(input, 'The archive is bound by the executed current native input');
      assert.deepEqual(await fs.readFile(filename), await assetBytes('main', input));
      const archive = await service.openArchive(bind(fileURLToPath(filename)), { zipOnly: true });
      try {
        assert.deepEqual(archive.entries.map(entry => ({ FullName: entry.key, Length: entry.size })), scenario.entries);
        for (const expected of scenario.queries) {
          const entry = archive.findEntry(expected.key);
          assert.equal(Boolean(entry), expected.found);
          if (entry) {
            assert.equal(digest(await archive.read(entry)), expected.sha);
            assert.equal(digest(await archive.read(entry)), expected.sha);
          }
        }
      } finally { await archive.close(); }
    });
  }
});

test('archive cancellation belongs to each read after the opening prefix', async t => {
  const { service, bind } = await setup(t);
  const controller = new AbortController();
  const archive = await service.openArchive(bind(fileURLToPath(new URL('local-central-name-mismatch.zip', fixture))),
    { signal: controller.signal, zipOnly: true });
  controller.abort(new Error('The opening request ended.'));
  assert.equal(digest(await archive.read(archive.entries[0])), '5acbfff1b086e0f920c5857527976199018afe0cbf16e28d42c7eb9c683508e5');
  await assert.rejects(archive.read(archive.entries[0], { signal: controller.signal }), /opening request ended/u);
  await archive.close();
  await assert.rejects(archive.read(archive.entries[0]), { code: 'closed' });
});

test('an archive with a known oversized length is released before any payload reads', async t => {
  const filename = fileURLToPath(new URL('local-central-name-mismatch.zip', fixture));
  const original = await fs.readFile(filename);
  let closed = 0;
  const { service, bind } = await setup(t, {
    maxArchiveBytes: original.length - 1,
    vfs: { async openRead() {
      return { contentLength: BigInt(original.length), stream: (async function* () {
        assert.fail('Over-budget archives must be rejected before pulling bytes.');
      })(), async close() { closed++; } };
    } },
    createWorker() { assert.fail('Over-budget archives do not start a decoder.'); },
  });
  await assert.rejects(service.openArchive(bind(filename), { zipOnly: true }), { code: 'not-supported', status: 503 });
  assert.equal(closed, 1);
});

test('a terminal worker failure releases its spool and rejects repeated reads', async t => {
  let worker: InstanceType<typeof EventEmitter> | undefined;
  const { service, bind } = await setup(t, { createWorker() {
    const owned = Object.assign(new EventEmitter(), { postMessage() {}, async terminate() { return 0; } });
    worker = owned;
    setImmediate(() => worker!.emit('message', { id: 0, result: { entries: [{ key: 'cover.png', size: 1 }], comment: [] } }));
    return owned;
  } });
  const archive = await service.openArchive(bind(fileURLToPath(new URL('local-central-name-mismatch.zip', fixture))));
  const pending = archive.read(archive.entries[0]);
  worker!.emit('error', new Error('Archive worker failed.'));
  await assert.rejects(pending, /worker failed/u);
  await assert.rejects(archive.read(archive.entries[0]), { code: 'closed' });
  await archive.close();
});

test('a libarchive source read failure preserves its cause and the same reader can retry', async t => {
  const faults = new Int32Array(new SharedArrayBuffer(8));
  const { service, bind } = await setup(t, { createWorker(workerData: unknown) {
    return new Worker(new URL('./fixtures/book-archives/read-failure-worker.mts', import.meta.url), {
      workerData: { ...(workerData as object), faults: faults.buffer }, trackUnmanagedFds: true,
    });
  } });
  const file = fileURLToPath(new URL('./fixtures/archive-codec-current/assets/Rar.rar', import.meta.url));
  const archive = await service.openArchive(bind(file));
  try {
    const entry = archive.entries.find(item => !item.isDirectory && item.size > 0);
    assert.ok(entry);
    const expected = await archive.read(entry);
    assert.equal(expected.length, entry.size);
    Atomics.store(faults, 0, 1);
    await assert.rejects(archive.read(entry), { code: 'EIO', message: 'Source read interrupted' });
    Atomics.store(faults, 0, 1);
    Atomics.store(faults, 1, 1);
    await assert.rejects(archive.read(entry), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(failureProperty(error, 'code'), 'EIO');
      assert.equal(error.cause, error.errors[0]);
      assert.deepEqual(error.errors.map(cause => cause.code), ['EIO', 'EBUSY']);
      return true;
    });
    assert.deepEqual(await archive.read(entry), expected);
  } finally { await archive.close(); }
});

test('service close terminates owned readers and refuses new admission', async t => {
  const { service, bind } = await setup(t);
  const item = bind(fileURLToPath(new URL('local-central-name-mismatch.zip', fixture)));
  const archive = await service.openArchive(item, { zipOnly: true });
  await service.close(); await service.close();
  await assert.rejects(archive.read(archive.entries[0]), { code: 'closed' });
  await assert.rejects(service.openArchive(item), { code: 'closed' });
});

for (const stage of ['directory', 'entry']) test(`archive ${stage} decoding has a deadline and releases its spool`, async t => {
  let terminations = 0;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { service, bind } = await setup(t, { decodeTimeoutMs: 50, createWorker() {
    const worker: InstanceType<typeof EventEmitter> & { postMessage?: () => void; terminate?: () => Promise<number> } = new EventEmitter();
    worker.postMessage = () => {};
    worker.terminate = async () => { terminations++; entered.resolve(); await resume.promise; return 0; };
    if (stage === 'entry') setImmediate(() => worker.emit('message', {
      id: 0, result: { entries: [{ key: 'cover.png', size: 1 }], comment: [] },
    }));
    return worker;
  } });
  const opening = service.openArchive(bind(fileURLToPath(new URL('local-central-name-mismatch.zip', fixture))));
  let settled = false;
  const result = opening.then(archive => archive.read(archive.entries[0])).finally(() => { settled = true; });
  const rejected = assert.rejects(result, { code: 'timeout' });
  void rejected.catch(() => {});
  try {
    await Promise.race([entered.promise, rejected]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'The caller waits for the owned worker to terminate.');
  } finally {
    resume.resolve();
    await rejected;
  }
  assert.equal(terminations, 1);
});

test('forced worker termination removes both original and actual derived encrypted-entry spools', { timeout: 10000 }, async t => {
  const assetRoot = new URL('../metadata/fixtures/book-comic-current/', import.meta.url);
  const assetManifest: typeof import('../metadata/fixtures/book-comic-current/assets.json') = JSON.parse(await fs.readFile(new URL('assets.json', assetRoot), 'utf8'));
  const source = assetManifest.assets.find(row => row.filename === 'assets/Rar.encrypted_filesOnly.rar');
  const sourcePath = fileURLToPath(new URL(source!.filename, assetRoot));
  assert.equal(digest(await fs.readFile(sourcePath)), source!.sha256);
  let worker: InstanceType<typeof Worker>, sourceSpool: string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL | undefined, prepared: (value?: unknown) => void;
  const preparation = new Promise(resolve => { prepared = resolve; });
  const { service, bind } = await setup(t, { createWorker(workerData: { filename: string | URL | Buffer<ArrayBuffer | SharedArrayBuffer> | undefined; }) {
    sourceSpool = workerData.filename;
    worker = new Worker(new URL('./fixtures/book-archives/stalled-entry-worker.mts', import.meta.url), { workerData, trackUnmanagedFds: true });
    worker.on('message', message => { if (message.notice === 'derived-ready') prepared(); });
    return worker;
  } });
  const archive = await service.openArchive(bind(sourcePath));
  const pending = archive.read(archive.entries[1]);
  const rejection = assert.rejects(pending, /worker|closed/iu);
  await preparation;
  assert.ok((await fs.stat(sourceSpool + '.entry')).size > 38976);
  await worker!.terminate(); await rejection; await archive.close();
  await assert.rejects(fs.stat(sourceSpool!), { code: 'ENOENT' });
  await assert.rejects(fs.stat(sourceSpool + '.entry'), { code: 'ENOENT' });
});
