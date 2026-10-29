

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { tableDefinition } from '../../src/database/model.js';
import { idKey, dateText } from '../../src/library/records.js';
import { recordItemFilterCandidate, validateFixture } from './item-filter-http-scenario.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

import { currentUserViewScenario, candidateCasesFromTrackedInput, userViewEvidenceJson } from '../helpers/current-user-view-scenario.ts';

const nativeCallback = declareNativeHttpTestFile({
  enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE),
  port: 21004,
});

const fixtureBytes = await readFile(new URL('./fixtures/studios-http/input.json', import.meta.url));
const fixture: typeof import('./fixtures/studios-http/input.json') = JSON.parse(fixtureBytes.toString('utf8'));
validateFixture(fixture);

const dialect = 'postgres';

const columns = tableDefinition('BaseItems').columns;
const normalizeStudioPath = (value: string) => {
  assert.match(value, /[\\/]metadata[\\/]Studio[\\/]/u);
  return '$programData/metadata/Studio/' + value.split(/[\\/]metadata[\\/]Studio[\\/]/u)[1].replaceAll('\\', '/');
};
const normalizeBody = (value: unknown, serverId: string, status: number) => projectItemBody(value, { serverId, status, path: normalizeStudioPath,
  date: (entry, { field }) => ['DateCreated', 'DateLastSaved', 'DateLastRefreshed', 'DateLastMediaAdded'].includes(field) ? dateText(entry) : entry });
const cases = candidateCasesFromTrackedInput(fixture);

test(`${dialect}: studio list and name APIs match 44 current native full HTTP responses`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE, timeout: 300000,
}, nativeCallback(async (t, port) => {
  const { http, stages, readCaseStages, summary, root: nativeEvidenceRoot, nativeServerId } = await currentUserViewScenario('studios-http', fixtureBytes, { signal: t.signal, port });
  await readCaseStages();

  const actual = await recordItemFilterCandidate({
    dialect, fixture: { ...fixture, cases }, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'studios-http', fields: 'SortName', captureOrder: true, captureStartIndex: true,
    captureSortNames: true, captureResponseBodies: true, captureCaseRuntimeErrors: true, trackUserData: true, trackFilesystem: true,
    captureShutdownState: true,
    configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
    prepareScenario: async ({ database, programDataPath, user }) => {
      const initialPaths = { userRoot: path.join(programDataPath, 'root/default'), playlists: path.join(programDataPath, 'data/playlists') };
      const paths: typeof initialPaths & Record<string, string | undefined> = initialPaths;
      for (const letter of ['A', 'B', 'T', 'K', 'M']) {
        paths['physical' + letter] = path.join(programDataPath, 'library-content', letter);
        paths['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
      }
      const itemPath = (item: (typeof fixture.items)[number]): string => item.pathKind === 'studio' ? path.join(programDataPath, 'metadata/Studio', item.name) : paths[item.pathKind] ?? (item.pathKind === 'view'
        ? path.join(programDataPath, 'metadata/views', idKey(item.id))
        : item.pathKind === 'child' ? path.join(itemPath(fixture.items.find(row => row.id === item.parentId)!),
          item.key + (item.type === 'Movie' ? '.mkv' : '')) : path.join(paths.physicalA!, item.key));
      for (const item of fixture.items) {
        if (item.type === 'AggregateFolder') continue;
        const native = stages.before.database.baseItems.find((row) => idKey(row.Id) === idKey(item.id));
        assert.ok(native, item.key);
        if (item.type === 'CollectionFolder') {
          assert.equal(JSON.parse((native.Data as string)).CollectionType, item.data!.CollectionType, item.key);
          await mkdir(itemPath(item), { recursive: true });
          if (item.data!.CollectionType != null) {
            await writeFile(path.join(itemPath(item), `${item.data!.CollectionType}.collection`), '', { flag: 'wx' });
          }
        }
        // Import the frozen repository's complete column values, not inferred
        // DTO defaults. Only physical paths differ between isolated runtimes.
        const values = Object.fromEntries(columns.filter(column => !['Id', 'ParentId', 'TopParentId', 'Path', 'Data'].includes(column.name))
          .map(column => [column.name, column.clrType.replace('?', '') === 'long' && native[column.name] != null
            ? BigInt((native[column.name] as Parameters<typeof BigInt>[0])) : native[column.name]] as const));
        const initialData = { ...(item.data ?? {}) };
        const data: typeof initialData & { PhysicalLocationsList?: unknown; PhysicalFolderIds?: Array<unknown> } = initialData;
        if (item.type === 'Studio') await mkdir(itemPath(item), { recursive: true });
        if (item.type === 'CollectionFolder') data.PhysicalLocationsList = data.PhysicalFolderIds!
          .map((id: unknown) => itemPath(fixture.items.find(child => child.id === id)!));
        await database.update('BaseItems', { Id: item.id.toUpperCase() }, { ...values, Path: itemPath(item), Data: JSON.stringify(data) });
      }
      for (const data of fixture.userData) {
        const item = fixture.items.find(row => row.key === data.itemKey);
        await database.insert('UserData', { ItemId: item!.id.toUpperCase(), UserId: user.Id, CustomDataKey: item!.id,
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
        if (native.response.status < 400 || native.response.bodyJson !== undefined) assert.deepEqual(normalizeBody(endpoint.response!.body, actual.serverId, endpoint.response!.status), normalizeBody(native.response.bodyJson, nativeServerId, native.response.status));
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
      comparedFields: 'Complete successful list/detail JSON, status, content type and exact error body; all target media tables, metadata tree and UserData rows unchanged.',
      normalization: 'Declared DTO ServerId is bound to each actual isolated server; root ProblemDetails traceId retains presence and type, declared date fields use their full UTC 100 ns values, and typed Studio Path retains its relative target under each owned program root. Opaque dictionaries and unknown fields stay literal.',
      native: summary, differences,
    }), { flag: 'wx' });
  }
  assert.deepEqual(actual.afterReads, actual.beforeReads);
  assert.deepEqual(actual.afterShutdown, actual.beforeReads);
  assert.deepEqual(actual.userDataAfterReads, actual.userDataBeforeReads);
  assert.deepEqual(actual.userDataAfterShutdown, actual.userDataBeforeReads);
  assert.deepEqual(actual.filesystemAfterReads, actual.filesystemBeforeReads);
  assert.deepEqual(actual.filesystemAfterShutdown, actual.filesystemBeforeReads);
  assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true, programDataDirectoryRemoved: true });
  assert.deepEqual(differences, []);
}));
