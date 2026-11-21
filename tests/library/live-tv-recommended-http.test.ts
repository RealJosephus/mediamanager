import { requireFixture, fixtureValue, fixtureRows } from '../helpers/required-fixture.ts';


import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import { declareNativeHttpTestFile } from '../helpers/native-http-test-file.ts';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dateText, idKey } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import { tableDefinition } from '../../src/database/model.js';
import { nativeRootUserViewIdentity } from '../../src/library/identity.js';
import { recordItemFilterCandidate, validateFixture } from './item-filter-http-scenario.ts';
import { bindFixtureInput } from '../helpers/fixture-input-binding.ts';
import { currentUserViewScenario, userViewEvidenceJson as json } from '../helpers/current-user-view-scenario.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

const nativeCallback = declareNativeHttpTestFile({ enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE), port: 21015 });

const bytes = await readFile(new URL('./fixtures/live-tv-recommended-http/input.json', import.meta.url));
const fixture: typeof import('./fixtures/live-tv-recommended-http/input.json') = JSON.parse(bytes.toString('utf8'));
validateFixture(fixture);

const normalize = (value: unknown, serverId: string, status: number) => projectItemBody(value, { serverId, status,
  date: (entry, { field }) => ['DateCreated', 'DateLastSaved', 'StartDate', 'EndDate'].includes(field) ? dateText(entry) : entry });

test('recommended guide HTTP matches native repository limits, scoring, fields and access in PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE || !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 300000,
}, nativeCallback(async (t, port) => {
  const { http, stages, root, nativeServerId } = await currentUserViewScenario('live-tv-recommended-http', bytes, { signal: t.signal, port });
  assert.equal(http.records.length, 64);
  const body = (name: string) => http.records.find((record) => record.name === name)?.response.bodyJson;
  assert.equal(fixtureValue(fixtureValue(body('airing limited'), "Items"), "length"), 3);
  assert.equal(fixtureValue(body('airing limited'), "TotalRecordCount"), 200);
  assert.equal(fixtureValue(body('airing no count'), "TotalRecordCount"), 200);
  assert.equal(fixtureValue(fixtureValue(body('airing no count'), "Items"), "length"), 24);
  assert.equal(fixtureValue((body('airing no count') as { Items: Array<{ Name: string }> }).Items.find((item: { Name: string }) => item.Name === 'Repeat series'), "MediaType"), 'Audio');
  assert.match(((body('channel image') as { Items: ArrayLike<unknown> }).Items[0] as { ChannelPrimaryImageTag: string }).ChannelPrimaryImageTag, /^[a-f0-9]{32}$/u);
  assert.equal(http.records.find((record) => record.name === 'live tv forbidden')!.response.bodyText, '');
  assert.equal(fixtureValue(body('ordinary no count'), "TotalRecordCount"), 3);
  assert.deepEqual((body('airing limited') as { Items: Array<{ Name: unknown }> }).Items.map((item: { Name: unknown }) => item.Name), ['New series', 'Repeat series', 'Guide flags']);
  assert.equal(fixtureValue(body('airing overflowing cap'), "TotalRecordCount"), 200);
  assert.equal(fixtureValue(fixtureValue(body('airing overflowing cap'), "Items"), "length"), 200);
  assert.equal(fixtureValue(body('airing offset ignored'), "StartIndex"), 2);
  assert.deepEqual(fixtureValue(body('airing offset ignored'), "Items"), fixtureValue(body('airing limited'), "Items"));
  assert.ok((body('airing no limit') as { TotalRecordCount: number }).TotalRecordCount > 200);
  assert.deepEqual(fixtureValue(body('unknown genre'), "Items"), []);
  for (const item of fixtureRows(body('removed fields'), 'Items')) for (const field of ['CanDelete', 'CanDownload', 'DisplayPreferencesId', 'Etag']) {
    assert.ok(!Object.hasOwn(item, field), field);
  }
  const preparation = JSON.parse(await readFile(path.join(root, 'reference-preparation.json'), 'utf8'));
  const live = preparation.liveTvViewDiscovery;
  assert.ok(live);
  assert.match(idKey(live.actualId), /^[a-f0-9]{32}$/u);
  const view = stages.before.database.baseItems.find((item) => idKey(item.Id) === idKey(live.actualId));
  assert.equal(JSON.parse((view!.Data as string)).ViewType, 'livetv');
  const programs = stages.before.database.baseItems.filter((item) => item.Type === 'MediaBrowser.Controller.LiveTv.LiveTvProgram');
  assert.equal(programs.length, 217);
  assert.equal(programs.filter((item) => idKey(item.TopParentId) === idKey(live.actualId)).length, 216);
  assert.deepEqual(stages.before, stages.afterReads);
  assert.deepEqual(stages.before, stages.afterShutdown);

  // The native manager creates this global view during preparation. Bind its
  // observed identity as an input; synthetic program and channel ids stay literal.
  const rebound = bindFixtureInput(fixture, { user: { fixtureId: fixture.userId, actualId: fixture.userId },
    items: [{ fixtureId: live.fixtureId, actualId: live.actualId.toLowerCase() }] });
  const actual = await recordItemFilterCandidate({ dialect: 'postgres', fixture: rebound,
    connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, scenarioName: 'live-tv-recommended-http',
    captureResponseBodies: true, captureErrorText: true, captureCaseRuntimeErrors: true,
    trackUserData: true, trackFilesystem: true, captureShutdownState: true,
    configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false,
      DisableLiveTvChannelUserDataName: true },
    prepareScenario: async ({ database, programDataPath, user, users }) => {
      const control = await users.createUser({ Name: 'GuideAdminControl', Password: 'control password' });
      await users.updatePolicy(control.Id, { ...requireFixture(await users.getUser(control.Id), 'persisted test user').Policy, IsAdministrator: true });
      assert.equal(idKey(nativeRootUserViewIdentity('livetv', { programDataPath }).Id), idKey(live.actualId));
      const initialLocations = { aggregate: path.join(programDataPath, 'root'), userRoot: path.join(programDataPath, 'root/default'),
        liveTvRoot: path.join(programDataPath, 'metadata/views/livetv') };
      const locations: typeof initialLocations & { [key: string]: string } = initialLocations;
      for (const letter of ['A', 'B', 'T', 'K', 'M']) {
        locations['physical' + letter] = path.join(programDataPath, 'library-content', letter);
        locations['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
      }
      for (const item of rebound.items) {
        const row = stages.before.database.baseItems.find((row) => idKey(row.Id) === idKey(item.id));
        assert.ok(row, item.key);
        const values = Object.fromEntries(tableDefinition('BaseItems').columns.filter(column => column.name !== 'Id').map(column =>
          [column.name, column.clrType.replace('?', '') === 'long' && row[column.name] != null ? BigInt((row[column.name] as Parameters<typeof BigInt>[0])) : row[column.name]] as const));
        if (item.pathKind === 'noPath') values.Path = null;
        else if (item.pathKind) {
          const directory = item.pathKind === 'named' ? path.join(programDataPath, 'metadata', item.type, item.name) : locations[item.pathKind];
          assert.ok(directory, item.pathKind);
          const data = JSON.parse(row.Data ?? '{}');
          if (item.type === 'CollectionFolder') data.PhysicalLocationsList = data.PhysicalFolderIds.map((id: unknown) =>
            locations[rebound.items.find((item) => idKey(item.id) === idKey(id))!.pathKind]);
          await mkdir(directory, { recursive: true });
          if (item.type === 'CollectionFolder' && item.data!.CollectionType) await writeFile(path.join(directory, item.data!.CollectionType + '.collection'), '');
          Object.assign(values, { Path: directory, Data: JSON.stringify(data) });
        }
        await database.update('BaseItems', { Id: item.id.toUpperCase() }, values);
      }
      for (const row of stages.before.database.userData) {
        const entry: Record<string, unknown> = { ...row, UserId: nativeGuid(user.Id) };
        for (const column of tableDefinition('UserData').columns) {
          const value = entry[column.name];
          if (column.clrType.replace('?', '') === 'long' && value != null) {
            assert.ok(typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint');
            entry[column.name] = BigInt(value);
          }
        }
        await database.insert('UserData', entry);
      }
    },
    prepareCase: async ({ testCase, runtime }) => { Object.assign(runtime.configuration, testCase.serverConfiguration); },
    afterEndpoint: async ({ testCase, endpoint, responses }) => {
      await appendFile(path.join(root, 'postgres-http-progress.ndjson'), JSON.stringify({ name: testCase.name, endpoint, responses }) + '\n');
    },
  });
  await writeFile(path.join(root, 'postgres.json'), json(actual), { flag: 'wx' });
  const differences: Array<{ name: string; message: unknown }> = [] as { name: string; message: unknown; }[];
  for (const item of actual.cases) for (const endpoint of item.endpoints) {
    const reference = http.records.find((record) => record.name === item.name && record.endpoint === endpoint.endpoint);
    try {
      assert.equal(endpoint.response!.status, reference!.response.status);
      assert.equal(endpoint.response!.contentType, reference!.response.contentType);
      assert.deepEqual(normalize(endpoint.response!.body ?? endpoint.response!.bodyText, actual.serverId, endpoint.response!.status),
        normalize(reference!.response.bodyJson ?? reference!.response.bodyText, nativeServerId, reference!.response.status));
    } catch (error) { differences.push({ name: item.name, message: failureProperty(error, 'message') }); }
  }
  await writeFile(path.join(root, 'postgres-comparison.json'), json({ passed: differences.length === 0, phaseAcceptance: false,
    responses: http.records.length, differences,
    boundary: 'Complete recommendation HTTP responses, literal media identities and unchanged read/shutdown state. No built-in recording, timer-state or complete Live TV API acceptance.' }), { flag: 'wx' });
  assert.deepEqual(actual.beforeReads, actual.afterReads);
  assert.deepEqual(actual.beforeReads, actual.afterShutdown);
  assert.deepEqual(actual.userDataBeforeReads, actual.userDataAfterReads);
  assert.deepEqual(actual.userDataBeforeReads, actual.userDataAfterShutdown);
  assert.deepEqual(actual.filesystemBeforeReads, actual.filesystemAfterReads);
  assert.deepEqual(actual.filesystemBeforeReads, actual.filesystemAfterShutdown);
  assert.ok(Object.values(actual.cleanup).every(Boolean));
  assert.deepEqual(differences, []);
}));
