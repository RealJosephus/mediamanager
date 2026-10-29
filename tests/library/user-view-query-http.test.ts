
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { tableDefinition } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

import { currentUserViewScenario, candidateCasesFromTrackedInput, userViewEvidenceJson } from '../helpers/current-user-view-scenario.ts';

const nativeCallback = declareNativeHttpTestFile({
  enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE),
  port: 21002,
});

const fixtureBytes = await readFile(new URL('./fixtures/user-view-query/input.json', import.meta.url));
const fixture: typeof import('./fixtures/user-view-query/input.json') = JSON.parse(fixtureBytes.toString('utf8'));

const dialect = 'postgres';

const columns = tableDefinition('BaseItems').columns;
const normalizeBody = (value: unknown, serverId: string) => projectItemBody(value, { serverId, date: value => value });
const cases = candidateCasesFromTrackedInput(fixture);

test(`${dialect}: UserView query dispatch matches 260 current native full HTTP list responses`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE, timeout: 300000,
}, nativeCallback(async (t, port) => {
  const { http, stages, readCaseStages, summary, root: nativeEvidenceRoot, nativeServerId } = await currentUserViewScenario('user-view-query', fixtureBytes, { signal: t.signal, port });
  await readCaseStages();

  const actual = await recordItemFilterCandidate({
    dialect, fixture: { ...fixture, cases }, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'user-view-query', fields: 'SortName', captureOrder: true, captureStartIndex: true,
    captureSortNames: true, captureResponseBodies: true, captureCaseRuntimeErrors: true, trackUserData: true, trackFilesystem: true,
    configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
    prepareScenario: async ({ database, programDataPath, user }) => {
      const initialPaths = { userRoot: path.join(programDataPath, 'root/default'), playlists: path.join(programDataPath, 'data/playlists') };
      const paths: typeof initialPaths & Record<string, string | undefined> = initialPaths;
      for (const letter of ['A', 'B', 'T', 'K', 'M']) {
        paths['physical' + letter] = path.join(programDataPath, 'library-content', letter);
        paths['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
      }
      const itemPath = (item: (typeof fixture.items)[number]): string => paths[item.pathKind] ?? (item.pathKind === 'view'
        ? path.join(programDataPath, 'metadata/views', idKey(item.id))
        : item.pathKind === 'child' ? path.join(itemPath(fixture.items.find(row => row.id === item.parentId)!),
          item.key + (item.type === 'Movie' ? '.mkv' : '')) : path.join(paths.physicalA!, item.key));
      for (const item of fixture.items) {
        if (item.type === 'AggregateFolder') continue;
        const native = stages.before.database.baseItems.find((row) => idKey(row.Id) === idKey(item.id));
        assert.ok(native, item.key);
        // Import the frozen repository's complete column values, not inferred
        // DTO defaults. Only physical paths differ between isolated runtimes.
        const values = Object.fromEntries(columns.filter(column => !['Id', 'ParentId', 'TopParentId', 'Path', 'Data'].includes(column.name))
          .map(column => [column.name, column.clrType.replace('?', '') === 'long' && native[column.name] != null
            ? BigInt((native[column.name] as Parameters<typeof BigInt>[0])) : native[column.name]] as const));
        const initialData = { ...(item.data ?? {}) };
        const data: typeof initialData & { PhysicalLocationsList?: unknown; PhysicalFolderIds?: Array<unknown> } = initialData;
        if (item.type === 'CollectionFolder') data.PhysicalLocationsList = data.PhysicalFolderIds!
          .map((id: unknown) => itemPath(fixture.items.find(child => child.id === id)!));
        await database.update('BaseItems', { Id: item.id.toUpperCase() }, { ...values, Path: itemPath(item), Data: JSON.stringify(data) });
      }
      for (const data of fixture.userData) {
        const item = fixture.items.find(row => row.key === data.itemKey);
        await database.insert('UserData', { ItemId: item!.id, UserId: user.Id, CustomDataKey: item!.id,
          AudioStreamIndex: null, IsFavorite: data.isFavorite, LastPlayedDate: data.lastPlayedDate,
          Likes: null, PlayCount: data.played ? 1 : 0, PlaybackPositionTicks: BigInt(data.positionTicks),
          Played: data.played, Rating: null, RetentionDate: null, SubtitleStreamIndex: null });
      }
    },
  });
  const differences: Array<{ name: string; endpoint: string; message: unknown }> = [] as { name: string; endpoint: string; message: unknown; }[];
  assert.equal(actual.httpCases, http.records.length);
  for (const item of actual.cases) {
    const records = http.records.filter((record) => record.name === item.name);
    for (const [index, endpoint] of item.endpoints.entries()) {
      const native = records[index];
      try {
        assert.equal(endpoint.endpoint, native.endpoint);
        assert.equal(endpoint.response!.status, native.response.status);
        assert.equal(endpoint.response!.contentType, native.response.contentType);
        if (native.response.status < 400) assert.deepEqual(normalizeBody(endpoint.response!.body, actual.serverId), normalizeBody(native.response.bodyJson, nativeServerId));
        else assert.equal(endpoint.response!.bodyText, native.response.bodyText);
      } catch (error) { differences.push({ name: item.name, endpoint: endpoint.endpoint, message: failureProperty(error, 'message') }); }
    }
  }
  if (nativeEvidenceRoot) {
    const output = process.env.MEDIAMANAGER_USER_VIEW_QUERY_EVIDENCE ? path.resolve(process.env.MEDIAMANAGER_USER_VIEW_QUERY_EVIDENCE) : nativeEvidenceRoot;
    await mkdir(output, { recursive: true });
    const json = userViewEvidenceJson;
    await writeFile(path.join(output, `${dialect}.json`), json(actual), { flag: 'wx' });
    await writeFile(path.join(output, `${dialect}-comparison.json`), json({
      passed: differences.length === 0, phaseAcceptance: false, dialect, responses: http.records.length,
      comparedFields: 'Complete successful list JSON, status, content type and exact error body; all target media tables, metadata tree and UserData rows unchanged.',
      normalization: 'Declared DTO ServerId is bound to each actual isolated server. Opaque dictionaries, unknown fields, item identities, order, counts and paging stay literal; error text is exact.',
      native: summary, differences,
    }), { flag: 'wx' });
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.userDataAfterReads, actual.userDataBeforeReads);
  assert.deepEqual(actual.filesystemAfterReads, actual.filesystemBeforeReads);
  assert.deepEqual(actual.filesystemAfterShutdown, actual.filesystemBeforeReads);
  assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true, programDataDirectoryRemoved: true });
  assert.deepEqual(differences, []);
}));
