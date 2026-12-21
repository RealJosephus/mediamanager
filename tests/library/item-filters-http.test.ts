
import { fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import '../../tools/validation/paths.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import { tableDefinition } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate, validateFixture } from './item-filter-http-scenario.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

import { currentUserViewScenario, candidateCasesFromTrackedInput, userViewEvidenceJson } from '../helpers/current-user-view-scenario.ts';

const nativeCallback = declareNativeHttpTestFile({ enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE), port: 21008 });

const fixtureBytes = await readFile(new URL('./fixtures/item-filters-http/input.json', import.meta.url));
const fixture: typeof import('./fixtures/item-filters-http/input.json') = JSON.parse(fixtureBytes.toString('utf8'));
validateFixture(fixture);

const dialect = 'postgres';

const columns = tableDefinition('BaseItems').columns;
const cases = candidateCasesFromTrackedInput(fixture);

test(`${dialect}: compare 82 full Filters and Filters2 responses and enforce library visibility`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES || !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE, timeout: 300000,
}, nativeCallback(async (t, port) => {
  const { http, stages, readCaseStages, summary, root: nativeEvidenceRoot } = await currentUserViewScenario('item-filters-http', fixtureBytes, { signal: t.signal, port });
  await readCaseStages();

  const body = (name: string) => http.records.find((record) => record.name === name)?.response.bodyJson;
  const legacy = (body('filters library movies') as { Genres: Array<unknown>; Tags: Array<unknown>; Years: Array<unknown>; OfficialRatings: Array<unknown> });
  assert.ok(legacy.Genres.includes('Unregistered'));
  assert.ok(legacy.Tags.includes('SPORTS'));
  assert.ok(legacy.Tags.includes('binary\0tag'));
  assert.ok(legacy.Years.includes(2020));
  assert.ok(legacy.OfficialRatings.includes(' '));
  const modern = (body('filters2 physical movies') as { Genres: Array<{ Name: string }>; AudioLanguages: Array<{ Value: string; Name?: string }> });
  assert.ok(modern.Genres.some((genre: { Name: string }) => genre.Name === 'Action'));
  assert.ok(modern.Genres.every((genre: { Name: string }) => genre.Name !== 'Unused' && genre.Name !== 'Unregistered'));
  for (const value of ['und', 'eng', 'en', 'EN', 'English', 'owned-language', 'alternate-language']) {
    assert.ok(modern.AudioLanguages.some((language: { Value: string }) => language.Value === value), value);
  }
  assert.ok(modern.AudioLanguages.some((language) => language.Value === 'eng' && language.Name === 'English (eng)'));
  assert.ok((body('filters2 tv series') as { AudioLanguages: Array<{ Value: string }> }).AudioLanguages.some((language: { Value: string }) => language.Value === 'kor'));
  assert.ok((body('filters2 music Audio') as { Genres: Array<{ Name: string }> }).Genres.some((genre: { Name: string }) => genre.Name === 'Rock'));
  assert.deepEqual(fixtureValue(body('filters2 music Audio'), "AudioLanguages"), []);

  const actual = await recordItemFilterCandidate({
    dialect, fixture: { ...fixture, cases }, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'item-filters-http', fields: 'SortName', captureOrder: true, captureStartIndex: true,
    captureSortNames: true, captureResponseBodies: true, captureCaseRuntimeErrors: true, trackUserData: true, trackFilesystem: true,
    captureShutdownState: true,
    configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
    prepareScenario: async ({ database, programDataPath, user }) => {
      const initialPaths = { userRoot: path.join(programDataPath, 'root/default'), playlists: path.join(programDataPath, 'data/playlists') };
      const paths: typeof initialPaths & { physicalA?: string; [key: string]: unknown } = initialPaths;
      for (const letter of ['A', 'B', 'T', 'K', 'M']) {
        paths['physical' + letter] = path.join(programDataPath, 'library-content', letter);
        paths['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
      }
      const itemPath = (item: (typeof fixture.items)[number]): string => ((paths[item.pathKind] ?? (item.pathKind === 'view'
        ? path.join(programDataPath, 'metadata/views', idKey(item.id))
        : item.pathKind === 'child' ? path.join(itemPath(fixture.items.find(row => row.id === item.parentId)!),
          item.key + (item.type === 'Movie' ? '.mkv' : '')) : path.join(paths.physicalA!, item.key)) as string) as string);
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
        const item = fixture.items.find(row => row.key === fixtureValue(data, "itemKey"));
        await database.insert('UserData', { ItemId: item!.id.toUpperCase(), UserId: user.Id, CustomDataKey: item!.id,
          AudioStreamIndex: null, IsFavorite: fixtureValue(data, "isFavorite"), LastPlayedDate: fixtureValue(data, "lastPlayedDate"),
          Likes: null, PlayCount: fixtureValue(data, "played") ? 1 : 0, PlaybackPositionTicks: BigInt((fixtureValue(data, "positionTicks") as string | number | bigint | boolean)),
          Played: fixtureValue(data, "played"), Rating: null, RetentionDate: null, SubtitleStreamIndex: null });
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
        if (item.name === 'filters explicit disabled library' || item.name === 'filters2 explicit disabled library') {
          // SEC-3: explicit collection IDs cannot expose facets from disabled libraries.
          const modern = item.name === 'filters2 explicit disabled library';
          assert.equal(native.response.status, 200);
          assert.deepEqual(native.response.bodyJson, { OfficialRatings: ['TV-MA'], Tags: ['Neutral'], Years: [1999],
            Genres: modern ? [{ Name: 'Action', Id: '85000000000000000000000000000001' }] : ['Action'],
            ...(modern && { AudioLanguages: [{ Name: 'Spanish; Castilian (spa)', Value: 'spa' }], SubtitleLanguages: [] }) });
          assert.deepEqual(endpoint.response!.body, { Genres: [], Tags: [], OfficialRatings: [], Years: [],
            ...(modern && { AudioLanguages: [], SubtitleLanguages: [] }) });
        } else if (native.response.status < 400 || native.response.bodyJson !== undefined) assert.deepEqual(projectProblemTrace(endpoint.response!.body, endpoint.response!.status), projectProblemTrace(native.response.bodyJson, native.response.status));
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
      comparedFields: 'Complete legacy and modern facet JSON, including names, ids, years, ratings, tags and language labels; status, content type, exact errors and unchanged media/UserData/filesystem.',
      normalization: 'Only root ProblemDetails traceId is projected, retaining presence/type and nested values. Successful facet values, identities, array order, language labels, empty values, tags and business state remain literal.',
      visibility: 'Both explicit disabled-library responses have separate literal assertions for Jellyfin facets and MediaManager empty arrays.',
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
