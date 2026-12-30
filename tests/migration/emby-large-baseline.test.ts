import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { stat, appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { exchange } from '../../src/migration/emby/exchange.js';
import { CatalogStore } from '../../src/migration/emby/catalog-store.js';
import { differenceRows, restoreDifference } from '../../src/migration/emby/handoff.js';
import { readEmbyImportManifest, stateDirectory, verifyState } from '../../src/migration/emby/files.js';
import type { ExchangeEntry } from '../../src/migration/emby/exchange-contracts.js';
import { toBlob } from '../../src/migration/emby/format.js';
import { exchangeFixture, exchangeId, stoppedEmby, withCatalog } from './emby-exchange-fixture.ts';

test('one identity correspondence replaces thousands of redundant playback and item patches', async t => {
  const store = new CatalogStore();
  t.after(() => store.close());
  const aliases = { users: { old: 'new' }, items: { folder: 'library', actor: 'credit' } };
  const source = new Map<string, ExchangeEntry[1]>(), target = new Map<string, ExchangeEntry[1]>();
  const item = (parent: string, person: string) => ({
    ParentId: parent, SeriesId: parent, Members: [person, parent], People: [{ Id: person, Role: 'Host' }],
    PhysicalFolders: [parent], Name: 'Same film',
  });
  source.set('user/old', { Username: 'Owner' });
  target.set('user/new', { Username: 'Owner' });
  source.set('item/folder', item('folder', 'actor'));
  target.set('item/library', item('library', 'credit'));
  for (let i = 0; i < 10000; i++) {
    source.set('play/' + i + '/old', { PlaybackPositionTicks: i, IsFavorite: true });
    target.set('play/' + i + '/new', { PlaybackPositionTicks: i, IsFavorite: true });
  }
  assert.deepEqual([...differenceRows(target, source, aliases)], []);
  target.set('play/15/new', { PlaybackPositionTicks: 1500000000, IsFavorite: true });
  target.delete('play/7/new');
  const changes = [...differenceRows(target, source, aliases)];
  assert.deepEqual(changes, [['play/15/new', { set: { PlaybackPositionTicks: 1500000000 } }], ['play/7/new', { removed: true }]]);
  async function* input() { yield* changes; }
  const restored = await restoreDifference(source, input(), store, aliases);
  assert.deepEqual(new Map(restored), target);
  assert.equal(restored.size, target.size);
  assert.equal(restored.has('user/old'), false);
  assert.equal(restored.get('play/15/old'), undefined);
  assert.deepEqual(restored.get('item/library'), item('library', 'credit'));
  source.set('user/new', { Username: 'Someone else' });
  assert.throws(() => [...differenceRows(target, source, aliases)], /Ambiguous/);
  await assert.rejects(restoreDifference(source, input(), store, aliases), /Ambiguous/);
});

test('the verified catalog supplies unchanged rows, aliases and large fields without duplicating them in handoff receipts', async t => {
  const store = new CatalogStore();
  t.after(() => store.close());
  const original = new Map<string, ExchangeEntry[1]>();
  const overview = 'Résumé 🎞'.repeat(65536);
  for (let i = 0; i < 128; i++) original.set('item/' + i, { Overview: overview, Name: 'Film ' + i });
  assert.deepEqual([...differenceRows(original, original)], []);
  const target = new Map(original);
  target.set('item/4', { Overview: overview, Year: 2026 });
  target.delete('item/0');
  target.set('item/root', original.get('item/0')!);
  target.delete('item/5');
  target.set('item/added', { Name: 'New' });
  const aliases = { users: {}, items: { '0': 'root' } };
  const changes = [...differenceRows(target, original, aliases)];
  assert.equal(changes.length, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(changes)) < 300);
  async function* input(entries: ExchangeEntry[]) { yield* entries; }
  const restored = await restoreDifference(original, input(changes), store, aliases);
  assert.deepEqual(new Map(restored), target);
  assert.equal(restored.get('item/10'), original.get('item/10'));
  const legacy: ExchangeEntry[] = [...changes, ['item/root', {}], ['item/0', { removed: true }]];
  assert.deepEqual(new Map(await restoreDifference(original, input(legacy), store, aliases, 'changes')), target);
  await assert.rejects(restoreDifference(original, input([...changes, ...changes]), store, aliases), /Repeated/);
  await assert.rejects(restoreDifference(original, input([['item/2', { set: { Streams: [null] } }]]), store), /baseline/);
  await assert.rejects(restoreDifference(original, input([['item/404', { removed: true }]]), store), /deletion/);
});

test('one image tick and two subtitle edits retain only their differences and preserve ordered duplicate metadata', async t => {
  const store = new CatalogStore();
  t.after(() => store.close());
  const prefix = '%MetadataPath%/' + '長いフォルダー/'.repeat(100);
  const images = Array.from({ length: 60 }, (_, i) => ({ Path: prefix + i + '.webp', ImageType: 'Backdrop',
    DateModified: '638514387012345679', Width: 1920, Height: 1080 }));
  const streams = Array.from({ length: 64 }, (_, StreamIndex) =>
    ({ StreamIndex, StreamType: 2, Path: prefix + StreamIndex + '.srt', Language: 'en', Title: 'Festival' }));
  const key = 'item/1';
  const row = { Images: images, Streams: streams, Tags: ['A', 'B', 'B', prefix, 'C'], Chapters: [
    { ChapterIndex: 0, Name: prefix }, { ChapterIndex: 1, Name: 'Middle' }, { ChapterIndex: 2, Name: prefix }] };
  const source = new Map([[key, row]]);
  const next = structuredClone(row);
  next.Images[27].DateModified = '638514387012345680';
  next.Streams[0].Language = 'it';
  Reflect.deleteProperty(next.Streams[63], 'Title');
  next.Tags.splice(2, 0, 'B');
  next.Chapters.splice(1, 1);
  const changes = JSON.stringify([...differenceRows(new Map([[key, next]]), source)]);
  assert.ok(!changes.includes(prefix) && Buffer.byteLength(changes) < 500);
  async function* input(entries: ExchangeEntry[]) { yield* entries; }
  const restored = await restoreDifference(source, input(JSON.parse(changes)), store);
  assert.equal(JSON.stringify(restored.get(key)), JSON.stringify(next));
  assert.equal(images[27].DateModified, '638514387012345679');
  assert.equal(streams[63].Title, 'Festival');
  for (const patch of [{ splice: [1, 1000, []] }, { edits: [[0, {}, []], [0, {}, []]] },
    { edits: [[-1, {}, []]] }, { edits: [[0, { Name: 'x' }, ['Name']]] }]) {
    await assert.rejects(restoreDifference(source, input([[key, { lists: { Images: patch } }]]), store), /handoff list/);
  }
});

test('a chunked Emby exchange verifies both endpoints and rejects an unsupported manifest', async t => {
  const fixture = await exchangeFixture(t);
  const overview = 'nested [ { \\ " and UTF-8 \u{1F3AC} ] } '.repeat(4000);
  fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Overview) VALUES(1,?,5,?,?)')
    .run(toBlob(exchangeId(1)), 'Stored movie', overview);
  const source = await stoppedEmby(fixture), manager = path.join(fixture.directory, 'manager');
  assert.equal(await readEmbyImportManifest(source), null);
  await exchange({ direction: 'import', source, output: manager });
  const state = path.join(manager, stateDirectory), manifestPath = path.join(state, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.assetHash, null);
  assert.equal(typeof manifest.embyChapterMarkers, 'boolean');
  assert.deepEqual(await readEmbyImportManifest(manager), manifest);
  const verified = await verifyState(manager, 'jellyfin');
  assert.ok(verified);
  for (const endpoint of ['source', 'target'] as const) {
    const item: ExchangeEntry | undefined = verified.base[endpoint].find(([key]) => key === 'item/' + exchangeId(1));
    assert.equal(item?.[1].Overview, overview);
  }
  for (const damaged of [{ ...manifest, version: 99 }, { ...manifest, assetHash: undefined },
    { ...manifest, assetHash: 'invalid' }, { ...manifest, embyChapterMarkers: undefined }]) {
    await writeFile(manifestPath, JSON.stringify(damaged));
    await assert.rejects(verifyState(manager, 'jellyfin'), /Invalid migration lineage/u);
    await assert.rejects(readEmbyImportManifest(manager), /Invalid migration lineage/u);
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  const unlisted = path.join(state, 'source-metadata');
  await mkdir(unlisted);
  await assert.rejects(readEmbyImportManifest(manager), /Unlisted external metadata/u);
  await assert.rejects(verifyState(manager, 'jellyfin'), /Unlisted external metadata/u);
  await rm(unlisted, { recursive: true });
  await rm(manifestPath);
  await assert.rejects(readEmbyImportManifest(manager), { code: 'ENOENT' });
  await assert.rejects(verifyState(manager, 'jellyfin'), { code: 'ENOENT' });
  const basePath = path.join(state, 'base.json');
  const originalBase = await readFile(basePath);
  const incomplete = JSON.parse(originalBase.toString('utf8'));
  delete incomplete.providerState;
  const refused = path.join(fixture.directory, 'refused');
  for (const base of [incomplete, { ...incomplete, providerState: { targetEdits: [], conflicts: [{ id: exchangeId(1), provider: 'TMDB' }] } }]) {
    const bytes = Buffer.from(JSON.stringify(base));
    await writeFile(basePath, bytes);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, baseHash: createHash('sha256').update(bytes).digest('hex') }));
    await assert.rejects(verifyState(manager, 'jellyfin'), /Invalid migration field baseline/u);
    await assert.rejects(exchange({ direction: 'export', source: manager, output: refused }), /Invalid migration field baseline/u);
    await assert.rejects(stat(refused), { code: 'ENOENT' });
    assert.deepEqual(await readFile(basePath), bytes);
  }
  for (const aliases of [{ items: {} }, { users: null, items: {} }]) {
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(originalBase.toString('utf8')), aliases }));
    await writeFile(basePath, bytes);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, baseHash: createHash('sha256').update(bytes).digest('hex') }));
    await assert.rejects(verifyState(manager, 'jellyfin'), /Expected a GUID mapping for users/u);
    await assert.rejects(exchange({ direction: 'export', source: manager, output: refused }), /Expected a GUID mapping for users/u);
    await assert.rejects(stat(refused), { code: 'ENOENT' });
  }
  await writeFile(basePath, originalBase);
  await writeFile(manifestPath, JSON.stringify(manifest));

  withCatalog(manager, 'jellyfin', (db) => db.prepare('UPDATE BaseItems SET Overview=? WHERE Id=?').run('Edited', exchangeId(1)));
  const returned = await exchange({ direction: 'export', source: manager, output: path.join(fixture.directory, 'returned') });
  withCatalog(returned.output, 'emby', (db) => assert.equal(db.prepare('SELECT Overview FROM MediaItems WHERE Id=1').get()!.Overview, 'Edited'));
  assert.equal(JSON.parse(await readFile(path.join(returned.output, stateDirectory, 'manifest.json'), 'utf8')).version, 1);
  const reimport = await exchange({ direction: 'import', source: returned.output, output: path.join(fixture.directory, 'again') });
  withCatalog(reimport.output, 'jellyfin', (db) => assert.equal(db.prepare('SELECT Overview FROM BaseItems WHERE Id=?').get(exchangeId(1))!.Overview, 'Edited'));
});

test('Emby exchanges 100000 long overviews, resumes publication and reads the sealed baseline on return', { timeout: 1_200_000 }, async t => {
  const fixture = await exchangeFixture(t);
  const count = 100000, overview = 'x'.repeat(3000);
  const insert = fixture.emby.prepare('INSERT INTO MediaItems(Id,guid,type,Name,Overview) VALUES(?,?,5,?,?)');
  fixture.emby.exec('BEGIN');
  for (let i = 1; i <= count; i++) insert.run(i, toBlob(exchangeId(i)), 'Movie ' + i, overview + i);
  fixture.emby.exec('COMMIT');
  const source = await stoppedEmby(fixture);
  const output = path.join(fixture.directory, 'manager'), args = { direction: 'import' as const, source, output };
  await assert.rejects(exchange({ ...args, afterDatabaseCommit() { throw new Error('Interrupted before publication'); } }), /Interrupted before publication/);
  await assert.rejects(stat(output), { code: 'ENOENT' });
  const imported = await exchange(args);
  assert.equal(imported.sourceRecords, count);
  assert.equal(imported.targetRecords, count);
  withCatalog(output, 'jellyfin', (db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM BaseItems WHERE length(Overview)>=3001').get()!.n, count);
    assert.equal(db.prepare('UPDATE BaseItems SET Overview=? WHERE Id=?').run('Return edit', exchangeId(count)).changes, 1);
  });
  const returned = await exchange({ direction: 'export', source: output, output: path.join(fixture.directory, 'returned') });
  assert.equal(returned.changes, 1);
  withCatalog(returned.output, 'emby', (db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM MediaItems').get()!.n, count);
    assert.equal(db.prepare('SELECT Overview FROM MediaItems WHERE Id=?').get(count)!.Overview, 'Return edit');
    assert.equal(db.prepare('SELECT Overview FROM MediaItems WHERE Id=1').get()!.Overview, overview + 1);
  });
  await appendFile(path.join(output, stateDirectory, 'source-0.json'), ' ');
  await assert.rejects(verifyState(output, 'jellyfin'), /Migration field baseline has changed/);
});
