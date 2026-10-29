import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import type { FilterFixture, FilterItem } from '../../tools/compat/item-filter-fixture.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { decodeValue } from '../../src/database/values.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { idKey } from '../../src/library/records.js';
import { projectItemBody } from './http-body-projection.ts';
import { projectFixtureGuid, projectItemDataIdentities } from './fixture-identity-projection.ts';

const guid = (value: unknown) => {
  const key = idKey(value);
  assert.match(key, /^[a-f0-9]{32}$/u);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}`.toUpperCase();
};
const identifierFields = new Set(['Id', 'ParentId', 'TopParentId', 'DisplayPreferencesId', 'SeriesId', 'SeasonId', 'AlbumId']);
export function projectIdentifiers(value: unknown, mappings: ReadonlyMap<string, string>) {
  return projectItemBody(value, { date: value => value, identity: (value, { field }) => {
    if (!identifierFields.has(field)) return value;
    const projected = projectFixtureGuid(value, mappings);
    return projected === value ? value : idKey(projected);
  } });
}

export function projectNativeByNameCandidateInput(input: FilterFixture) {
  return { ...input, items: input.items.map(({ nativeExisting, ...item }) => {
    assert.equal(Object.hasOwn(item, 'existingNative'), false);
    if (nativeExisting === undefined) return item;
    assert.equal(nativeExisting, true);
    return { ...item, existingNative: true };
  }) };
}

export type ByNameMapping = Record<string, { actualId: string; fixtureId: string }>;
export interface RecordedFilterRequest {
  name: string;
  request: { method: string; route: string };
  response: { status: number; headers: Record<string, string>; bodyText: string; bodyJson?: unknown };
}
type SeedRow = Pick<NativeItemRow, 'Id' | 'Type' | 'Name' | 'Path' | 'Data'> & Record<string, unknown>;
interface SeedContext {
  database: PostgresDatabase;
  programDataPath: string;
  fixture: { items: ReadonlyArray<Pick<FilterItem, 'key' | 'id' | 'type' | 'name' | 'nativeManaged'>> };
}
interface SeedScenario {
  mapping: ByNameMapping;
  identifiers: ReadonlyMap<string, string>;
  stages: { beforeReads: { tables: { BaseItems: SeedRow[] } } };
}

// Assemble controlled input rows from the stopped native pre-request state.
// Expected HTTP responses and post-request mutations are never used for seeding.
export async function seedNativeByNameFilterInput({ database, fixture, programDataPath }: SeedContext, scenario: SeedScenario) {
  const reverseIds = new Map((Object.values(scenario.mapping)).map((entry) => [idKey(entry.fixtureId), entry.actualId] as const));
  const sourceRows = new Map(scenario.stages.beforeReads.tables.BaseItems.map((row) => [idKey(row.Id), row] as const));
  const pathMappings = new Map<string, string>();
  for (const item of fixture.items.filter((item) => item.nativeManaged)) {
    const source = sourceRows.get(idKey(reverseIds.get(idKey(item.id)) ?? item.id));
    assert.ok(source, item.key);
    assert.equal(typeof source.Path, 'string', item.key);
    if (item.type === 'CollectionFolder') assert.equal(typeof item.name, 'string', item.key);
    const location = item.type === 'UserRootFolder' ? path.join(programDataPath, 'root/default')
      : item.type === 'CollectionFolder' ? path.join(programDataPath, 'root/default', item.name!)
        : path.join(programDataPath, 'library-content', item.key);
    pathMappings.set(source.Path!, location);
  }
  const columns = tableDefinition('BaseItems').columns;
  await database.transaction(async (connection) => {
    for (const item of fixture.items) {
      if (item.type === 'AggregateFolder') continue;
      const source = sourceRows.get(idKey(reverseIds.get(idKey(item.id)) ?? item.id));
      assert.ok(source, item.key);
      assert.equal(source.Name, item.name, item.key);
      assert.deepEqual(Object.keys(source).sort(), columns.map(column => column.name).sort());
      const row = Object.fromEntries(columns.map(column => {
        let value = source[column.name];
        if (value != null && column.clrType.replace('?', '') === 'Guid') value = guid(scenario.identifiers.get(idKey(value)) ?? value);
        else if (column.name === 'Path' && typeof value === 'string') value = pathMappings.get(value) ?? value;
        else if (column.name === 'Data' && typeof value === 'string') value = projectItemDataIdentities(value, source.Type, scenario.identifiers, { paths: pathMappings });
        else value = decodeValue(column, column.type === 'TEXT' && value !== null ? nativeTextBytes(value) : value, 'postgres');
        return [column.name, value] as const;
      }));
      row.Id = guid(item.id);
      const { Id, ...values } = row;
      assert.equal(await connection.update('BaseItems', { Id }, values), 1n);
    }
  });
}

type MutationRow = { Id: string } & Record<string, unknown>;
type MutationTables = { BaseItems: MutationRow[]; [table: string]: unknown };
interface MutationCandidate {
  beforeReads: MutationTables; afterReads: MutationTables;
  filesystemBeforeReads: unknown; filesystemAfterReads: unknown; filesystemAfterShutdown: unknown;
}
interface MutationCapture {
  stages: Record<'beforeReads' | 'afterReads', { tables: MutationTables }>;
  filesystem: Record<'beforeReads' | 'afterReads' | 'finalAfterShutdown', { metadata: { entries: unknown[] } }>;
}
export function assertNativeByNameFilterGetMutation(actual: MutationCandidate, scenario: MutationCapture) {
  const beforeNative = new Set(scenario.stages.beforeReads.tables.BaseItems.map((row) => idKey(row.Id)));
  const createdNative = scenario.stages.afterReads.tables.BaseItems.filter((row) => !beforeNative.has(idKey(row.Id)));
  const beforeCandidate = new Set(actual.beforeReads.BaseItems.map((row) => idKey(row.Id)));
  const createdCandidate = actual.afterReads.BaseItems.filter((row) => !beforeCandidate.has(idKey(row.Id)));
  const stable = (row: MutationRow) => Object.fromEntries(Object.entries(row)
    .filter(([key]) => !['DateCreated', 'DateModified'].includes(key))
    .map(([key, value]) => [key, typeof value === 'boolean' ? Number(value) : value] as const));
  const ordered = (rows: MutationRow[]) => rows.map(stable).sort((a, b) => idKey(a.Id).localeCompare(idKey(b.Id), 'en'));
  assert.deepEqual(ordered(createdCandidate), ordered(createdNative));
  for (const row of createdCandidate) for (const key of ['DateCreated', 'DateModified']) {
    const value = row[key];
    assert.ok(typeof value === 'string');
    assert.match(value, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{1,7}$/u);
  }
  assert.deepEqual(actual.afterReads.BaseItems.filter((row) => beforeCandidate.has(idKey(row.Id))), actual.beforeReads.BaseItems);
  for (const name of Object.keys(actual.beforeReads).filter(name => name !== 'BaseItems')) {
    assert.deepEqual(actual.afterReads[name], actual.beforeReads[name], name);
  }
  assert.deepEqual(actual.filesystemBeforeReads, scenario.filesystem.beforeReads.metadata.entries);
  assert.deepEqual(actual.filesystemAfterReads, scenario.filesystem.afterReads.metadata.entries);
  assert.deepEqual(actual.filesystemAfterShutdown, scenario.filesystem.finalAfterShutdown.metadata.entries);
  return { createdRows: createdCandidate.length };
}
