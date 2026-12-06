import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { StorageStat } from '../../src/storage/contracts.js';
import { SubtitleCache } from '../../src/playback/subtitle-cache.js';

test('a mapped SAMI with incomplete storage metadata converts without touching the persistent cache', async t => {
  const unexpected = () => assert.fail('A source without a fingerprint cannot use the disk cache.');
  const fileSystem = { resolve: unexpected, readFile: unexpected, writeFile: unexpected,
    stat: unexpected, mkdir: unexpected, unlink: unexpected };
  const cache = new SubtitleCache({ fileSystem, dataPath: path.resolve('subtitles'), sourceBinding: () => 'remote-mount' });
  t.after(() => cache.close());
  const stream = { Path: '/media/movie.sami', Index: 3 }, source = { Id: '7c336666-41bc-42e5-abc9-20cb8a106ad5', MediaStreams: [stream] };
  const bytes = Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nCaption\n');
  for (const metadata of [{ size: 12n, modified: null }, { size: null, modified: '2024-01-01T00:00:00Z' }]) {
    const info: StorageStat = { kind: 'file', version: 'current', ...metadata };
    const result = await cache.getOrCreate(source, stream, { virtualPath: '/sami', statSource: () => info,
      produce: async (initial, observed) => { assert.equal(initial, null); assert.equal(observed, info); return { exists: true, failed: false, bytes }; } });
    assert.deepEqual(result, { bytes, format: 'srt', consistency: 'uncached' });
    let version = 'before';
    await assert.rejects(cache.getOrCreate(source, stream, { virtualPath: '/sami', statSource: () => ({ ...info, version }),
      produce: async () => { version = 'after'; return { exists: true, failed: false, bytes }; } }), { code: 'version-changed' });
    let current: StorageStat = { ...metadata, kind: 'file' };
    await assert.rejects(cache.getOrCreate(source, stream, { virtualPath: '/sami', statSource: () => current,
      produce: async () => {
        current = metadata.size != null ? { ...current, size: 13n } : { ...current, modified: '2024-01-02T00:00:00Z' };
        return { exists: true, failed: false, bytes };
      } }), { code: 'version-changed' });
  }
});
