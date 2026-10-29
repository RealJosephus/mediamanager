import { fixtureField, fixtureRows, requireFixture } from './required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { dateTicks, idKey } from '../../src/library/records.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { identitySideEffectInput } from '../../tools/compat/identity-side-effect-input.ts';
import { recordCurrentIdentities } from '../../tools/compat/record-current-identities.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';
import { recordItemFilterCandidate } from '../library/item-filter-http-scenario.ts';
import { assertCompleteFilterHttpResponses, type NativeFilterRecord } from '../library/full-filter-wire.ts';

const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const columns = tableDefinition('BaseItems').columns;
const clockColumns = new Set(['DateCreated', 'DateModified']);

export interface IdentityClock { startedAt: string; finishedAt: string }
export interface IdentityRow { Id: string; Name: string | null; Type: string; Path: string | null }
type DiscoveredIdentity = IdentityRow & { Name: string; Path: string; SortName: string | null };
type IdentityDatabase = Record<string, unknown> & { BaseItems: IdentityRow[] };
type IdentityFile = { path: string; type: string; size?: number; sha256?: string };
type IdentitySnapshot = { database: IdentityDatabase; filesystem: IdentityFile[] };
type RecordedIdentityStage = { name: string; after: IdentitySnapshot };
type IdentityNativeHttp = { records: (NativeFilterRecord & { index: number })[] };
type IdentityPrecondition = NonNullable<Parameters<typeof recordCurrentIdentities>[3]>['precondition'];
interface IdentitySummary {
  passed: boolean;
  checks: Record<string, boolean>;
  interval: IdentityClock;
  createdRows: DiscoveredIdentity[];
  nativeServerId: string;
}

export async function currentIdentityScenario(kind: string, mode: string,
  { port, precondition, signal }: { port?: number; signal?: AbortSignal; precondition?: IdentityPrecondition } = {}) {
  signal?.throwIfAborted();
  const input = identitySideEffectInput(kind, mode);
  const root = path.join(validationOutputRoot(), `identity-${kind}-${mode}-${randomUUID()}`);
  await recordCurrentIdentities(kind, mode, root, { port, precondition });
  const load = async <Result>(name: string): Promise<Result> => JSON.parse(await readFile(path.join(root, name), 'utf8'));
  const provenance = await load<{ artifacts: { path: string; sha256: string }[] }>('provenance.json');
  for (const artifact of provenance.artifacts) {
    assert.equal(path.basename(artifact.path), artifact.path);
    assert.equal(digest(await readFile(path.join(root, artifact.path))), artifact.sha256);
  }
  assert.equal((await load<{ privateInstanceRemoved: boolean }>('private-cleanup.json')).privateInstanceRemoved, true);
  const [summary, http, stages, caseStages] = await Promise.all([
    load<IdentitySummary>('summary.json'),
    load<IdentityNativeHttp>('native-http.json'),
    load<{ before: IdentitySnapshot; afterReads: IdentitySnapshot; afterShutdown: IdentitySnapshot }>('stages.json'),
    load<RecordedIdentityStage[]>('case-stages.json'),
  ]);
  assert.equal(summary.passed, true);
  assert.ok(Object.values(summary.checks).every(Boolean));
  assert.deepEqual(http.records.map(record => [record.name, record.index, record.query]),
    input.fixture.cases.flatMap(testCase => (testCase.parallelQueries
      ?? Array.from({ length: testCase.parallelRequests ?? 1 }, () => testCase.query))
      .map((query, index) => [testCase.name, index, query])));
  return { root, input, summary, http, stages, caseStages };
}

function addedRows(database: IdentityDatabase, before: IdentityDatabase) {
  const ids = new Set(before.BaseItems.map(row => idKey(row.Id)));
  assert.deepEqual(database.BaseItems.filter(row => ids.has(idKey(row.Id))), before.BaseItems,
    'Identity requests preserve every existing BaseItems column.');
  for (const table of Object.keys(before).filter(name => name !== 'BaseItems')) {
    assert.deepEqual(database[table], before[table], `Identity requests preserve ${table}.`);
  }
  const added = database.BaseItems.filter(row => !ids.has(idKey(row.Id)));
  assert.equal(new Set(added.map(row => idKey(row.Id))).size, added.length);
  return added;
}

export function identityRowContract(row: IdentityRow, interval: IdentityClock, creationDates = true) {
  assert.deepEqual(Object.keys(row).sort(), columns.map(column => column.name).sort());
  return Object.fromEntries(columns.map(column => {
    const value = fixtureField(row, column.name), type = column.clrType.replace('?', '');
    if (creationDates && clockColumns.has(column.name)) {
      const ticks = dateTicks(value);
      assert.ok(ticks >= dateTicks(interval.startedAt) && ticks <= dateTicks(interval.finishedAt) + 10000n,
        `Created ${column.name} belongs to its actual operation window.`);
      return [column.name, '$creation-clock'];
    }
    const normalized = value == null ? value : type === 'Guid' ? idKey(value)
      : type === 'bool' ? Boolean(value) : type === 'long' ? String(value) : value;
    if (column.name === 'Path' && normalized != null) {
      assert.ok(typeof normalized === 'string');
      return [column.name, normalized.replaceAll('\\', '/')] as const;
    }
    return [column.name, normalized] as const;
  }));
}

type IdentityScenario = Awaited<ReturnType<typeof currentIdentityScenario>>;
type Candidate = Awaited<ReturnType<typeof recordItemFilterCandidate>>;

function responseProjection(actual: Candidate, native: IdentityNativeHttp, rows: IdentityRow[], nativeRows: IdentityRow[]) {
  // DateCreated is bound to the observed row when the client requests it.
  for (const [responses, field, observed] of [
    [actual.cases.flatMap(entry => entry.endpoints.map(endpoint => endpoint.response)), 'body', rows],
    [native.records.map(record => record.response), 'bodyJson', nativeRows],
  ] as const) {
    const byId = new Map(observed.map(row => [idKey(row.Id), row]));
    for (const value of responses) {
      const response = requireFixture(value, 'identity response');
      const body = fixtureField(response, field);
      if (body !== undefined) assert.deepEqual(JSON.parse(requireFixture(response.bodyText, 'identity response body')), body);
      if (fixtureField(body, 'Items') != null) for (const item of fixtureRows(body, 'Items')) {
        if (!Object.hasOwn(item, 'DateCreated')) continue;
        const row = byId.get(idKey(item.Id));
        assert.ok(row, 'Returned identity has an observed persisted row.');
        assert.equal(dateTicks(item.DateCreated), dateTicks(fixtureField(row, 'DateCreated')));
        item.DateCreated = '$creation-clock';
      }
      if (body !== undefined) response.bodyText = JSON.stringify(body);
    }
  }
}

export async function compareCurrentIdentity(scenario: IdentityScenario, controls: readonly IdentityScenario[] = []) {
  const { input, root, stages, caseStages, summary } = scenario;
  const scenarioName = `identity-${input.kind}-${input.mode}`;
  const startedAt = new Date().toISOString();
  const actual = await recordItemFilterCandidate({ dialect: 'postgres', fixture: input.fixture,
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, scenarioName, fields: 'SortName',
    captureStartIndex: true, captureSortNames: true, captureOrder: true, captureResponseBodies: true,
    trackFilesystem: true, captureEndpointStages: true });
  const interval = { startedAt, finishedAt: new Date().toISOString() };
  await writeFile(path.join(root, 'candidate.json'), filterEvidenceJson(actual), { flag: 'wx' });
  const candidateStages = actual.caseStages.map(stage => ({ name: stage.name, ...requireFixture(stage.after, 'candidate identity stage') }));
  assert.deepEqual(actual.filesystemBeforeReads, stages.before.filesystem);
  assert.equal(actual.caseStages.length, caseStages.length);
  const candidateAdded = addedRows(actual.afterReads, actual.beforeReads);
  const nativeAdded = addedRows(stages.afterReads.database, stages.before.database);
  assert.equal(candidateAdded.length, input.mode === 'unicode' ? 2 : 1);
  assert.equal(nativeAdded.length, candidateAdded.length);
  const allowed = controls.length
    ? controls.flatMap(control => control.summary.createdRows.map(row => ({ row, interval: control.summary.interval })))
    : nativeAdded.map(row => ({ row, interval: summary.interval }));
  assert.equal(new Set(allowed.map(value => value.row.Name)).size, input.names.length);
  for (const [index, stage] of candidateStages.entries()) {
    const reference = caseStages[index];
    assert.equal(stage.name, reference.name);
    const currentRows = addedRows(stage.database, actual.beforeReads);
    const referenceRows = addedRows(reference.after.database, stages.before.database);
    assert.equal(currentRows.length, referenceRows.length, stage.name);
    assert.deepEqual(stage.filesystem, reference.after.filesystem, stage.name);
    for (const [rows, bounds] of [[currentRows, interval], [referenceRows, summary.interval]] as const) for (const row of rows) {
      assert.equal(row.Type, input.entityType);
      assert.ok(typeof row.Name === 'string' && input.names.includes(row.Name));
      const expected = allowed.find(value => value.row.Name === row.Name);
      assert.ok(expected, 'A winner must match a separately observed native named row.');
      assert.deepEqual(identityRowContract(row, bounds), identityRowContract(expected.row, expected.interval));
    }
    if (input.mode.startsWith('race') && index > 0) {
      assert.deepEqual(stage.database, candidateStages[0].database, 'Follow-up requests preserve the candidate winner.');
      assert.deepEqual(reference.after.database, caseStages[0].after.database, 'Follow-up requests preserve the native winner.');
    }
  }
  assert.deepEqual(actual.afterReads, candidateStages.at(-1)!.database);
  assert.deepEqual(actual.afterShutdown, actual.afterReads);
  assert.deepEqual(stages.afterShutdown, stages.afterReads);
  assert.deepEqual(actual.filesystemAfterReads, stages.afterReads.filesystem);
  assert.deepEqual(actual.filesystemAfterShutdown, stages.afterReads.filesystem);
  assert.ok(Object.values(actual.cleanup).every(value => value === true));
  const projected = structuredClone(actual), native = structuredClone(scenario.http);
  responseProjection(projected, native, candidateAdded, nativeAdded);
  const comparison = assertCompleteFilterHttpResponses(projected, native, { scenarioName, nativeServerId: summary.nativeServerId });
  await writeFile(path.join(root, 'comparison.json'), filterEvidenceJson({ ...comparison, kind: input.kind, mode: input.mode,
    createdRows: candidateAdded.length, candidateInterval: interval, nativeInterval: summary.interval,
    independentWinners: { candidate: candidateAdded.map(row => row.Name), native: nativeAdded.map(row => row.Name) },
    completeCreatedRows: true, existingRowsAndRelationshipsUnchanged: true, repeatedWinnerUnchanged: true,
    cleanup: actual.cleanup }), { flag: 'wx' });
}
