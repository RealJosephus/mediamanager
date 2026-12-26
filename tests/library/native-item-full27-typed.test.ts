import { fixtureValue, fixtureObject, fixtureRows, fixtureNumber, fixtureString } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseLosslessJson } from '../../src/core/json.js';
import { tableDefinition } from '../../src/database/model.js';
import { nativeItemDescriptor, newNativeItemEntity, withItemLocalization } from '../../src/library/native-item-entity.js';
import { nativeItemJsonContract } from '../../src/library/native-item-data.js';
import { assertProjectedEqual } from '../comparison-observations.ts';
import {
  normalizeRelationshipIds,
  runCoreCase as executeCoreCase,
  runSaveLifecycle as executeSaveLifecycle,
} from './native-item-full27-typed-fixture.ts';

// The sealed reference constructs LocalizationManager but never calls
// LoadAll. Preserve its empty culture table for every raw mapper observation.
const runCoreCase = (...args: Parameters<typeof executeCoreCase>) => withItemLocalization(null, () => executeCoreCase(...args));
const runSaveLifecycle = (...args: Parameters<typeof executeSaveLifecycle>) => withItemLocalization(null, () => executeSaveLifecycle(...args));

const fixtureRoot = new URL('./fixtures/native-item-full27-typed/', import.meta.url);
const repository = new URL('../../', import.meta.url);
const rawInput = await readFile(new URL('input.json', fixtureRoot), 'utf8');
const rawNative = await readFile(new URL('native.json', fixtureRoot), 'utf8');
const input = parseLosslessJson(rawInput) as typeof import('./fixtures/native-item-full27-typed/input.json');
const native = fixtureObject(parseLosslessJson(rawNative));
const results = fixtureRows(native, 'results');
const provenance: typeof import('./fixtures/native-item-full27-typed/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', fixtureRoot), 'utf8'));
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const byName = new Map(results.map(result => [fixtureString(result, 'name'), result] as const));
const resultFor = (name: string) => {
  const result = byName.get(name);
  assert.ok(result, `missing native result ${name}`);
  return result;
};
const assemblyProjection = (assemblies: unknown) => fixtureRows(assemblies).map(({ name, sha256 }) => ({ name, sha256 }));
const columns = tableDefinition('BaseItems').columns.map(column => column.name);

function jsonTextOutcome(value: unknown) {
  if (value == null) return value;
  const { parseErrorType, parseErrorMessage, ...retained } = fixtureObject(value);
  return { ...retained, parseFailed: parseErrorType != null };
}
function typedJsonOutcome(value: unknown) {
  const { errorType, errorMessage, ...retained } = fixtureObject(value);
  return { ...retained, failed: errorType != null };
}
function sqlProjection(input: unknown) {
  const value = fixtureObject(input), columns = fixtureObject(value.columns);
  return { ...value, data: jsonTextOutcome(value.data), columns: { ...columns, Data: jsonTextOutcome(columns.Data) } };
}
function constructorProjection(input: unknown) {
  const value = fixtureObject(input);
  const mutableIsolation = Object.fromEntries(Object.entries(fixtureObject(value.mutableIsolation)).map(([name, fact]) => {
    const { sameReference, errorType, errorMessage, ...retained } = fixtureObject(fact);
    return [name, { ...retained, failed: errorType != null }];
  }));
  return { ...value, typedJson: typedJsonOutcome(value.typedJson), mutableIsolation };
}
function coreProjection(input: unknown) {
  const { logs, ...value } = fixtureObject(input);
  const poison = fixtureObject(value.poison), hydrated = fixtureObject(value.hydrated);
  return { ...value, constructor: constructorProjection(value.constructor),
    poison: { ...poison, typedJson: value.requiresJson ? typedJsonOutcome(poison.typedJson) : jsonTextOutcome(poison.typedJson) },
    databaseOverlay: sqlProjection(value.databaseOverlay), hydrated: { ...hydrated, typedJson: typedJsonOutcome(hydrated.typedJson) } };
}
function saveProjection(input: unknown) {
  const value = fixtureObject(input);
  const stages = Object.fromEntries(Object.entries(fixtureObject(value.stages)).map(([name, stage]) => {
    const { logs, ...retained } = fixtureObject(stage);
    return [name, { ...retained, liveTypedJson: typedJsonOutcome(retained.liveTypedJson),
      mapper: sqlProjection(retained.mapper), stored: sqlProjection(retained.stored) }];
  }));
  return { ...value, stages };
}

test('full27 typed fixture is byte-sealed, complete and honestly scoped', async () => {
  for (const file of provenance.fixtureFiles) {
    assert.equal(hash(await readFile(new URL(file.path, repository))), file.sha256, file.path);
  }
  assert.equal(hash(rawInput), native.inputSha256);
  assert.equal(hash(rawNative), provenance.identity.nativeSha256);
  assert.equal(native.actualFrozenFull27TypedCore, true);
  assert.equal(native.scope, provenance.scope);
  assert.deepEqual(assemblyProjection(native.assemblies), provenance.assemblies);
  assert.deepEqual({ exactTypes: native.exactTypeCount, core: native.coreCaseCount, malformed: native.malformedCaseCount,
    sourceMalformed: native.sourceOnlyMalformedCaseCount, boundaries: native.boundaryCaseCount,
    saveItems: native.saveItemsCaseCount, all: native.caseCount, columns: native.mappedColumnCount },
  { exactTypes: 27, core: 27, malformed: 15, sourceMalformed: 12, boundaries: 10, saveItems: 27, all: 91, columns: 72 });
  assert.equal(native.jsonPropertyManifestSha256, provenance.identity.jsonPropertyManifestSha256);
  assert.deepEqual(results.map((result) => result.name), [
    ...input.coreTypes.map(value => `core-${value.name}`),
    ...input.malformedTypes.map((fullName) => `malformed-${input.coreTypes.find(value => value.fullName === fullName)!.name}`),
    ...input.sourceOnlyMalformedTypes.map((fullName) => `source-malformed-${input.coreTypes.find(value => value.fullName === fullName)!.name}`),
    ...input.boundaryCases.map(value => `${value.name}-${input.coreTypes.find(type => type.fullName === value.fullName)!.name}`),
    ...input.saveItemsTypes.map((fullName) => `saveitems-${input.coreTypes.find(value => value.fullName === fullName)!.name}`),
  ]);

  for (const result of results.slice(0, 64)) {
    assert.deepEqual(Object.keys(result), ['name', 'kind', 'shortName', 'fullName', 'requiresJson', 'constructor',
      'poison', 'databaseOverlay', 'hydrated', 'logs'], fixtureString(result, 'name'));
    assert.equal(fixtureValue(result, "databaseOverlay", "columnCount"), 72, fixtureString(result, 'name'));
    assert.deepEqual(Object.keys(fixtureObject(result, 'databaseOverlay', 'columns')), columns, fixtureString(result, 'name'));
    assert.deepEqual(Object.keys(fixtureObject(result, 'databaseOverlay', 'relations')),
      ['providers', 'lockedFields', 'trailerTypes', 'images', 'links', 'userData', 'ancestors', 'values', 'maps'], fixtureString(result, 'name'));
  }
  for (const result of results.slice(64)) {
    assert.deepEqual(Object.keys(result), ['name', 'kind', 'shortName', 'fullName', 'requiresJson', 'stages'], fixtureString(result, 'name'));
    for (const [stageName, stage] of Object.entries(fixtureObject(result, 'stages'))) {
      assert.deepEqual(Object.keys(fixtureObject(stage)), ['stage', 'live', 'liveTypedJson', 'mapper', 'stored', 'logs'], `${result.name}/${stageName}`);
      assert.equal(fixtureValue(stage, 'stage'), stageName);
      for (const projection of [fixtureValue(stage, "mapper"), fixtureValue(stage, "stored")]) {
        assert.equal(fixtureValue(projection, "columnCount"), 72, `${result.name}/${stageName}`);
        assert.deepEqual(Object.keys(fixtureObject(projection, 'columns')), columns, `${result.name}/${stageName}`);
        if (fixtureValue(result, "requiresJson")) assert.deepEqual(fixtureValue(fixtureValue(projection, "columns"), "Data"), fixtureValue(projection, "data"), `${result.name}/${stageName} Data projection`);
        else assert.equal(fixtureValue(fixtureValue(projection, "columns"), "Data"), null, `${result.name}/${stageName} SQL NULL Data column`);
      }
      assert.equal(fixtureValue(stage, "mapper", "data", "isNull"), !fixtureValue(result, "requiresJson"), `${result.name}/${stageName} Data policy`);
      assert.equal(fixtureValue(stage, "stored", "data", "isNull"), !fixtureValue(result, "requiresJson"), `${result.name}/${stageName} stored Data policy`);
      assert.deepEqual(Object.keys(fixtureObject(stage, 'stored', 'relations')),
        ['providers', 'lockedFields', 'trailerTypes', 'images', 'links', 'userData', 'ancestors', 'values', 'maps'],
        `${result.name}/${stageName}`);
    }
  }
  // This validates all 172 random image IDs, all 400 random ItemValue IDs,
  // their cross-stage aliases and the complete 91-object relationship graph.
  assert.equal(normalizeRelationshipIds(results).length, 91);
});

function manifestKind(propertyType: string) {
  if (propertyType === 'System.Boolean') return 'bool';
  if (propertyType === 'System.Int32') return 'int';
  if (propertyType === 'System.Guid') return 'guid';
  if (propertyType === 'System.DateTime') return 'date';
  if (propertyType === 'System.String') return 'string';
  if (propertyType === 'System.String[]' || propertyType.includes('IReadOnlyList`1[[System.String,')) return 'string[]';
  if (propertyType === 'System.Guid[]') return 'guid[]';
  if (propertyType.endsWith('LinkedChild[]')) return 'LinkedChild[]';
  if (propertyType.endsWith('TrailerType[]')) return 'TrailerType[]';
  if (propertyType === 'System.DayOfWeek[]') return 'DayOfWeek[]';
  if (propertyType.includes('ConcurrentBag`1[[MediaBrowser.Controller.Entities.BaseItem,')) return 'entity[]';
  if (propertyType.includes('IReadOnlyList`1[[MediaBrowser.Model.Entities.MediaUrl,')) return 'MediaUrl[]';
  if (propertyType.includes('IReadOnlyList`1[[MediaBrowser.Model.Entities.PlaylistUserPermissions,')) return 'PlaylistUserPermissions[]';
  const nullable = propertyType.match(/^System\.Nullable`1\[\[(.*?), /u)?.[1];
  const name = nullable ?? propertyType;
  return new Map([
    ['System.Boolean', 'bool'], ['System.Int32', 'int'], ['System.Int64', 'long'], ['System.Double', 'double'],
    ['System.Guid', 'guid'], ['Jellyfin.Data.Enums.CollectionType', 'CollectionType'],
    ['MediaBrowser.Model.Drawing.ImageOrientation', 'Orientation'],
    ['MediaBrowser.Model.Entities.IsoType', 'IsoType'], ['MediaBrowser.Model.Entities.SeriesStatus', 'SeriesStatus'],
    ['MediaBrowser.Model.Entities.Video3DFormat', 'Video3DFormat'],
    ['MediaBrowser.Model.MediaInfo.TransportStreamTimestamp', 'Timestamp'],
    ['MediaBrowser.Model.Entities.VideoType', 'VideoType'], ['Jellyfin.Data.Enums.MediaType', 'MediaType'],
    ['MediaBrowser.Controller.Entities.LinkedChildType', 'LinkedChildType'],
  ] satisfies [unknown, unknown][]).get(name) ?? name.split('.').at(-1);
}

test('full27 typed JSON contract matches every final JsonTypeInfo serializable accessor', () => {
  const manifest = fixtureObject(native, 'jsonPropertyManifest');
  const types = fixtureRows(manifest, 'types');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.typeCount, 31);
  assert.equal(types.reduce((sum, type) => sum + fixtureNumber(type, 'serializablePropertyCount'), 0), 379);
  const properties = types.flatMap(type => fixtureRows(type, 'serializableProperties'));
  assert.equal(properties.filter(property => property.getterOnly).length, 30);
  assert.deepEqual(properties.filter(property => property.IsRequired).map(property => [property.declaringType, property.jsonName]),
    [['MediaBrowser.Controller.Entities.ItemImageInfo', 'Path']]);
  for (const definition of input.coreTypes) {
    const expected = types.find(type => type.fullName === definition.fullName);
    assert.ok(expected, definition.fullName);
    const serializable = fixtureRows(expected, 'serializableProperties').map(property => ({
      name: property.jsonName, kind: manifestKind(fixtureString(property, 'propertyType')), readOnly: property.getterOnly,
    }));
    assert.deepEqual(nativeItemJsonContract(definition.fullName).map(property => ({
      name: property.name, kind: property.kind, readOnly: property.readOnly,
    })), serializable, definition.fullName);
  }
  const nested = new Map(types.slice(27).map(type => [
    fixtureString(type, 'fullName'), fixtureRows(type, 'serializableProperties').map(property => property.jsonName),
  ] as const));
  assert.deepEqual(nested.get('MediaBrowser.Model.Entities.MediaUrl'), ['Url', 'Name']);
  assert.deepEqual(nested.get('MediaBrowser.Controller.Entities.LinkedChild'), ['Path', 'Type', 'LibraryItemId', 'ItemId']);
  assert.deepEqual(nested.get('MediaBrowser.Model.Entities.PlaylistUserPermissions'), ['UserId', 'CanEdit']);
  assert.deepEqual(nested.get('MediaBrowser.Controller.Entities.ItemImageInfo'),
    ['Path', 'Type', 'DateModified', 'Width', 'Height', 'BlurHash']);
});

test('full27 factory accepts only the exact registered CLR discriminators', () => {
  for (const definition of input.coreTypes) {
    const descriptor = nativeItemDescriptor(definition.fullName);
    assert.deepEqual([descriptor.nativeType, descriptor.type, descriptor.requiresJson],
      [definition.fullName, definition.name, definition.requiresJson]);
    assert.equal(newNativeItemEntity(definition.fullName).NativeType, definition.fullName);
  }
  for (const discriminator of ['Movie', 'MediaBrowser.Controller.Entities.Movie', 'Example.Entities.Movie', 'Oracle.Unknown.BaseItem']) {
    assert.throws(() => nativeItemDescriptor(discriminator), TypeError);
    assert.throws(() => newNativeItemEntity(discriminator), TypeError);
  }
});

for (const dialect of ['postgres']) {
  const skip = dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES;
  const actualCoreResults: Array<Awaited<ReturnType<typeof import('./native-item-full27-typed-fixture.ts').runCoreCase>>> = [];
  for (const [offset, definition] of input.coreTypes.entries()) test(`${dialect}: full27 constructor and DB overlay ${definition.name}`,
    { skip }, async t => {
      const core = await runCoreCase(t, dialect, definition, offset + 1, 'core');
      const malformedKind = definition.requiresJson ? 'malformed' : 'source-malformed';
      const malformed = await runCoreCase(t, dialect, definition, offset + 1, malformedKind, 'bad{');
      actualCoreResults.push(core, malformed);
      assertProjectedEqual(t, core.name, normalizeRelationshipIds(core), normalizeRelationshipIds(resultFor(core.name)), coreProjection);
      assertProjectedEqual(t, malformed.name, normalizeRelationshipIds(malformed), normalizeRelationshipIds(resultFor(malformed.name)), coreProjection);
    });

  for (const boundary of input.boundaryCases) test(`${dialect}: full27 ${boundary.name}`, { skip }, async t => {
    const definition = input.coreTypes.find(value => value.fullName === boundary.fullName);
    const index = input.coreTypes.indexOf(definition!) + 1;
    const actual = await runCoreCase(t, dialect, definition, index, boundary.name, boundary.data!, {
      forceNullData: boundary.mode === 'sql-null', explicitSkip: boundary.mode === 'explicit-skip',
      configuredSkip: boundary.mode === 'configured-skip', storedTypeOverride: boundary.mode === 'unknown-type' ? boundary.storedType : null,
    });
    actualCoreResults.push(actual);
    assertProjectedEqual(t, actual.name, normalizeRelationshipIds(actual), normalizeRelationshipIds(resultFor(actual.name)), coreProjection);
  });

  test(`${dialect}: all 64 deserialize cases retain globally unique image identities`, { skip }, () => {
    assert.equal(actualCoreResults.length, 64);
    assert.equal(normalizeRelationshipIds(actualCoreResults).length, 64);
  });
}

for (const dialect of ['postgres']) test(`${dialect}: full27 SaveItems created-updated-cleared lifecycle`,
  { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
    const actual: Array<Awaited<ReturnType<typeof import('./native-item-full27-typed-fixture.ts').runSaveLifecycle>>> = [];
    for (const fullName of input.saveItemsTypes) {
      const definition = input.coreTypes.find(value => value.fullName === fullName);
      actual.push(await runSaveLifecycle(t, dialect, definition, input.coreTypes.indexOf(definition!) + 1));
    }
    const expected = input.saveItemsTypes.map((fullName) => resultFor(`saveitems-${input.coreTypes.find(value => value.fullName === fullName)!.name}`));
    assertProjectedEqual(t, 'full27 SaveItems lifecycle', normalizeRelationshipIds(actual), normalizeRelationshipIds(expected),
      values => values.map(saveProjection));
  });
