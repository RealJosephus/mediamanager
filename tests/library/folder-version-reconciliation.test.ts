import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import { fixtureObject, fixtureRows, fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import { assertDirectoryValidation } from './directory-validation-fixture.ts';

const root = new URL('./fixtures/folder-version-reconciliation/', import.meta.url);
const repository = new URL('../../', import.meta.url);
const readFixture = async (url: URL) => parseLosslessJson(await readFile(url, 'utf8'));
const [input, native, provenance, physicalNative] = await Promise.all([
  readFixture(new URL('input.json', root)).then(value => fixtureRows(value)),
  readFixture(new URL('native.json', root)).then(value => fixtureObject(value)),
  readFixture(new URL('provenance.json', root)).then(value => fixtureObject(value)),
  readFixture(new URL('./fixtures/folder-child-reconciliation/native.json', import.meta.url)),
]);
const results = fixtureRows(native, 'results');

test('video child reconciliation full columns, preserved physical cases and native boundaries are sealed', async () => {
  const files = fixtureRows(provenance, 'fixtureFiles');
  for (const file of files) {
    const relative = fixtureString(file, 'path');
    const bytes = await readFile(new URL(relative, repository));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, relative);
  }
  assert.equal(provenance.candidateVerified, true);
  assert.equal(native.actualFrozenFolderVersionReconciliation, true);
  assert.equal(native.inputSha256, requireFixture(files[0], 'input provenance').sha256);
  assert.equal(native.scope, provenance.scope);
  assert.deepEqual(native.assemblies, provenance.assemblies);
  assert.deepEqual(results.map(result => result.name), input.map(sample => sample.name));
  assert.equal(input.length, 66);
  assert.deepEqual(results.slice(0, 40), fixtureRows(physicalNative, 'results'));
  assert.equal(provenance.original40ResultsUnchanged, true);
  assert.equal(provenance.original52ResultsUnchanged, true);
  assert.ok(input.some(sample => sample.failSavedUpdatePath));
  assert.ok(input.some(sample => sample.cancelFromSaver));
  const columns = tableDefinition('BaseItems').columns.map(column => column.name).sort();
  assert.equal(columns.length, 72);
  for (const result of results) {
    assert.ok(result.beforeItem);
    for (const row of fixtureRows(result, 'columns')) assert.deepEqual(Object.keys(row).sort(), columns);
  }
});

const dialect = 'postgres';
const options = { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES };

for (const sample of input) {
  const name = fixtureString(sample, 'name');
  test(`${dialect}: native video child reconciliation ${sample.name}`, options, async t => {
    await assertDirectoryValidation(t, dialect, sample, results.find(result => result.name === name), { reconciliation: true });
  });
}

const rerouteCases = [
  { name: 'movie-replace-primary', prefixLength: 4, phase: 'replacement reroutes after promotion and before remaining alternate transfer' },
  { name: 'movie-demote-primary', prefixLength: null, phase: 'demotion reroutes after promotion, transfer and old-primary save' },
];

for (const { name, prefixLength, phase } of rerouteCases) test(`${dialect}: Folder validation ${phase}`, options, async t => {
  const sample = requireFixture(input.find(value => value.name === name), name);
  const expected = requireFixture(results.find(value => value.name === name), name);
  const sequence = fixtureRows(expected, 'calls');
  let observed = 0;
  await assertDirectoryValidation(t, dialect, sample, expected, {
    reconciliation: true,
    onReroute: async ({ fromId, toId, argumentsLength, fixture: { database }, calls }) => {
      observed += 1;
      assert.equal(argumentsLength, 2, 'Folder validation must not pass its scan token into linked savers.');
      assert.ok('inTransaction' in database, 'The fixture must use PostgreSQL.');
      assert.equal(database.inTransaction, false, 'Linked callbacks must remain outside a database transaction.');
      assert.deepEqual(calls, sequence.slice(0, prefixLength ?? sequence.length));
      const [source] = await database.rows('BaseItems', { where: { Id: fromId } });
      const [target] = await database.rows('BaseItems', { where: { Id: toId } });
      assert.ok(source && target);
      assert.equal(target.PrimaryVersionId, null);
      if (prefixLength === null) assert.equal(idKey(source.PrimaryVersionId), idKey(toId));
      else {
        const nextCall = requireFixture(sequence[prefixLength], 'transfer after reroute');
        assert.equal(nextCall.action, 'saver');
        assert.notEqual(idKey(nextCall.id), idKey(fromId));
        assert.notEqual(idKey(nextCall.id), idKey(toId));
      }
    },
  });
  assert.equal(observed, 1);
});
