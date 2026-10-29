import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { assertDirectoryValidation } from './directory-validation-fixture.ts';

const root = new URL('./fixtures/folder-existing-validation/', import.meta.url), repository = new URL('../../', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async file => parseLosslessJson(await readFile(new URL(file, root), 'utf8')))) as [LosslessFixture<typeof import('./fixtures/folder-existing-validation/input.json'), 'RunTimeTicks'>, LosslessFixture<typeof import('./fixtures/folder-existing-validation/native.json'), 'RunTimeTicks' | 'runTimeTicks'>, typeof import('./fixtures/folder-existing-validation/provenance.json')];

test('existing matching-child validation input, full columns, images and raw native capture are sealed', async () => {
  for (const file of provenance!.fixtureFiles) assert.equal(createHash('sha256')
    .update(await readFile(new URL(file.path, repository))).digest('hex'), file.sha256, file.path);
  assert.equal(provenance!.candidateVerified, true);
  assert.equal(native!.actualFrozenFolderExistingValidation, true);
  assert.equal(native!.inputSha256, provenance!.fixtureFiles[0].sha256);
  assert.equal(native!.scope, provenance!.scope);
  assert.deepEqual(native!.assemblies, provenance!.assemblies);
  assert.deepEqual(native!.results.map((result) => result.name), input!.map((sample) => sample.name));
  assert.equal(input!.length, 43);
  assert.ok(input!.some((sample) => sample.cancelFromImageSize));
  assert.ok(input!.some((sample) => sample.failImageInsert));
  const columns = tableDefinition('BaseItems').columns.map(column => column.name).sort();
  assert.equal(columns.length, 72);
  for (const result of native!.results) for (const row of result.columns) assert.deepEqual(Object.keys(row).sort(), columns);
});

for (const dialect of ['postgres']) for (const sample of input) test(`${dialect}: native existing matching child ${sample.name}`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => { await assertDirectoryValidation(t, dialect, sample, native!.results.find((result) => result.name === sample.name)); });
