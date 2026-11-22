import { fixtureValue } from '../helpers/required-fixture.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { toBlob } from '../../src/migration/emby/format.js';
import { insert } from '../../src/migration/emby/write-jellyfin.js';
import { exchangeFixture } from './emby-exchange-fixture.ts';

const guid = (n: number) => 'ABCDEFAB-1234-4ABC-8DEF-' + String(n).padStart(12, '0');
const stored = (n: number) => n % 2 ? guid(n).toLowerCase() : guid(n).toLowerCase().replaceAll('-', '');

test('Emby reimport keeps original SQLite GUID spellings across catalog, credits, hierarchy, users and state', async t => {
  const { emby, jellyfin, issues, readEmby, readJellyfin, applyToJellyfin } = await exchangeFixture(t);
  const values = (sql: string, ...args: import('node:sqlite').SQLInputValue[]) => jellyfin.prepare(sql).all(...args).map(row => Object.values(row));
  const types = [[10, 6], [11, 7], [12, 8], [13, 9], [14, 23], [15, 5], [16, 3], [17, 5],
    [18, 14], [19, 1], [20, 3], [21, 23]];
  const add = emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,UserDataKeyId) VALUES(?,?,?,?,?)');
  for (const [id, type] of types) add.run(id, toBlob(guid(id)), type, 'Item ' + id, id);
  const addUser = emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  addUser.run(1, toBlob(guid(90)), '{"Name":"Reader"}');
  addUser.run(2, toBlob(guid(91)), '{"Name":"Former reader"}');
  emby.exec('ALTER TABLE UserDatas ADD COLUMN DateLastSearchedInt INTEGER');
  const original = readEmby();
  await applyToJellyfin(original, readJellyfin());

  jellyfin.exec('BEGIN; PRAGMA defer_foreign_keys=ON');
  for (const [id] of types) jellyfin.prepare('UPDATE BaseItems SET Id=? WHERE Id=?').run(stored(id), guid(id));
  for (const id of [90, 91]) {
    jellyfin.prepare('UPDATE Users SET Id=? WHERE Id=?').run(stored(id), guid(id));
    jellyfin.prepare('UPDATE Permissions SET UserId=? WHERE UserId=?').run(stored(id), guid(id));
  }
  jellyfin.exec('COMMIT');
  jellyfin.prepare('UPDATE BaseItems SET ParentId=? WHERE Id=?').run(stored(16), stored(17));
  assert.deepEqual(values('SELECT IsFolder FROM BaseItems WHERE Id=?', stored(18)), [[0]]);
  // This native-only column was edited in the target after import.
  jellyfin.prepare('UPDATE BaseItems SET IsFolder=1 WHERE Id=?').run(stored(18));
  const addPerson = jellyfin.prepare('INSERT INTO Peoples(Id,Name,PersonType) VALUES(?,?,?)');
  addPerson.run(stored(14), 'Item 14', 'Actor');
  addPerson.run(stored(21), 'Existing credit with the same GUID', 'Actor');
  const targetBefore = readJellyfin();

  emby.exec(`UPDATE MediaItems SET ParentId=19 WHERE Id=20;
    UPDATE MediaItems SET ParentId=20,PresentationUniqueKey='series-key' WHERE Id=10;
    UPDATE MediaItems SET ParentId=10,SeriesId=10,IndexNumber=1 WHERE Id=11;
    UPDATE MediaItems SET ParentId=11,SeriesId=10,ParentIndexNumber=1,Overview='Edited episode',
      ProviderIds='Tmdb=123',RunTimeTicks=1000 WHERE Id=12;
    INSERT INTO ItemLinks2 VALUES(12,6,13,0);
    INSERT INTO ItemPeople2 VALUES(12,14,0,'Host',0),(12,21,0,'Guest',1);
    INSERT INTO Chapters3(ItemId,ChapterIndex,MarkerType,StartPositionTicks,Name) VALUES
      (12,0,0,0,'First chapter'),(12,1,1,10,'Intro Start'),(12,2,2,20,'Intro End');
    INSERT INTO UserDatas(UserDataKeyId,userId,PlayCount,PlaybackPositionTicks,DateLastSearchedInt) VALUES(12,1,2,40,100);
    UPDATE accounts.LocalUsersv2 SET data='{"Name":"Renamed reader"}' WHERE Id=1;
    DELETE FROM accounts.LocalUsersv2 WHERE Id=2;
    DELETE FROM MediaItems WHERE Id IN (15,16)`);
  const source = readEmby(), retained = new Set();
  await applyToJellyfin(source, targetBefore, original.rows, targetBefore.rows, { retainRowBaseline: (key: string) => retained.add(key) });
  assert.deepEqual(new Set(values('SELECT Id FROM BaseItems').flat()), new Set(types.filter(([id]) => id !== 15).map(([id]) => stored(id))));
  assert.deepEqual(values('SELECT Id,Username FROM Users'), [[stored(90), 'Renamed reader']]);
  assert.deepEqual(values('SELECT ParentId,SeriesId,SeasonId,TopParentId,SeriesPresentationUniqueKey,Overview FROM BaseItems WHERE Id=?', stored(12)),
    [[stored(11), stored(10), stored(11), stored(20), 'series-key', 'Edited episode']]);
  assert.deepEqual(new Set(values('SELECT ParentItemId FROM AncestorIds WHERE ItemId=?', stored(12)).flat()), new Set([11, 10, 20, 19].map(stored)));
  assert.deepEqual(values('SELECT ParentId,ChildId FROM LinkedChildren'), [[stored(13), stored(12)]]);
  assert.deepEqual(values('SELECT ItemId,ProviderValue FROM BaseItemProviders'), [[stored(12), '123']]);
  assert.deepEqual(values('SELECT ItemId,Name FROM Chapters'), [[stored(12), 'First chapter']]);
  assert.deepEqual(values('SELECT ItemId,StartTicks,EndTicks FROM MediaSegments'), [[stored(12), 10, 20]]);
  assert.deepEqual(values('SELECT ItemId,PeopleId FROM PeopleBaseItemMap WHERE Role=?', 'Host'), [[stored(12), stored(14)]]);
  assert.deepEqual(values('SELECT Id,Name FROM Peoples WHERE lower(replace(Id,\'-\',\'\'))=?', stored(21).replaceAll('-', '')),
    [[stored(21), 'Existing credit with the same GUID']]);
  assert.deepEqual(values('SELECT p.Name FROM PeopleBaseItemMap m JOIN Peoples p ON p.Id=m.PeopleId WHERE m.Role=?', 'Guest'), [['Item 21']]);
  assert.deepEqual(values('SELECT ItemId,UserId,PlayCount,PlaybackPositionTicks FROM UserData'), [[stored(12), stored(90), 2, 40]]);
  assert.deepEqual(values('SELECT ItemId,UserId,Value FROM CustomItemDisplayPreferences'), [[stored(12), stored(90), '100']]);
  assert.deepEqual(values('SELECT IsFolder FROM BaseItems WHERE Id=?', stored(18)), [[1]],
    'An unrelated source edit must preserve the native target value.');
  assert.ok(retained.has('item/' + guid(16)));
  assert.ok(issues.some(issue => fixtureValue(issue, "0") === 'conflict' && fixtureValue(issue, "2") === guid(16) && fixtureValue(issue, "3") === 'deletion'));

  // These navigation and preference columns can carry equivalent GUID text independently of their owner.
  jellyfin.prepare('UPDATE BaseItems SET SeasonId=NULL,SeriesId=?,SeriesPresentationUniqueKey=NULL WHERE Id=?').run(guid(10), stored(12));
  jellyfin.prepare('UPDATE BaseItems SET SeriesId=?,SeriesPresentationUniqueKey=NULL WHERE Id=?').run(guid(10), stored(11));
  const preferenceId = values('SELECT Id FROM CustomItemDisplayPreferences')[0][0];
  jellyfin.prepare('UPDATE CustomItemDisplayPreferences SET ItemId=?,UserId=?').run(guid(12), guid(90));
  const imported = readJellyfin();
  assert.ok(imported.rows.has('search/' + guid(12) + '/' + guid(90)));
  emby.exec("UPDATE UserDatas SET PlayCount=3,DateLastSearchedInt=200; UPDATE MediaItems SET Name='Renamed season' WHERE Id=11");
  const updated = readEmby();
  await applyToJellyfin(updated, imported, source.rows, imported.rows);
  assert.deepEqual(values('SELECT SeriesId,SeasonId,SeasonName,SeriesPresentationUniqueKey FROM BaseItems WHERE Id=?', stored(12)),
    [[stored(10), stored(11), 'Renamed season', 'series-key']]);
  assert.deepEqual(values('SELECT SeriesId,SeriesPresentationUniqueKey FROM BaseItems WHERE Id=?', stored(11)), [[stored(10), 'series-key']]);
  assert.deepEqual(values('SELECT Id,ItemId,UserId,Value FROM CustomItemDisplayPreferences'), [[preferenceId, stored(12), stored(90), '200']]);
  assert.deepEqual(values('SELECT ItemId,UserId,PlayCount FROM UserData'), [[stored(12), stored(90), 3]]);

  const beforeClear = readJellyfin();
  emby.exec('DELETE FROM UserDatas');
  await applyToJellyfin(readEmby(), beforeClear, updated.rows, beforeClear.rows);
  assert.deepEqual(values('SELECT Id FROM CustomItemDisplayPreferences'), []);
  assert.deepEqual(values('SELECT CustomDataKey FROM UserData'), []);
  const beforeReclassification = readEmby(), nativeBeforeReclassification = readJellyfin();
  emby.exec('UPDATE MediaItems SET type=21 WHERE Id=18');
  await applyToJellyfin(readEmby(), nativeBeforeReclassification, beforeReclassification.rows, nativeBeforeReclassification.rows);
  assert.deepEqual(values('SELECT Type,IsFolder FROM BaseItems WHERE Id=?', stored(18)),
    [['MediaBrowser.Controller.Entities.Genre', 0]], 'A source type change derives the new native discriminator.');
  assert.deepEqual(values('PRAGMA foreign_key_check'), []);
});

test('duplicate target GUID spellings include unsupported items and unreferenced credits', async t => {
  const { emby, jellyfin, readEmby, readJellyfin, applyToJellyfin } = await exchangeFixture(t);
  emby.prepare("INSERT INTO MediaItems(Id,guid,type,Name) VALUES(1,?,5,'Movie')").run(toBlob(guid(1)));
  const source = readEmby();
  await applyToJellyfin(source, readJellyfin());
  const movie = jellyfin.prepare('SELECT * FROM BaseItems WHERE Id=?').get(guid(1));
  insert(jellyfin, 'BaseItems', { ...movie, Id: stored(1), Type: 'Plugin.PreservedItem' });
  assert.throws(readJellyfin, new RegExp('Duplicate mapped identity: ' + guid(1)));
  jellyfin.prepare('DELETE FROM BaseItems WHERE Id=?').run(guid(1));
  await assert.rejects(applyToJellyfin(source, readJellyfin()), /Cannot replace unsupported Jellyfin item type Plugin\.PreservedItem/u);
  assert.deepEqual(jellyfin.prepare('SELECT Id,Type FROM BaseItems').all().map(row => [row.Id, row.Type]), [[stored(1), 'Plugin.PreservedItem']]);
  const credit = jellyfin.prepare('INSERT INTO Peoples(Id,Name) VALUES(?,?)');
  credit.run(guid(2), 'One'); credit.run(stored(2), 'Two');
  assert.throws(readJellyfin, new RegExp('Duplicate mapped identity: ' + guid(2)));
});
