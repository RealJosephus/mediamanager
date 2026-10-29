import { fixtureValue } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { tableDefinition } from '../../src/database/model.js';
import { dateTicks, idKey, MIN_DATE } from '../../src/library/records.js';
import { recordUserViewsCandidate } from './user-views-http-scenario.ts';
import { loadUserViewsNativeContract } from './fixtures/user-views/native-contract.mts';
import { projectUserViewsBody, projectUserViewsData, userViewsPath } from './user-views-projection.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const bytes = await readFile(new URL('./fixtures/user-views/input.json', import.meta.url));
const fixture: typeof import('./fixtures/user-views/input.json') = JSON.parse(bytes.toString('utf8')), contract = await loadUserViewsNativeContract();
const { native, nativeCases, http, summary, manifest } = contract;
const sha256 = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
assert.equal((summary as Record<string, unknown>).passed, true); assert.equal((summary as Record<string, unknown>).candidateVerified, false); assert.equal((summary as Record<string, unknown>).phaseAcceptance, false);
assert.equal((summary as Record<string, unknown>).cases, 108); assert.equal((summary as Record<string, unknown>).snapshots, 108); assert.equal((summary as Record<string, unknown>).portAvailable, true);
assert.deepEqual((summary as Record<string, unknown>).processResult, { code: 0, signal: null });
assert.equal(sha256(bytes), (summary as Record<string, unknown>).fixtureSha256); assert.equal(sha256(bytes), manifest.sourceFiles['input.json'].sha256);
assert.equal((summary as Record<string, unknown>).recorderSha256, manifest.sourceFiles['record-native.mjs'].sha256);
const initialDatabaseHash = 'f548d2699c29900b51f88746eaf1114bee7b3b43a5286f318af78fa9e855657b';
assert.equal(manifest.sourceFiles['initial.db'].sha256, initialDatabaseHash);
assert.deepEqual(native.afterReads, native.afterShutdown); assert.equal(native.before.database.baseItems.length, 47);
assert.equal(native.afterReads.database.baseItems.length, 64); assert.equal(fixtureValue(http, "length"), 108); assert.equal(nativeCases.length, 108);
const originalIds = new Set(native.before.database.baseItems.map((row: { Id: unknown }) => idKey(row.Id)));
const fresh = <Row extends { Id: string }>(rows: readonly Row[]) => rows.filter(row => !originalIds.has(idKey(row.Id)));
const newIds = new Set(fresh(native.afterReads.database.baseItems).map((row) => idKey(row.Id)));
const columns = tableDefinition('BaseItems').columns, clocks = new Set(['DateCreated', 'DateLastSaved', 'DateLastRefreshed']);
const originalValueIds = new Set(native.before.database.itemValues.map((row: { ItemValueId: unknown }) => idKey(row.ItemValueId)));
const initialRelationTables = { ancestorIds: 'AncestorIds', linkedChildren: 'LinkedChildren', itemValues: 'ItemValues',
  itemValueLinks: 'ItemValuesMap', userData: 'UserData', images: 'BaseItemImageInfos', providers: 'BaseItemProviders',
  lockedFields: 'BaseItemMetadataFields', peoples: 'Peoples', peopleLinks: 'PeopleBaseItemMap', mediaStreams: 'MediaStreamInfos', chapters: 'Chapters' };
const relationTables: typeof initialRelationTables & { [key: string]: string } = initialRelationTables;
const stable = <Row>(rows: Row[]) => rows.sort((a, b) => json(a).localeCompare(json(b), 'en'));
const dialect = 'postgres';

const nativeServerId = http.find(record => record.response.bodyJson?.Items?.length)?.response.bodyJson.Items?.[0].ServerId;
assert.ok(typeof nativeServerId === 'string');

type DatabaseViewRow = Pick<import('../../src/database/postgres-item-query-contracts.js').NativeItemRow,
  'Id' | 'Type' | 'Name' | 'DateCreated' | 'DateLastSaved' | 'DateLastRefreshed' | 'Data'>;
type Stage = { name: string; endpoint: string; before: { database: { baseItems: DatabaseViewRow[] } };
  after: { database: { baseItems: DatabaseViewRow[] } }; savedStamps?: Array<{ Id: string; DateLastSaved: string }> };
function rowContract(row: DatabaseViewRow, root: string, final: boolean) {
  const fields: Record<string, unknown> = Object.fromEntries(Object.entries(row));
  return Object.fromEntries(columns.filter(column => !newIds.has(idKey(row.Id)) || !clocks.has(column.name)
    && (final || !['DateModified', 'PresentationUniqueKey'].includes(column.name))).map(column => {
    const value = fields[column.name], type = column.clrType.replace('?', '');
    return [column.name, column.name === 'Data' ? projectUserViewsData(row.Data, row.Type, root, { newView: newIds.has(idKey(row.Id)) })
      : column.name === 'Path' && typeof value === 'string' ? userViewsPath(value, root) : value == null ? value
      : type === 'Guid' ? idKey(value) : type === 'bool' ? Boolean(value) : type === 'long' ? String(value) : value] as const;
  }));
}
const rowsContract = (rows: readonly DatabaseViewRow[], root: string, final: boolean) => stable(rows.map(row => rowContract(row, root, final)));
function relationContract(key: string, snapshot: { baseItems?: unknown }, _root: string) {
  if (key === 'foreignKeyCheck') return stable((structuredClone(fixtureValue(snapshot, key))! as Array<{ [k: string]: {} | null | undefined; }>));
  const values = new Map((((fixtureValue(snapshot, "itemValues") as unknown[]) as Array<{ ItemValueId: unknown }>).filter((row: { ItemValueId: unknown }) => !originalValueIds.has(idKey(row.ItemValueId))) as Array<{ Type: unknown; ItemValueId: unknown; Value: unknown; CleanValue: unknown }>)
    .map((row: { Type: unknown; ItemValueId: unknown; Value: unknown; CleanValue: unknown }) => {
      assert.equal(row.Type, 6, 'Only the recorded new inherited-tag value has a generated UUID.');
      return [idKey(row.ItemValueId), `$generated-value:${row.Type}:${row.Value}:${row.CleanValue}`] as const;
    }));
  return stable(((fixtureValue(snapshot, key) as unknown[]) as Array<Record<string, unknown>>).map((row: Record<string, unknown>) => Object.fromEntries(tableDefinition(relationTables[key]).columns.map(column => {
    const value = row[column.name], type = column.clrType.replace('?', '');
    return [column.name, value == null ? value : column.name === 'ItemValueId' && values.has(idKey(value)) ? values.get(idKey(value))
      : type === 'Guid' ? idKey(value) : type === 'bool' ? Boolean(value) : type === 'long' ? String(value) : value] as const;
  }))));
}
function clockContract(rows: DatabaseViewRow[]) {
  return fresh(rows).map((row) => {
    assert.ok(dateTicks(row.DateCreated) > 0n, row.Name + ' created');
    assert.ok(dateTicks(row.DateLastSaved) > 0n, row.Name + ' saved');
    assert.ok(dateTicks(row.DateCreated) <= dateTicks(row.DateLastSaved), row.Name + ' creation/save order');
    assert.ok(typeof row.Data === 'string');
    assert.equal(dateTicks(JSON.parse(row.Data).DateLastSaved), dateTicks(row.DateLastSaved), row.Name + ' Data saved stamp');
    if (row.DateLastRefreshed != null) {
      assert.ok(dateTicks(row.DateLastRefreshed) > 0n, row.Name + ' refreshed');
      assert.ok(dateTicks(row.DateLastRefreshed) <= dateTicks(row.DateLastSaved), row.Name + ' refresh/save order');
    }
    return { Id: idKey(row.Id), created: row.DateCreated != null, saved: row.DateLastSaved != null,
      refreshed: row.DateLastRefreshed != null };
  }).sort((a, b) => a.Id.localeCompare(b.Id, 'en'));
}
// Native BaseItem.GetEtag hashes DateLastSaved.Ticks as UTF-16LE and formats a GUID.
function etag(stamp: string | null) {
  const bytes = createHash('md5').update(Buffer.from(String(dateTicks(stamp ?? MIN_DATE)), 'utf16le')).digest();
  const result = Buffer.from(bytes); result.writeUInt32BE(bytes.readUInt32LE(0), 0); result.writeUInt16BE(bytes.readUInt16LE(4), 4); result.writeUInt16BE(bytes.readUInt16LE(6), 6);
  return result.toString('hex');
}
function bodyContract(response: { bodyJson?: unknown; status: number }, stage: Stage, allStages: readonly Stage[], root: string,
  { nativeTransientEtags, serverId }: { nativeTransientEtags?: unknown[]; serverId?: string } = {}) {
  const body = structuredClone(response.bodyJson);
  assert.ok(body && typeof body === 'object');
  const items = 'Items' in body ? body.Items : undefined;
  assert.ok(items == null || Array.isArray(items));
  const byId = new Map(stage.after.database.baseItems.map(row => [idKey(row.Id), row] as const));
  for (const item of items ?? []) if (newIds.has(idKey(item.Id))) {
    const row = byId.get(idKey(item.Id)); assert.ok(row, item.Name + ' persisted');
    assert.equal(dateTicks(item.DateCreated), dateTicks(row.DateCreated), item.Name + ' DTO creation ticks');
    const stamps = new Set<string>([etag(MIN_DATE)]);
    const currentIndex = allStages.indexOf(stage);
    assert.ok(currentIndex >= 0, 'The HTTP observation belongs to its recorded stage.');
    // Future snapshots cannot validate an Etag returned by this response.
    for (const state of allStages.slice(0, currentIndex + 1)) for (const candidate of [state.before, state.after]) {
      const saved = candidate.database.baseItems.find((value) => idKey(value.Id) === idKey(item.Id));
      if (saved) stamps.add(etag(saved.DateLastSaved));
    }
    for (const observation of stage.savedStamps ?? []) if (idKey(observation.Id) === idKey(item.Id)) {
      stamps.add(etag(observation.DateLastSaved));
    }
    assert.match(item.Etag, /^[a-f0-9]{32}$/u, item.Name + ' Etag GUID format');
    const beforeRow = stage.before.database.baseItems.find((value) => idKey(value.Id) === idKey(item.Id));
    if (row.DateLastSaved == null) assert.equal(item.Etag, etag(MIN_DATE), item.Name + ' initial unsaved Etag');
    else if (row.DateLastRefreshed != null && beforeRow && dateTicks(beforeRow.DateLastSaved) === dateTicks(row.DateLastSaved)) {
      assert.equal(item.Etag, etag(row.DateLastSaved), item.Name + ' stable completed Etag');
    }
    if (!stamps.has(item.Etag)) {
      // Native UpdateItemsAsync mutates the shared cached item before and
      // after RunMetadataSavers. These recorded failed shadows retry on every
      // read; the intermediate cache clock can be returned without ever
      // appearing in an SQL snapshot. Candidate Etag still requires a real
      // observed saved stamp, and completed stable native views remain exact.
      assert.ok(nativeTransientEtags, item.Name + ' candidate Etag has an observed saved stamp');
      assert.ok(typeof row.Data === 'string' && typeof row.Name === 'string');
      const data = JSON.parse(row.Data);
      assert.equal(row.DateLastRefreshed, null); assert.ok(!data.UserId);
      assert.ok(['movies', 'tvshows'].includes(data.ViewType));
      assert.ok(['Library A', 'Library B', 'Library T'].includes(row.Name));
      assert.ok(beforeRow && dateTicks(row.DateLastSaved) > dateTicks(beforeRow.DateLastSaved));
      nativeTransientEtags.push({ name: stage.name, endpoint: stage.endpoint, Id: item.Id, Name: item.Name, Etag: item.Etag,
        beforeSaved: beforeRow.DateLastSaved, afterSaved: row.DateLastSaved, refreshed: row.DateLastRefreshed,
        classification: 'native cached save stamp during a failed-view retry; SQL does not observe its intermediate clock' });
    }
    item.DateCreated = '$created'; item.Etag = '$observed-saved-etag';
  }
  return projectUserViewsBody(body, root, { serverId, status: response.status });
}

test(`${dialect}: GetUserViews 108 complete HTTP contracts and 17 persisted view lifecycles`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const output = process.env.MEDIAMANAGER_USER_VIEWS_EVIDENCE ? path.resolve(process.env.MEDIAMANAGER_USER_VIEWS_EVIDENCE)
    : path.join(validationOutputRoot(), 'user-views-' + randomUUID());
  let actual: Awaited<ReturnType<typeof recordUserViewsCandidate>>;
  try { actual = await recordUserViewsCandidate({ dialect, fixture, contract, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES }); }
  catch (error) {
    if (output) { await mkdir(output, { recursive: true }); await writeFile(path.join(output, dialect + '-failure.json'), json({ passed: false,
      phaseAcceptance: false, completeResponsesCaptured: false, candidate: failureProperty(error, 'candidateEvidence'),
      error: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') } }), { flag: 'wx' }); }
    throw error;
  }
  const differences: Array<{ name: string; scope: string; message: unknown }> = [] as { name: string; scope: string; message: unknown; }[], nativeTransientEtags: unknown[] = [], check = (name: string, scope: string, operation: () => void) => { try { operation(); } catch (error) { differences.push({ name, scope, message: failureProperty(error, 'message') }); } };
  const sourceAfter = await loadUserViewsNativeContract();
  check('source', 'tracked native projection unchanged', () => assert.deepEqual(sourceAfter.manifest, manifest));
  const compareStage = (name: string, candidate: { database: { baseItems: DatabaseViewRow[] }; filesystem: unknown },
    reference: { database: { baseItems: DatabaseViewRow[] }; filesystem: unknown }, final = false) => {
    check(name, 'complete BaseItems contracts', () => assert.deepEqual(rowsContract(candidate.database.baseItems!, actual.root, final), rowsContract(reference.database.baseItems, (actual.referenceRoot as string), final)));
    for (const key of Object.keys(reference.database)) if (key !== 'baseItems') check(name, key, () => assert.deepEqual(relationContract(key, candidate.database, actual.root), relationContract(key, reference.database, (actual.referenceRoot as string))));
    check(name, 'four filesystem domains', () => assert.deepEqual(candidate.filesystem, reference.filesystem));
  };
  compareStage('before', actual.before!, native.before);
  for (const [index, expected] of http.entries()) {
    const observed = actual.records[index], candidateStage = actual.caseStages[index], referenceStage = nativeCases[index], name = expected.name + '/' + expected.endpoint;
    check(name, 'HTTP status and content type', () => assert.deepEqual([observed.response.status, observed.response.contentType], [expected.response.status, expected.response.contentType]));
    check(name, 'complete HTTP JSON and classified Etag/creation invariants', () => assert.deepEqual(bodyContract(observed.response, candidateStage, actual.caseStages, actual.root, { serverId: actual.serverId }), bodyContract(expected.response, referenceStage, nativeCases, (actual.referenceRoot), { nativeTransientEtags, serverId: nativeServerId })));
    compareStage(name + '/before', candidateStage.before, referenceStage.before);
    compareStage(name + '/after', candidateStage.after, referenceStage.after);
  }
  compareStage('afterReads', actual.afterReads!, native.afterReads, true); compareStage('afterShutdown', actual.afterShutdown!, native.afterShutdown, true);
  check('final', 'actual dates and failure status', () => assert.deepEqual(clockContract(actual.afterReads!.database.baseItems), clockContract(native.afterReads.database.baseItems)));
  check('final', 'three real null-user provider failures', () => {
    const failed = fresh(actual.afterReads!.database.baseItems).filter((row) => row.DateLastRefreshed == null);
    assert.deepEqual(failed.map((row) => row.Name).sort(), ['Library A', 'Library B', 'Library T']);
    assert.ok(failed.every(row => typeof row.Data === 'string' && !JSON.parse(row.Data).UserId));
    // Background diagnostics retain their actual internal shape in the
    // artifact. Public errors are checked by the complete HTTP contracts.
  });
  check('cleanup', 'closed snapshot and resources', () => {
    assert.deepEqual(actual.afterReads, actual.afterShutdown);
    assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true, portReleased: true,
      postgresSchemasRemoved: true, programDataDirectoryRemoved: true });
  });
  if (output) {
    await mkdir(output, { recursive: true }); await writeFile(path.join(output, dialect + '.json'), json(actual), { flag: 'wx' });
    await writeFile(path.join(output, dialect + '-comparison.json'), json({ passed: differences.length === 0, phaseAcceptance: false, dialect,
      responses: fixtureValue(http, "length"), endpointSnapshots: nativeCases.length, newRows: fresh(actual.afterReads!.database.baseItems).length,
      fixtureSha256: fixtureValue(summary, "fixtureSha256"), recorderSha256: fixtureValue(summary, "recorderSha256"),
      nativeProjection: manifest.projection, nativeSourceFiles: manifest.sourceFiles,
      harnessSha256: sha256(await readFile(new URL('./user-views-http-scenario.ts', import.meta.url))), testSha256: sha256(await readFile(new URL(import.meta.url))),
      normalization: 'ServerId binds the actual isolated instance only in declared BaseItemDto roles; paths bind only declared DTO/column/Data path roles. Original Data stays raw TEXT outside known path tokens. Newly generated typed UserView JSON permits layout differences while only its independently checked root DateLastSaved is projected. Unknown fields, provider dictionaries and descriptive strings stay literal. Guid casing/boolean/long representation follow storage contracts. The sole newly generated Type6 inherited-tag ItemValueId and its references use (Type,Value,CleanValue) graph identity because frozen ItemPersistenceService uses Guid.NewGuid; original value identities remain exact. New view DateCreated/DateLastSaved/DateLastRefreshed retain raw values and compare actual validity/order, Data saved equality and exact nullable failure status. HTTP DateCreated equals its stored row. New Etag retains raw values, validates GUID format, exact MIN hash while unsaved and exact saved hash on stable completed repeats. Candidate dynamic Etag must match an independently hashed observed saved stamp; only the explicitly recorded native A/B/T null-user failure retries with advancing SQL saved dates may have a transient cached Etag absent from SQL observations (LibraryManager2663/2667). Intermediate asynchronous DateModified/PresentationUniqueKey are retained raw; final values compare exactly. Other complete HTTP JSON, BaseItems fields, all media relation tables, UserData and four filesystem domains compare exactly.',
      limitations: 'Server configuration uses equivalent complete native runtime input; configuration controller is not validated. Collage with local source images remains explicit 501; actual channels/live TV, native cancellation/races and phase acceptance are not covered.',
      differences, nativeTransientEtags, nativeTransientEtagTimingVerified: false, cleanup: actual.cleanup, native: summary }), { flag: 'wx' });
  }
  assert.equal(differences.length, 0, JSON.stringify(differences.slice(0, 4)));
});
