import { fixtureRows, fixtureValue } from '../helpers/required-fixture.ts';


import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { assertDirectoryValidation } from './directory-validation-fixture.ts';

const root = new URL('./fixtures/folder-traversal/', import.meta.url), repository = new URL('../../', import.meta.url);
const [input, native, provenance, versionNative] = await Promise.all([
  ...['input.json', 'native.json', 'provenance.json'].map(file => new URL(file, root)),
  new URL('./fixtures/folder-version-reconciliation/native.json', import.meta.url)
].map(async file => parseLosslessJson(await readFile(file, 'utf8'))));

const rootCaseNames = [
  'aggregate-empty-root-cancelled',
  'aggregate-missing-root',
  'aggregate-missing-root-cancelled',
  'ordinary-empty-folder-cancelled',
  'collections-empty-root-cancelled',
  'boxset-empty-root-cancelled',
  'boxset-empty-root-cleanup',
  'collections-empty-root-cleanup',
  'allow-remove-empty-root-still-protected',
  'boxset-allow-remove-empty-root-protected'
];
const rootSamples = (input as typeof import('./fixtures/folder-traversal/input.json')).slice(66, 76);

test('folder traversal oracle preserves the prior 66 cases and seals native root-access ordering', async () => {
  for (const file of (fixtureValue(provenance!, "fixtureFiles") as unknown[])) assert.equal(createHash('sha256')
    .update(await readFile(new URL((file as { path: string | URL }).path, repository))).digest('hex'), fixtureValue(file, "sha256"), (file as { path: undefined | string | Error }).path);
  assert.equal((native! as Record<string, unknown>).actualFrozenFolderTraversal, true);
  assert.equal((native! as Record<string, unknown>).inputSha256, (fixtureValue(provenance!, "fixtureFiles") as Array<Record<string, unknown>>)[0].sha256);
  assert.equal((native! as Record<string, unknown>).scope, (provenance! as Record<string, unknown>).scope);
  assert.deepEqual((native! as Record<string, unknown>).assemblies, (provenance! as Record<string, unknown>).assemblies);
  assert.deepEqual((fixtureValue(native!, "results") as Array<Record<string, unknown>>).map((result) => result.name), (input! as Array<Record<string, unknown>>).map((sample) => sample.name));
  assert.equal(fixtureValue(input, "length"), 82);
  assert.equal((provenance! as Record<string, unknown>).original66ResultsUnchanged, true);
  assert.deepEqual((fixtureValue(native!, "results") as unknown[]).slice(0, 66), (versionNative! as Record<string, unknown>).results);
  assert.deepEqual((rootSamples as Array<{ name: unknown }>).map((sample: { name: unknown }) => sample.name), rootCaseNames);
  assert.deepEqual(((fixtureValue(native!, "results") as unknown[]).slice(66, 76) as Array<{ name: unknown }>).map((result: { name: unknown }) => result.name), rootCaseNames);

  const columns = tableDefinition('BaseItems').columns.map(column => column.name).sort();
  assert.equal(columns.length, 72);
  for (const result of (fixtureValue(native!, "results") as unknown[]).slice(66, 76)) {
    assert.ok(fixtureValue(result, "beforeItem"));
    for (const row of fixtureRows(result, "columns")) assert.deepEqual(Object.keys(row).sort(), columns);
  }
});

for (const dialect of ['postgres']) for (const sample of rootSamples) test(`${dialect}: native Folder root accessibility ${sample.name}`, {
  skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async t => { await assertDirectoryValidation(t, dialect, (sample as undefined | Record<string, unknown>), (fixtureValue(native!, "results") as Array<Record<string, unknown>>).find((result) => result.name === fixtureValue(sample, "name")),
  { reconciliation: true }); });
