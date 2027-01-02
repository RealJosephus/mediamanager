import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import type { ExchangeChange, ExchangeEndpoint, ExchangeReport, ExchangeRow, ExchangeStream, ExchangeStatus } from '../../src/migration/emby/exchange-contracts.js';
import type { ProviderConflict } from '../../src/migration/emby/provider-ids.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { queryPostgresSeriesEpisodePage } from '../../src/library/postgres-series-episodes-query.js';
import { queryPostgresItemPage } from '../../src/database/postgres-item-query.js';
import { LibraryConfigurationService } from '../../src/library/library-configuration-service.js';
import { dtoOptions, projectItem } from '../../src/library/dto.js';
import { mapRecord } from '../../src/library/records.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { exportCurrentSqlite, transferDatabase } from '../../src/migration/database-transfer.js';
import { searchHistoryClient, searchHistoryKey } from '../../src/sessions/search-history.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { jellyfinCatalog } from '../../src/migration/emby/catalog.js';
import { writeEmby } from '../../src/migration/emby/write-emby.js';
import { insert, writeJellyfin } from '../../src/migration/emby/write-jellyfin.js';
import { translatedRows } from '../../src/migration/emby/identities.js';
import { changesBetween } from '../../src/migration/emby/reconcile.js';
import { exchange, inspectEmby } from '../../src/migration/emby/exchange.js';
import { EmbyRecoveryRequired, stoppedEmbyReader } from '../../src/migration/emby/handoff.js';
import { embyLibraryMounts } from '../../src/migration/emby/mounts.js';
import { permissionNames } from '../../src/users/native.js';
import { exportedSubtitlePolicy } from '../../src/migration/emby/account-policy.js';
import { authenticatePassword } from '../../src/core/password.js';
import { projectStream } from '../../src/library/media-streams.js';
import { collectAssets, projectAssetRows } from '../../src/migration/emby/assets.js';
import { reviewedLibraries } from '../../src/migration/mounted-asset.js';
import { editObjectFields, fromBlob, toBlob } from '../../src/migration/emby/format.js';
import { inventory, mergeAssets } from '../../src/migration/emby/files.js';
import { readJellyfinLibraryOptions, reconcileJellyfinLibraryRemovals, writeJellyfinLibraryOptions } from '../../src/migration/emby/libraries.js';
import { markerProviderId, readMarkers, reserveChapterIndexes, writeMarker } from '../../src/migration/emby/chapter-markers.js';
import { exchangeFixture, exchangeId, stoppedEmby, withCatalog } from './emby-exchange-fixture.ts';

test('stopped Emby catalogs reject pending transactions on writable and read-only volumes', async t => {
  const permissions = process.platform !== 'win32' && process.getuid?.() !== 0;
  for (const readOnly of permissions ? [false, true] : [false]) {
    const fixture = await exchangeFixture(t);
    fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)').run(1, toBlob(exchangeId(1)),
      JSON.stringify({ Name: 'Owner', Policy: { IsAdministrator: true, IsDisabled: false } }));
    fixture.emby.exec("INSERT INTO ItemExtradataTypes VALUES(1,'LibraryOptions')");
    fixture.emby.prepare('INSERT INTO ItemExtradata VALUES(?,?,?)').run(1, 1, JSON.stringify({ PathInfos: [{ Path: '/films' }] }));
    const root = path.join(await fs.realpath(fixture.directory), 'readonly #1 %');
    await fs.rename(await stoppedEmby(fixture), root);
    const data = path.join(root, 'data');
    for (const name of ['library.db', 'users.db']) {
      const db = new DatabaseSync(path.join(data, name));
      try { assert.equal(db.prepare('PRAGMA journal_mode=WAL').get()!.journal_mode, 'wal'); }
      finally { db.close(); }
    }
    if (readOnly) await fs.chmod(data, 0o500);
    try {
      const before = await inventory(root);
      const reader = await stoppedEmbyReader(root);
      assert.ok(reader.library.endsWith('immutable=1'));
      assert.ok(reader.users.endsWith('immutable=1'));
      const inspection = await inspectEmby(root, true);
      assert.equal(inspection.embyAccounts?.[0]?.name, 'Owner');
      assert.deepEqual((await embyLibraryMounts(root)).mounts.map(row => row.identityRoot), ['/films']);
      await reader.verify();
      const after = await inventory(root);
      assert.deepEqual(after, before, 'inspection must not leave new WAL or shared memory files');
      for (const name of ['data/users.db', 'data/library.db']) assert.equal(after.members[name], before.members[name]);
      for (const suffix of ['users.db-wal', 'library.db-journal']) {
        if (readOnly) await fs.chmod(data, 0o700);
        const journal = path.join(data, suffix);
        await writeFile(journal, 'pending');
        if (readOnly) await fs.chmod(data, 0o500);
        await assert.rejects(reader.verify(), EmbyRecoveryRequired);
        await assert.rejects(inspectEmby(root, true), EmbyRecoveryRequired);
        await assert.rejects(embyLibraryMounts(root), EmbyRecoveryRequired);
        assert.equal(await readFile(journal, 'utf8'), 'pending');
        if (readOnly) await fs.chmod(data, 0o700);
        await fs.unlink(journal);
      }
      if (readOnly) await fs.chmod(data, 0o500);
      await reader.verify();
      if (readOnly) await fs.chmod(data, 0o700);
      // Existing clean side files belong to the native installation.
      // They may be retained by Emby even after a successful checkpoint.
      await writeFile(path.join(data, 'users.db-wal'), '');
      await writeFile(path.join(data, 'users.db-shm'), Buffer.alloc(32768, 0x7a));
      await assert.rejects(reader.verify(), EmbyRecoveryRequired);
      const clean = await stoppedEmbyReader(root);
      const retained = await inventory(root);
      assert.equal((await inspectEmby(root, true)).embyAccounts?.[0]?.name, 'Owner');
      assert.deepEqual(await inventory(root), retained);
      await clean.verify();
      const accounts = path.join(data, 'users.db');
      await fs.rename(accounts, accounts + '.previous');
      await fs.copyFile(accounts + '.previous', accounts);
      await assert.rejects(clean.verify(), EmbyRecoveryRequired);
    } finally { if (readOnly) await fs.chmod(data, 0o700); }
  }
});

test('only the untouched empty startup playlist root is absent from the Emby exchange', async t => {
  const { jellyfin, issues, readJellyfin } = await exchangeFixture(t);
  const root = exchangeId(1), folder = exchangeId(2), playlist = exchangeId(3);
  const defaults = { IsFolder: 1, IsInMixedFolder: 0, IsLocked: 0, IsMovie: 0, IsRepeat: 0, IsSeries: 0, IsVirtualItem: 0 };
  insert(jellyfin, 'BaseItems', { ...defaults, Id: root, Type: 'MediaBrowser.Controller.Entities.AggregateFolder', Name: 'root' });
  insert(jellyfin, 'BaseItems', { ...defaults, Id: folder, TopParentId: folder, ParentId: root, Name: 'Playlists',
    Path: '%AppDataPath%/playlists', Type: 'Emby.Server.Implementations.Playlists.PlaylistsFolder' });
  assert.ok(readJellyfin().rows.has('item/' + root));
  assert.equal(issues.length, 0);
  const rename = jellyfin.prepare('UPDATE BaseItems SET Name=?, Path=? WHERE Id=?');
  rename.run('Personal', '%AppDataPath%/playlists', folder);
  readJellyfin();
  assert.deepEqual(issues.shift()?.slice(0, 4), ['origin-only', 'item', folder, 'type']);
  rename.run('Playlists', '%AppDataPath%\\playlists', folder);
  readJellyfin();
  assert.equal(issues.length, 0);
  insert(jellyfin, 'BaseItems', { ...defaults, Id: playlist, ParentId: folder, Name: 'Favorites',
    Type: 'MediaBrowser.Controller.Playlists.Playlist' });
  assert.equal(readJellyfin().rows.get('item/' + playlist)?.Name, 'Favorites');
  assert.deepEqual(issues.shift()?.slice(0, 4), ['origin-only', 'item', folder, 'type']);
  assert.equal(jellyfin.prepare('SELECT count(*) AS n FROM BaseItems').get()?.n, 3);
});

test('Jellyfin imports reuse prepared SQLite statements across movies and relations', async t => {
  const fixture = await exchangeFixture(t);
  const put = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Overview) VALUES(?,?,5,?,?)');
  for (let id = 1; id <= 24; id++) put.run(id, toBlob(exchangeId(id)), 'Movie ' + id, 'Description ' + id);
  const source = fixture.readEmby(), target = fixture.readJellyfin();
  const prepared = new Map();
  const database = {
    exec: (sql: string) => fixture.jellyfin.exec(sql),
    prepare(sql: string) {
      prepared.set(sql, (prepared.get(sql) ?? 0) + 1);
      return fixture.jellyfin.prepare(sql);
    },
  };
  await writeJellyfin(database, changesBetween(source.rows, target.rows, new Map(), new Map(), fixture.report, { sourceType: 'emby' }),
    target, source, fixture.report);
  assert.deepEqual([...prepared].filter(([, calls]) => calls >= 24), [], 'repeated per-movie statement preparation');
  assert.equal(fixture.jellyfin.prepare("SELECT count(*) AS n FROM BaseItems WHERE Overview LIKE 'Description %'").get()!.n, 24);
});

test('Emby image records preserve ticks, opaque fields and ordering across path relocation, edits and a second import', async t => {
  const fixture = await exchangeFixture(t);
  const directory = path.join(fixture.directory, 'emby', 'metadata', 'films', 'ridge');
  const ticks = '638514387012345679';
  const entries = [
    path.join(directory, 'poster.jpg') + '*' + ticks + '*Primary*600*900*6*private*1*2*3*4',
    'future-image*123*FutureArt*20*25*4*private',
    '%MetadataPath%\\films\\ridge\\backdrop.jpg*' + ticks + '*Backdrop*1920*1080*null*left**',
    '%MetadataPath%/films/ridge/backdrop2.jpg*' + ticks + '*Backdrop*1280*720',
  ];
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Images) VALUES(1,?,5,?,?)')
    .run(toBlob(exchangeId(1)), 'Ridge walk', entries.join('|'));
  const original = await stoppedEmby(fixture);
  await mkdir(directory, { recursive: true });
  const sidecar = Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n<movie><title>Crête</title><private a="1" /></movie>\r\n');
  await writeFile(path.join(directory, 'movie.nfo'), sidecar);
  for (const name of ['poster.jpg', 'backdrop.jpg', 'backdrop2.jpg']) await writeFile(path.join(directory, name), name);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const imported = await step('import', original, 'initial');
  const mapped = (name: string) => path.join('%MetadataPath%', 'films', 'ridge', name);
  withCatalog(imported.output, 'jellyfin', db => {
    const records = db.prepare('SELECT * FROM BaseItemImageInfos ORDER BY rowid').all();
    assert.deepEqual(records.map(row => row.Path), ['poster.jpg', 'backdrop.jpg', 'backdrop2.jpg'].map(mapped));
    db.prepare('UPDATE BaseItemImageInfos SET Width=640 WHERE Path=?').run(mapped('poster.jpg'));
    db.prepare('UPDATE BaseItemImageInfos SET Height=1200 WHERE Path=?').run(mapped('backdrop.jpg'));
    db.prepare('UPDATE BaseItemImageInfos SET Width=1366 WHERE Path=?').run(mapped('backdrop2.jpg'));
  });
  const exported = await step('export', imported.output, 'edited', original);
  const images = (root: string) => withCatalog(root, 'emby', db => db.prepare('SELECT Images FROM MediaItems WHERE Id=1').get()?.Images);
  assert.equal(images(original), entries.join('|'));
  assert.equal(images(exported.output), [
    mapped('poster.jpg') + '*' + ticks + '*Primary*640*900*6*private*1*2*3*4',
    entries[1],
    mapped('backdrop.jpg') + '*' + ticks + '*Backdrop*1920*1200*null*left**',
    mapped('backdrop2.jpg') + '*' + ticks + '*Backdrop*1366*720',
  ].join('|'));
  const returned = await step('import', exported.output, 'returned', imported.output);
  assert.deepEqual(await readFile(path.join(returned.output, 'data/metadata/films/ridge/movie.nfo')), sidecar);
  withCatalog(returned.output, 'jellyfin', db => {
    const records = db.prepare('SELECT Width,Height FROM BaseItemImageInfos ORDER BY rowid').all();
    assert.deepEqual(records.map(row => [row.Width, row.Height]), [[640, 900], [1920, 1200], [1366, 720]]);
  });
});

test('chapter artwork survives a catalog round trip with distinct edits on each side and a precise native clock', async t => {
  const fixture = await exchangeFixture(t);
  const folder = path.join('films', 'ridge', 'chapters');
  const originalFolder = path.join(fixture.directory, 'emby', 'metadata', folder);
  const mapped = (name: string) => path.join('%MetadataPath%', folder, name);
  const first = await readFile(new URL('../images/fixtures/blending/grid.png', import.meta.url));
  const second = await readFile(new URL('../images/fixtures/blending/alpha.png', import.meta.url));
  assert.notDeepEqual(first, second);
  await mkdir(originalFolder, { recursive: true });
  await writeFile(path.join(originalFolder, 'first.png'), first);
  await writeFile(path.join(originalFolder, 'second.png'), second);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(1,?,5,?)').run(toBlob(exchangeId(1)), 'Ridge walk');
  fixture.emby.exec('ALTER TABLE Chapters3 ADD COLUMN PrivateImageId INTEGER');
  const chapter = fixture.emby.prepare('INSERT INTO Chapters3 VALUES(1,?,0,?,?,?,?,?)');
  chapter.run(0, 0, 'First snow', path.join(originalFolder, 'first.png'), 1704067200, 9007199254740993n);
  chapter.run(1, 1201234567, 'Ascent', '%MetadataPath%/films/ridge/chapters/second.png', 1704067201, 9007199254740995n);
  const original = await stoppedEmby(fixture);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const imported = await step('import', original, 'chapters-in');
  const read = (db: DatabaseSync) => db.prepare('SELECT * FROM Chapters ORDER BY ChapterIndex').all()
    .map(row => [row.ChapterIndex, row.StartPositionTicks, row.Name, row.ImagePath, row.ImageDateModified]);
  const precise = '2024-01-01 00:00:02.1234567';
  withCatalog(imported.output, 'jellyfin', db => {
    assert.deepEqual(read(db), [
      [0, 0, 'First snow', mapped('first.png'), '2024-01-01 00:00:00'],
      [1, 1201234567, 'Ascent', mapped('second.png'), '2024-01-01 00:00:01'],
    ]);
    db.prepare('UPDATE Chapters SET Name=?, ImagePath=?, ImageDateModified=? WHERE ChapterIndex=1')
      .run('Summit', mapped('new.jpg'), precise);
  });
  const replacement = await readFile(new URL('../images/fixtures/blending/grid.jpg', import.meta.url));
  await writeFile(path.join(imported.output, 'data/metadata', folder, 'new.jpg'), replacement);
  const exported = await step('export', imported.output, 'chapters-out', original);
  withCatalog(exported.output, 'emby', db => {
    const rows = db.prepare('SELECT * FROM Chapters3 ORDER BY ChapterIndex');
    rows.setReadBigInts(true);
    assert.deepEqual(rows.all().map(row => [row.Name, row.StartPositionTicks, row.ImagePath, row.ImageDateModified, row.PrivateImageId]), [
      ['First snow', 0n, mapped('first.png'), 1704067200n, 9007199254740993n],
      ['Summit', 1201234567n, mapped('new.jpg'), 1704067202n, 9007199254740995n],
    ]);
    db.prepare('UPDATE Chapters3 SET Name=? WHERE ChapterIndex=0').run('Valley');
  });
  assert.deepEqual(await readFile(path.join(exported.output, 'metadata', folder, 'new.jpg')), replacement);
  const returned = await step('import', exported.output, 'chapters-again', imported.output);
  assert.deepEqual(withCatalog(returned.output, 'jellyfin', read), [
    [0, 0, 'Valley', mapped('first.png'), '2024-01-01 00:00:00'],
    [1, 1201234567, 'Summit', mapped('new.jpg'), precise],
  ]);
  for (const [name, content] of [['first.png', first], ['new.jpg', replacement]] as const) {
    assert.deepEqual(await readFile(path.join(returned.output, 'data/metadata', folder, name)), content);
  }
  assert.deepEqual(await readFile(path.join(originalFolder, 'second.png')), second);
  assert.equal(withCatalog(original, 'emby', db => db.prepare('SELECT Name FROM Chapters3 WHERE ChapterIndex=1').get()?.Name), 'Ascent');
});

test('single-column Emby titles preserve spelling, automatic names and the separate manager key through stopped exchanges', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.exec('ALTER TABLE MediaItems ADD COLUMN SortIndexNumber INTEGER;' +
    'ALTER TABLE MediaItems ADD COLUMN SortParentIndexNumber INTEGER');
  const add = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,SortName,SortIndexNumber,SortParentIndexNumber) VALUES(?,?,5,?,?,7,2)');
  add.run(1, toBlob(exchangeId(1)), 'Ridge walk', 'Ete 02');
  add.run(2, toBlob(exchangeId(2)), 'Winter', 'Winter');
  const original = await stoppedEmby(fixture);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const native = (root: string) => withCatalog(root, 'emby', db =>
    db.prepare('SELECT Name,SortName,SortIndexNumber,SortParentIndexNumber FROM MediaItems ORDER BY Id').all()
      .map(row => [row.Name, row.SortName, row.SortIndexNumber, row.SortParentIndexNumber]));
  const imported = await step('import', original, 'initial');
  withCatalog(imported.output, 'jellyfin', db => {
    const read = db.prepare('SELECT SortName,ForcedSortName FROM BaseItems WHERE Name=?');
    assert.deepEqual({ ...read.get('Ridge walk') }, { SortName: 'Ete 02', ForcedSortName: 'Ete 02' });
    assert.deepEqual({ ...read.get('Winter') }, { SortName: 'Winter', ForcedSortName: null });
    db.exec("UPDATE BaseItems SET SortName='crete 03', ForcedSortName='Crête 03' WHERE Name='Ridge walk';" +
      "UPDATE BaseItems SET Name='Late winter', SortName='late winter' WHERE Name='Winter'");
  });
  const returned = await step('export', imported.output, 'edited', original);
  assert.deepEqual(native(returned.output), [['Ridge walk', 'Crête 03', 7, 2], ['Late winter', 'Late winter', 7, 2]]);
  assert.deepEqual(native(original), [['Ridge walk', 'Ete 02', 7, 2], ['Winter', 'Winter', 7, 2]]);
  const reimported = await step('import', returned.output, 'reimported');
  withCatalog(reimported.output, 'jellyfin', db => {
    const read = db.prepare('SELECT SortName,ForcedSortName FROM BaseItems WHERE Name=?');
    assert.deepEqual({ ...read.get('Ridge walk') }, { SortName: 'crete 03', ForcedSortName: 'Crête 03' });
    assert.deepEqual({ ...read.get('Late winter') }, { SortName: 'late winter', ForcedSortName: null });
    db.exec("UPDATE BaseItems SET SortName='ridge walk', ForcedSortName=NULL WHERE Name='Ridge walk'");
  });
  withCatalog(returned.output, 'emby', db => db.exec("UPDATE MediaItems SET Name='High trail' WHERE Id=1"));
  const cleared = await step('export', reimported.output, 'cleared', returned.output);
  assert.deepEqual(native(cleared.output)[0], ['High trail', 'High trail', 7, 2]);
  withCatalog(returned.output, 'emby', db => db.exec("UPDATE MediaItems SET SortName='CRETE 03' WHERE Id=1"));
  const conflict = await step('export', reimported.output, 'conflicting', returned.output);
  assert.ok(conflict.conflicts > 0);
  assert.deepEqual(native(conflict.output)[0], ['High trail', 'CRETE 03', 7, 2]);
  withCatalog(cleared.output, 'emby', db => db.exec("UPDATE MediaItems SET SortName='Neige' WHERE Id=2"));
  const fromNative = await step('import', cleared.output, 'native-edit');
  withCatalog(fromNative.output, 'jellyfin', db => {
    const read = db.prepare('SELECT SortName,ForcedSortName FROM BaseItems WHERE Name=?');
    assert.deepEqual({ ...read.get('Late winter') }, { SortName: 'Neige', ForcedSortName: 'Neige' });
  });
});

test('manual sort titles survive edits and clears independently of normalized sort keys', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.exec('ALTER TABLE MediaItems ADD COLUMN ForcedSortName TEXT');
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,SortName,ForcedSortName) VALUES(1,?,5,?,?,?)')
    .run(toBlob(exchangeId(1)), 'Ridge walk', 'ete 02', 'Été 02');
  const original = await stoppedEmby(fixture);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const inspect = (root: string, type: 'jellyfin' | 'emby') => withCatalog(root, type, db => {
    const table = type === 'emby' ? 'MediaItems' : 'BaseItems';
    const record = db.prepare('SELECT SortName,ForcedSortName FROM ' + table + " WHERE Name='Ridge walk'").get();
    assert.ok(record);
    return [record.SortName, record.ForcedSortName];
  });
  const imported = await step('import', original, 'initial');
  assert.deepEqual(inspect(imported.output, 'jellyfin'), ['ete 02', 'Été 02']);
  withCatalog(imported.output, 'jellyfin', db =>
    db.exec("UPDATE BaseItems SET SortName='crete 03', ForcedSortName='Crête 03' WHERE Name='Ridge walk'"));
  const returned = await step('export', imported.output, 'edited', original);
  assert.deepEqual(inspect(returned.output, 'emby'), ['crete 03', 'Crête 03']);
  assert.deepEqual(inspect(original, 'emby'), ['ete 02', 'Été 02']);
  withCatalog(returned.output, 'emby', db => db.exec("UPDATE MediaItems SET SortName='ridge walk', ForcedSortName=NULL WHERE Id=1"));
  const cleared = await step('import', returned.output, 'cleared');
  assert.deepEqual(inspect(cleared.output, 'jellyfin'), ['ridge walk', null]);
  // Both edits have the same normalized key. Comparing just that key
  // would incorrectly report success and erase one editor's spelling.
  withCatalog(cleared.output, 'jellyfin', db =>
    db.exec("UPDATE BaseItems SET SortName='ete', ForcedSortName='Été' WHERE Name='Ridge walk'"));
  withCatalog(returned.output, 'emby', db => db.exec("UPDATE MediaItems SET SortName='ete', ForcedSortName='ETE' WHERE Id=1"));
  const conflict = await step('export', cleared.output, 'conflicting', returned.output);
  assert.ok(conflict.conflicts > 0);
  assert.deepEqual(inspect(conflict.output, 'emby'), ['ete', 'ETE']);
  const receipt = JSON.parse(await readFile(conflict.report, 'utf8'));
  assert.ok(receipt.issues.some((issue: { status: string; field: string }) =>
    issue.status === 'conflict' && issue.field === 'ForcedSortName'));
});

test('an empty Jellyfin sort override uses the generated key on a catalog without a manual title column', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,SortName) VALUES(1,?,32,?,?)')
    .run(toBlob(exchangeId(1)), 'Folder view', 'old key');
  const original = await stoppedEmby(fixture);
  const imported = await exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({
    direction: 'import', source: original, output: path.join(fixture.directory, 'initial'),
  }));
  withCatalog(imported.output, 'jellyfin', db =>
    db.exec("UPDATE BaseItems SET SortName='folder view', ForcedSortName='' WHERE Name='Folder view'"));
  const returned = await exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({
    direction: 'export', source: imported.output, template: original, output: path.join(fixture.directory, 'auto'),
  }));
  assert.equal(returned.issues, 0);
  withCatalog(returned.output, 'emby', db => {
    assert.equal(db.prepare('SELECT SortName FROM MediaItems WHERE Id=1').get()?.SortName, 'folder view');
  });
  const again = await exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({
    direction: 'import', source: returned.output, output: path.join(fixture.directory, 'again'),
  }));
  assert.equal(again.changes, 0);
  withCatalog(again.output, 'jellyfin', db => {
    assert.equal(db.prepare("SELECT ForcedSortName FROM BaseItems WHERE Name='Folder view'").get()?.ForcedSortName, '');
  });
});

for (const shared of [false, true]) test('the global live TV label and key round trip with ' +
  (shared ? 'a shared title column' : 'an opaque ordering key'), async t => {
  const fixture = await exchangeFixture(t);
  if (shared) fixture.emby.exec('ALTER TABLE MediaItems ADD COLUMN SortIndexNumber INTEGER;' +
    'ALTER TABLE MediaItems ADD COLUMN SortParentIndexNumber INTEGER');
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,SortName,IsLocked) VALUES(1,?,32,?,?,0)')
    .run(toBlob(exchangeId(1)), 'Live TV', 'live tv');
  const original = await stoppedEmby(fixture);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const initial = await step('import', original, 'initial');
  withCatalog(initial.output, 'jellyfin', db => db.prepare(
    "UPDATE BaseItems SET Name=?,SortName=?,ForcedSortName=?,Path=?,Data=?,IsFolder=1,ParentId=NULL WHERE Name='Live TV'",
  ).run('Télévision', 'television', 'Télévision', '%MetadataPath%/views/livetv',
    JSON.stringify({ ViewType: 'livetv', DisplayParentId: '0'.repeat(32) })));
  const exported = await step('export', initial.output, 'returned', original);
  assert.equal(exported.issues, 0);
  withCatalog(exported.output, 'emby', db => {
    const row = db.prepare('SELECT Name,SortName FROM MediaItems WHERE Id=1').get();
    assert.equal(row?.Name, 'Télévision');
    assert.equal(row?.SortName, 'television');
  });
  const again = await step('import', exported.output, 'again');
  withCatalog(again.output, 'jellyfin', db => {
    const row = db.prepare("SELECT ForcedSortName FROM BaseItems WHERE Name='Télévision'").get();
    assert.equal(row?.ForcedSortName, 'Télévision');
  });
  for (const [scenario, title, sort, locked, view] of [
    ['explicit', 'My TV', 'my tv', 0, 'livetv'],
    ['locked', 'Télévision', 'television', 1, 'livetv'],
    ['another view', 'Télévision', 'television', 0, 'folders'],
    ['field lock', 'Télévision', 'television', 0, 'livetv'],
  ] as const) {
    withCatalog(initial.output, 'jellyfin', db => db.prepare(
      "UPDATE BaseItems SET IsLocked=?, ForcedSortName=?, SortName=?, Path=? WHERE Name='Télévision'",
    ).run(locked, title, sort, '%MetadataPath%/views/' + view));
    if (scenario === 'field lock') withCatalog(initial.output, 'jellyfin', db =>
      db.exec("INSERT INTO BaseItemMetadataFields(ItemId,Id) SELECT Id,0x454D0002 FROM BaseItems WHERE Name='Télévision'"));
    const guarded = await step('export', initial.output, scenario, original);
    if (shared) {
      assert.equal(guarded.issues, 0);
      assert.equal(withCatalog(guarded.output, 'emby', db =>
        db.prepare('SELECT SortName FROM MediaItems WHERE Id=1').get()?.SortName), title);
    } else assert.deepEqual(guarded.originOnlyCounts, { sortTitles: 2 });
  }
});

test('a target-only sort title stays pending and a competing key cannot overwrite half of it', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.exec('ALTER TABLE MediaItems ADD COLUMN forcedSortName TEXT');
  fixture.emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name,SortName) VALUES(1,?,5,'Ridge','ridge')").run(toBlob(exchangeId(1)));
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const original = await stoppedEmby(fixture);
  const imported = await step('import', original, 'initial');
  withCatalog(original, 'emby', db => db.exec("UPDATE MediaItems SET ForcedSortName='RIDGE' WHERE Id=1"));
  const pending = await step('export', imported.output, 'pending', original);
  assert.equal(pending.changes, 0);
  const synced = await step('import', pending.output, 'synced');
  withCatalog(synced.output, 'jellyfin', db => {
    assert.equal(db.prepare("SELECT ForcedSortName FROM BaseItems WHERE Name='Ridge'").get()?.ForcedSortName, 'RIDGE');
    db.exec("UPDATE BaseItems SET SortName='summit', ForcedSortName='Summit', Overview='Snow' WHERE Name='Ridge'");
  });
  withCatalog(pending.output, 'emby', db => db.exec("UPDATE MediaItems SET ForcedSortName='Rídge' WHERE Id=1"));
  const conflict = await step('export', synced.output, 'conflict', pending.output);
  assert.equal(conflict.conflicts, 1);
  withCatalog(conflict.output, 'emby', db => {
    assert.deepEqual({ ...db.prepare('SELECT SortName,forcedSortName AS ForcedSortName,Overview FROM MediaItems WHERE Id=1').get() },
      { SortName: 'ridge', ForcedSortName: 'Rídge', Overview: 'Snow' });
  });
  const unresolved = await step('import', conflict.output, 'unresolved');
  assert.equal(unresolved.conflicts, 1);
  withCatalog(unresolved.output, 'jellyfin', db => {
    assert.deepEqual({ ...db.prepare("SELECT SortName,ForcedSortName FROM BaseItems WHERE Name='Ridge'").get() },
      { SortName: 'summit', ForcedSortName: 'Summit' });
    db.exec("UPDATE BaseItems SET SortName='ridge', ForcedSortName='Rídge' WHERE Name='Ridge'");
  });
  const settled = await step('export', unresolved.output, 'settled');
  assert.equal(settled.conflicts, 0);
  assert.equal(settled.changes, 0);
});

test('a catalog without a manual sort column keeps its key and reports the unapplied title', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,SortName) VALUES(1,?,5,?,?)')
    .run(toBlob(exchangeId(1)), 'Ridge walk', 'ridge walk');
  const original = await stoppedEmby(fixture);
  const imported = await exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({
    direction: 'import', source: original, output: path.join(fixture.directory, 'initial'),
  }));
  withCatalog(imported.output, 'jellyfin', db =>
    db.exec("UPDATE BaseItems SET SortName='ete', ForcedSortName='Été' WHERE Name='Ridge walk'"));
  const exported = await exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({
    direction: 'export', source: imported.output, template: original, output: path.join(fixture.directory, 'unrepresentable'),
  }));
  const receipt = JSON.parse(await readFile(exported.report, 'utf8'));
  assert.ok(receipt.issues.some((issue: { status: string; field: string }) =>
    issue.status === 'origin-only' && issue.field === 'ForcedSortName'));
  assert.deepEqual(exported.originOnlyCounts, { sortTitles: 2 });
  assert.deepEqual(receipt.originOnlyCounts, exported.originOnlyCounts);
  withCatalog(exported.output, 'emby', db => {
    assert.equal(db.prepare('SELECT SortName FROM MediaItems WHERE Id=1').get()?.SortName, 'ridge walk');
  });
});

test('field locks exchange by name without erasing unrecognized native or Emby values', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,LockedFields) VALUES(1,?,5,?,?)')
    .run(toBlob(exchangeId(1)), 'Ridge walk', 'Name|CommunityRating|OriginalTitle|Tagline|PrivateMovieField');
  const original = await stoppedEmby(fixture);
  const step = (direction: 'import' | 'export', source: string, name: string, template?: string) =>
    exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const nativeFields = (root: string) => withCatalog(root, 'jellyfin', db =>
    db.prepare('SELECT Id FROM BaseItemMetadataFields ORDER BY Id').all().map(row => row.Id));
  const linkedFields = (root: string) => withCatalog(root, 'emby', db =>
    String(db.prepare('SELECT LockedFields FROM MediaItems WHERE Id=1').get()?.LockedFields).split('|').sort());
  const imported = await step('import', original, 'initial');
  assert.deepEqual(nativeFields(imported.output), [5, 0x454d0001, 0x454d0003, 0x454d0005]);
  withCatalog(imported.output, 'jellyfin', db => {
    db.prepare('DELETE FROM BaseItemMetadataFields WHERE Id=?').run(0x454d0001);
    const add = db.prepare('INSERT INTO BaseItemMetadataFields(ItemId,Id) SELECT Id,? FROM BaseItems');
    add.run(0x454d0002);
    add.run(41);
  });
  const exported = await step('export', imported.output, 'edited', original);
  assert.deepEqual(linkedFields(exported.output), ['CommunityRating', 'Name', 'PrivateMovieField', 'SortName', 'Tagline']);
  const receipt = JSON.parse(await readFile(exported.report, 'utf8'));
  assert.deepEqual(receipt.issueCounts, exported.issueCounts);
  assert.deepEqual(exported.originOnlyCounts, { fieldLocks: exported.issueCounts['origin-only'] });
  assert.deepEqual(receipt.originOnlyCounts, exported.originOnlyCounts);
  assert.ok(!JSON.stringify(exported).includes('PrivateMovieField'));
  for (const [status, count] of Object.entries(exported.issueCounts))
    assert.equal(count, receipt.issues.filter((issue: { status: string }) => issue.status === status).length);
  assert.equal(Object.values(exported.issueCounts).reduce((a, b) => a + b, 0), exported.issues);
  assert.ok(receipt.issues.some((issue: { status: string; field: string }) =>
    issue.status === 'origin-only' && issue.field === 'LockedFields'));
  withCatalog(exported.output, 'emby', db => db.exec("UPDATE MediaItems SET LockedFields='CriticRating|PrivateMovieField|Tags'"));
  const edited = await step('import', exported.output, 'replaced');
  assert.deepEqual(nativeFields(edited.output), [4, 41, 0x454d0004]);
  const returned = await step('export', edited.output, 'returned');
  assert.equal(returned.conflicts, 0);
  assert.deepEqual(linkedFields(returned.output), ['CriticRating', 'PrivateMovieField', 'Tags']);
});

test('sealed receipts carry target edits across both directions and keep divergent fields open until agreement', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name,Overview,Tagline) VALUES(1,?,5,'Movie','A','start')").run(toBlob(exchangeId(1)));
  const original = await stoppedEmby(fixture);
  const step = (direction: "import" | "export", source: string, name: string, template?: string) => exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const first = await step('import', original, 'initial');
  withCatalog(original, 'emby', (db) => db.exec("UPDATE MediaItems SET Overview='B'"));
  const outbound = await step('export', first.output, 'outbound', original);
  assert.equal(outbound.changes, 0);
  const inbound = await step('import', outbound.output, 'inbound');
  assert.equal(inbound.changes, 1);
  assert.equal(withCatalog(inbound.output, 'jellyfin', (db) => db.prepare('SELECT Overview FROM BaseItems').get()!.Overview), 'B');
  const repeated = await step('export', inbound.output, 'repeated');
  assert.equal(repeated.changes, 0);
  assert.equal((await step('import', repeated.output, 'replayed')).changes, 0);
  withCatalog(inbound.output, 'jellyfin', (db) => db.exec("UPDATE BaseItems SET Name='manager edit', Tagline='manager tagline'"));
  withCatalog(repeated.output, 'emby', (db) => db.exec("UPDATE MediaItems SET Overview='C', Tagline='Emby tagline'"));
  const conflicting = await step('import', repeated.output, 'conflicting', inbound.output);
  const returning = await step('export', conflicting.output, 'returning');
  for (const [result, type, table, tagline] of [[conflicting, 'jellyfin', 'BaseItems', 'manager tagline'], [returning, 'emby', 'MediaItems', 'Emby tagline']] satisfies [unknown, unknown, unknown, unknown][]) {
    assert.deepEqual(withCatalog(result.output, type, (db) => ({ ...db.prepare(`SELECT Name, Overview, Tagline FROM ${table}`).get() })),
      { Name: 'manager edit', Overview: 'C', Tagline: tagline });
    const report = JSON.parse(await readFile(result.report, 'utf8'));
    assert.deepEqual(report.issues.filter((i: { status: string }) => i.status === 'conflict').map((i: { field: unknown }) => i.field), ['Tagline']);
  }
  withCatalog(returning.output, 'emby', (db) => db.exec("UPDATE MediaItems SET Tagline='manager tagline'"));
  const resolved = await step('import', returning.output, 'resolved');
  assert.equal(resolved.changes, 0);
  assert.equal(resolved.conflicts, 0);
});

test('a Jellyfin shortcut leaves an Emby playlist edit pending until the shortcut is removed', async t => {
  const fixture = await exchangeFixture(t);
  const add = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,?,?)');
  for (const [id, type] of [[1, 16], [2, 5], [3, 5]] satisfies [unknown, unknown][]) add.run(id, toBlob(exchangeId(id)), type, 'Item ' + id);
  const step = (direction: "import" | "export", source: string, name: string, template?: string) => exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name), template }));
  const initial = await step('import', await stoppedEmby(fixture), 'initial');
  const origin = await step('export', initial.output, 'origin');
  withCatalog(origin.output, 'emby', (db) => db.exec('INSERT INTO ListItems(ListId,ListItemId,ListItemOrder) VALUES(1,2,0)'));
  withCatalog(initial.output, 'jellyfin', (db) => db.prepare('INSERT INTO LinkedChildren(ParentId,ChildId,SortOrder,ChildType) VALUES(?,?,0,1)')
    .run(exchangeId(1), exchangeId(3)));
  const blocked = await step('import', origin.output, 'blocked', initial.output);
  assert.ok((JSON.parse(await readFile(blocked.report, 'utf8'))).issues.some((issue: { status: string; field: string }) => issue.status === 'conflict' && issue.field === 'Members'));
  withCatalog(blocked.output, 'jellyfin', (db) => db.exec('DELETE FROM LinkedChildren WHERE ChildType<>0'));
  const returned = await step('export', blocked.output, 'returned');
  const retry = await step('import', returned.output, 'retry');
  assert.deepEqual(withCatalog(retry.output, 'jellyfin', (db) => db.prepare('SELECT ChildId FROM LinkedChildren WHERE ParentId=? AND ChildType=0')
    .all(exchangeId(1)).map((row) => row.ChildId)), [exchangeId(2)]);
});

test('cast edits preserve peer-exclusive credit types and positions in both directions', async t => {
  const fixture = await exchangeFixture(t);
  const add = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,?,?)');
  for (const [id, type, name] of [[1, 5, 'Movie'], [2, 23, 'Actor'], [3, 23, 'Opaque credit']] satisfies [unknown, unknown, unknown][]) {
    add.run(id, toBlob(exchangeId(id)), type, name);
  }
  fixture.emby.exec("INSERT INTO ItemPeople2 VALUES(1,2,0,'Before',0),(1,3,41,'Emby only',1)");
  const step = (direction: "import" | "export", source: string, name: string) => exchange(testDouble<NonNullable<Parameters<typeof exchange>[0]>>({ direction, source, output: path.join(fixture.directory, name) }));
  const initial = await step('import', await stoppedEmby(fixture), 'people-import');
  assert.ok((JSON.parse(await readFile(initial.report, 'utf8'))).issues.some((issue: { status: string; field: string; reason: { includes: (arg: string) => unknown } }) => issue.status === 'origin-only'
    && issue.field === 'People' && issue.reason.includes('41')));
  withCatalog(initial.output, 'jellyfin', (db) => {
    db.exec("UPDATE PeopleBaseItemMap SET Role='Manager edit' WHERE Role='Before'");
    db.prepare("INSERT INTO Peoples(Id,Name,PersonType) VALUES(?,'Writer','Author')").run(exchangeId(4));
    db.prepare("INSERT INTO PeopleBaseItemMap(ItemId,PeopleId,Role,ListOrder,SortOrder) SELECT Id,?,'Jellyfin only',1,7 FROM BaseItems WHERE Name='Movie'").run(exchangeId(4));
  });
  const outbound = await step('export', initial.output, 'people-export');
  withCatalog(outbound.output, 'emby', (db) => {
    assert.deepEqual(db.prepare('SELECT PersonType,Role,ListOrder FROM ItemPeople2 ORDER BY ListOrder').all().map((row) => Object.values(row)),
      [[0, 'Manager edit', 0], [41, 'Emby only', 1]]);
    db.exec("UPDATE ItemPeople2 SET Role='Emby edit' WHERE PersonType=0");
  });
  const returned = await step('import', outbound.output, 'people-return');
  const credits = withCatalog(returned.output, 'jellyfin', (db) => db.prepare(`SELECT p.PersonType,m.Role,m.ListOrder,m.SortOrder
    FROM PeopleBaseItemMap m JOIN Peoples p ON p.Id=m.PeopleId ORDER BY m.ListOrder`).all().map((row) => Object.values(row)));
  assert.deepEqual(credits, [['Actor', 'Emby edit', 0, 0], ['Author', 'Jellyfin only', 1, 7]]);
});

test('an Emby-only playlist protects referenced items until its membership is removed', async t => {
  const { emby, readEmby, report, directory, issues } = await exchangeFixture(t);
  const add = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,?,?)');
  for (const [id, type] of [[1, 16], [2, 5], [3, 5]] satisfies [unknown, unknown][]) add.run(id, toBlob(exchangeId(id)), type, 'Item ' + id);
  emby.exec('INSERT INTO ListItems(ListId,ListItemId,ListItemOrder) VALUES(1,2,0)');
  const changes = [2, 3].map(id => ({ key: 'item/' + exchangeId(id), value: null, fields: [] }));
  const retained: string[] = [];
  const write = () => writeEmby(emby, changes, readEmby(), { rows: new Map() }, report, directory, { retainRowBaseline: key => retained.push(key) });
  await write();
  assert.deepEqual(emby.prepare('SELECT Id FROM MediaItems ORDER BY Id').all().map(row => row.Id), [1, 2]);
  assert.deepEqual(retained, ['item/' + exchangeId(2)]);
  assert.ok(issues.some(([status,, id, field]) => status === 'conflict' && id === exchangeId(2) && field === 'deletion'));
  assert.equal(emby.prepare('SELECT ListItemId FROM ListItems').get()!.ListItemId, 2);
  emby.exec('UPDATE ListItems SET ListId=NULL');
  retained.length = 0;
  issues.length = 0;
  await write();
  assert.deepEqual(retained, ['item/' + exchangeId(2)]);
  assert.ok(issues.some(([status,, id, field]) => status === 'conflict' && id === exchangeId(2) && field === 'deletion'));
  assert.deepEqual({ ...emby.prepare('SELECT ListId,ListItemId FROM ListItems').get() }, { ListId: null, ListItemId: 2 });
  emby.exec('DELETE FROM ListItems');
  await write();
  assert.deepEqual(emby.prepare('SELECT Id FROM MediaItems').all().map(row => row.Id), [1]);
});

test('resumed administrator imports verify the account identity and original password before publication', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)').run(1, toBlob(exchangeId(1)), '{"Name":"Alice"}');
  const source = await stoppedEmby(fixture), adminPassword = 'original credential';
  const interrupt = () => { throw new Error('test interruption'); };
  const output = path.join(fixture.directory, 'manager');
  const args = { direction: 'import' as const, source, output, adminUser: 'alice', adminPassword };
  await assert.rejects(exchange({ ...args, afterDatabaseCommit: interrupt }), /test interruption/u);
  const work = (await readdir(fixture.directory, { withFileTypes: true })).find(entry => entry.isDirectory() && entry.name.startsWith('.mm-exchange-'));
  assert.ok(work);
  const filename = path.join(fixture.directory, work.name, 'ready.json');
  const original = await readFile(filename, 'utf8');
  const saved = JSON.parse(original);
  assert.equal(typeof saved.createdAdminId, 'string');
  assert.equal(typeof saved.operationId, 'string');
  for (const field of ['createdAdminId', 'operationId']) {
    const incomplete = { ...saved };
    delete incomplete[field];
    await writeFile(filename, JSON.stringify(incomplete));
    await assert.rejects(exchange(args), /Invalid prepared migration record/u);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  }
  await writeFile(filename, original);
  await assert.rejects(exchange({ ...args, adminPassword: 'a different credential' }), /password differs from the prepared migration/u);
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  await exchange(args);
  const user = withCatalog(output, 'jellyfin', db => db.prepare('SELECT Username,Password FROM Users').get());
  await authenticatePassword('Alice', adminPassword, user);
});

test('a transferable local administrator keeps the Emby login across an interrupted publication', async t => {
  const fixture = await exchangeFixture(t);
  const put = fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  const password = 'Original 本地 🎬', Password = createHash('sha1').update(password).digest('hex');
  for (const [i, policy] of [
    { EnableRemoteAccess: true, EnablePublicSharing: false }, { IsDisabled: true }, { IsAdministrator: false }, { LockedOutDate: 123 },
    { AuthenticationProviderId: 'external' }, { EnableAllDevices: false }, { AccessSchedules: [{ DayOfWeek: 'Monday', StartHour: 1, EndHour: 2 }] },
  ].entries()) put.run(i + 1, toBlob(exchangeId(i + 1)), JSON.stringify({
    Name: 'Local' + i, Password, Policy: { IsDisabled: false, IsAdministrator: true, ...policy },
  }));
  const source = await stoppedEmby(fixture), output = path.join(fixture.directory, 'manager');
  const args = { direction: 'import' as const, source, output, adminUser: 'local0' };
  for (const reviewedAdministrators of [[], [{ id: exchangeId(1), name: 'Different' }],
    [{ id: exchangeId(1), name: 'Local0' }, { id: exchangeId(2), name: 'Local1' }]]) {
    await assert.rejects(exchange({ ...args, reviewedAdministrators }), /changed since review/);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  }
  for (let index = 1; index <= 6; index++) {
    await assert.rejects(exchange({ ...args, adminUser: 'local' + index }), /cannot be transferred/);
    if (index <= 3) await assert.rejects(exchange({ ...args, adminUser: 'local' + index, adminPassword: 'new test password' }),
      /active Emby administrator/);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  }
  await assert.rejects(exchange({ ...args, afterDatabaseCommit() { throw new Error('test interruption'); } }), /test interruption/);
  await assert.rejects(exchange({ ...args, adminPassword: password }), /different inputs/);
  await assert.rejects(exchange({ ...args, adminUser: 'local2' }), /different inputs/);
  await exchange(args);
  withCatalog(output, 'jellyfin', db => {
    const granted = db.prepare('SELECT Value FROM Permissions WHERE UserId=(SELECT Id FROM Users WHERE Username=?) AND Kind=?');
    assert.equal(Number(granted.get('Local0', permissionNames.indexOf('EnableRemoteAccess'))?.Value), 1);
    assert.equal(Number(granted.get('Local0', permissionNames.indexOf('EnablePublicSharing'))?.Value), 0);
  });
  assert.match(await fs.readFile(path.join(output, 'config/network.xml'), 'utf8'), /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  const user = withCatalog(output, 'jellyfin', db => db.prepare("SELECT Username,Password FROM Users WHERE Username='Local0'").get());
  assert.ok(user);
  assert.notEqual(user.Password, Password);
  await authenticatePassword('Local0', password, user);
});

test('new accounts carry explicit Emby subtitle grants without acquiring native upload or administration', async t => {
  const fixture = await exchangeFixture(t);
  const put = fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  const full = { EnableSubtitleDownloading: true, EnableSubtitleManagement: true };
  const alias = exchangeId(7).replaceAll('-', '');
  for (const [i, Name] of ['Owner', 'Modern', 'Legacy', 'Duplicates', 'Inline', 'FormerAdmin', 'Shared', alias].entries()) {
    put.run(i + 1, toBlob(exchangeId(i + 1)), JSON.stringify({ Name, UsesIdForConfigurationPath: Name === 'Modern' || Name === 'Shared',
      Policy: { ...full, IsAdministrator: Name === 'FormerAdmin' || Name === 'Owner' } }));
  }
  const source = await stoppedEmby(fixture);
  const download = '<EnableSubtitleDownloading>true</EnableSubtitleDownloading>';
  const remove = '<EnableSubtitleManagement>true</EnableSubtitleManagement>';
  for (const [name, xml] of [[exchangeId(2).replaceAll('-', ''), download], ['Legacy', remove], ['Duplicates', download + download], [alias, remove]] as const) {
    const user = path.join(source, 'config', 'users', name);
    await fs.mkdir(user, { recursive: true });
    await fs.writeFile(path.join(user, 'policy.xml'), '<UserPolicy>' + xml + '</UserPolicy>');
  }
  const output = path.join(fixture.directory, 'manager');
  await exchange({ direction: 'import', source, output, adminUser: 'Owner', adminPassword: 'new test password' });
  const grants = withCatalog(output, 'jellyfin', db => {
    const accounts = db.prepare('SELECT Id, Username FROM Users ORDER BY Username').all();
    const permission = db.prepare('SELECT Value FROM Permissions WHERE UserId=? AND Kind=?');
    const saved = new Map<string, ReturnType<typeof exportedSubtitlePolicy>>();
    for (const user of accounts) {
      const read = (key: typeof permissionNames[number]) => permission.get(user.Id, permissionNames.indexOf(key))?.Value;
      assert.equal(read('EnableSubtitleManagement'), 0);
      assert.equal(read('IsAdministrator'), Number(user.Username === 'Owner'));
      assert.equal(read('IsDisabled'), Number(user.Username !== 'Owner'));
      saved.set(String(user.Username), exportedSubtitlePolicy(db, String(user.Id)));
    }
    return saved;
  });
  assert.deepEqual(grants.get('Modern'), { download: true, remove: false });
  assert.deepEqual(grants.get('Legacy'), { download: false, remove: true });
  assert.deepEqual(grants.get('Inline'), { download: true, remove: true });
  for (const name of ['Owner', 'FormerAdmin', 'Duplicates', 'Shared', alias]) assert.deepEqual(grants.get(name), { download: false, remove: false });

  const target = await exchangeFixture(t);
  const rows = new Map<string, ExchangeRow>([['user/' + exchangeId(9), { Username: 'Reissued' }]]);
  const changes = [...rows].map(([key, value]) => ({ key, value, fields: ['Username'] }));
  await writeEmby(target.emby, changes, target.readEmby(), { rows }, target.report, target.directory, {
    subtitleGrants: () => grants.get('Legacy'),
  });
  const user = path.join(target.directory, 'config', 'users', exchangeId(9).replaceAll('-', ''), 'policy.xml');
  const xml = await fs.readFile(user, 'utf8');
  assert.ok(xml.includes('<IsDisabled>true</IsDisabled>') && xml.includes('<IsAdministrator>false</IsAdministrator>'));
  assert.ok(xml.includes(remove) && xml.includes('<EnableSubtitleDownloading>false</EnableSubtitleDownloading>'));
});

test('a fresh import keeps the source name and locales without importing network access or setup state', async t => {
  const fixture = await exchangeFixture(t), source = await stoppedEmby(fixture);
  const output = path.join(fixture.directory, 'localized');
  await mkdir(path.join(source, 'config'));
  const file = path.join(source, 'config/system.xml');
  const original = '<ServerConfiguration><ServerName>家 &amp; 电影 &lt;1&gt;</ServerName><UICulture>zh-CN</UICulture>' +
    '<MetadataCountryCode>JP</MetadataCountryCode><PreferredMetadataLanguage>ja</PreferredMetadataLanguage>' +
    '<EnableRemoteAccess>true</EnableRemoteAccess><IsStartupWizardCompleted>true</IsStartupWizardCompleted>' +
    '<HttpServerPortNumber>1234</HttpServerPortNumber><PrivateSetting>private</PrivateSetting></ServerConfiguration>';
  await writeFile(file, original);
  await exchange({ direction: 'import', source, output });
  const system = await readFile(path.join(output, 'config/system.xml'), 'utf8');
  const network = await readFile(path.join(output, 'config/network.xml'), 'utf8');
  assert.ok(system.includes('<ServerName>家 &amp; 电影 &lt;1&gt;</ServerName>'));
  assert.ok(system.includes('<UICulture>zh-CN</UICulture>'));
  assert.ok(system.includes('<MetadataCountryCode>JP</MetadataCountryCode>'));
  assert.ok(system.includes('<PreferredMetadataLanguage>ja</PreferredMetadataLanguage>'));
  assert.ok(system.includes('<IsStartupWizardCompleted>false</IsStartupWizardCompleted>'));
  assert.ok(network.includes('<EnableRemoteAccess>false</EnableRemoteAccess>'));
  assert.doesNotMatch(system + network, /PrivateSetting|1234/);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('an empty Emby server still needs an owner and a stopped template retains its startup settings', async t => {
  const fixture = await exchangeFixture(t), source = await stoppedEmby(fixture);
  const template = path.join(fixture.directory, 'template'), output = path.join(fixture.directory, 'copy');
  await exchange({ direction: 'import', source, output: template });
  const settings = 'config/system.xml';
  const fresh = await readFile(path.join(template, settings), 'utf8');
  assert.match(fresh, /<IsStartupWizardCompleted>false<\/IsStartupWizardCompleted>/);
  const customized = fresh.replace('MediaManager', 'Trusted template');
  await writeFile(path.join(template, settings), customized);
  await exchange({ direction: 'import', source, template, output });
  assert.equal(await readFile(path.join(output, settings), 'utf8'), customized);
});

test('first import selects one administrator by normalized login and publishes no instance for invalid choices', async t => {
  const fixture = await exchangeFixture(t);
  const put = fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  for (const [id, name] of [[1, 'Alice'], [2, 'Bob']] satisfies [unknown, unknown][]) put.run(id, toBlob(exchangeId(id)), JSON.stringify({ Name: name }));
  const source = await stoppedEmby(fixture), output = path.join(fixture.directory, 'manager');
  const run = (adminUser?: string) => exchange({ direction: 'import', source, output, adminUser, adminPassword: adminUser && 'bootstrap password' });
  await assert.rejects(run(), /requires --admin-user/u);
  await assert.rejects(run('missing'), /matched 0/u);
  const accounts = new DatabaseSync(path.join(source, 'data/users.db'));
  try {
    accounts.prepare('UPDATE LocalUsersv2 SET data=? WHERE Id=2').run('{"Name":"ALICE"}');
    await assert.rejects(run('Alice'), /matched 2/u);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
    accounts.prepare('UPDATE LocalUsersv2 SET data=? WHERE Id=2').run('{"Name":"Bob"}');
  } finally { accounts.close(); }
  await run('alice');
  const users = withCatalog(output, 'jellyfin', (db) => db.prepare(`SELECT Username, Password, admin.Value AS admin, disabled.Value AS disabled
    FROM Users u JOIN Permissions admin ON admin.UserId=u.Id AND admin.Kind=?
    JOIN Permissions disabled ON disabled.UserId=u.Id AND disabled.Kind=? ORDER BY Username`)
    .all(permissionNames.indexOf('IsAdministrator'), permissionNames.indexOf('IsDisabled')));
  assert.deepEqual(users.map((u) => [u.Username, u.admin, u.disabled]), [['Alice', 1, 0], ['Bob', 0, 1]]);
  assert.deepEqual(await authenticatePassword('Alice', 'bootstrap password', users[0]), { Username: 'Alice' });
});

test('subtitle hearing impairment survives native catalogs, both writers and the media stream DTO', async t => {
  const { emby, jellyfin, readEmby, readJellyfin, applyToJellyfin, directory, report } = await exchangeFixture(t);
  const id = exchangeId(1), key = 'item/' + id;
  emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name) VALUES(1,?,5,'Movie')").run(toBlob(id));
  emby.exec("ALTER TABLE MediaStreams2 ADD StreamType INTEGER; ALTER TABLE MediaStreams2 ADD Title TEXT; ALTER TABLE MediaStreams2 ADD IsHearingImpaired INTEGER; INSERT INTO MediaStreams2 VALUES(1,0,3,'Captions',1)");
  const source = readEmby();
  assert.equal(source.rows.get(key)!.Streams![0].IsHearingImpaired, 1);
  await applyToJellyfin(source, readJellyfin());
  const first = readJellyfin();
  const dto = () => {
    const row = requireFixture(jellyfin.prepare('SELECT * FROM MediaStreamInfos').get(), 'stored subtitle stream');
    const { StreamIndex, StreamType, IsHearingImpaired } = row;
    assert.ok(typeof StreamIndex === 'number' && typeof StreamType === 'number');
    assert.ok(IsHearingImpaired === 0 || IsHearingImpaired === 1);
    return projectStream({ ...row, StreamIndex, StreamType, IsHearingImpaired });
  };
  assert.equal(dto().Type, 'Subtitle');
  assert.equal(dto().IsHearingImpaired, true);
  jellyfin.exec('UPDATE MediaStreamInfos SET IsHearingImpaired=0');
  const edited = readJellyfin();
  await writeEmby(emby, changesBetween(edited.rows, source.rows, first.rows, source.rows, report, { sourceType: 'jellyfin' }), source, edited, report, directory);
  assert.equal(readEmby().rows.get(key)!.Streams![0].IsHearingImpaired, 0);
  assert.equal(dto().IsHearingImpaired, false);
  emby.exec('ALTER TABLE MediaStreams2 DROP COLUMN IsHearingImpaired');
  const old = readEmby();
  assert.equal(Object.hasOwn(old.rows.get(key)!.Streams![0], 'IsHearingImpaired'), false);
  jellyfin.exec('UPDATE MediaStreamInfos SET IsHearingImpaired=1');
  const target = readJellyfin();
  emby.exec("UPDATE MediaStreams2 SET Title='Legacy edit'");
  await applyToJellyfin(readEmby(), target, old.rows, target.rows);
  assert.equal(dto().Title, 'Legacy edit');
  assert.equal(dto().IsHearingImpaired, true);
});

test('new and existing Emby by-name rows use the native folder discriminator in PostgreSQL', async t => {
  const fixture = await exchangeFixture(t);
  const { emby, jellyfin, readEmby, readJellyfin, applyToJellyfin } = fixture;
  const put = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,ParentId) VALUES(?,?,?,?,?)');
  const byName = [[13, 'MusicArtist'], [14, 'MusicGenre'], [21, 'Genre'], [23, 'Person'], [29, 'Studio']] satisfies [unknown, unknown][];
  for (const [type, name] of byName) put.run(type, toBlob(exchangeId(type)), type, name, null);
  put.run(3, toBlob(exchangeId(3)), 3, 'Music', null);
  put.run(113, toBlob(exchangeId(113)), 13, 'Artist directory', 3);
  const source = readEmby();
  await applyToJellyfin(source, readJellyfin());
  const priorTarget = readJellyfin();
  const folders = () => jellyfin.prepare('SELECT Name FROM BaseItems WHERE IsFolder=1 ORDER BY Name').all().map(row => row.Name);
  assert.deepEqual(folders(), ['Artist directory', 'Music']);

  // Reapplying an unchanged source keeps the native folder projection.
  await applyToJellyfin(source, readJellyfin(), source.rows, priorTarget.rows);
  assert.deepEqual(folders(), ['Artist directory', 'Music']);
  emby.exec('UPDATE MediaItems SET ParentId=3 WHERE Id=13; UPDATE MediaItems SET ParentId=NULL WHERE Id=113');
  await applyToJellyfin(readEmby(), readJellyfin(), source.rows, priorTarget.rows);
  assert.deepEqual(folders(), ['Music', 'MusicArtist']);
  fixture.closeJellyfin();

  const origin = 'emby:folder-fixture';
  const database = await createPostgresTestDatabase(t, 'emby_folders');
  const sqlite = new SqliteDatabase(fixture.filename, { readOnly: true });
  try {
    await transferDatabase(sqlite, database, { instanceBinding: { serverId: exchangeId(1).replaceAll('-', ''),
      originIdentityDigest: createHash('sha256').update(origin).digest('hex') } });
  } finally { sqlite.close(); }
  const filtered = async (isfolder: boolean) => (await database.withConnection(db => queryPostgresItemPage(db, { isfolder })))
    .rows.map(row => row.Name).sort();
  const nonFolders = ['Artist directory', 'Genre', 'MusicGenre', 'Person', 'Studio'];
  assert.deepEqual(await filtered(true), ['Music', 'MusicArtist']);
  assert.deepEqual(await filtered(false), nonFolders);

});

test('Emby reclassification keeps an item GUID and updates its PostgreSQL media type', async t => {
  const fixture = await exchangeFixture(t);
  const { emby, jellyfin, readEmby, readJellyfin, applyToJellyfin } = fixture;
  const id = exchangeId(12);
  emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,5,?)').run(12, toBlob(id), 'Reclassified');
  const before = readEmby();
  await applyToJellyfin(before, readJellyfin());
  const target = readJellyfin();
  assert.equal(jellyfin.prepare('SELECT MediaType FROM BaseItems WHERE Id=?').get(id)!.MediaType, 'Video');
  emby.exec('UPDATE MediaItems SET type=11 WHERE Id=12');
  await applyToJellyfin(readEmby(), target, before.rows, target.rows);
  const row = jellyfin.prepare('SELECT Type, MediaType FROM BaseItems WHERE Id=?').get(id);
  assert.equal(row!.Type, 'MediaBrowser.Controller.Entities.Audio.Audio');
  assert.equal(row!.MediaType, 'Audio');
  fixture.closeJellyfin();
  const database = await createPostgresTestDatabase(t, 'emby_media_type');
  const sqlite = new SqliteDatabase(fixture.filename, { readOnly: true });
  try {
    await transferDatabase(sqlite, database, { instanceBinding: { serverId: exchangeId(1).replaceAll('-', ''), originIdentityDigest: 'a'.repeat(64) } });
  } finally { sqlite.close(); }
  const filter = (mediatypes: readonly string[] | null) => queryPostgresItemPage(database, { mediatypes });
  assert.deepEqual((await filter(['Audio'])).rows.map(row => row.Id), [id]);
  assert.deepEqual((await filter(['Video'])).rows, []);
});

test('an Emby virtual library deletion retires its configuration and preserves independently edited libraries', async t => {
  const fixture = await exchangeFixture(t);
  const { emby, jellyfin, directory, readEmby, readJellyfin, applyToJellyfin, report } = fixture;
  const instance = path.join(directory, 'target'), programDataPath = path.join(instance, 'data');
  const configured = path.join(programDataPath, 'root', 'default'), origin = path.join(directory, 'source');
  const names = ['Archived', 'Edited Options', 'Edited Row', 'Referenced Library'];
  const destinations = names.map(name => path.join(configured, name));
  for (const [index, name] of names.entries()) {
    const destination = destinations[index];
    emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Path) VALUES(?,?,4,?,?)')
      .run(index + 1, toBlob(exchangeId(index + 1)), name, destination);
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, 'options.xml'), '<LibraryOptions/>');
    await writeFile(path.join(destination, 'media.mblink'), '/owned/' + name);
  }
  const source = readEmby();
  await applyToJellyfin(source, readJellyfin());
  const baseline = await inventory(configured);
  const priorTarget = readJellyfin();
  await readJellyfinLibraryOptions(priorTarget, instance);

  // A stale source directory cannot resurrect the removed library on publish.
  await mkdir(path.join(origin, 'Archived'), { recursive: true });
  await writeFile(path.join(origin, 'Archived', 'old.mblink'), '/stale');
  const editedOptions = '<LibraryOptions><IndependentField>keep me</IndependentField></LibraryOptions>';
  await writeFile(path.join(destinations[1], 'options.xml'), editedOptions);
  jellyfin.prepare('UPDATE BaseItems SET Name=? WHERE Id=?').run('Independently renamed', exchangeId(3));
  jellyfin.prepare('INSERT INTO LinkedChildren(ParentId,ChildId,SortOrder,ChildType) VALUES(?,?,0,0)').run(exchangeId(3), exchangeId(4));
  emby.exec('DELETE FROM MediaItems');
  const afterSource = readEmby(), target = readJellyfin();
  await readJellyfinLibraryOptions(target, instance);
  const changes = changesBetween(afterSource.rows, target.rows, source.rows, priorTarget.rows, report, { sourceType: 'emby' });
  const removals = await reconcileJellyfinLibraryRemovals(changes, instance, {
    sourceRows: afterSource.rows, targetRows: target.rows, previousSource: source.rows, previousTargetAssets: baseline, report,
  });
  const reconciledChanges = [...removals.changes];
  assert.deepEqual(reconciledChanges.filter(change => !change.value).map(change => change.key), [1, 4].map(id => 'item/' + exchangeId(id)));
  jellyfin.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
  await writeJellyfin(jellyfin, reconciledChanges, target, afterSource, report);
  await writeJellyfinLibraryOptions(reconciledChanges, instance, report);
  jellyfin.exec('COMMIT');
  await removals.removeDeletedLibraries(readJellyfin().rows);
  await mergeAssets(origin, configured, baseline, baseline, report, {
    include: name => !removals.excludedDirectories.has(name.split('/')[0]) && !/^[^/]+\/options\.xml$/iu.test(name),
  });
  assert.deepEqual((await readdir(configured)).sort(), ['Edited Options', 'Edited Row', 'Referenced Library']);
  assert.equal(await readFile(path.join(destinations[3], 'options.xml'), 'utf8'), '<LibraryOptions/>');
  assert.equal(await readFile(path.join(destinations[3], 'media.mblink'), 'utf8'), '/owned/Referenced Library');
  assert.equal(await readFile(path.join(destinations[1], 'options.xml'), 'utf8'), editedOptions);
  assert.equal(await readFile(path.join(destinations[2], 'media.mblink'), 'utf8'), '/owned/Edited Row');
  assert.ok(fixture.issues.some(([status, kind, id, field, reason]) => status === 'conflict' && kind === 'item'
    && id === exchangeId(2) && field === 'deletion' && typeof reason === 'string' && reason.includes('configuration directory')));
  assert.ok(fixture.issues.some(([status, kind, id, field, reason]) => status === 'conflict' && kind === 'item'
    && id === exchangeId(3) && field === 'deletion' && reason === 'target has edits'));
  fixture.closeJellyfin();

  const database = await createPostgresTestDatabase(t, 'emby_removed_library');
  const sqlite = new SqliteDatabase(fixture.filename, { readOnly: true });
  try {
    await transferDatabase(sqlite, database, { instanceBinding: { serverId: exchangeId(1).replaceAll('-', ''), originIdentityDigest: 'a'.repeat(64) } });
  } finally { sqlite.close(); }
  assert.deepEqual(await database.rows('BaseItems', { where: { Id: exchangeId(1) } }), []);
  const service = new LibraryConfigurationService(testDouble<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>>({ programDataPath, fileSystem: testFileSystem, mediaAssets: testDouble<import('../../src/metadata/image-assets.js').MetadataImageAssets>({}), optionsStore: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["optionsStore"]>>({ bind: async () => ({}) }),
    lifecycle: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["lifecycle"]>>({}), monitor: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>["monitor"]>>({}), queueLibraryScan() {}, host: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>['host']>>({
      getUserRootFolder: async () => ({}), withCachedChildren: async (_root: Parameters<NonNullable<NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>['host']>>["withCachedChildren"]>>[0], read: Parameters<NonNullable<NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof LibraryConfigurationService>[0]>['host']>>["withCachedChildren"]>>[1]) => read({
        firstByPath: async filename => (await database.rows('BaseItems', { where: { Path: filename } }))[0],
      }),
    }) }));
  try {
    const listed = await service.getVirtualFolders();
    assert.deepEqual(listed.map(({ Name, ItemId }) => [Name, ItemId?.replaceAll('-', '')]).sort(),
      [['Edited Options', exchangeId(2).replaceAll('-', '')], ['Edited Row', exchangeId(3).replaceAll('-', '')],
        ['Referenced Library', exchangeId(4).replaceAll('-', '')]]);
  } finally { await service.close(); }
});

test('asset exchange applies both member type transitions and retries against the complete directory inventory', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mm-emby-asset-types-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source'), target = path.join(directory, 'target');
  const member = (name: string) => path.join(source, name), output = (name: string) => path.join(target, name);
  const issues: Array<{ slice: (arg1: number, arg2: number) => unknown }> = [], report = (...args: unknown[]) => issues.push(args);
  await mkdir(source);
  await writeFile(member('poster'), 'old');
  const first = await mergeAssets(source, target, undefined, undefined, report);
  await rm(member('poster'));
  await mkdir(member('poster'));
  await mkdir(member('poster/empty'));
  await writeFile(member('poster/a.jpg'), 'new');
  const second = await mergeAssets(source, target, first.source, first.target, report);
  assert.deepEqual((await readdir(output('poster'))).sort(), ['a.jpg', 'empty']);
  assert.equal(await readFile(output('poster/a.jpg'), 'utf8'), 'new');
  assert.deepEqual(await mergeAssets(source, target, first.source, first.target, report), second);

  await rm(member('poster'), { recursive: true });
  await writeFile(member('poster'), 'published');
  await writeFile(output('poster/a.jpg'), 'independent target edit');
  await mkdir(output('poster/only-on-target'));
  await mergeAssets(source, target, second.source, second.target, report);
  assert.equal(await readFile(output('poster/a.jpg'), 'utf8'), 'independent target edit');
  assert.deepEqual((await readdir(output('poster'))).sort(), ['a.jpg', 'empty', 'only-on-target']);
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].slice(0, 4), ['conflict', 'asset', 'poster', 'kind']);

  await writeFile(output('poster/a.jpg'), 'new');
  // The remaining target-only member is enough to keep the directory.
  await mergeAssets(source, target, second.source, second.target, report);
  assert.equal(issues.length, 2);
  await rm(output('poster/only-on-target'), { recursive: true });
  const replaced = await mergeAssets(source, target, second.source, second.target, report);
  assert.equal(await readFile(output('poster'), 'utf8'), 'published');
  assert.deepEqual(await mergeAssets(source, target, replaced.source, replaced.target, report), replaced);
  assert.equal(issues.length, 2);
});

test('an Emby playback deletion only removes the reconciled Jellyfin migration key', async t => {
  const fixture = await exchangeFixture(t);
  const { emby, jellyfin, readEmby, readJellyfin, applyToJellyfin } = fixture;
  const user = exchangeId(90), [plain, multiple, hiddenEdit, replaced, nativeKey] = [10, 20, 30, 40, 50].map(exchangeId);
  const canonical = (id: string) => id.replaceAll('-', '');
  emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(1,?,?)').run(toBlob(user), '{"Name":"Reader"}');
  for (const number of [10, 20, 30, 40, 50]) {
    emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,UserDataKeyId) VALUES(?,?,5,?,?)')
      .run(number, toBlob(exchangeId(number)), 'Movie ' + number, number);
    emby.prepare('INSERT INTO UserDatas(UserDataKeyId,userId,LastPlayedDateInt,PlayCount,PlaybackPositionTicks) VALUES(?,1,1000,1,0)')
      .run(number);
  }
  const beforeSource = readEmby();
  await applyToJellyfin(beforeSource, readJellyfin());
  const getOriginal = jellyfin.prepare('SELECT * FROM UserData WHERE ItemId=? AND UserId=?');
  jellyfin.prepare('UPDATE UserData SET CustomDataKey=? WHERE ItemId=?').run(nativeKey, nativeKey);
  insert(jellyfin, 'UserData', { ...getOriginal.get(multiple, user), CustomDataKey: 'other-edition', LastPlayedDate: null });
  insert(jellyfin, 'UserData', { ...getOriginal.get(hiddenEdit, user), CustomDataKey: 'primary-edition', LastPlayedDate: '2000-01-01 00:00:00' });
  const beforeTarget = readJellyfin();
  jellyfin.prepare('UPDATE UserData SET PlaybackPositionTicks=987654321 WHERE ItemId=? AND CustomDataKey=?')
    .run(multiple, 'other-edition');
  jellyfin.prepare('UPDATE UserData SET PlaybackPositionTicks=12345 WHERE ItemId=? AND CustomDataKey=?')
    .run(hiddenEdit, canonical(hiddenEdit));
  jellyfin.prepare('UPDATE UserData SET CustomDataKey=? WHERE ItemId=? AND CustomDataKey=?')
    .run('replacement-edition', replaced, canonical(replaced));
  const current = readJellyfin();
  for (const id of [plain, multiple, hiddenEdit, replaced, nativeKey])
    assert.deepEqual(current.rows.get(`play/${id}/${user}`), beforeTarget.rows.get(`play/${id}/${user}`));
  emby.exec('DELETE FROM UserDatas');
  await applyToJellyfin(readEmby(), current, beforeSource.rows, beforeTarget.rows);
  fixture.closeJellyfin();
  const cold = new DatabaseSync(fixture.filename, { readOnly: true });
  try {
    const stored = cold.prepare('SELECT ItemId,CustomDataKey,PlaybackPositionTicks FROM UserData WHERE UserId=? ORDER BY ItemId,CustomDataKey');
    assert.deepEqual(stored.all(user).map(row => [row.ItemId, row.CustomDataKey, row.PlaybackPositionTicks]), [
      [multiple, 'other-edition', 987654321],
      [hiddenEdit, canonical(hiddenEdit), 12345],
      [hiddenEdit, 'primary-edition', 0],
      [replaced, 'replacement-edition', 0],
    ]);
  } finally { cold.close(); }
  assert.ok(fixture.issues.some(([kind, entity, key, field]) =>
    kind === 'conflict' && entity === 'play' && key === `play/${multiple}/${user}` && field === 'deletion'));
});

test('Emby box sets retain their own member order in both exchange directions', async t => {
  const { emby, jellyfin, directory, readEmby, readJellyfin, applyToJellyfin, report } = await exchangeFixture(t);
  const [a, b, boxA, boxB] = [10, 20, 30, 40].map(exchangeId);
  const put = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,?,?)');
  for (const number of [10, 20, 30, 40]) put.run(number, toBlob(exchangeId(number)), number < 30 ? 5 : 9, 'Item ' + number);
  emby.exec('INSERT INTO ItemLinks2 VALUES(20,6,30,0),(10,6,30,1),(10,6,40,0),(20,6,40,1)');
  const members = (catalog: ReturnType<typeof import('../../src/migration/emby/catalog.js').jellyfinCatalog> | ReturnType<typeof import('../../src/migration/emby/catalog.js').embyCatalog>, id: string) => catalog.rows.get('item/' + id)!.Members;
  const original = readEmby();
  await applyToJellyfin(original, readJellyfin());
  const imported = readJellyfin();
  assert.deepEqual(members(imported, boxA), [b, a]);
  assert.deepEqual(members(imported, boxB), [a, b]);

  jellyfin.exec('UPDATE LinkedChildren SET SortOrder=SortOrder+2; UPDATE LinkedChildren SET SortOrder=3-SortOrder');
  const edited = readJellyfin();
  const changes = changesBetween(edited.rows, original.rows, imported.rows, original.rows, report, { sourceType: 'jellyfin' });
  await writeEmby(emby, changes, original, edited, report, directory);
  const returned = readEmby();
  assert.deepEqual(members(returned, boxA), [a, b]);
  assert.deepEqual(members(returned, boxB), [b, a]);
  assert.deepEqual(emby.prepare('SELECT ItemId FROM ItemLinks2 WHERE LinkedId=40 AND Type=6 ORDER BY LinkOrder')
    .all().map(row => row.ItemId), [20, 10]);
});

test('an Emby season name change reaches mapped episodes and their detail DTO after reopening', async t => {
  const fixture = await exchangeFixture(t);
  const { emby, readEmby, readJellyfin, applyToJellyfin } = fixture;
  const put = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,ParentId,SeriesId,IndexNumber,ParentIndexNumber) VALUES(?,?,?,?,?,?,?,?)');
  for (const [id, type, name, parent, series, index, season] of [
    [10, 6, 'Series', null, null, null, null],
    [20, 7, 'Season One', 10, 10, 1, null], [30, 7, 'Season Two', 10, 10, 2, null],
    [40, 8, 'Episode One', 20, 10, 1, 1], [50, 8, 'Episode Two', 10, 10, 2, 1], [60, 8, 'Episode Three', 30, 10, 1, 2],
  ] satisfies [unknown, unknown, unknown, unknown, unknown, unknown, unknown][]) put.run(id, toBlob(exchangeId(id)), type, name, parent, series, index, season);
  const original = readEmby();
  await applyToJellyfin(original, readJellyfin());
  const imported = readJellyfin();
  const getEpisode = fixture.jellyfin.prepare('SELECT SeasonId,SeasonName FROM BaseItems WHERE Id=?');
  assert.deepEqual({ ...getEpisode.get(exchangeId(40)) }, { SeasonId: exchangeId(20), SeasonName: 'Season One' });
  assert.deepEqual({ ...getEpisode.get(exchangeId(50)) }, { SeasonId: exchangeId(20), SeasonName: 'Season One' });
  emby.exec("UPDATE MediaItems SET Name='Renamed Season' WHERE Id=20");
  await applyToJellyfin(readEmby(), imported, original.rows, imported.rows);
  fixture.closeJellyfin();

  const cold = new SqliteDatabase(fixture.filename, { readOnly: true });
  try {
    for (const [id, season, name] of [[40, 20, 'Renamed Season'], [50, 20, 'Renamed Season'], [60, 30, 'Season Two']] satisfies [unknown, unknown, unknown][]) {
      const [row] = cold.rows('BaseItems', { where: { Id: exchangeId(id) } });
      assert.equal(row.SeasonId, exchangeId(season));
      assert.equal(row.SeasonName, name);
      const dto = await projectItem(mapRecord(row)!, testDouble<NonNullable<Parameters<typeof projectItem>[1]>>({ byId: new Map() }), null, dtoOptions({ enableimages: false }), {});
      assert.equal(dto.SeasonName, name);
      assert.equal(dto.SeasonId, exchangeId(season).replaceAll('-', ''));
    }
  } finally { cold.close(); }
});

test('Emby seasons and episodes with a confirmed series inherit a missing grouping key on import and reimport', async t => {
  const { emby, jellyfin, filename, closeJellyfin, readEmby, readJellyfin, applyToJellyfin } = await exchangeFixture(t);
  const add = emby.prepare(`INSERT INTO MediaItems
    (Id,guid,type,Name,ParentId,SeriesId,IndexNumber,PresentationUniqueKey,SeriesPresentationUniqueKey)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  for (const [number, type, parent, series, index, key, seriesKey] of [
    [10, 6, null, null, null, 'series-a', null],
    [20, 7, 10, 10, 1, 'series-a-001', null],
    [30, 8, 20, 10, 1, 'episode-a', null],
    [40, 8, 20, 10, 2, 'episode-b', 'existing-key'],
    [50, 8, null, 20, 3, 'episode-c', null],
  ] satisfies [unknown, unknown, unknown, unknown, unknown, unknown, unknown][]) add.run(number, toBlob(exchangeId(number)), type, `Item ${number}`, parent, series, index, key, seriesKey);
  const source = readEmby();
  await applyToJellyfin(source, readJellyfin());
  const imported = readJellyfin();
  const groupKey = (id: number) => imported.rows.get('item/' + exchangeId(id))!.SeriesPresentationUniqueKey;
  assert.equal(groupKey(20), 'series-a');
  assert.equal(groupKey(30), 'series-a');
  assert.equal(groupKey(40), 'existing-key');
  assert.equal(groupKey(50), null);

  // Reproduce an earlier import and a populated key edited on the target.
  const set = jellyfin.prepare('UPDATE BaseItems SET SeriesPresentationUniqueKey=? WHERE Id=?');
  set.run(null, exchangeId(20));
  set.run('target-key', exchangeId(30));
  const previous = readJellyfin();
  await applyToJellyfin(source, previous, source.rows, previous.rows);
  closeJellyfin();
  const cold = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(cold.prepare('SELECT Id,SeriesPresentationUniqueKey FROM BaseItems WHERE SeriesId IS NOT NULL ORDER BY Id')
      .all().map(row => [row.Id, row.SeriesPresentationUniqueKey]), [
      [exchangeId(20), 'series-a'], [exchangeId(30), 'target-key'],
      [exchangeId(40), 'existing-key'], [exchangeId(50), null],
    ]);
  } finally { cold.close(); }
});

test('an Emby episode that moves to a different series is listed under its new series after exchange', { skip: !postgresTestConnectionString }, async t => {
  const fixture = await exchangeFixture(t);
  const put = fixture.emby.prepare(`INSERT INTO MediaItems
    (Id,guid,type,Name,ParentId,SeriesId,IndexNumber,ParentIndexNumber,PresentationUniqueKey)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  for (const [id, type, parent, series, index, season, key] of [
    [10, 6, null, null, null, null, 'series-a'], [11, 7, 10, 10, 1, null, 'season-a'],
    [20, 6, null, null, null, null, 'series-b'], [21, 7, 20, 20, 1, null, 'season-b'],
    [30, 8, 11, 10, 1, 1, 'episode'], [31, 8, 11, 10, 2, 1, 'target-edited'], [32, 8, 11, 10, 3, 1, 'target-cleared'],
  ] satisfies [unknown, unknown, unknown, unknown, unknown, unknown, unknown][]) put.run(id, toBlob(exchangeId(id)), type, key, parent, series, index, season, key);
  const first = await exchange({ direction: 'import', source: await stoppedEmby(fixture), output: path.join(fixture.directory, 'first') });
  const readEpisode = (instance: string) => withCatalog(instance, 'jellyfin', (db) => ({ ...db.prepare(
    'SELECT SeriesId,SeasonId,SeriesPresentationUniqueKey FROM BaseItems WHERE Id=?').get(exchangeId(30)) }));
  assert.equal(readEpisode(first.output).SeriesPresentationUniqueKey, 'series-a');
  const outbound = await exchange({ direction: 'export', source: first.output, output: path.join(fixture.directory, 'outbound') });
  withCatalog(outbound.output, 'emby', (db) => {
    assert.equal(db.prepare('SELECT SeriesPresentationUniqueKey FROM MediaItems WHERE Id=30').get()!.SeriesPresentationUniqueKey, null);
    db.exec('UPDATE MediaItems SET ParentId=21, SeriesId=20 WHERE Id IN (30,31,32)');
  });
  withCatalog(first.output, 'jellyfin', (db) => {
    const edit = db.prepare('UPDATE BaseItems SET SeriesPresentationUniqueKey=? WHERE Id=?');
    edit.run('target-only', exchangeId(31));
    edit.run(null, exchangeId(32));
  });
  const moved = await exchange({ direction: 'import', source: outbound.output, template: first.output, output: path.join(fixture.directory, 'moved') });
  const stored = readEpisode(moved.output);
  assert.equal(stored.SeriesId, exchangeId(20));
  assert.equal(stored.SeasonId, exchangeId(21));
  assert.equal(stored.SeriesPresentationUniqueKey, 'series-b');
  withCatalog(moved.output, 'jellyfin', (db) => {
    const group = db.prepare('SELECT SeriesPresentationUniqueKey FROM BaseItems WHERE Id=?');
    assert.equal(group.get(exchangeId(31))!.SeriesPresentationUniqueKey, 'target-only');
    assert.equal(group.get(exchangeId(32))!.SeriesPresentationUniqueKey, null);
  });
  const database = await createPostgresTestDatabase(t, 'moved_episode');
  const sqlite = new SqliteDatabase(path.join(moved.output, 'data', 'data', 'jellyfin.db'), { readOnly: true });
  try {
    await transferDatabase(sqlite, database, { instanceBinding: { serverId: exchangeId(1).replaceAll('-', ''), originIdentityDigest: 'a'.repeat(64) } });
  } finally { sqlite.close(); }
  const forSeries = async (seriesKey: string) => (await database.withConnection(db => queryPostgresSeriesEpisodePage(db, { seriesKey }))).rows.map(row => row.Id);
  const listing = { oldSeries: await forSeries('series-a'), newSeries: await forSeries('series-b') };
  assert.deepEqual(listing, { oldSeries: [], newSeries: [exchangeId(30)] });
});

test('Emby hierarchy changes retain the live TV view as the native top parent', async t => {
  const { jellyfin, issues, report } = await exchangeFixture(t);
  const [root, folder, view, movie] = [901, 902, 903, 904].map(exchangeId);
  const viewType = 'MediaBrowser.Controller.Entities.UserView', movieType = 'MediaBrowser.Controller.Entities.Movies.Movie';
  for (const [Id, Type, ParentId, Data] of [
    [root, 'MediaBrowser.Controller.Entities.AggregateFolder', null, '{}'],
    [folder, 'MediaBrowser.Controller.Entities.Folder', root, '{}'],
    [view, viewType, folder, '{"CollectionType":10,"Legacy":1,"Legacy":2}'],
    [movie, movieType, folder, '{}'],
  ] satisfies [unknown, unknown, unknown, unknown][]) insert(jellyfin, 'BaseItems', { Id, Type, ParentId, Data, TopParentId: folder,
    IsFolder: Id === movie ? 0 : 1, IsInMixedFolder: 0, IsLocked: 0, IsMovie: Id === movie ? 1 : 0,
    IsRepeat: 0, IsSeries: 0, IsVirtualItem: 0 });
  const empty = { rows: new Map(), users: new Map(), states: new Map() };
  const topParent = jellyfin.prepare('SELECT TopParentId FROM BaseItems WHERE Id=?');

  await writeJellyfin(jellyfin, [{ key: 'item/' + movie, value: { type: movieType, ParentId: view }, fields: ['ParentId'] }], testDouble<ReturnType<typeof import('../../src/migration/emby/catalog.js').jellyfinCatalog>>(empty), empty, report);
  assert.equal(topParent.get(movie)!.TopParentId, view);

  await writeJellyfin(jellyfin, [{ key: 'item/' + view, value: { type: viewType, CollectionType: 'movies' }, fields: ['CollectionType'] }], testDouble<ReturnType<typeof import('../../src/migration/emby/catalog.js').jellyfinCatalog>>(empty), empty, report);
  assert.equal(topParent.get(movie)!.TopParentId, folder);
  assert.equal(jellyfin.prepare('SELECT Data FROM BaseItems WHERE Id=?').get(view)!.Data,
    '{"CollectionType":"movies","Legacy":1,"Legacy":2}');
  assert.deepEqual(issues, []);
});

test('Emby search history imports into PostgreSQL and round-trips a Node mark and clear through SQLite', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const fixture = await exchangeFixture(t);
  const { emby, readEmby, readJellyfin, report, directory, applyToJellyfin } = fixture;
  const user = exchangeId(90), [first, second] = [10, 20].map(exchangeId);
  emby.exec('ALTER TABLE UserDatas ADD COLUMN DateLastSearchedInt INTEGER');
  emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(1,?,?)').run(toBlob(user), '{"Name":"Reader"}');
  const putItem = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,UserDataKeyId) VALUES(?,?,5,?,?)');
  putItem.run(10, toBlob(first), 'Previously searched', 10);
  putItem.run(20, toBlob(second), 'Search only', 20);
  emby.exec(`INSERT INTO UserDatas(UserDataKeyId,userId,LastPlayedDateInt,PlayCount,PlaybackPositionTicks,
    DateLastSearchedInt,RatingLastModified,PlaystateLastModified) VALUES(10,1,1000,7,9007199254740993,2000,111,222)`);
  const original = readEmby();
  await applyToJellyfin(original, readJellyfin(), new Map(), new Map(), { adminUser: 'Reader', adminPassword: 'isolated-search-user' });
  const imported = readJellyfin();
  fixture.closeJellyfin();

  const database = await createPostgresTestDatabase(null, 'emby_history_exchange');
  let runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  t.after(async () => { try { await runtime?.close(); } finally { await dropPostgresTestDatabase(database); } });
  const source = new SqliteDatabase(fixture.filename, { readOnly: true });
  const serverId = user.replaceAll('-', '');
  try { await transferDatabase(source, database, { instanceBinding: { serverId, originIdentityDigest: 'a'.repeat(64) } }); }
  finally { source.close(); }
  runtime = await createTestRuntime({ database, programDataPath: path.join(directory, 'program'),
    serverId, configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true } });
  const token = (await runtime.apiKeys.create('Search exchange')).AccessToken;
  const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
  const request = <Options extends object = {}>(route: string, options: Options = {} as Options) => fetch(origin + '/emby/Users/' + user + route, { ...options, signal: t.signal,
    headers: { Authorization: `Emby Client="Emby Web", Token="${token}"`, 'Content-Type': 'application/json' } });
  const search = async () => {
    const response = await request(`/Items?Ids=${first},${second}&WasSearched=true&Recursive=true&SortBy=DateLastSearched`);
    assert.equal(response.status, 200);
    return (await response.json()).Items.map((row: { Id: unknown }) => row.Id);
  };
  const readHistory = async (ItemId: string) => (await database.rows('CustomItemDisplayPreferences',
    { where: { UserId: user, ItemId, Client: searchHistoryClient, Key: searchHistoryKey } }))[0]?.Value;
  const exportHistory = async (phase: string, beforeSource: ReturnType<typeof import('../../src/migration/emby/catalog.js').jellyfinCatalog>, beforeTarget: ReturnType<typeof import('../../src/migration/emby/catalog.js').embyCatalog>) => {
    const filename = path.join(directory, phase + '.db');
    await exportCurrentSqlite(database, filename, { testOnlyAllowSyntheticEnvelope: true });
    const sqlite = new DatabaseSync(filename, { readOnly: true });
    let view: ReturnType<typeof jellyfinCatalog>;
    try { view = jellyfinCatalog(sqlite, report); } finally { sqlite.close(); }
    const target = readEmby();
    const changes = changesBetween(view.rows, target.rows, beforeSource.rows, beforeTarget.rows, report, { sourceType: 'jellyfin' });
    await writeEmby(emby, changes.filter(change => change.key.startsWith('search/')), target, view, report, directory);
    return view;
  };
  assert.equal(await readHistory(first), '2000');
  assert.deepEqual(await search(), [first.replaceAll('-', '')]);
  const mark = await request('/SearchedItems', { method: 'POST', body: JSON.stringify({ Ids: [first, second] }) });
  assert.equal(mark.status, 204);
  const marked = [await readHistory(first), await readHistory(second)];
  assert.ok(marked.every(value => BigInt(value!) > 2000n));
  const markedView = await exportHistory('marked', imported, original);
  const markedEmby = readEmby();
  const nativeHistory = emby.prepare('SELECT DateLastSearchedInt FROM UserDatas ORDER BY UserDataKeyId');
  nativeHistory.setReadBigInts(true);
  assert.deepEqual(nativeHistory.all().map(row => row.DateLastSearchedInt), (marked as Array<Parameters<typeof BigInt>[0]>).map(BigInt));
  const playback = emby.prepare('SELECT PlayCount,PlaybackPositionTicks,RatingLastModified,PlaystateLastModified FROM UserDatas WHERE UserDataKeyId=10');
  playback.setReadBigInts(true);
  const originalPlayback = { PlayCount: 7n, PlaybackPositionTicks: 9007199254740993n, RatingLastModified: 111n, PlaystateLastModified: 222n };
  assert.deepEqual({ ...playback.get() }, originalPlayback);

  assert.equal((await request('/RecentlySearched/Delete', { method: 'POST' })).status, 204);
  assert.deepEqual(await search(), []);
  await exportHistory('cleared', markedView, markedEmby);
  assert.deepEqual(nativeHistory.all().map(row => row.DateLastSearchedInt), [null, null]);
  assert.deepEqual({ ...playback.get() }, originalPlayback);
});

test('a legacy Emby catalog without a search column preserves the existing search history on either side of reconciliation', async t => {
  const { emby, readEmby, readJellyfin, report, directory, applyToJellyfin, issues } = await exchangeFixture(t);
  const item = exchangeId(10), user = exchangeId(90), key = `search/${item}/${user}`;
  emby.exec('ALTER TABLE UserDatas ADD COLUMN DateLastSearchedInt INTEGER');
  emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(1,?,?)').run(toBlob(user), '{"Name":"Reader"}');
  emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,UserDataKeyId) VALUES(10,?,5,\'Movie\',10)').run(toBlob(item));
  emby.exec('INSERT INTO UserDatas(UserDataKeyId,userId,PlayCount,PlaybackPositionTicks,DateLastSearchedInt) VALUES(10,1,7,0,2000)');
  const newer = readEmby();
  await applyToJellyfin(newer, readJellyfin());
  const jellyfin = readJellyfin();
  emby.exec('ALTER TABLE UserDatas DROP COLUMN DateLastSearchedInt');
  const legacy = readEmby();
  assert.equal(legacy.hasDateLastSearched, false);
  assert.equal(legacy.rows.has(key), false);
  await applyToJellyfin(legacy, jellyfin, newer.rows, jellyfin.rows);
  assert.deepEqual(readJellyfin().rows.get(key), { DateLastSearched: '2000' });
  const changes = changesBetween(jellyfin.rows, legacy.rows, new Map(), legacy.rows, report, { sourceType: 'jellyfin' });
  await writeEmby(emby, changes.filter(change => change.key === key), legacy, jellyfin, report, directory);
  assert.ok(issues.some(([status, kind, id, field]) => status === 'origin-only' && kind === 'search' && id === key && field === searchHistoryKey));
  assert.equal(emby.prepare('SELECT PlayCount FROM UserDatas').get()!.PlayCount, 7);
});

test('a shared Emby search key preserves conflicting history and clears independently of playback', async t => {
  const { emby, readEmby, report, issues, directory } = await exchangeFixture(t);
  const [left, right, user] = [10, 20, 90].map(exchangeId);
  emby.exec('ALTER TABLE UserDatas ADD COLUMN DateLastSearchedInt INTEGER');
  emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(1,?,?)').run(toBlob(user), '{"Name":"Reader"}');
  const put = emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name,UserDataKeyId) VALUES(?,?,5,'Movie',13)");
  put.run(10, toBlob(left)); put.run(20, toBlob(right));
  emby.exec('INSERT INTO UserDatas(UserDataKeyId,userId,PlayCount,PlaybackPositionTicks,DateLastSearchedInt) VALUES(13,1,7,0,2000)');
  const keyLeft = `search/${left}/${user}`, keyRight = `search/${right}/${user}`;
  const target = readEmby(), date = '9007199254740993';
  const next = new Map<string, ExchangeRow>([
    [keyLeft, { DateLastSearched: date }],
    [keyRight, requireFixture(target.rows.get(keyRight), 'existing shared search row')],
  ]);
  const reconcile = async (catalog: ReturnType<typeof readEmby>, rows: Map<string, ExchangeRow>) => {
    const changes = changesBetween(rows, catalog.rows, catalog.rows, catalog.rows, report, { sourceType: 'jellyfin' })
      .filter(change => change.key.startsWith('search/'));
    await writeEmby(emby, changes, catalog, testDouble<NonNullable<Parameters<typeof writeEmby>[3]>>({ rows }), report, directory);
  };
  const row = emby.prepare('SELECT DateLastSearchedInt,PlayCount FROM UserDatas'); row.setReadBigInts(true);
  await reconcile(target, next);
  assert.deepEqual({ ...row.get() }, { DateLastSearchedInt: 2000n, PlayCount: 7n });
  assert.ok(issues.some(([status, kind, key]) => status === 'conflict' && kind === 'search' && key === keyLeft));
  next.set(keyRight, requireFixture(next.get(keyLeft), 'edited shared search row'));
  await reconcile(target, next);
  assert.deepEqual({ ...row.get() }, { DateLastSearchedInt: BigInt(date), PlayCount: 7n });
  await reconcile(readEmby(), new Map());
  assert.deepEqual({ ...row.get() }, { DateLastSearchedInt: null, PlayCount: 7n });
});

function markerFixture(t: import('node:test').TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE Chapters3(ItemId INTEGER,ChapterIndex INTEGER,StartPositionTicks INTEGER,Name TEXT,
      ImagePath TEXT,ImageDateModified INTEGER,MarkerType INTEGER,PRIMARY KEY(ItemId,ChapterIndex));
    CREATE TABLE MediaSegments(Id TEXT PRIMARY KEY,ItemId TEXT,Type INTEGER,StartTicks INTEGER,EndTicks INTEGER,SegmentProviderId TEXT);
    CREATE TABLE ItemExtradataTypes(ExtradataTypeId INTEGER,Name TEXT);
    CREATE TABLE ItemExtradata(ItemId INTEGER,ExtradataTypeId INTEGER);
    INSERT INTO ItemExtradataTypes VALUES(7,'IntroDetectionExtradata'),(8,'Other');
    INSERT INTO ItemExtradata VALUES(1,7),(1,8);
  `);
  const issues: Parameters<ExchangeReport>[] = [], report: ExchangeReport = (...issue) => { issues.push(issue); };
  const read = <Value>(type: ExchangeEndpoint, runtime: Value) => {
    const item = { RunTimeTicks: runtime, IntroSkip: null, CreditsSkip: null };
    readMarkers(db, type, new Map([[type === 'emby' ? 1n : 'movie', item]] satisfies [unknown, unknown][]), () => 'movie', report);
    return item;
  };
  return { db, read, issues, report };
}

test('typed intro boundaries preserve exact ticks, native identity, ordinary chapters and private marker metadata', t => {
  const { db, read, report } = markerFixture(t);
  const end = 9007199254740993n, runtime = String(end + 100n);
  db.exec("INSERT INTO Chapters3 VALUES(1,0,0,'Chapter',NULL,NULL,NULL),(1,1,0,'Opening','poster',123,1),(1,16,9007199254740993,'Cut',NULL,NULL,2)");
  const original = read('emby', runtime);
  assert.deepEqual(original.IntroSkip, { StartTicks: '0', EndTicks: String(end) });
  writeMarker(db, 'jellyfin', 'movie', 'id', 'IntroSkip', original.IntroSkip, null, runtime, report);
  const inserted = db.prepare('SELECT Id,SegmentProviderId FROM MediaSegments').get();
  assert.equal(inserted!.SegmentProviderId, markerProviderId);
  db.prepare("UPDATE MediaSegments SET EndTicks=?,SegmentProviderId='existing provider'").run(end - 4n);
  const edited = read('jellyfin', runtime);
  writeMarker(db, 'emby', 1, 'id', 'IntroSkip', edited.IntroSkip, original, runtime, report);
  assert.deepEqual(read('emby', runtime).IntroSkip, edited.IntroSkip);
  reserveChapterIndexes(db, 1, [{ ChapterIndex: 0 }, { ChapterIndex: 1 }]);
  const point = db.prepare('SELECT * FROM Chapters3 WHERE MarkerType=1').get();
  assert.deepEqual([point!.Name, point!.ImagePath, point!.ImageDateModified], ['Opening', 'poster', 123]);
  assert.notEqual(point!.ChapterIndex, 1);
  assert.equal(db.prepare('SELECT ExtradataTypeId FROM ItemExtradata').get()!.ExtradataTypeId, 8);
  writeMarker(db, 'jellyfin', 'movie', 'id', 'IntroSkip', original.IntroSkip, edited, runtime, report);
  assert.deepEqual({ ...db.prepare('SELECT Id,SegmentProviderId FROM MediaSegments').get() },
    { Id: inserted!.Id, SegmentProviderId: 'existing provider' });
  writeMarker(db, 'emby', 1, 'id', 'IntroSkip', null, edited, runtime, report);
  assert.deepEqual(db.prepare('SELECT Name FROM Chapters3').all().map(r => r.Name), ['Chapter']);
});

test('legacy text markers use numeric order and exact runtime equality', t => {
  const { db, read } = markerFixture(t);
  db.exec(`DROP TABLE MediaSegments;
    CREATE TABLE MediaSegments(ItemId TEXT, Type INTEGER, StartTicks TEXT, EndTicks TEXT);
    INSERT INTO MediaSegments VALUES ('movie', 5, '9', '10'), ('movie', 4, '90', '100');`);
  const item = read('jellyfin', '100');
  assert.deepEqual(item.IntroSkip, { StartTicks: '9', EndTicks: '10' });
  assert.deepEqual(item.CreditsSkip, { StartTicks: '90', EndTicks: '100' });
});

test('a sole credits start has no known end; only an explicit policy or an existing native tail provides one', t => {
  const { db, read, issues, report } = markerFixture(t);
  db.exec("INSERT INTO Chapters3 VALUES(1,10,70,'Credits Start',NULL,NULL,3)");
  const start = read('emby', null).CreditsSkip;
  assert.deepEqual(start, { StartTicks: '70', EndTicks: null });
  const write = (runtime: string | null, policy?: Parameters<typeof writeMarker>[9]) => writeMarker(db, 'jellyfin', 'movie', 'id', 'CreditsSkip', start,
    read('jellyfin', runtime!), runtime, report, policy);
  write('100');
  write(null, 'runtime');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM MediaSegments').get()!.n, 0);
  assert.equal((issues.at(-1) as ArrayLike<unknown>)[0], 'origin-only');
  write('100', 'runtime');
  assert.equal((issues.at(-1) as ArrayLike<unknown>)[0], 'inferred');
  db.exec("UPDATE MediaSegments SET StartTicks=82");
  write('100');
  assert.deepEqual(read('jellyfin', '100').CreditsSkip, { StartTicks: '70', EndTicks: '100' });
  db.exec("UPDATE MediaSegments SET EndTicks=87");
  write('100', 'runtime');
  assert.equal((issues.at(-1) as ArrayLike<unknown>)[0], 'conflict');
  assert.equal(db.prepare('SELECT EndTicks FROM MediaSegments').get()!.EndTicks, 87);
  assert.equal(Object.hasOwn(read('jellyfin', '100'), 'CreditsSkip'), false);
});

test('incomplete, repeated and future marker types never overwrite existing intervals', t => {
  const { db, read, issues, report } = markerFixture(t);
  db.exec("INSERT INTO Chapters3 VALUES(1,1,20,NULL,NULL,NULL,1),(1,2,50,NULL,NULL,NULL,3),(1,3,62,NULL,NULL,NULL,9)");
  assert.equal(Object.hasOwn(read('emby', '80'), 'IntroSkip'), false);
  assert.equal(Object.hasOwn(read('emby', '80'), 'CreditsSkip'), false);
  db.exec("INSERT INTO Chapters3 VALUES(1,4,9,NULL,NULL,NULL,2)");
  assert.equal(Object.hasOwn(read('emby', '80'), 'IntroSkip'), false);
  db.exec("UPDATE Chapters3 SET StartPositionTicks=24 WHERE MarkerType=2; INSERT INTO Chapters3 VALUES(1,5,22,NULL,NULL,NULL,2)");
  assert.equal(Object.hasOwn(read('emby', '80'), 'IntroSkip'), false);
  db.exec("INSERT INTO MediaSegments VALUES('1','movie',5,1,5,'a'),('2','movie',5,1,5,'b'),('3','movie',3,0,1,'a')");
  const target = read('jellyfin', '80');
  writeMarker(db, 'jellyfin', 'movie', 'id', 'IntroSkip', null, target, '80', report);
  assert.equal((issues.at(-1) as ArrayLike<unknown>)[0], 'conflict');
  assert.deepEqual(db.prepare('SELECT Id FROM MediaSegments ORDER BY Id').all().map(r => r.Id), ['1', '2', '3']);
  assert.ok(issues.some(issue => (issue as ArrayLike<unknown>)[3] === 'MediaSegments.Type' && (issue as ArrayLike<unknown>)[4] === '3'));
});

test('marker reconciliation distinguishes a first import, ambiguous points, independent edits and chapter metadata conflicts', () => {
  const m = (row: ExchangeRow | null) => new Map<string, ExchangeRow>(row ? [['item/id', row]] : []);
  const a = { StartTicks: '1', EndTicks: '5' }, b = { ...a, EndTicks: '7' }, c = { ...a, EndTicks: '9' };
  const issues: Parameters<ExchangeReport>[] = [];
  const plan = (s: ExchangeRow, t: ExchangeRow, oldS: ExchangeRow, oldT: ExchangeRow) =>
    changesBetween(m(s), m(t), m(oldS), m(oldT), (...i) => issues.push(i));
  assert.deepEqual(plan({ IntroSkip: a }, { IntroSkip: null }, {}, {})[0].fields, ['IntroSkip']);
  assert.deepEqual(plan({ IntroSkip: null }, { IntroSkip: a }, {}, {}), []);
  assert.deepEqual(plan({}, { IntroSkip: a }, { IntroSkip: a }, { IntroSkip: a }), []);
  assert.deepEqual(plan({ IntroSkip: null }, { IntroSkip: a }, { IntroSkip: a }, { IntroSkip: a })[0].fields, ['IntroSkip']);
  assert.deepEqual(plan({ IntroSkip: b }, { IntroSkip: c }, { IntroSkip: a }, { IntroSkip: a }), []);
  assert.equal(issues.at(-1)![0], 'conflict');
  const old = [{ Name: 'Custom', ChapterIndex: 1 }], after = [{ ...old[0], ImageDateModified: null }];
  assert.deepEqual(plan({ Chapters: after }, { Chapters: [] }, { Chapters: old }, { Chapters: old }), []);
  assert.equal(issues.at(-1)?.[0], 'conflict');
});

test('each side has its own baseline; divergent edits and deletion keep the target', () => {
  const map = (row: null | { Name: string; Length: string; } | { Length: string; Name: string; }) => new Map(row ? [['item/id', row]] : []),
    reports: Array<[status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]> = [];
  const source = { Name: 'original', Length: '9007199254740993' },
    target = { Name: 'source name rounded', Length: '200' };
  const plan = (a: { Name: string; Length: string; } | { Length: string; Name: string; } | null, b: { Name: string; Length: string; }) =>
    changesBetween(map(a), map(b), map(source), map(target), (...args) => reports.push(args));
  assert.deepEqual(plan(source, { ...target, Name: 'edited B' }), []);
  assert.deepEqual(plan({ ...source, Length: '9007199254740995' }, { ...target, Name: 'edited B' })[0].fields, [
    'Length',
  ]);
  assert.deepEqual(plan({ ...source, Name: 'edited A' }, { ...target, Name: 'edited B' }), []);
  assert.equal(reports.at(-1)![3], 'Name');
  assert.deepEqual(plan(null, { ...target, Name: 'edited B' }), []);
  assert.equal(reports.at(-1)![3], 'deletion');
  assert.deepEqual(plan(null, target), [{ key: 'item/id', value: null, fields: [] }]);
});
test('editing a media container preserves unknown 64-bit values and duplicate JSON keys', () => {
  const original = '{"Unknown":90071992547409935, "X":1,"X":2, "Container":"old" }';
  assert.equal(
    editObjectFields(original, { Container: 'wav', IndexNumberEnd: 2 }),
    original.replace('"old"', '"wav"').replace('}', ',"IndexNumberEnd":2}'),
  );
});

test('both stream projections translate native kinds by meaning and preserve unknown or occupied indexes', () => {
  const records = (streams?: ExchangeStream[]) => new Map<string, ExchangeRow>(streams ? [['item/movie', { Streams: streams }]] : []);
  const stream = (index: number, type: number, title: string) => ({ StreamIndex: index, StreamType: type, Title: title });
  const read = (sourceType: ExchangeEndpoint, input: ExchangeStream[], target?: ExchangeStream[],
    beforeSource?: ExchangeStream[], beforeTarget?: ExchangeStream[]) => {
    const issues: Parameters<ExchangeReport>[] = [];
    const result = changesBetween(records(input), records(target), records(beforeSource),
      records(beforeTarget), (...args) => issues.push(args), { sourceType });
    return { streams: result[0]?.value!.Streams, issues: issues.map(i => [i[0], i[3]]) };
  };
  const jellyfin = [0, 1, 2, 3, 4].map((kind, i) => stream(i, kind, String(i)));
  const emby = [1, 2, 3, 4, 6].map((kind, i) => stream(i, kind, String(i)));
  assert.deepEqual(read('emby', emby), { streams: jellyfin, issues: [] });
  assert.deepEqual(read('jellyfin', jellyfin), { streams: emby, issues: [] });
  const attachment = stream(5, 5, 'font'), unknown = stream(6, 0, 'unknown'), future = stream(7, 17, 'future');
  for (const row of [attachment, unknown, future]) {
    assert.deepEqual(read('emby', [...emby, row]), { streams: jellyfin, issues: [['origin-only', 'Streams']] });
  }
  const lyric = stream(5, 5, 'lyrics');
  assert.deepEqual(read('jellyfin', [...jellyfin, lyric]), { streams: emby, issues: [['origin-only', 'Streams']] });
  const target = [attachment, future];
  assert.deepEqual(read('jellyfin', [stream(5, 0, 'song'), stream(8, 1, 'video')], target, [], target),
    { streams: [...target, stream(8, 2, 'video')], issues: [['conflict', 'Streams']] });

  const savedSubtitle = [stream(0, 2, 'subtitle')], savedTarget = [stream(0, 3, 'subtitle')];
  assert.deepEqual(read('jellyfin', [stream(0, 2, 'edited subtitle')], savedTarget, savedSubtitle, savedTarget),
    { streams: [stream(0, 3, 'edited subtitle')], issues: [] });
  assert.deepEqual(read('emby', [stream(0, 3, 'edited subtitle')], savedSubtitle, savedTarget, savedSubtitle),
    { streams: [stream(0, 2, 'edited subtitle')], issues: [] });
  assert.deepEqual(read('emby', emby, jellyfin, emby, jellyfin), { streams: undefined, issues: [] });
});
test('native .NET GUIDs use mixed endian fields', () => {
  const guid = '00112233-4455-6677-8899-AABBCCDDEEFF';
  assert.equal(toBlob(guid).toString('hex'), '33221100554477668899aabbccddeeff');
  assert.equal(fromBlob(toBlob(guid), 'unused'), guid);
});
test('an explicitly paired account can have different native login names at the two endpoints', () => {
  const source = new Map([['user/u', { Username: 'runner' }]] satisfies [unknown, unknown][]),
    target = new Map([['user/t', { Username: 'bridge' }]] satisfies [unknown, unknown][]);
  const map = { items: {}, users: { u: 't' } };
  assert.equal(translatedRows(source, map, target, true).get('user/t')!.Username, 'bridge');
  assert.equal(translatedRows(source, map, target, false).get('user/t')!.Username, 'runner');
});
test('a shared Emby playback key accepts agreed fields, preserves divergent progress, and deletes only after both items clear it', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'shared-emby-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE MediaItems(Id INTEGER PRIMARY KEY,UserDataKeyId INTEGER); INSERT INTO MediaItems VALUES(1,13),(2,13); CREATE TABLE UserDatas(UserDataKeyId INTEGER,userId INTEGER,Played INTEGER,PlayCount INTEGER,IsFavorite INTEGER,PlaystateLastModified INTEGER,RatingLastModified INTEGER); INSERT INTO UserDatas VALUES(13,3,0,7,0,0,0)',
  );
  const catalog = {
    items: new Map([
      ['a', { Id: 1 }],
      ['b', { Id: 2 }],
    ] satisfies [unknown, unknown][]),
    users: new Map([['u', { Id: 3 }]] satisfies [unknown, unknown][]),
    shared: new Map([[13n, ['a', 'b']]] satisfies [unknown, unknown][]),
  };
  const left = 'play/a/u',
    right = 'play/b/u';
  const a = { IsFavorite: 1, PlayCount: 9 },
    b = { IsFavorite: 1, PlayCount: 11 };
  const source = {
      rows: new Map([
        [left, a],
        [right, b],
      ] satisfies [unknown, unknown][]),
    },
    report: Array<[status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]> = [];
  const typedCatalog = testDouble<ReturnType<typeof import('../../src/migration/emby/catalog.js').embyCatalog>>(catalog);
  const apply = (changes: Iterable<ExchangeChange>) => writeEmby(db, changes, typedCatalog, source, (...e) => report.push(e), directory);
  await apply([
    { key: left, value: a, fields: ['IsFavorite', 'PlayCount'] },
    { key: right, value: b, fields: ['IsFavorite', 'PlayCount'] },
  ]);
  assert.deepEqual(
    { ...db.prepare('SELECT IsFavorite,PlayCount FROM UserDatas').get() },
    { IsFavorite: 1, PlayCount: 7 },
  );
  assert.equal(report.length, 1);
  assert.equal(report[0][3], 'PlayCount');
  source.rows.delete(left);
  const mixed = [{ key: left, value: null, fields: [] }, { key: right, value: b, fields: ['PlayCount'] }];
  for (const changes of [mixed, mixed.toReversed()]) {
    const retained: string[] = [], conflicts: Array<[status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]> = [];
    await writeEmby(db, changes, typedCatalog, source, (...issue) => conflicts.push(issue), directory, {
      retainRowBaseline: key => retained.push(key), retainFieldBaseline: assert.fail,
    });
    assert.deepEqual(retained, [left, right]);
    assert.deepEqual(conflicts, [['conflict', 'play', left, 'deletion', 'shared playback key: a,b']]);
    assert.equal(db.prepare('SELECT PlayCount FROM UserDatas').get()!.PlayCount, 7);
  }
  source.rows.delete(right);
  await apply([
    { key: left, value: null, fields: [] },
    { key: right, value: null, fields: [] },
  ]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM UserDatas').get()!.n, 0);
});
test('a stopped Emby custom metadata base and foreign sidecar paths become portable while preserving edits on both sides', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-asset-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = path.join(root, 'source'),
    external = path.join(root, 'external'),
    physical = path.join(root, 'sidecars');
  await mkdir(path.join(instance, 'config'), { recursive: true });
  await mkdir(path.join(external, 'metadata'), { recursive: true });
  await mkdir(physical);
  const xml =
    '<ServerConfiguration><MetadataPath>' +
    external.replaceAll('&', '&amp;') +
    '</MetadataPath></ServerConfiguration>';
  await writeFile(path.join(instance, 'config', 'system.xml'), xml);
  await writeFile(path.join(external, 'metadata', 'poster.jpg'), 'first');
  await writeFile(path.join(physical, 'scene.en.srt'), 'captions');
  await writeFile(path.join(physical, 'scene.mkv'), 'media');
  const issues: Array<[status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]> = [];
  const assets = await collectAssets({
    instance,
    original: instance,
    type: 'emby',
    stage: path.join(root, 'capture'),
    roots: [{ id: 'library', identityRoot: 'Z:\\Movies', directory: physical }],
    report: (...e) => issues.push(e),
  });
  assert.equal(await readFile(path.join(assets.directory, 'poster.jpg'), 'utf8'), 'first');
  await assert.rejects(readFile(path.join(assets.directory, 'migration-assets/library/scene.mkv')), {
    code: 'ENOENT',
  });
  const row: ExchangeRow = {
    Images: [{ Path: path.join(external, 'metadata', 'poster.jpg') }],
    Chapters: [{ ChapterIndex: 0, ImagePath: new Uint8Array([0, 23, 45]) }],
    Streams: [{ StreamIndex: 0, StreamType: 3, Path: 'Z:\\Movies\\scene.en.srt', IsExternal: 1 }],
  };
  const result = await projectAssetRows(new Map([['item/id', row]] satisfies [unknown, unknown][]), assets, (...e) => issues.push(e));
  const value = result.rows.get('item/id');
  assert.deepEqual(value!.Chapters, row.Chapters);
  assert.deepEqual(issues.splice(0), [['external', 'item', 'id', 'Chapters', 'retained a non-text file reference']]);
  assert.equal((fixtureValue(value!.Images, 0) as Record<string, unknown>).Path, '%MetadataPath%' + path.sep + 'poster.jpg');
  assert.equal(
    value!.Streams![0].Path,
    ['%MetadataPath%', 'migration-assets', 'library', 'scene.en.srt'].join(path.sep),
  );
  const to = path.join(root, 'published'),
    report = (...e: [status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]) => issues.push(e);
  const first = await mergeAssets(assets.directory, to, undefined, undefined, report);
  await writeFile(path.join(assets.directory, 'poster.jpg'), 'source edit');
  await writeFile(path.join(to, 'poster.jpg'), 'target edit');
  await mergeAssets(assets.directory, to, first.source, first.target, report);
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].slice(0, 4), ['conflict', 'asset', 'poster.jpg', 'bytes']);
  assert.equal(await readFile(path.join(to, 'poster.jpg'), 'utf8'), 'target edit');
  assert.equal(await readFile(path.join(instance, 'config/system.xml'), 'utf8'), xml);
});

test('VobSub migration retains each sidecar spelling and verifies both directions after publication', async t => {
  const { directory } = await exchangeFixture(t);
  const physical = path.join(directory, 'files'), instance = path.join(directory, 'instance');
  await mkdir(physical);
  await mkdir(instance);
  for (const name of ['First.IdX', 'First.SuB', 'Second.sUB', 'Second.iDX', 'Alone.sUB']) {
    await writeFile(path.join(physical, name), name);
  }
  const names = ['First.IdX', 'Second.sUB', 'Alone.sUB'];
  const rows = new Map([['item/movie', { Images: [], Chapters: [],
    Streams: names.map(name => ({ IsExternal: 1, Codec: 'vobsub', Path: '/films/' + name })) }]] satisfies [unknown, unknown][]);
  const issues: Parameters<ExchangeReport>[] = [], report: ExchangeReport = (...issue) => { issues.push(issue); };
  const assets = await collectAssets(testDouble<NonNullable<Parameters<typeof collectAssets>[0]>>({ instance, original: instance, type: 'emby' as const, stage: path.join(directory, 'capture'),
    roots: [{ id: 'films', identityRoot: '/films', directory: physical }], rows, report }));
  const first = await projectAssetRows(testDouble<NonNullable<Parameters<typeof projectAssetRows>[0]>>(rows), assets, report);
  const published = path.join(directory, 'published');
  await mergeAssets(assets.directory, published, undefined, undefined, report);
  const second = await projectAssetRows(first.rows, { ...assets, directory: published }, report);
  for (const name of ['First.SuB', 'Second.iDX']) {
    assert.equal(await readFile(path.join(published, 'migration-assets', 'films', name), 'utf8'), name);
  }
  assert.deepEqual(second.rows.get('item/movie')!.Streams!.map(stream => stream.Path),
    names.map(name => path.join('%MetadataPath%', 'migration-assets', 'films', name)));
  assert.deepEqual(issues, Array(2).fill(['missing', 'item', 'movie', 'Streams',
    'paired subtitle unavailable: migration-assets/films/Alone.idx']));
});

test('reviewed Emby media mounts keep sidecars in place and flag missing, incomplete or unapproved assets', async t => {
  const { directory } = await exchangeFixture(t);
  const root = path.join(directory, 'media'), film = path.join(root, 'Winter');
  await mkdir(film, { recursive: true });
  const files = ['poster.jpg', 'chapter.png', 'movie.idx', 'movie.SUB', 'movie.nfo'];
  for (const name of files) await writeFile(path.join(film, name), name);
  const images = [{ Path: 'poster.jpg' }];
  const row: ExchangeRow = { Path: '/films/Winter/movie.webm', Images: images,
    Chapters: [{ ChapterIndex: 0, ImagePath: '/films/Winter/chapter.png' }],
    Streams: [{ StreamIndex: 1, StreamType: 3, IsExternal: 1, Codec: 'dvdsub', Path: 'movie.idx' }] };
  const rows = new Map([['item/film', row]]);
  const assets = { directory: path.join(directory, 'unused'), identities: [], roots: [], captured: new Map(),
    reviewedLibraries: [{ root, identityRoot: '/films' }] };
  const issues: string[] = [];
  const report: ExchangeReport = (status, _kind, _id, field) => { issues.push(status + '/' + field); };
  const result = await projectAssetRows(rows, assets, report);
  assert.deepEqual(issues, []);
  assert.deepEqual(result.paths, {});
  const mapped = result.rows.get('item/film')!;
  assert.equal((fixtureValue(mapped.Images, 0) as Record<string, unknown>).Path, '/films/Winter/poster.jpg');
  assert.equal(mapped.Streams![0].Path, '/films/Winter/movie.idx');
  assert.deepEqual(mapped.Chapters, row.Chapters);
  await assert.rejects(fs.access(assets.directory), { code: 'ENOENT' });
  for (const name of files) assert.equal(await readFile(path.join(film, name), 'utf8'), name);
  // The parent still has a full copy. The more specific mount must own
  // every sidecar, including a relative image and both VobSub files.
  const child = path.join(directory, 'other-volume');
  await mkdir(child);
  const review = async (directoryId?: string) => {
    issues.length = 0;
    const libraries = reviewedLibraries([{ root, identityRoot: '/films', directoryId: 'original' },
      { root: child, identityRoot: '/films/WINTER', caseSensitive: false, directoryId }]);
    await projectAssetRows(rows, { ...assets, handoff: true, reviewedLibraries: libraries }, report);
    return [...issues];
  };
  await writeFile(path.join(child, 'movie.idx'), 'index');
  assert.deepEqual(await review('new'), ['missing/Images', 'missing/Chapters', 'missing/Streams']);
  for (const name of ['poster.jpg', 'chapter.png', 'movie.sub']) await writeFile(path.join(child, name), name);
  assert.deepEqual(await review(), ['missing/Images', 'missing/Chapters', 'missing/Streams']);
  assert.deepEqual(await review('reconnected'), []);
  await rm(path.join(film, 'movie.SUB'));
  await rm(path.join(film, 'chapter.png'));
  await mkdir(path.join(film, 'chapter.png'));
  images.push({ Path: '/films-old/hidden.jpg' });
  await projectAssetRows(rows, assets, report);
  assert.deepEqual(issues, ['external/Images', 'missing/Chapters', 'missing/Streams']);
  issues.length = 0;
  await projectAssetRows(rows, { ...assets, handoff: true }, report);
  assert.deepEqual(issues, ['missing/Images', 'missing/Chapters', 'missing/Streams']);
  issues.length = 0;
  await projectAssetRows(rows, { ...assets, handoff: true, reviewedLibraries: [] }, report);
  assert.deepEqual(issues, ['missing/Images', 'missing/Images', 'missing/Chapters', 'missing/Streams']);
  await assert.rejects(fs.access(assets.directory), { code: 'ENOENT' });
});

test('foreign UNC asset roots capture and rewrite mixed-separator paths with their physical spelling', async t => {
  const { directory } = await exchangeFixture(t);
  const physical = path.join(directory, 'sidecars'), instance = path.join(directory, 'instance');
  await mkdir(physical);
  await mkdir(instance);
  await writeFile(path.join(physical, 'German.flac'), 'external track');
  await writeFile(path.join(physical, 'Poster.jpg'), 'cover');
  const row = { Images: [{ Path: '//Nas/Share/films/POSTER.JPG' }], Chapters: [],
    Streams: [{ IsExternal: 1, Path: '\\\\nas\\share\\FILMS\\GERMAN.FLAC' }] };
  const rows = new Map([['item/movie', row]] satisfies [unknown, unknown][]), issues: unknown[] = [], report = (...issue: unknown[]) => issues.push(issue);
  for (const [index, identityRoot] of ['//NAS/Share/Films', '\\\\NAS\\Share\\Films'].entries()) {
    const assets = await collectAssets(testDouble<NonNullable<Parameters<typeof collectAssets>[0]>>({ instance, original: instance, type: 'emby' as const,
      stage: path.join(directory, 'capture-' + index), roots: [{ id: 'films', identityRoot, directory: physical }], rows, report }));
    const projected = (await projectAssetRows(testDouble<NonNullable<Parameters<typeof projectAssetRows>[0]>>(rows), assets, report)).rows.get('item/movie');
    assert.equal((fixtureValue(projected!.Images, 0) as Record<string, unknown>).Path, path.join('%MetadataPath%', 'migration-assets', 'films', 'Poster.jpg'));
    assert.equal(projected!.Streams![0].Path, path.join('%MetadataPath%', 'migration-assets', 'films', 'German.flac'));
    assert.equal(await readFile(path.join(assets.directory, 'migration-assets', 'films', 'German.flac'), 'utf8'), 'external track');
  }
  assert.deepEqual(issues, []);
});

test('writeJellyfin protects conflict-retained descendants from ON DELETE CASCADE and preserves LinkedChildren FK targets', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-p0-06-'));
  let db: InstanceType<typeof DatabaseSync>;
  t.after(async () => {
    db?.close();
    await rm(root, { recursive: true, force: true });
  });
  const dbPath = path.join(root, 'jellyfin.db');
  const sqlite = new SqliteDatabase(dbPath, { create: true });
  sqlite.close();

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');

  const parentId = exchangeId(901), childId = exchangeId(902), playlistId = exchangeId(903), linkedId = exchangeId(904);
  const seedItem = (Id: string, Type: string, Name: string, ParentId: string | null = null) => insert(db, 'BaseItems', {
    Id, Type, Name, ParentId, IsFolder: Type.endsWith('Folder') || Type.endsWith('Playlist') ? 1 : 0,
    IsInMixedFolder: 0, IsLocked: 0, IsMovie: Type.endsWith('Movie') ? 1 : 0, IsRepeat: 0, IsSeries: 0, IsVirtualItem: 0,
  });
  seedItem(parentId, 'MediaBrowser.Controller.Entities.Folder', 'SeriesFolder');
  seedItem(childId, 'MediaBrowser.Controller.Entities.Movies.Movie', 'EditedChild', parentId);
  seedItem(playlistId, 'MediaBrowser.Controller.Playlists.Playlist', 'KeptPlaylist');
  seedItem(linkedId, 'MediaBrowser.Controller.Entities.Movies.Movie', 'LinkedMovie');
  insert(db, 'LinkedChildren', { ParentId: playlistId, ChildId: linkedId, SortOrder: 0, ChildType: 0 });

  const issues: Array<[status: ExchangeStatus, kind: string, id: string | null | undefined, field: string, reason: unknown, evidence?: ProviderConflict | undefined]> = [], retained = new Set<string>();
  const empty = { rows: new Map(), users: new Map(), states: new Map() };
  db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
  await writeJellyfin(
    db,
    [
      { key: 'item/' + parentId, value: null, fields: [] },
      { key: 'item/' + linkedId, value: null, fields: [] },
    ],
    testDouble<ReturnType<typeof import('../../src/migration/emby/catalog.js').jellyfinCatalog>>(empty),
    empty,
    (...entry) => issues.push(entry),
    { retainRowBaseline: key => retained.add(key) },
  );
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec('COMMIT');

  assert.ok(db.prepare('SELECT 1 FROM BaseItems WHERE Id=?').get(parentId), 'parent of surviving edited child must remain');
  assert.ok(db.prepare('SELECT 1 FROM BaseItems WHERE Id=?').get(childId), 'surviving edited child must not be cascade-deleted');
  assert.ok(db.prepare('SELECT 1 FROM BaseItems WHERE Id=?').get(linkedId), 'LinkedChildren target of surviving playlist must remain');
  assert.ok(retained.has('item/' + parentId));
  assert.ok(retained.has('item/' + linkedId));
  assert.ok(issues.some(entry => entry[0] === 'conflict' && entry[2] === parentId));
  assert.ok(issues.some(entry => entry[0] === 'conflict' && entry[2] === linkedId));
});

test('collectAssets captures Emby custom MetadataPath nested inside the program-data root and mergeAssets handles read-only target files', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-nested-meta-'));
  t.after(async () => {
    try { await fs.chmod(path.join(root, 'dest', 'poster.jpg'), 0o600); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  const instance = path.join(root, 'emby');
  const nestedBase = path.join(instance, 'custom-meta');
  await mkdir(path.join(instance, 'config'), { recursive: true });
  await mkdir(path.join(nestedBase, 'metadata'), { recursive: true });
  await writeFile(
    path.join(instance, 'config', 'system.xml'),
    `<ServerConfiguration><MetadataPath>${nestedBase.replaceAll('&', '&amp;')}</MetadataPath></ServerConfiguration>`,
  );
  await writeFile(path.join(nestedBase, 'metadata', 'nested.jpg'), 'nested-bytes');
  const assets = await collectAssets({
    instance, original: instance, type: 'emby', stage: path.join(root, 'stage'), roots: [], report: () => {},
  });
  assert.equal(await readFile(path.join(assets.directory, 'nested.jpg'), 'utf8'), 'nested-bytes');

  const src = path.join(root, 'src'), dest = path.join(root, 'dest');
  await mkdir(src); await mkdir(dest);
  await writeFile(path.join(src, 'poster.jpg'), 'v1');
  const first = await mergeAssets(src, dest, undefined, undefined, () => {});
  await fs.chmod(path.join(dest, 'poster.jpg'), 0o444);
  await writeFile(path.join(src, 'poster.jpg'), 'v2');
  await mergeAssets(src, dest, first.source, first.target, () => {});
  assert.equal(await readFile(path.join(dest, 'poster.jpg'), 'utf8'), 'v2');
});
