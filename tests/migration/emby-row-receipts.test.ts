import type { ExchangeReport, ExchangeRows } from '../../src/migration/emby/exchange-contracts.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { exchange } from '../../src/migration/emby/exchange.js';
import { CatalogStore } from '../../src/migration/emby/catalog-store.js';
import { changesBetween } from '../../src/migration/emby/reconcile.js';
import { fromBlob, toBlob } from '../../src/migration/emby/format.js';
import { exchangeFixture, exchangeId, stoppedEmby, withCatalog } from './emby-exchange-fixture.ts';

const insertMovie = (db: { prepare: (arg: string) => { run: (arg1: number, arg2: Buffer<ArrayBuffer>, arg3: string) => unknown } }, id: number, name: string) =>
  db.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(?,?,5,?)').run(id, toBlob(exchangeId(id)), name);
const embyMovies = (root: string) => withCatalog(root, 'emby', (db) =>
  db.prepare('SELECT Id,guid,Name FROM MediaItems ORDER BY Id').all().map((row) => [row.Id, fromBlob(row.guid), row.Name]));
const jellyfinMovies = (root: string) => withCatalog(root, 'jellyfin', (db) =>
  db.prepare('SELECT Id,Name FROM BaseItems ORDER BY Id').all().map((row) => [row.Id, row.Name]));

test('exchange scratch data keeps text rows and native SQLite values exact across scans', t => {
  const store = new CatalogStore();
  t.after(() => store.close());
  const rows = store.map();
  const movie = { Name: 'Movie', Overview: 'x'.repeat(3000), Providers: [['External', null]] };
  const bytes = Uint8Array.of(0, 127, 255);
  const native = { Id: 9223372036854775807n, bytes, sameBytes: bytes, absent: undefined, rating: NaN, offset: -0 };
  rows.set('movie', movie).set('native', native).set('null', null).set('absent', undefined);
  assert.deepEqual([...rows], [['movie', movie], ['native', native], ['null', null], ['absent', undefined]]);
  const read = rows.get('native');
  assert.equal((read as Record<string, unknown>).bytes, (read as Record<string, unknown>).sameBytes);
  rows.set('native', movie);
  assert.deepEqual([...rows.values()], [movie, movie, null, undefined]);
  const sqliteRow = store.database.prepare("SELECT 'Movie' AS Name, NULL AS Overview").get();
  const markers = new Map([['intro', 42]] satisfies [unknown, unknown][]);
  rows.set('sqlite', sqliteRow).set('markers', markers);
  assert.deepEqual(rows.get('sqlite'), { Name: 'Movie', Overview: null });
  assert.deepEqual(rows.get('markers'), markers);
});

async function setup(t: test.TestContext) {
  const fixture = await exchangeFixture(t);
  insertMovie(fixture.emby, 1, 'First');
  insertMovie(fixture.emby, 2, 'Second');
  const original = await stoppedEmby(fixture);
  const step = (direction: "import" | "export", source: string, name: string, template?: string, options?: { identityMap: { items: { [k: string]: string; }; }; }) =>
    exchange({ direction, source, output: path.join(fixture.directory, name), template, ...options });
  const items = Object.fromEntries([1, 2, 3].map(id => [exchangeId(id), exchangeId(100 + id)] as const));
  const first = await step('import', original, 'initial', undefined, { identityMap: { items } });
  return { original, manager: first.output, step };
}

test('target-only movie additions and deletions return once under their mapped native IDs', async t => {
  const { original, manager, step } = await setup(t);
  withCatalog(manager, 'jellyfin', (db) => {
    const insert = db.prepare('INSERT INTO MediaSegments(Id,ItemId,Type,StartTicks,EndTicks,SegmentProviderId) VALUES(?,?,1,0,10,?)');
    for (const id of [101, 102]) insert.run(exchangeId(id + 100), exchangeId(id), 'isolated-test-provider');
  });
  withCatalog(original, 'emby', (db) => {
    db.exec('DELETE FROM MediaItems WHERE Id=1');
    insertMovie(db, 3, 'Third');
  });
  const outbound = await step('export', manager, 'outbound', original);
  assert.equal(outbound.changes, 0);
  const inbound = await step('import', outbound.output, 'inbound');
  assert.deepEqual(jellyfinMovies(inbound.output), [[exchangeId(102), 'Second'], [exchangeId(103), 'Third']]);
  assert.deepEqual(withCatalog(inbound.output, 'jellyfin', (db) => db.prepare('SELECT ItemId FROM MediaSegments').all().map((row) => row.ItemId)),
    [exchangeId(102)]);
  assert.equal(inbound.changes, 2);
  const repeated = await step('export', inbound.output, 'repeated');
  assert.deepEqual(embyMovies(repeated.output), [[2, exchangeId(2), 'Second'], [3, exchangeId(3), 'Third']]);
  const replay = await step('import', repeated.output, 'replay');
  assert.deepEqual([repeated.changes, replay.changes], [0, 0]);
  assert.deepEqual([outbound, inbound, repeated, replay].map(result => result.conflicts), [0, 0, 0, 0]);
});

test('an unindexed native relation is preserved while other item edits cross the exchange', async t => {
  const f = await exchangeFixture(t);
  insertMovie(f.emby, 1, 'Original');
  f.emby.exec("INSERT INTO Chapters3(ItemId, ChapterIndex, StartPositionTicks, Name) VALUES (1, 0, 0, 'Chapter zero')");
  const before = f.readEmby();
  await f.applyToJellyfin(before, f.readJellyfin());
  const target = f.readJellyfin();
  f.issues.length = 0;
  f.emby.exec("INSERT INTO Chapters3(ItemId, ChapterIndex, Name) VALUES (1, NULL, 'Unindexed')");
  f.emby.exec("INSERT INTO MediaStreams2(ItemId, StreamIndex) VALUES (1, NULL)");
  f.emby.exec("UPDATE MediaItems SET Name='Renamed' WHERE Id=1");
  await f.applyToJellyfin(f.readEmby(), target, before.rows, target.rows);
  assert.equal(f.jellyfin.prepare('SELECT Name FROM BaseItems WHERE Id=?').get(exchangeId(1))!.Name, 'Renamed');
  assert.deepEqual(f.jellyfin.prepare('SELECT ChapterIndex,Name FROM Chapters').all().map(row => [row.ChapterIndex, row.Name]), [[0, 'Chapter zero']]);
  assert.deepEqual(f.issues.filter(row => (row as ArrayLike<unknown>)[0] === 'conflict').map(row => (row as ArrayLike<unknown>)[3]).sort(), ['Chapters', 'Streams']);
});

test('one-sided row receipts cannot overwrite divergent values on an unpaired endpoint', () => {
  const id = exchangeId(100), key = 'item/' + id;
  const snapshot = (Name: string): ExchangeRows => new Map([[key, { Name }]]);
  const source = snapshot('Source edit'), target = snapshot('Target edit'), original = snapshot('Original');
  const empty: ExchangeRows = new Map();
  for (const [beforeSource, beforeTarget] of [[original, empty], [empty, original]] as const) {
    const issues: Parameters<ExchangeReport>[] = [], retained: string[] = [];
    const report: ExchangeReport = (...issue) => { issues.push(issue); };
    const options = { retainRowBaseline: (index: string) => { retained.push(index); } };
    assert.deepEqual(changesBetween(source, target, beforeSource, beforeTarget, report, options), []);
    assert.deepEqual(changesBetween(target, source, beforeTarget, beforeSource, report, options), []);
    assert.deepEqual(retained, [key, key]);
    assert.deepEqual(issues, Array.from({ length: 2 }, () => ['conflict', 'item', id, 'Name', 'only one endpoint has a comparison baseline']));
  }
});

test('renamed albums retain their native track links and nullable metadata across two exchanges', async t => {
  const fixture = await exchangeFixture(t);
  fixture.emby.exec('CREATE TABLE UserDataKeys2(Id INTEGER PRIMARY KEY, UserDataKey TEXT UNIQUE)');
  const album = exchangeId(2), track = exchangeId(1);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name) VALUES(2,?,12,?)').run(toBlob(album), 'Original album');
  fixture.emby.prepare(`INSERT INTO MediaItems(Id,guid,type,Name,ParentId,AlbumId,Overview,DateLastSaved)
    VALUES(1,?,11,?,2,2,?,?)`).run(toBlob(track), 'Track', 'Original notes', 1770000000);
  fixture.emby.exec('INSERT INTO ItemLinks2(ItemId,Type,LinkedId,LinkOrder) VALUES(1,7,2,0)');
  const original = await stoppedEmby(fixture);
  const step = (direction: "import" | "export", source: string, name: string, template?: string) =>
    exchange({ direction, source, output: path.join(fixture.directory, name), template });
  const first = await step('import', original, 'album-initial');
  withCatalog(first.output, 'jellyfin', (db) => {
    db.prepare('UPDATE BaseItems SET Name=? WHERE Id=?').run('Renamed album', album);
    db.prepare('UPDATE BaseItems SET Album=?,Overview=NULL,DateLastSaved=NULL WHERE Id=?').run('Renamed album', track);
  });
  const outbound = await step('export', first.output, 'album-outbound', original);
  const inbound = await step('import', outbound.output, 'album-inbound');
  const returned = await step('export', inbound.output, 'album-returned');
  const replay = await step('import', returned.output, 'album-replayed');
  for (const result of [outbound, returned]) withCatalog(result.output, 'emby', (db) => {
    const albums = db.prepare('SELECT Id,guid,Name FROM MediaItems WHERE type=12').all();
    assert.deepEqual(albums.map((row) => [row.Id, fromBlob(row.guid), row.Name]), [[2, album, 'Renamed album']]);
    const saved = db.prepare('SELECT ParentId,AlbumId,Overview,DateLastSaved FROM MediaItems WHERE Id=1').get();
    assert.deepEqual({ ...saved }, { ParentId: 2, AlbumId: 2, Overview: null, DateLastSaved: null });
    assert.equal(db.prepare('SELECT LinkedId FROM ItemLinks2 WHERE ItemId=1 AND Type=7').get()!.LinkedId, 2);
  });
  for (const result of [inbound, replay]) withCatalog(result.output, 'jellyfin', (db) => {
    assert.equal(db.prepare('SELECT Name FROM BaseItems WHERE Id=?').get(album)!.Name, 'Renamed album');
    const saved = db.prepare('SELECT ParentId,Album,Overview,DateLastSaved FROM BaseItems WHERE Id=?').get(track);
    assert.deepEqual({ ...saved }, { ParentId: album, Album: 'Renamed album', Overview: null, DateLastSaved: null });
  });
  assert.deepEqual([outbound, inbound, returned, replay].map(result => result.conflicts), [0, 0, 0, 0]);
  assert.deepEqual([inbound.changes, returned.changes, replay.changes], [0, 0, 0]);
});

test('editing a movie deleted by the other endpoint keeps both versions and reports the conflict on each return', async t => {
  const { original, manager, step } = await setup(t);
  withCatalog(original, 'emby', (db) => db.exec("DELETE FROM MediaItems WHERE Id=1; UPDATE MediaItems SET Name='Emby edit' WHERE Id=2"));
  withCatalog(manager, 'jellyfin', (db) => {
    db.prepare('DELETE FROM BaseItems WHERE Id=?').run(exchangeId(102));
    db.prepare("UPDATE BaseItems SET Name='manager edit' WHERE Id=?").run(exchangeId(101));
  });
  const outbound = await step('export', manager, 'outbound', original);
  const inbound = await step('import', outbound.output, 'inbound');
  assert.deepEqual(embyMovies(outbound.output), [[2, exchangeId(2), 'Emby edit']]);
  assert.deepEqual(jellyfinMovies(inbound.output), [[exchangeId(101), 'manager edit']]);
  assert.deepEqual([outbound.conflicts, inbound.conflicts], [2, 2]);
  withCatalog(inbound.output, 'jellyfin', (db) => db.exec('DELETE FROM BaseItems'));
  const resolved = await step('export', inbound.output, 'resolved');
  assert.equal(resolved.conflicts, 1);
  assert.deepEqual(embyMovies(resolved.output), embyMovies(outbound.output));
});
