import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { instancePathApi } from '../../src/migration/instance-paths.js';
import { collectAssets } from '../../src/migration/emby/assets.js';
import { changedRows } from '../../src/migration/emby/reconcile.js';
import { projectSkipper, blocksSkipperAddition, skipperProvider } from '../../src/migration/intro-skipper.js';
import { exportCurrentSqlite } from '../../src/migration/database-transfer.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import type { ExchangeReport, ExchangeRows } from '../../src/migration/emby/exchange-contracts.js';

test('§5.8: instancePathApi classifies forward-slash UNC as win32 and rejects incomplete UNC and drive-relative paths', () => {
  assert.equal(instancePathApi('\\\\nas\\Media'), path.win32);
  assert.equal(instancePathApi('//nas/Media'), path.win32);
  assert.equal(instancePathApi('C:\\Jellyfin'), path.win32);
  assert.equal(instancePathApi('C:/Jellyfin'), path.win32);
  assert.equal(instancePathApi('/var/lib/jellyfin'), path.posix);

  for (const invalid of ['\\\\', '\\\\nas', '\\\\nas\\', '//', '//nas', '//nas/', 'C:relative', '\\drive-relative', 'relative/path']) {
    assert.throws(() => instancePathApi(invalid), TypeError, `Expected rejection for ${invalid}`);
  }
});

test('§5.8: exportCurrentSqlite rejects drive-relative and mixed-style instanceStatePaths', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mm-batch10a-export-'));
  const source = new SqliteDatabase(':memory:', { create: true });
  try {
    await assert.rejects(
      exportCurrentSqlite(source, path.join(dir, 'out.db'), {
        testOnlyAllowSyntheticEnvelope: true,
        instanceStatePaths: { programData: '\\drive-relative', metadata: 'C:\\meta' },
      }),
      /absolute path/i,
    );
    await assert.rejects(
      exportCurrentSqlite(source, path.join(dir, 'out.db'), {
        testOnlyAllowSyntheticEnvelope: true,
        instanceStatePaths: { programData: 'C:\\data', metadata: '/var/meta' },
      }),
      /absolute path/i,
    );
    await assert.rejects(
      exportCurrentSqlite(source, path.join(dir, 'out.db'), {
        testOnlyAllowSyntheticEnvelope: true,
        instanceStatePaths: { programData: '//nas', metadata: '//nas/meta' },
      }),
      /UNC|absolute/i,
    );
  } finally {
    source.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('§5.8: collectAssets refreshes deleted/updated declared sidecars and handles read-only cloned metadata trees', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-batch10a-assets-'));
  const instance = path.join(root, 'emby');
  const metadata = path.join(instance, 'metadata');
  const sidecars = path.join(root, 'sidecars');
  const stage = path.join(root, 'stage');
  try {
    await mkdir(path.join(metadata, 'migration-assets', 'lib'), { recursive: true });
    await mkdir(sidecars, { recursive: true });
    // Previous run left a stale file and a modified file with read-only permissions.
    await writeFile(path.join(metadata, 'migration-assets', 'lib', 'deleted.srt'), 'old-deleted');
    await writeFile(path.join(metadata, 'migration-assets', 'lib', 'scene.en.srt'), 'v1');
    await chmod(path.join(metadata, 'migration-assets', 'lib', 'scene.en.srt'), 0o444);

    // Current sidecar root deleted `deleted.srt` and updated `scene.en.srt`.
    await writeFile(path.join(sidecars, 'scene.en.srt'), 'v2');

    const assets = await collectAssets({
      instance,
      original: instance,
      type: 'emby',
      stage,
      roots: [{ id: 'lib', identityRoot: 'Z:\\Movies', directory: sidecars }],
      report: () => {},
    });

    assert.equal(await readFile(path.join(assets.directory, 'migration-assets', 'lib', 'scene.en.srt'), 'utf8'), 'v2');
    await assert.rejects(
      readFile(path.join(assets.directory, 'migration-assets', 'lib', 'deleted.srt')),
      { code: 'ENOENT' },
    );
  } finally {
    try { await chmod(path.join(metadata, 'migration-assets', 'lib', 'scene.en.srt'), 0o600); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test('§5.8: changedRows retains field baseline on stream-index and pre-existing marker conflicts', () => {
  const retainedFields: Array<[string, string]> = [];
  const reported: Array<[string, string, string]> = [];
  const report: ExchangeReport = (status, _kind, id, field) => {
    reported.push([status, String(id), field]);
  };
  const key = 'item/11111111-1111-1111-1111-111111111111';
  const source: ExchangeRows = new Map([[key, {
    Streams: [{ StreamIndex: 0, StreamType: 2 }], // Jellyfin Subtitle at index 0
    IntroSkip: { StartTicks: '100', EndTicks: '200' },
  }]]);
  const target: ExchangeRows = new Map([[key, {
    Streams: [{ StreamIndex: 0, StreamType: 5 }], // Emby Attachment (target-only type) at index 0
    IntroSkip: { StartTicks: '300', EndTicks: '400' },
  }]]);
  const baseSource: ExchangeRows = new Map([[key, { Streams: [] }]]);
  const baseTarget: ExchangeRows = new Map([[key, { Streams: [{ StreamIndex: 0, StreamType: 5 }] }]]);

  [...changedRows(source, target, baseSource, baseTarget, report, {
    sourceType: 'jellyfin',
    retainFieldBaseline: (k, f) => retainedFields.push([k, f]),
  })];

  assert.ok(reported.some(([status, , field]) => status === 'conflict' && field === 'Streams'));
  assert.ok(retainedFields.some(([k, f]) => k === key && f === 'Streams'));
  assert.ok(reported.some(([status, , field]) => status === 'conflict' && field === 'IntroSkip'));
  assert.ok(retainedFields.some(([k, f]) => k === key && f === 'IntroSkip'));
});

test('§5.8: Intro Skipper matches D-format and N-format GUIDs consistently across SQLite tables', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE BaseItems(Id TEXT PRIMARY KEY);
      CREATE TABLE MediaSegments(Id TEXT PRIMARY KEY, ItemId TEXT, Type INTEGER, StartTicks INTEGER, EndTicks INTEGER, SegmentProviderId TEXT);
      ATTACH DATABASE ':memory:' AS skipper;
      CREATE TABLE skipper.Segments(Id TEXT PRIMARY KEY, ItemId TEXT, Type INTEGER, StartTicks INTEGER, EndTicks INTEGER, Source INTEGER, State INTEGER, ConfigHash TEXT, UpdatedAt TEXT);
      CREATE TABLE skipper.DisabledItems(ItemId TEXT PRIMARY KEY);
    `);
    const itemHyphen = '11111111-2222-3333-4444-555555555555';
    const itemNoHyphen = '11111111222233334444555555555555';
    const disabledHyphen = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const disabledNoHyphen = 'aaaaaaaabbbbccccddddeeeeeeeeeeee';
    const segId = '99999999-8888-7777-6666-555555555555';

    db.prepare('INSERT INTO BaseItems(Id) VALUES (?)').run(itemNoHyphen);
    db.prepare('INSERT INTO BaseItems(Id) VALUES (?)').run(disabledHyphen);
    db.prepare("INSERT INTO skipper.Segments VALUES (?, ?, 0, 10000000, 50000000, 1, 0, '', '')").run(segId, itemHyphen);
    db.prepare("INSERT INTO skipper.Segments VALUES (?, ?, 0, 10000000, 50000000, 1, 0, '', '')").run('88888888-7777-6666-5555-444444444444', disabledHyphen);
    db.prepare('INSERT INTO skipper.DisabledItems(ItemId) VALUES (?)').run(disabledNoHyphen);

    projectSkipper(db, 'v2', () => {});

    const projected = db.prepare('SELECT Id, ItemId, SegmentProviderId FROM MediaSegments').all();
    assert.equal(projected.length, 1, 'Enabled segment must project across hyphen/non-hyphen GUID formats while disabled episode is excluded');
    assert.equal(projected[0].ItemId, itemNoHyphen);
    assert.equal(projected[0].SegmentProviderId, skipperProvider);

    assert.equal(
      blocksSkipperAddition(db, 'v2', disabledHyphen, 5, { StartTicks: 10000000n, EndTicks: 50000000n }),
      true,
      'blocksSkipperAddition must match DisabledItems across D/N GUID spelling',
    );
  } finally {
    db.close();
  }
});
