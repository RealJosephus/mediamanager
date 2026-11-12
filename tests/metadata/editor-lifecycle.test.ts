import type { ContentTypeOverride } from '../../src/core/server-configuration-store.js';
import { requireFixture } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { loadLibrary } from '../../src/library/records.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { MetadataEditorService, containingFolderPath } from '../../src/metadata/editor-service.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { observeComparison } from '../comparison-observations.ts';

const input: typeof import('./fixtures/editor-lifecycle/input.json') = JSON.parse(await readFile(new URL('./fixtures/editor-lifecycle/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/editor-lifecycle/native.json') = JSON.parse(await readFile(new URL('./fixtures/editor-lifecycle/native.json', import.meta.url), 'utf8'));
const digest = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');

test('editor lifecycle oracle retains its independently recorded source and input identities', async () => {
  const provenance: typeof import('./fixtures/editor-lifecycle/provenance.json') = JSON.parse(await readFile(new URL('./fixtures/editor-lifecycle/provenance.json', import.meta.url), 'utf8'));
  for (const [name, filename] of Object.entries({ input: './fixtures/editor-lifecycle/input.json', native: './fixtures/editor-lifecycle/native.json',
    oracle: './fixtures/editor-lifecycle/Program.cs', project: './fixtures/editor-lifecycle/Oracle.csproj', buildProperties: '../Directory.Build.props' })) {
    assert.equal(digest(await readFile(new URL(filename, import.meta.url))), fixtureValue(provenance, "files", name, "sha256"), name);
  }
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
});

for (const scenario of input.filter(entry => entry.mode === 'content')) test(`PostgreSQL native content-type edit: ${scenario.name}`, { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const expected = native.results.find(entry => entry.name === scenario.name);
  const itemId = '82000000-0000-0000-0000-000000000001';
  const item = { Id: itemId, Type: scenario.type, IsFolder: scenario.type === 'Folder', Name: 'Original', Path: scenario.path,
    VideoType: scenario.videoType, AdditionalParts: scenario.stacked ? ['part2'] : [], IsPlaceHolder: scenario.placeholder };
  const configuration: { ContentTypes: (ContentTypeOverride | null)[] } = { ContentTypes: structuredClone(scenario.contentTypes ?? []) };
  let configurationSaves = 0, status, error: { name: ReturnType<typeof failureProperty>; code: ReturnType<typeof failureProperty>; status: ReturnType<typeof failureProperty>; message: ReturnType<typeof failureProperty>; stack: ReturnType<typeof failureProperty> } | undefined;
  const database = await createPostgresTestDatabase(t, 'editor_lifecycle');
  const blank = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => !column.generated).map(column => {
    const type = column.clrType.replace('?', '');
    return [column.name, column.nullable ? null : type === 'DateTime' ? '2026-10-09 00:00:00'
      : type === 'bool' ? false : column.type === 'TEXT' ? '' : type === 'long' || type === 'uint' ? 0n : 0] as const;
  }));
  if (!scenario.missing) await database.insert('BaseItems', {
    ...blank, Id: itemId, Name: item.Name, Path: item.Path, IsFolder: item.IsFolder,
    Type: 'MediaBrowser.Controller.Entities.' + ({ Movie: 'Movies.Movie', Audio: 'Audio.Audio' }[scenario.type] ?? scenario.type),
    Data: JSON.stringify({ VideoType: item.VideoType, AdditionalParts: item.AdditionalParts, IsPlaceHolder: item.IsPlaceHolder }),
  });
  const library = { store: new DomainStore<import('../../src/database/postgres.js').PostgresDatabase>(database), options: {},
    load: async (connection: unknown, _user: unknown, { baseRows }: { baseRows: unknown }) => loadLibrary((connection as Parameters<typeof loadLibrary>[0]), {}, { baseRows: baseRows as undefined | readonly object[] }) };
  const service = new MetadataEditorService({ library: testDouble<import('../../src/metadata/editor-service.js').MetadataEditorLibrary>(library), configuration, localization: testDouble<import('../../src/core/i18n.js').Localization>({ text: value => value }), configurationStore: {
    async updateContentTypes(transform) {
      configuration.ContentTypes = transform(configuration.ContentTypes); configurationSaves++;
      if (scenario.failConfiguration) throw Object.assign(new Error('Injected configuration save failure'), { code: 'io' });
    }
  } });
  const beforeRows = await database.rows('BaseItems');
  try { await service.updateContentType(itemId, scenario.contentType); status = 204; }
  catch (failure) {
    if (failureProperty(failure, 'status') === 404) status = 404;
    else {
      error = { name: failureProperty(failure, 'name'), code: failureProperty(failure, 'code'), status: failureProperty(failure, 'status'), message: failureProperty(failure, 'message'), stack: failureProperty(failure, 'stack') };
      assert.equal(scenario.failConfiguration, true); assert.equal(failureProperty(failure, 'code'), 'io');
      assert.equal(failureProperty(failure, 'message'), 'Injected configuration save failure');
    }
  }
  const actual = JSON.parse(stringifyNativeJson({ name: scenario.name, status, error, itemName: item.Name,
    containingFolder: containingFolderPath(item), contentTypes: configuration.ContentTypes, configurationSaves, calls: [] })!);
  await service.close();
  observeComparison(t, scenario.name + ' editor outcome', actual, expected);
  const outcome = <Value extends { error?: unknown }>({ error, ...value }: Value) => ({ ...value, failed: error != null });
  if (scenario.name === 'null-path') {
    assert.equal(actual.status, expected!.status);
    assert.deepEqual(actual.contentTypes, scenario.contentTypes ?? []);
    assert.equal(actual.configurationSaves, 0);
  } else assert.deepEqual(outcome(actual), outcome(requireFixture(expected, 'native editor case ' + scenario.name)));
  assert.deepEqual(await database.rows('BaseItems'), beforeRows);
});
