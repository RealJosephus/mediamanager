import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { applyItemMetadataUpdate } from '../../src/metadata/item-update.js';
import { bindItemUpdate } from '../../src/http/item-update-binding.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { observeComparison } from '../comparison-observations.ts';

const root = new URL('./fixtures/audiobook-item-update/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json'].map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8')))) as [typeof import('./fixtures/audiobook-item-update/input.json'), LosslessFixture<typeof import('./fixtures/audiobook-item-update/native.json'), 'RunTimeTicks'>, typeof import('./fixtures/audiobook-item-update/provenance.json')];
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
test('native book edit binds actual controller and the two interface inheritance cases', async () => {
  for (const file of Object.values(provenance!.files)) assert.equal(hash(await readFile(new URL('../../' + file.path, import.meta.url))), file.sha256, file.path);
  assert.equal(native!.inputSha256, provenance!.files.input.sha256); assert.equal(native!.sourceFilesSha256, provenance!.sourceFilesSha256);
  assert.equal(native!.candidateVerified, false); assert.equal(provenance!.candidateVerified, false);
  assert.equal(input!.length, 10); assert.deepEqual(native!.results.map((value) => value.name), input!.map((value) => value.name));
});
test('book edit comparison rejects suppressed inherited artists and false Book artist support', () => {
  const expected = native!.results.find((value) => value.name === 'AudioBook-artists')!.value;
  assert.throws(() => assert.deepEqual({ Artists: [], AlbumArtists: [], Album: null },
    { Artists: expected!.Artists, AlbumArtists: expected!.AlbumArtists, Album: expected!.Album }), assert.AssertionError);
  const book = native!.results.find((value) => value.name === 'Book-artists')!.value;
  assert.throws(() => assert.deepEqual({ ...book, Artists: expected!.Artists }, book), assert.AssertionError);
});
for (const sample of input) test(`native ${sample.name} metadata edit`, async t => {
  const expected = native!.results.find((value) => value.name === sample.name);
  const item = { Type: sample.type, Name: 'Stored title', Genres: ['Old genre'], Tags: ['Old', 'keep'], Studios: ['Old studio'],
    ProductionLocations: ['Old country'], ProviderIds: { Custom: 'old' }, LockedFields: ['Name'], IsLocked: true,
    ...(sample.type === 'AudioBook' ? { Artists: [], AlbumArtists: [], Album: null } : {}) };
  let error: { name: unknown; message: unknown; status: unknown; stack: unknown; } | null = null;
  try { await applyItemMetadataUpdate(item, bindItemUpdate(parseLosslessJson(sample.json), sample.json)); }
  catch (failure) { error = { name: failureProperty(failure, 'name'), message: failureProperty(failure, 'message'), status: failureProperty(failure, 'status'), stack: failureProperty(failure, 'stack') }; }
  observeComparison(t, sample.name + ' metadata edit failure', error, expected!.error ?? null);
  assert.equal(error != null, expected!.error != null);
  if (error) return;
  const projection = (value: Record<string, unknown>) => Object.fromEntries(['Artists', 'AlbumArtists', 'Album'].filter(field => value[field] != null).map(field => [field, value[field]] as const));
  assert.deepEqual(projection(item), projection(expected!.value!));
});
