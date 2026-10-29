import { requireFixture } from '../helpers/required-fixture.ts';
import type { RecordedBaseItem } from '../helpers/fixture-identity-projection.ts';

import { fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dateText, dateTicks, idKey } from '../../src/library/records.js';
import { tableDefinition } from '../../src/database/model.js';
import { recordItemFilterCandidate, validateFixture } from './item-filter-http-scenario.ts';
import { currentUserViewScenario, userViewEvidenceJson as json } from '../helpers/current-user-view-scenario.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';
import { projectItemDataIdentities } from '../helpers/fixture-identity-projection.ts';

const nativeCallback = declareNativeHttpTestFile({ enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE) });

const bytes = await readFile(new URL('./fixtures/named-item-lifecycle-http/input.json', import.meta.url));
const fixture: typeof import('./fixtures/named-item-lifecycle-http/input.json') = JSON.parse(bytes.toString('utf8'));
validateFixture(fixture);

test('named detail HTTP creation and complete persistence match current native lifecycles', {
  skip: !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE || !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 300000,
}, nativeCallback(async t => {
  const { http, stages, readCaseStages, root, nativeServerId } = await currentUserViewScenario('named-item-lifecycle-http', bytes, { signal: t.signal });
  const caseStages = await readCaseStages();
  assert.equal(http.records.length, 26); assert.equal(caseStages.length, 26);
  const body = (name: string) => http.records.find((record) => record.name === name)?.response.bodyJson;
  const originals = new Set(stages.before.database.baseItems.map((row) => idKey(row.Id)));
  const created = stages.afterReads.database.baseItems.filter((row) => !originals.has(idKey(row.Id)));
  assert.equal(created.length, 6);
  for (const kind of ['Genre', 'MusicGenre', 'MusicArtist', 'Studio']) {
    const initial = (body('create ' + kind) as { Type: unknown; Id: string; Name: string }), repeat = (body('repeat ' + kind) as { Id: unknown; Name: unknown }), alias = (body('case alias ' + kind) as { Id: unknown; Name: unknown });
    assert.equal(initial.Type, kind); assert.ok(!/^0{32}$/u.test(initial.Id));
    assert.equal(initial.Id, repeat.Id); assert.equal(initial.Id, alias.Id);
    assert.equal(initial.Name, repeat.Name); assert.equal(initial.Name, alias.Name);
    const row = created.find((row) => idKey(row.Id) === initial.Id);
    assert.ok(row); assert.equal(row.Name, initial.Name);
    const metadata = stages.afterReads.filesystem.metadata.entries;
    assert.ok(metadata.some((entry: { type: string; path: string }) => entry.type === 'directory' && entry.path.endsWith('/' + initial.Name)));
  }
  assert.equal(fixtureValue(body('create sanitized studio'), "Id"), fixtureValue(body('same path studio'), "Id"));
  assert.equal(fixtureValue(body('same path studio'), "Name"), 'Studio: Collision');
  assert.equal(fixtureValue(body('missing Genre slug'), "Id"), '0'.repeat(32));
  assert.equal(fixtureValue(body('BOM is not CLR whitespace'), "Name"), '\ufeff');
  assert.deepEqual(stages.afterReads, stages.afterShutdown);
  const times = new Map<string, { birthtimeNs: string; mtimeNs: string }>();
  const columns = tableDefinition('BaseItems').columns;
  const actual = await recordItemFilterCandidate({ dialect: 'postgres', fixture,
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, scenarioName: 'named-item-lifecycle-http',
    captureResponseBodies: true, captureErrorText: true, captureCaseRuntimeErrors: true,
    trackUserData: true, trackFilesystem: true, captureShutdownState: true, captureEndpointStages: true,
    configuration: { EnableNormalizedItemByNameIds: true, EnableCaseSensitiveItemIds: true,
      EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
    prepareScenario: async ({ database, programDataPath }) => {
      const initialLocations = { aggregate: path.join(programDataPath, 'root'), userRoot: path.join(programDataPath, 'root/default') };
      const locations: typeof initialLocations & { [key: string]: string } = initialLocations;
      for (const letter of ['A', 'B', 'T', 'K', 'M']) {
        locations['physical' + letter] = path.join(programDataPath, 'library-content', letter);
        locations['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
      }
      const pathMappings = new Map(fixture.items.map(item => [
        stages.before.database.baseItems.find((row) => idKey(row.Id) === idKey(item.id))?.Path, locations[item.pathKind],
      ] as const).filter((entry): entry is readonly [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'));
      for (const item of fixture.items) {
        const row = stages.before.database.baseItems.find((row) => idKey(row.Id) === idKey(item.id));
        assert.ok(row, item.key);
        const values = Object.fromEntries(columns.filter(column => column.name !== 'Id').map(column => [column.name,
          column.clrType.replace('?', '') === 'long' && row[column.name] != null ? BigInt((row[column.name] as Parameters<typeof BigInt>[0])) : row[column.name]] as const));
        await mkdir(locations[item.pathKind], { recursive: true });
        if (item.type === 'CollectionFolder' && item.data!.CollectionType) await writeFile(path.join(locations[item.pathKind], item.data!.CollectionType + '.collection'), '');
        await database.update('BaseItems', { Id: item.id.toUpperCase() }, { ...values, Path: locations[item.pathKind],
          Data: projectItemDataIdentities((row.Data as string), row.Type, new Map(), { paths: pathMappings }) });
      }
    },
    afterEndpoint: async ({ runtime, database }) => {
      for (const row of await database.rows('BaseItems')) if (created.some((item) => idKey(item.Id) === idKey(row.Id))) {
        const identity = runtime.library.options.expandPath!(row.Path);
        const metadata = path.join(runtime.library.options.programDataPath!, 'metadata');
        assert.ok(identity!.startsWith(metadata + path.sep));
        const info = await stat(identity!, { bigint: true });
        times.set(idKey(row.Id), { birthtimeNs: String(info.birthtimeNs), mtimeNs: String(info.mtimeNs) });
      }
    },
  });
  await writeFile(path.join(root, 'postgres.json'), json(actual), { flag: 'wx' });
  const originalNode = new Set(actual.beforeReads.BaseItems.map((row) => idKey(row.Id)));
  const nodeCreated = actual.afterReads.BaseItems.filter((row) => !originalNode.has(idKey(row.Id)));
  const fileTicks = (value: string | number | bigint | boolean | undefined) => BigInt(requireFixture(value, "value")) / 100n + 621355968000000000n;
  for (const [rows, readTime] of [[created, (row: { Path: { slice: (arg: number) => string } | null }) => stages.afterReads.filesystem.metadata.entries.find((entry) => entry.path
    === requireFixture(row.Path, "Path").slice('%MetadataPath%'.length).replaceAll('\\', '/').replace(/^\//u, ''))],
    [nodeCreated, (row: { Id: unknown }) => times.get(idKey(row.Id))]] satisfies [unknown, unknown][]) for (const row of rows) {
    const info = readTime(row); assert.ok(info, (row.Name as string | Error | undefined));
    assert.equal(dateTicks(row.DateCreated), fileTicks(info.birthtimeNs), row.Name + ' creation');
    assert.equal(dateTicks(row.DateModified), fileTicks(info.mtimeNs), row.Name + ' modification');
  }
  const rowProjection = (row: Record<string, unknown>) => Object.fromEntries(columns.map(column => {
    const value = row[column.name], type = column.clrType.replace('?', '');
    return [column.name, ['DateCreated', 'DateModified'].includes(column.name) ? '$directory-time'
      : value == null ? null : type === 'Guid' ? idKey(value) : type === 'bool' ? Boolean(value)
        : type === 'long' ? String(value) : type === 'DateTime' ? dateText(value) : value] as const;
  }));
  const sortRows = (rows: unknown[]) => ((rows as Array<Record<string, unknown>>).map(rowProjection) as Array<{ Id: string }>).sort((a: { Id: string }, b) => a.Id.localeCompare((b.Id as string)));
  assert.deepEqual(sortRows(nodeCreated), sortRows(created));
  for (const stage of actual.caseStages) {
    const reference = caseStages.find((value) => value.name === stage.name && value.endpoint === stage.endpoint);
    assert.ok(reference, stage.name);
    for (const phase of (['before', 'after'] as const)) {
      const nativeRows: RecordedBaseItem[] = requireFixture(reference[phase], 'native ' + phase + ' snapshot').database.baseItems.filter(row => !originals.has(idKey(row.Id)));
      const nodeRows = requireFixture(stage[phase], 'candidate ' + phase + ' snapshot').database.BaseItems.filter(row => !originalNode.has(idKey(row.Id)));
      assert.deepEqual(sortRows(nodeRows), sortRows(nativeRows), stage.name + ':' + phase);
      for (const [rows, final] of [[nativeRows, created], [nodeRows, nodeCreated]] satisfies [unknown, unknown][]) for (const row of rows) {
        const saved = final.find((value) => idKey(value.Id) === idKey(row.Id));
        for (const column of (['DateCreated', 'DateModified'] as const)) assert.equal(dateTicks(row[column]), dateTicks(saved![column]));
      }
    }
  }
  const normalize = (value: unknown, rows: Array<import('../helpers/fixture-identity-projection.ts').RecordedBaseItem | import('../../src/database/postgres-item-query-contracts.js').NativeItemRow>, prefix: string, serverId: string, status: number) => projectItemBody(value, { serverId, status,
    path: entry => entry === prefix || entry.startsWith(prefix + path.sep) ? '$metadata' + entry.slice(prefix.length) : entry,
    date: (entry, { field, owner }) => {
      const row = rows.find((row) => idKey(row.Id) === idKey(owner.Id));
      if (field === 'DateCreated' && row) {
        assert.equal(dateTicks(entry), dateTicks(row.DateCreated)); return '$directory-time';
      }
      return ['DateCreated', 'DateLastSaved', 'DateLastMediaAdded'].includes(field) ? dateText(entry) : entry;
    } });
  const nativeUserRoot = stages.before.database.baseItems.find((row) => row.Type === 'MediaBrowser.Controller.Entities.UserRootFolder');
  assert.ok(nativeUserRoot);
  const nativePrefix = path.join(path.dirname(path.dirname((nativeUserRoot.Path as string))), 'metadata');
  const nodePrefix = path.join(actual.programDataDirectory, 'metadata');
  const differences: Array<{ name: string; message: unknown }> = [] as { name: string; message: unknown; }[];
  for (const item of actual.cases) for (const endpoint of item.endpoints) {
    const reference = http.records.find((record) => record.name === item.name && record.endpoint === endpoint.endpoint);
    try {
      assert.equal(endpoint.response!.status, reference!.response.status);
      assert.equal(endpoint.response!.contentType, reference!.response.contentType);
      assert.deepEqual(normalize(endpoint.response!.body, nodeCreated, nodePrefix, actual.serverId, endpoint.response!.status),
        normalize(reference!.response.bodyJson, created, nativePrefix, nativeServerId, reference!.response.status));
    } catch (error) { differences.push({ name: item.name, message: failureProperty(error, 'message') }); }
  }
  await writeFile(path.join(root, 'postgres-comparison.json'), json({ passed: differences.length === 0, phaseAcceptance: false,
    responses: 26, createdIds: created.map((row) => row.Id), nodeDirectoryTimes: [...times], differences,
    boundary: 'Complete HTTP and all created-row columns. Directory timestamps and typed DTO dates are independently bound to each runtime filesystem before projection; typed paths bind the owned metadata root and ServerId binds the actual instance. Only root ProblemDetails traceId is projected with presence/type retained; opaque dictionaries and unknown fields stay literal. Replay Data preserves raw TEXT except declared physical path tokens.' }), { flag: 'wx' });
  assert.deepEqual(actual.beforeReads.BaseItems, actual.afterReads.BaseItems.filter((row) => originalNode.has(idKey(row.Id))));
  for (const [name, rows] of Object.entries(actual.beforeReads)) if (name !== 'BaseItems') assert.deepEqual(fixtureValue(actual, "afterReads", name), rows, name);
  assert.deepEqual(actual.userDataBeforeReads, actual.userDataAfterReads);
  assert.deepEqual(actual.afterReads, actual.afterShutdown);
  assert.deepEqual(actual.filesystemAfterReads, actual.filesystemAfterShutdown);
  assert.ok(Object.values(actual.cleanup).every(Boolean));
  assert.deepEqual(differences, []);
}));
