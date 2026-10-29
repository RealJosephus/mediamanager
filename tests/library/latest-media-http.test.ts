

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

const nativeCallback = declareNativeHttpTestFile({ enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE), port: 21009 });

const fixtureBytes = await readFile(new URL('./fixtures/latest-media/input.json', import.meta.url));
const fixture: typeof import('./fixtures/latest-media/input.json') = JSON.parse(fixtureBytes.toString('utf8'));
validateFixture(fixture);

const dialect = 'postgres';

const columns = tableDefinition('BaseItems').columns;
const normalizeBody = (value: unknown, serverId: string, status: number) => projectItemBody(value, { serverId, status,
  date: (entry, { field }) => field === 'DateCreated' ? dateText(entry) : entry });
const cases = candidateCasesFromTrackedInput(fixture);

// The native preselection limits series groups by their maximum episode date alone.
// Rows in the boundary bucket can differ across engines. The chosen DTO and the
// later sort by maximum date and returned entity ID are still fully specified.
function assertTvCutoff(response: Array<{ Id: unknown; Name?: string | null }>, full: Array<{ Id: string; Name?: string | null }>, limit: number) {
  const candidates = full.map((dto) => {
    const entity = fixture.items.find(item => idKey(item.id) === dto.Id);
    const seriesId = entity!.type === 'Series' ? entity!.id : entity!.seriesId ?? entity!.parentId;
    const episodes = fixture.items.filter(item => item.type === 'Episode' && item.seriesId === seriesId);
    assert.ok(episodes.length, entity!.key);
    return { dto, maxDate: episodes.map(item => item.dateCreated).sort().at(-1) };
  });
  const ordered = candidates.toSorted((a, b) => a.maxDate === b.maxDate
    ? b.dto.Id.localeCompare(a.dto.Id, 'en') : b.maxDate!.localeCompare(a.maxDate!, 'en'));
  assert.deepEqual(ordered.map((item) => item.dto), full);
  const boundary = ordered[limit - 1].maxDate, selected = new Set(response.map((row) => row.Id));
  assert.equal(response.length, limit);
  assert.equal(selected.size, limit);
  for (const item of ordered) {
    if (item.maxDate! > boundary!) assert.ok(selected.has(item.dto.Id));
    if (item.maxDate! < boundary!) assert.ok(!selected.has(item.dto.Id));
  }
  assert.deepEqual(response, ordered.filter((item) => selected.has(item.dto.Id)).map((item) => item.dto));
  return { boundary, returned: response.map(({ Id, Name }) => ({ Id, Name })) };
}

test(`${dialect}: latest media matches 130 current native full HTTP array responses`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE, timeout: 300000,
}, nativeCallback(async (t, port) => {
  const { http, stages, readCaseStages, summary, root: nativeEvidenceRoot, nativeServerId } = await currentUserViewScenario('latest-media', fixtureBytes, { signal: t.signal, port });
  await readCaseStages();

  const actual = await recordItemFilterCandidate({
    dialect, fixture: { ...fixture, cases }, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'latest-media', fields: 'SortName', captureOrder: true, captureStartIndex: true,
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
  const differences: Array<{ name: string; endpoint: string; message: unknown }> = [] as { name: string; endpoint: string; message: unknown; }[], tiedCutoffs: Array<{ name: string; endpoint: string; native: unknown; postgres: unknown }> = [];
  assert.equal(actual.httpCases, http.records.length);
  for (const item of actual.cases) {
    const records = http.records.filter((record) => record.name === item.name);
    for (const [index, endpoint] of item.endpoints.entries()) {
      const native = records[index];
      try {
        assert.equal(endpoint.endpoint, native.endpoint);
        assert.equal(endpoint.response!.status, native.response.status);
        assert.equal(endpoint.response!.contentType, native.response.contentType);
        const limit = /^TV limit ([123])$/u.exec(item.name)?.[1];
        if (limit) {
          const full = http.records.filter((record) => record.name === 'TV limit 20')[index];
          const reference = normalizeBody(full.response.bodyJson, nativeServerId, 200);
          const baseline = assertTvCutoff((normalizeBody(native.response.bodyJson, nativeServerId, 200) as Array<{ Id: unknown; }>), (reference as Array<{ Id: string; }>), Number(limit));
          const postgres = assertTvCutoff((normalizeBody(endpoint.response!.body, actual.serverId, 200) as Array<{ Id: unknown; }>), (reference as Array<{ Id: string; }>), Number(limit));
          tiedCutoffs.push({ name: item.name, endpoint: endpoint.endpoint, native: baseline, postgres });
        } else if (native.response.status < 400 || native.response.bodyJson !== undefined) assert.deepEqual(normalizeBody(endpoint.response!.body, actual.serverId, endpoint.response!.status), normalizeBody(native.response.bodyJson, nativeServerId, native.response.status));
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
      comparedFields: 'Complete successful array JSON, status, content type and exact error body; all target media tables, metadata tree and UserData rows unchanged.',
      normalization: 'Declared DTO ServerId is bound to each actual isolated server; root ProblemDetails traceId retains presence and type, and typed DateCreated uses its full UTC 100 ns value. Opaque dictionaries and unknown fields stay literal.',
      native: summary, differences, tiedCutoffs,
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
