import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseQuery } from '../../src/library/query.js';
import { buildPostgresItemPageQuery } from '../../src/database/postgres-item-query.js';
import { buildPostgresSeriesEpisodePageQuery } from '../../src/library/postgres-series-episodes-query.js';
import { buildPostgresNamedItemPlan } from '../../src/library/postgres-named-items-query.js';
import { LibraryService } from '../../src/library/library-service.js';
import { LibraryOptionsStore } from '../../src/library/library-options-store.js';
import { defaultLibraryOptions } from '../../src/library/options.js';
import { LibraryConfigurationService } from '../../src/library/library-configuration-service.js';
import { LibraryScanLifecycle } from '../../src/library/library-scan-lifecycle.js';
import { mediaSources } from '../../src/library/dto.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { idKey } from '../../src/library/records.js';
import { testFileSystem } from '../storage/plugin-files.ts';

const mockDb = { dialect: 'postgres' as const, schemaName: 'public' };
const guidA = '11111111-1111-1111-1111-111111111111';
const guidB = '22222222-2222-2222-2222-222222222222';
const guidC = '33333333-3333-3333-3333-333333333333';

test('D07A-04: LibraryOptionsStore.save validates path before publishing to cache', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'd07a04-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new LibraryOptionsStore({ fileSystem: testFileSystem, programDataPath: dir });
  t.after(() => store.close());
  await assert.rejects(store.save('relative/path', defaultLibraryOptions()), { status: 400 });
  await assert.rejects(store.get('relative/path'), { status: 400 },
    'invalid save path must not poison cache for subsequent get()');
});

test('D07A-06: LibraryService clamps invalid CacheSize < 3 while constructing BoundedItemCache', async () => {
  for (const CacheSize of [-5, 0, 1, 2]) {
    const service = new LibraryService({
      store: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryService>[0]>['store']>>({ run: async () => {} }),
      serverId: 'cache-clamp-test',
      configuration: { CacheSize },
    });
    await service.close();
  }
});

test('D07A-08: a failed monitor restart leaves the scan busy until the next successful run', async () => {
  let failing = true;
  const scanFailure = new Error('primary scan failure');
  const restartFailure = new Error('monitor restart failure');
  const stages: string[] = [];
  let monitorStarts = 0;
  const root = { Id: guidA, Type: 'AggregateFolder', IsFolder: true };
  const userRoot = { Id: guidB, Type: 'UserRootFolder', IsFolder: true };
  const lifecycle = new LibraryScanLifecycle({
    host: {
      capabilities: {},
      clearIgnoreRuleCache: async () => { stages.push('clear-ignore'); },
      getAggregateFolder: async () => {
        stages.push('aggregate');
        if (failing) throw scanFailure;
        return root;
      },
      getUserRootFolder: async () => userRoot,
      invalidateChildren: async () => {},
      refreshMetadata: async () => {},
      validateChildren: async () => {},
      withChildren: async (_folder, operation) => operation({ async *pages() {}, markForDeletion() {}, deleteMarked() {} }),
      collectionDirectoryExists: async () => true,
      updateInheritedValues: async () => {},
    },
    monitor: {
      stop: async () => { stages.push('stop-monitor'); },
      start: async () => {
        stages.push('start-monitor');
        monitorStarts++;
        if (failing) throw restartFailure;
      },
    },
  });

  await assert.rejects(lifecycle.run(), error => {
    assert.equal(error, restartFailure);
    assert.deepEqual(stages, ['clear-ignore', 'stop-monitor', 'clear-ignore', 'aggregate', 'clear-ignore', 'start-monitor']);
    return true;
  });
  assert.equal(monitorStarts, 1);
  assert.equal(lifecycle.isScanRunning, true);
  failing = false;
  await lifecycle.run();
  assert.equal(monitorStarts, 2);
  assert.equal(lifecycle.isScanRunning, false);
});

test('D07A-09: removal restarts the monitor and overlapping changes drop a stale restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'd07a09-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let starts = 0, stops = 0;
  const firstSleeping = Promise.withResolvers<void>();
  const firstSleepGate = Promise.withResolvers<void>();
  const lifecycle = { isScanRunning: true, validateTopLibraryFolders: async () => {} };
  const optionsStore = {
    save: async () => {},
    get: async () => defaultLibraryOptions(),
    bind: async () => defaultLibraryOptions(),
    clear: async () => {},
    reversePath: (value: string) => value,
    expandPath: (value: string) => value,
  };
  let gateNextSleep = false;
  const service = new LibraryConfigurationService({
    programDataPath: dir,
    optionsStore: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["optionsStore"]>>(optionsStore),
    configurationStore: { updateContentTypes: async () => {} },
    mediaAssets: testDouble<import('../../src/metadata/image-assets.js').MetadataImageAssets>({
      async stat(filename) {
        assert.ok((await testFileSystem.stat(filename)).isDirectory());
        return { kind: 'directory' };
      },
    }),
    lifecycle,
    monitor: {
      stop: async () => { stops++; },
      start: async () => { starts++; },
    },
    host: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>['host']>>({
      getUserRootFolder: async () => ({ Id: guidA }),
      withCachedChildren: async (_root: Parameters<NonNullable<NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>['host']>>["withCachedChildren"]>>[0], fn: (value: { firstByPath: () => Promise<null>; }) => unknown) => fn({ firstByPath: async () => null }),
      clearIgnoreRuleCache: async () => {},
      refreshPhysicalFolders: async () => {},
    }),
    queueLibraryScan: async () => {},
    sleep: async () => {
      if (gateNextSleep) {
        gateNextSleep = false;
        firstSleeping.resolve();
        await firstSleepGate.promise;
      }
    },
    fileSystem: testFileSystem,
  });

  await testFileSystem.mkdir(path.join(dir, 'root', 'default', 'Movies'), { recursive: true });
  await service.removeVirtualFolder('Movies', false);
  assert.equal(stops, 1);
  assert.equal(starts, 1, 'Native removal without a scan request restarts monitoring before return.');
  assert.equal(lifecycle.isScanRunning, true);

  const firstMediaPath = path.join(dir, 'first-media'), secondMediaPath = path.join(dir, 'second-media');
  await testFileSystem.mkdir(firstMediaPath);
  await testFileSystem.mkdir(secondMediaPath);
  await testFileSystem.mkdir(path.join(dir, 'root', 'default', 'LibA'), { recursive: true });
  lifecycle.isScanRunning = false;
  gateNextSleep = true;
  try {
    await service.addMediaPathFromRequest({ Name: 'LibA', Path: firstMediaPath }, false);
    await firstSleeping.promise;
    await service.addMediaPathFromRequest({ Name: 'LibA', Path: secondMediaPath }, false);
  } finally {
    firstSleepGate.resolve();
    await service.close();
  }
  assert.equal(starts, 2, 'Only the latest path operation restarts the monitor.');
});

test('D07A-10: mediaSources maps Jellyfin GetPathProtocol remote protocols while keeping unknown schemes 501', async () => {
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Movies.Movie');
  item.Id = guidA;
  item.Name = 'Remote stream';
  const project = () => mediaSources(item, testDouble<NonNullable<Parameters<typeof mediaSources>[1]>>({
    byId: new Map([[idKey(item.Id), item]] satisfies [unknown, unknown][]),
    links: [],
    db: testDouble<import('../../src/database/postgres.js').PostgresDatabase>({ rows: async () => [] }),
  }), null, {});

  for (const [remotePath, expected] of [
    ['rtmp://stream.example.test/live', 'Rtmp'],
    ['rtsp://stream.example.test/live', 'Rtsp'],
    ['rtp://stream.example.test/live', 'Rtp'],
    ['ftp://files.example.test/film.mkv', 'Ftp'],
    ['udp://239.0.0.1:1234', 'Udp'],
    ['https://cdn.example.test/film.mkv', 'Http'],
  ] satisfies [unknown, unknown][]) {
    item.Path = remotePath;
    item.IsShortcut = false;
    item.ShortcutPath = null;
    assert.equal((await project())[0].Protocol, expected);
  }

  item.Path = '/media/film.strm';
  item.IsShortcut = true;
  for (const [target, expected] of [
    ['rtmp://stream.example.test/live', 'Rtmp'],
    ['ftp://files.example.test/film.mkv', 'Ftp'],
    ['udp://239.0.0.1:1234', 'Udp'],
  ] satisfies [unknown, unknown][]) {
    item.ShortcutPath = target;
    const [source] = await project();
    assert.equal(source.Protocol, expected);
    assert.equal(source.IsRemote, true);
  }

  item.Path = 'unknown://example.test/item';
  item.IsShortcut = false;
  await assert.rejects(project(), { status: 501 });
});

test('D07B-02: buildPostgresNamedItemPlan clears allowedTags on name_ids while retaining blockedTags', () => {
  const plan = buildPostgresNamedItemPlan(testDouble<import('../../src/database/postgres.js').PostgresDatabase>(mockDb), {
    kind: 'Genre',
    userId: guidA,
    visibility: { allowedTags: ['family'], blockedTags: ['adult'] },
  });
  const mediaStart = plan.text.indexOf('media_ids AS');
  const nameStart = plan.text.indexOf('name_ids AS');
  const candidatesStart = plan.text.indexOf('candidates AS');
  const mediaSql = plan.text.slice(mediaStart, nameStart);
  const nameSql = plan.text.slice(nameStart, candidatesStart);
  assert.match(mediaSql, /NOT EXISTS/u, 'media_ids must enforce blockedTags');
  assert.match(nameSql, /NOT EXISTS/u, 'name_ids must still enforce blockedTags');
  // media_ids has both blockedTags (NOT EXISTS) and allowedTags (EXISTS), whereas name_ids only has blockedTags (NOT EXISTS).
  const mediaExistsCount = (mediaSql.match(/permission_value\."Type" = 4/gu) ?? []).length;
  const nameExistsCount = (nameSql.match(/permission_value\."Type" = 4/gu) ?? []).length;
  assert.equal(mediaExistsCount, 2);
  assert.equal(nameExistsCount, 1);
});

test('D07B-03 & D07B-13: blank seriesKey never degrades to TRUE and visibility enforces topParentIds', () => {
  const blankNoId = buildPostgresSeriesEpisodePageQuery(mockDb, {
    mode: 'series',
    seriesKey: '   ',
    visibility: { topParentIds: [guidA], libraryTopParentIds: [guidA, guidB] },
  });
  assert.match(blankNoId.text, /AND FALSE/u, 'blank seriesKey with no seriesId must match nothing, not TRUE');
  assert.match(blankNoId.text, /TopParentId/u, 'visibility must constrain TopParentId library scope');

  const blankWithId = buildPostgresSeriesEpisodePageQuery(mockDb, {
    mode: 'series',
    seriesKey: '',
    seriesId: guidC,
    visibility: { topParentIds: [guidA], libraryTopParentIds: [guidA, guidB] },
  });
  assert.match(blankWithId.text, /"SeriesId"/u, 'blank seriesKey with seriesId must scope to verified series identity');
  assert.ok(blankWithId.values.includes(idKey(guidC)));

  assert.throws(() => buildPostgresSeriesEpisodePageQuery(mockDb, testDouble<NonNullable<Parameters<typeof buildPostgresSeriesEpisodePageQuery>[1]>>({
    mode: 'series' as const,
    seriesKey: 'key',
    visibility: { ratingContext: {} },
  })), TypeError, 'unused ratingContext option must be rejected by validateVisibility');
});

test('D07B-04: parseQuery rejects prototype keys and filters invalid Int32 years cleanly', () => {
  assert.throws(() => parseQuery(new URLSearchParams('constructor=Movie')), { status: 501 });
  assert.throws(() => parseQuery(new URLSearchParams('__proto__=Movie')), { status: 501 });
  assert.throws(() => parseQuery(new URLSearchParams('toString=Movie')), { status: 501 });
  assert.deepEqual(parseQuery({ years: '2020,abc, ,99999999999,-1,2024' }), { years: [2020, -1, 2024] });
  assert.deepEqual(parseQuery({ years: 'invalid,   ' }), {});

  assert.throws(() => buildPostgresItemPageQuery(mockDb, { years: [''] }), TypeError);
  assert.throws(() => buildPostgresItemPageQuery(mockDb, { years: ['   '] }), TypeError);
  assert.throws(() => buildPostgresItemPageQuery(mockDb, { years: ['3000000000'] }), TypeError);
  assert.throws(() => buildPostgresItemPageQuery(mockDb, { years: ['not-a-year'] }), TypeError);
  const validPlan = buildPostgresItemPageQuery(mockDb, { years: [2024, '1999'] });
  assert.ok(validPlan.values.some(value => Array.isArray(value) && value[0] === 2024 && value[1] === 1999));
});
