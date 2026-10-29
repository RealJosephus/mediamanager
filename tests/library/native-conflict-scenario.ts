
import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tableDefinition } from '../../src/database/model.js';
import { decodeValue } from '../../src/database/values.js';
import { nativeTextBytes } from '../../src/database/native-text.js';
import { idKey } from '../../src/library/records.js';
import { nativeDateFromUnixNanoseconds } from '../../src/users/native.js';
import { assertValidationOutputChild } from '../../tools/validation/paths.ts';
import { fixtureObject, fixtureRows, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { assertCompleteFilterHttpResponses, type NativeFilterRecord } from './full-filter-wire.ts';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { assertNativeConflictOutput, nativeConflictBinding, verifyNativeConflictRecording } from './native-conflict-inputs.ts';

const columns = tableDefinition('BaseItems').columns;
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const guid = (value: unknown) => {
  const key = idKey(value);
  assert.match(key, /^[a-f0-9]{32}$/u);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20)}`.toUpperCase();
};
const projectRow = (source: { [key: string]: unknown; }) => {
  assert.deepEqual(Object.keys(source).sort(), columns.map(column => column.name).sort());
  return Object.fromEntries(columns.map(column => [column.name,
    source[column.name] != null && column.clrType.replace('?', '') === 'Guid'
      ? guid(source[column.name]) : decodeValue(column,
        column.type === 'TEXT' && source[column.name] !== null ? nativeTextBytes(source[column.name]) : source[column.name], 'postgres')] as const));
};

function comparableRow(row: { Type: unknown } | null, byNameType: "MediaBrowser.Controller.Entities.Audio.MusicArtist" | "MediaBrowser.Controller.Entities.Studio") {
  if (row == null) return null;
  assert.deepEqual(Object.keys(row).sort(), columns.map(column => column.name).sort());
  return Object.fromEntries(columns.map(column => {
    let value = fixtureValue(row, column.name);
    if (row.Type === byNameType && ['DateCreated', 'DateModified'].includes(column.name)) {
      assert.ok(typeof value === 'string');
      assert.match(value, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,7})?$/u);
      value = '$directory-clock';
    } else if (value != null && ['long', 'uint'].includes(column.clrType.replace('?', ''))) {
      if (typeof value === 'number') assert.equal(Number.isSafeInteger(value), true);
      assert.ok(typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean');
      value = BigInt(value).toString();
    } else if (typeof value === 'boolean') value = Number(value);
    return [column.name, value] as const;
  }));
}

type DirectoryClock = { birthtimeNs: string; mtimeNs: string };
type BlockedFile = { size: number; sha256: string };
type ConflictScenario = Awaited<ReturnType<typeof verifyNativeConflictRecording>> & {
  kind: string;
  scenarioName: string;
  nativeServerId: string;
};
type ConflictCapture = Awaited<ReturnType<typeof recordItemFilterCandidate>> & {
  directoryClocks: Array<Partial<Record<string, DirectoryClock>>>;
  blockedFiles: BlockedFile[];
};

function nativeTree(stage: object, kind: string) {
  const domain = kind === 'artist' ? 'artists' : 'Studio';
  return [{ path: domain, type: 'directory' }, ...fixtureRows(stage, kind + 'Tree')
    .map(entry => ({ path: `${domain}/${entry.path}`, type: entry.type }))]
    .sort((left, right) => left.path.localeCompare(right.path, 'en'));
}

export function assertNativeConflictResult(actual: ConflictCapture, scenario: ConflictScenario) {
  const { kind, recording, reference, stages, nativeServerId, scenarioName } = scenario;
  const byNameType = kind === 'artist' ? 'MediaBrowser.Controller.Entities.Audio.MusicArtist' : 'MediaBrowser.Controller.Entities.Studio';
  const records = fixtureRows(reference, 'records').map((record): NativeFilterRecord => {
    const { status, contentType, bodyText, bodyJson } = fixtureObject(record, 'response');
    assert.ok(typeof status === 'number');
    assert.ok(contentType === null || typeof contentType === 'string');
    assert.ok(typeof bodyText === 'string');
    return { name: fixtureString(record, 'name'), endpoint: 'items', response: { status, contentType, bodyText, bodyJson } };
  });
  const comparison = assertCompleteFilterHttpResponses(actual, { records }, { scenarioName, nativeServerId });
  assert.equal(actual.httpCases, reference.records.length);
  assert.equal(actual.caseStages.length, reference.records.length);
  for (const [index, record] of reference.records.entries()) {
    const endpoint = actual.cases[index].endpoints[0].contract;
    const expected = record.response.bodyJson;
    assert.equal(endpoint.status, record.response.status, record.name);
    assert.equal(endpoint.contentType, record.response.contentType, record.name);
    assert.ok('totalRecordCount' in endpoint && 'startIndex' in endpoint && 'keys' in endpoint);
    assert.equal(endpoint.totalRecordCount, expected.TotalRecordCount, record.name);
    assert.equal(endpoint.startIndex, expected.StartIndex, record.name);
    assert.equal(endpoint.keys.length, expected.Items.length, record.name);
    const stage = actual.caseStages[index];
    const database = requireFixture(stage.database, record.name + ' PostgreSQL snapshot');
    const nativeStage = stages[record.name];
    assert.equal(stage.name, record.name);
    assert.equal(database.BaseItems.length - actual.beforeReads.BaseItems.length,
      nativeStage.database.baseItemsCount - stages.before.database.baseItemsCount, record.name);
    assert.deepEqual(stage.filesystem, nativeTree(nativeStage, kind), record.name + ':tree');
    for (const watched of nativeStage.database.watchedRows) {
      const observed = database.BaseItems.find((row: { Id: unknown }) => idKey(row.Id) === idKey(watched.id)) ?? null;
      assert.deepEqual(comparableRow(observed, byNameType), comparableRow(watched.row, byNameType),
        record.name + ':' + watched.name + ':all72');
      if (observed?.Type === byNameType) {
        const clock = actual.directoryClocks[index][watched.name];
        assert.ok(clock);
        assert.equal(observed.DateCreated, nativeDateFromUnixNanoseconds(BigInt(clock.birthtimeNs)));
        assert.equal(observed.DateModified, nativeDateFromUnixNanoseconds(BigInt(clock.mtimeNs)));
      }
    }
    for (const old of actual.beforeReads.BaseItems) {
      const isReplacedShadow = record.name === 'wrong-type-id'
        && idKey(old.Id) === idKey(recording.nativeMeasuredIdentities.Shadow.Id);
      if (!isReplacedShadow) assert.deepEqual(database.BaseItems.find((row: { Id: unknown }) => row.Id === old.Id), old);
    }
    for (const [table, before] of Object.entries(actual.beforeReads)) {
      if (table !== 'BaseItems') assert.deepEqual(fixtureValue(database, table), before, record.name + ':' + table);
    }
    const file = nativeStage[kind + 'Tree'].find((entry: { path: unknown }) => entry.path === recording.nativeMeasuredIdentities.Blocked.relative);
    assert.deepEqual(actual.blockedFiles[index], { size: file.size, sha256: file.sha256 });
  }
  assert.deepEqual(actual.filesystemBeforeReads, nativeTree(stages.before, kind));
  assert.deepEqual(actual.filesystemAfterReads, nativeTree(stages['wrong-type-id'], kind));
  assert.deepEqual(actual.filesystemAfterShutdown, actual.filesystemAfterReads);
  for (const [table, before] of Object.entries(actual.beforeReads)) {
    if (table !== 'BaseItems') assert.deepEqual(fixtureValue(actual.afterReads, table), before, table);
  }
  assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true, programDataDirectoryRemoved: true });
  return { ...comparison, watchedRows: reference.records.length * stages.before.database.watchedRows.length,
    observedTables: Object.keys(actual.beforeReads), full72ColumnComparison: true, candidateDirectoryClocksVerified: true,
    blockedFileBytesVerified: true, releaseAcceptance: false };
}

export async function recordNativeConflictCandidate<Value extends undefined | string>(kind: string, connectionString: Value) {
  const verified = await verifyNativeConflictRecording(kind);
  const bootstrap: unknown = JSON.parse(await readFile(nativeConflictBinding.preparationInputFiles[0].filename, 'utf8'));
  const login = requireFixture(fixtureRows(bootstrap, 'observations').find(entry => entry.route === '/Users/AuthenticateByName'), 'reference login');
  const scenario: ConflictScenario = { ...verified, kind, scenarioName: kind + '-conflict',
    nativeServerId: fixtureString(login, 'responseBody', 'SessionInfo', 'ServerId') };
  const { recording, reference, stages, scenarioName } = scenario;
  const initialRows = stages.before.fullDatabase.tables.BaseItems;
  const selectedId = new URL(reference.records[0].route, reference.origin).searchParams.get('Ids');
  const movie = initialRows.find((row: { Id: unknown }) => idKey(row.Id) === idKey(selectedId));
  assert.equal(movie.Type, 'MediaBrowser.Controller.Entities.Movies.Movie');
  const root = initialRows.find((row: { Id: unknown }) => idKey(row.Id) === idKey(movie.ParentId));
  assert.equal(root.Type, 'MediaBrowser.Controller.Entities.Folder');
  const fixture = { schemaVersion: 1, userId: recording.preparation.identityRemapping.fixtureUserId, rootId: root.Id,
    items: [{ key: 'root', id: root.Id, name: root.Name, type: 'Folder', isFolder: true },
      { key: 'controlledMovie', id: movie.Id, name: movie.Name, type: 'Movie', parentId: root.Id, topParentId: root.Id }],
    cases: fixtureRows(reference, 'records').map(record => ({ name: fixtureString(record, 'name'),
      query: `${kind === 'artist' ? 'Artists' : 'Studios'}=${encodeURIComponent(fixtureString(record, kind))}`,
      scope: ['controlledMovie'], omitParentId: true, recursive: null, omitSortBy: true, endpoints: ['items'] })) };
  const directoryClocks: ConflictCapture['directoryClocks'] = [], blockedFiles: BlockedFile[] = [];
  const domain = kind === 'artist' ? 'artists' : 'Studio';
  let metadataDirectory: ReturnType<typeof path.join>;
  const captured = await recordItemFilterCandidate({ dialect: 'postgres', fixture, connectionString, scenarioName,
    fields: 'SortName', captureStartIndex: true, captureResponseBodies: true, trackFilesystem: true, captureCaseStages: true,
    async prepareScenario({ database, programDataPath }) {
      // Only sealed pre-request rows and native discovery identities seed input.
      for (const source of [root, movie]) {
        const { Id, ...values } = projectRow(source);
        assert.equal(await database.update('BaseItems', { Id }, values), 1n);
      }
      const shadow = initialRows.find((row: { Id: unknown }) => idKey(row.Id) === idKey(recording.nativeMeasuredIdentities.Shadow.Id));
      assert.equal(shadow.Type, 'MediaBrowser.Controller.Entities.Movies.Movie');
      await database.insert('BaseItems', projectRow(shadow));
      metadataDirectory = path.join(programDataPath, 'metadata', domain);
      await mkdir(metadataDirectory, { recursive: true });
      const relative = recording.nativeMeasuredIdentities.Blocked.relative;
      assert.equal(path.basename(relative), relative);
      const bytes = Buffer.from(`regular file prevents ${kind === 'artist' ? 'Artist' : 'Studio'} directory creation\n`);
      const sourceFile = stages.before[kind + 'Tree'].find((entry: { path: string }) => entry.path === relative);
      assert.equal(bytes.length, sourceFile.size);
      assert.equal(sha256(bytes), sourceFile.sha256);
      await writeFile(path.join(metadataDirectory, relative), bytes, { flag: 'wx' });
    },
    async afterEndpoint() {
      const clocks: Partial<Record<string, { birthtimeNs: string; mtimeNs: string; }>> = {};
      for (const [name, identity] of Object.entries(recording.nativeMeasuredIdentities)) {
        assert.equal(path.basename(identity.relative), identity.relative);
        const filename = path.join(metadataDirectory, identity.relative);
        const metadata = await stat(filename, { bigint: true }).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (metadata?.isDirectory()) clocks[name] = { birthtimeNs: metadata.birthtimeNs.toString(), mtimeNs: metadata.mtimeNs.toString() };
        else if (name === 'Blocked') {
          assert.equal(metadata!.isFile(), true);
          const bytes = await readFile(filename);
          assert.equal(BigInt(bytes.length), metadata!.size);
          blockedFiles.push({ size: bytes.length, sha256: sha256(bytes) });
        }
      }
      directoryClocks.push(clocks);
    } });
  const actual = Object.assign(captured, { directoryClocks, blockedFiles });
  let output: ReturnType<typeof assertNativeConflictOutput> | undefined;
  if (process.env.MEDIAMANAGER_CONFLICT_EVIDENCE) {
    const evidenceRoot = assertNativeConflictOutput(assertValidationOutputChild(path.resolve(process.env.MEDIAMANAGER_CONFLICT_EVIDENCE)));
    await mkdir(evidenceRoot, { recursive: true });
    output = assertNativeConflictOutput(assertValidationOutputChild(path.join(evidenceRoot, scenarioName)));
    await mkdir(output);
    await writeFile(path.join(output, 'postgres.json'), JSON.stringify(actual,
      (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n', { flag: 'wx' });
  }
  const comparison = assertNativeConflictResult(actual, scenario);
  if (output) await writeFile(path.join(output, 'comparison.json'), JSON.stringify(comparison, null, 2) + '\n', { flag: 'wx' });
  return { actual, scenario, comparison };
}
