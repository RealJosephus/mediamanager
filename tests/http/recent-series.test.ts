import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { quoteIdentifier as q } from '../../src/database/model.js';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import {
  postgresRuntimeSchemaFingerprint, postgresRuntimeSchemaFingerprintKey, recentSeriesEpisodeIndex,
} from '../../src/database/postgres-runtime-schema.js';
import { idKey, MIN_DATE } from '../../src/library/records.js';
import { nativeGuid } from '../../src/users/native.js';
import {
  createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow,
} from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];

test('series extension pages by each visible series latest aired episode and upgrades its PostgreSQL index', {
  skip: !postgresTestConnectionString,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'recent-series-'));
  const database = await createPostgresTestDatabase(null, 'recent_series');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { try { await dropPostgresTestDatabase(database); } finally { await rm(root, { force: true, recursive: true }); } }
  });
  const oldNativeFingerprint = await database.getState('schemaFingerprint');
  const priorRuntimeFingerprint = postgresRuntimeSchemaFingerprint(await database.inspectSchema(), { beforeRecentSeries: true });
  await database.client.query(`DROP INDEX ${q(database.schemaName)}.${q(recentSeriesEpisodeIndex.name)}`);
  await database.setState(postgresRuntimeSchemaFingerprintKey, priorRuntimeFingerprint);
  assert.equal(await database.preflight(), true);
  const initialized = await database.initializeRuntimeSchema();
  assert.notEqual(initialized.fingerprint, priorRuntimeFingerprint);
  assert.equal(await database.getState('schemaFingerprint'), oldNativeFingerprint);

  runtime = await createTestRuntime({
    database, programDataPath: path.join(root, 'program'), configurationDirectoryPath: path.join(root, 'config'),
    configuration: { IsStartupWizardCompleted: true, UICulture: 'en-US' }, serverId: 'recent-series',
  });
  Object.assign(runtime.library, { clock: () => new Date('2026-10-12T12:00:00Z') });
  const id = (serial: number) => nativeGuid(String(serial).padStart(32, '9'));
  async function insert(serial: number, type: string, values: PostgresRow) {
    const Id = id(serial);
    await database.insert('BaseItems', postgresTestRow('BaseItems', { Id, Type: 'MediaBrowser.Controller.Entities.' + type,
      DateCreated: MIN_DATE, DateModified: MIN_DATE, DateLastSaved: MIN_DATE, DateLastRefreshed: MIN_DATE, ...values }));
    return Id;
  }
  const aggregate = (await database.rows('BaseItems')).find(row => row.Type === 'MediaBrowser.Controller.Entities.AggregateFolder');
  const aggregateId = aggregate?.Id ?? await insert(1, 'AggregateFolder', { Name: 'Media', IsFolder: true });
  const userRoot = (await database.rows('BaseItems')).find(row => row.Type === 'MediaBrowser.Controller.Entities.UserRootFolder');
  const rootId = userRoot?.Id ?? await insert(2, 'UserRootFolder', { Name: 'Libraries', IsFolder: true });
  const media = await insert(3, 'Folder', { Name: 'TV', IsFolder: true, ParentId: aggregateId, TopParentId: id(3), Path: path.join(root, 'tv') });
  await insert(4, 'CollectionFolder', { Name: 'Television', IsFolder: true, ParentId: rootId,
    Data: JSON.stringify({ CollectionType: 'tvshows', PhysicalFolderIds: [media], PhysicalLocationsList: [path.join(root, 'tv')] }) });
  const older = await insert(5, 'TV.Series', { Name: 'Alpha show', SortName: 'alpha show', CleanName: 'alpha show',
    ParentId: media, TopParentId: media, IsFolder: true, PresentationUniqueKey: 'alpha', PremiereDate: '2021-01-01 00:00:00' });
  const recent = await insert(6, 'TV.Series', { Name: 'Zeta show', SortName: 'zeta show', CleanName: 'zeta show',
    ParentId: media, TopParentId: media, IsFolder: true, PresentationUniqueKey: 'zeta', PremiereDate: '2020-01-01 00:00:00' });
  await insert(7, 'TV.Series', { Name: 'Empty show', SortName: 'empty show', CleanName: 'empty show',
    ParentId: media, TopParentId: media, IsFolder: true, PresentationUniqueKey: 'empty' });
  async function episode(serial: number, seriesId: string | null, seriesKey: string, date: string, parent: string) {
    await insert(serial, 'TV.Episode', { Name: 'Episode ' + serial, MediaType: 'Video', ParentId: parent,
      TopParentId: media, SeriesId: seriesId, SeriesPresentationUniqueKey: seriesKey, PremiereDate: date,
      PresentationUniqueKey: 'episode-' + serial, ParentIndexNumber: 1, IndexNumber: serial });
  }
  await episode(8, older, 'alpha', '2026-10-09 00:00:00.0000001', older);
  // Legacy episodes can lack an explicit series identifier.
  await episode(9, null, 'zeta', '2026-10-10 00:00:00', recent);
  await episode(10, older, 'alpha', '2026-11-11 00:00:00', older);
  const server = runtime.networkHost.listeners.find(entry => entry.scheme === 'http');
  assert.ok(server);
  const origin = 'http://127.0.0.1:' + server.port;
  await runtime.users.createUser({ Name: 'Viewer', Password: 'reader-password' });
  const signIn = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Series test", Device="Isolated", DeviceId="recent", Version="1"',
  }, body: JSON.stringify({ Username: 'Viewer', Pw: 'reader-password' }), signal: t.signal });
  assert.equal(signIn.status, 200);
  const { AccessToken } = await signIn.json();
  async function page(parameters: string) {
    const response = await fetch(origin + '/MediaManager/Series?' + parameters, { headers: { 'X-Emby-Token': AccessToken }, signal: t.signal });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { Items: { Id: string; Name: string; LatestEpisodeAiredAt?: string }[]; TotalRecordCount: number };
  }
  assert.equal((await fetch(origin + '/MediaManager/Series', { signal: t.signal })).status, 401);
  const first = await page('Limit=1');
  assert.equal(first.TotalRecordCount, 3);
  assert.equal(idKey(first.Items[0]?.Id), idKey(recent));
  assert.equal(first.Items[0]?.LatestEpisodeAiredAt, '2026-10-10T00:00:00.0000000Z');
  const second = await page('StartIndex=1&Limit=2');
  assert.deepEqual(second.Items.map(item => [item.Name, item.LatestEpisodeAiredAt]),
    [['Alpha show', '2026-10-09T00:00:00.0000001Z'], ['Empty show', undefined]]);
  const searched = await page('SearchTerm=Alpha');
  assert.deepEqual(searched.Items.map(item => item.Name), ['Alpha show']);
});
