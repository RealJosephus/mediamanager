import { fixtureValue } from '../helpers/required-fixture.ts';

import type { ArchiveBinding } from '../../src/storage-bootstrap.js';
import type { BackupArchive, BackupFile, SaveBackupPayload } from '../../src/system/backup-archive.js';
import type { BackupSourceVersion } from '../../src/system/backup-files.js';
import { fixtureField } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer, text } from 'node:stream/consumers';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { quoteIdentifier } from '../../src/database/model.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { IdentityAccessMap, VirtualFileSystem } from '../../src/storage/index.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { sourceUriFromPath } from '../../src/storage/uri.js';
import { readZipDirectory } from '../../src/storage/zip-directory.js';
import { captureBackupSnapshot } from '../../src/system/backup-database.js';
import { backupDestination, backupRoots, captureBackupFiles, restoreBackupFile, snapshotBackupFiles } from '../../src/system/backup-files.js';
import { BackupRestored, SystemBackups } from '../../src/system/backups.js';
import { createBackupExport } from '../../src/system/backup-export.js';
import { BackupRollback } from '../../src/system/backup-rollback.js';
import { backupFormat, withBackupArchive, writeBackupArchive } from '../../src/system/backup-archive.js';
import { ScheduledTaskFileStore } from '../../src/tasks/scheduled-task-store.js';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';
import { createPostgresTestDatabase, postgresTestRow } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

async function archivedRows(archive: BackupArchive , schema: string, name: string) {
  const inventory = fixtureValue((archive.json('Database/catalog.json') as Record<string, unknown>).layout, "tables");
  const index = (inventory as Array<{ schema: string; name: string }>).findIndex((table: { schema: string; name: string }) => table.schema === schema && table.name === name);
  assert.notEqual(index, -1, name);
  const pages = await text(archive.stream(archive.directory.get('Database/' + index + '.ndjson')!));
  return pages.split('\n').filter(Boolean).flatMap(line => JSON.parse(line));
}

for (const includeDatabase of [false, true]) {
  test('a slow file copy retains its storage generation and allows user writes, Database=' + includeDatabase, async t => {
    const { runtime, database, request, programDataPath } = await createMetadataHttpFixture(t);
    const storedNames = async () => database.withConnection(async db => (await db.client.query(
      'SELECT to_json("Username") AS name FROM ' + quoteIdentifier(db.schemaName) + '."Users"')).rows.map(row => row.name).sort());
    const before = await storedNames();
    assert.ok(before.length > 0);
    const { dataPath } = runtime.applicationPaths;
    const subtitles = path.join(dataPath!, 'subtitles'), trickplay = path.join(dataPath!, 'trickplay');
    const next = path.resolve(programDataPath, '../next-trickplay'), slow = path.join(subtitles, 'held.srt');
    for (const root of [subtitles, trickplay, next]) await mkdir(root, { recursive: true });
    await writeFile(slow, 'subtitle');
    await writeFile(path.join(trickplay, 'tile'), 'admitted volume');
    await writeFile(path.join(next, 'tile'), 'replacement volume');
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const openRead = StorageFileSystem.prototype.openRead;
    t.mock.method(StorageFileSystem.prototype, 'openRead', async function (this: typeof StorageFileSystem.prototype, filename: Parameters<(typeof StorageFileSystem.prototype)['openRead']>[0], ...args: Parameters<typeof openRead> extends [unknown, ...infer Rest] ? Rest : never) {
      if (filename === slow) { entered.resolve(); await resume.promise; }
      return openRead.call(this, filename, ...args);
    });
    const backup = request('/Backup/Create', { method: 'POST', body: { Database: includeDatabase, Subtitles: true, Trickplay: true } });
    try {
      await Promise.race([entered.promise, backup.then(result => assert.fail('Backup ended before the held file: ' + result.status))]);
      const free = await database.withConnection(async db => (await db.client.query(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS free', ['mediamanager:domain-write:' + db.schemaName])).rows[0].free);
      assert.equal(free, true, 'an independent PG connection can acquire the domain writer lock');
      const name = 'Created during file copy';
      const user = await request('/Users/New', { method: 'POST', body: { Name: name } });
      assert.equal(user.status, 200);
      assert.equal((await database.withConnection(db => db.rows('Users', { where: { Username: name } }))).length, 1);

      const config = (await request('/Storage/Configuration')).body;
      config.instances.push({ id: 'next-tiles', type: 'local', config: { root: next, writable: true } });
      config.mounts.push({ instanceId: 'next-tiles', path: '/next-tiles', capabilities: {} });
      config.prefixes.push({ identityRoot: trickplay, accessRoot: '/next-tiles', purpose: 'metadata',
        style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Replacement tile volume.' });
      assert.equal((await request('/Storage/Configuration', { method: 'POST', body: config })).status, 200);
      const liveTile = await runtime.fileSystem.readFile(path.join(trickplay, 'tile'), 'utf8');
      assert.equal(liveTile, 'replacement volume');
      resume.resolve();
      const result = await backup;
      assert.equal(result.status, 200);
      await withBackupArchive(result.body.Path, async archive => {
        const archivedTile = await text(archive.stream(archive.directory.get('Data/trickplay/tile')!));
        assert.equal(archivedTile, 'admitted volume');
        assert.equal(archive.directory.has('Database/catalog.json'), includeDatabase);
        if (includeDatabase) {
          const names = (await archivedRows(archive, database.schemaName, 'Users')).map(row => row.Username);
          assert.deepEqual(names.sort(), before);
        }
        t.diagnostic(JSON.stringify({ includeDatabase, lockAvailableDuringFileRead: free, userStatusBeforeRelease: user.status,
          createStatus: result.status, liveTile, archivedTile }));
      });
    } finally { resume.resolve(); await backup; }
  });
}

test('a database backup retains one snapshot across tables when an independent transaction commits mid-export', async t => {
  const { database, request } = await createMetadataHttpFixture(t);
  const schema = quoteIdentifier(database.schemaName);
  const tables = [
    { name: 'BaseItemProviders', column: 'ProviderValue', key: { ItemId: metadataMovieId, ProviderId: 'ObsoleteFixture' } } as { name: string; column: string; key: { ItemId: string; ProviderId: string; } } & { before?: unknown[] },
    { name: 'BaseItems', column: 'Name', key: { Id: metadataMovieId } } as { name: string; column: string; key: { Id: string; } } & { before?: unknown[] },
  ];
  for (const table of tables) {
    table.before = (await database.client.query('SELECT to_json(' + quoteIdentifier(table.column) + ') AS value FROM ' +
      schema + '.' + quoteIdentifier(table.name))).rows.map(row => row.value).sort();
  }
  const locked = schema + '."BaseItems"';
  let backup: ReturnType<typeof request> | undefined;
  try {
    await database.withConnection(writer => writer.transaction(async db => {
      await db.client.query('LOCK TABLE ' + locked + ' IN ACCESS EXCLUSIVE MODE');
      backup = request('/Backup/Create', { method: 'POST', body: { Database: true } });
      const deadline = AbortSignal.timeout(8000);
      while (!(await db.client.query("SELECT EXISTS (SELECT FROM pg_locks WHERE relation = $1::regclass AND mode = 'AccessShareLock' AND NOT granted) AS waiting",
        [locked])).rows[0].waiting) await delay(20, undefined, { signal: deadline });
      for (const { name, key, column } of tables) assert.equal(await db.update(name, key, { [column]: 'after snapshot' }), 1n);
    }));
    const result = await backup;
    assert.equal(result!.status, 200);
    await withBackupArchive(result!.body.Path, async archive => {
      for (const { name, column, key, before } of tables) {
        const rows = await archivedRows(archive, database.schemaName, name);
        assert.deepEqual(rows.map(row => row[column]).sort(), before);
        assert.equal((await database.rows(name, { where: key }))[0][column], 'after snapshot');
      }
    });
  } finally { await backup; }
});

test('a database backup reads live sequence positions within the writer lock', async t => {
  const database = await createPostgresTestDatabase(t, 'backup_sequence');
  const name = 'archive_position';
  const sequence = quoteIdentifier(database.schemaName) + '.' + quoteIdentifier(name);
  await database.client.query('CREATE SEQUENCE ' + sequence + ' START WITH 33');
  const lockFree = () => database.withChildConnection(async db => (await db.client.query(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS free', ['mediamanager:domain-write:' + db.schemaName])).rows[0].free);
  let observed = false, archived;
  const query = database.client.query.bind(database.client);
  database.queryHook = async (statement, ...args) => {
    if (statement === 'SELECT last_value::text, is_called FROM ' + sequence) {
      observed = true;
      assert.equal(await lockFree(), false);
    }
    return query(statement, ...args);
  };
  try {
    await database.withConnection(db => captureBackupSnapshot(db, async (member, chunks) => {
      const bytes = await buffer(Readable.from(chunks));
      if (member !== 'Database/catalog.json') return bytes.length;
      assert.equal(await lockFree(), true);
      await database.withChildConnection(writer => writer.client.query('SELECT setval($1::regclass, 81)', [sequence]));
      archived = JSON.parse(bytes.toString());
      return bytes.length;
    }, async () => []));
  } finally { database.queryHook = null; }
  assert.equal(observed, true);
  const index = archived!.layout.sequences.findIndex((row: { schema: string; name: string }) => row.schema === database.schemaName && row.name === name);
  assert.deepEqual(archived!.positions[index], { last_value: '33', is_called: false });
});

test('a poster deleted after the database snapshot prevents publishing a dangling image reference', async t => {
  const { database, runtime, request } = await createMetadataHttpFixture(t);
  const poster = path.join(runtime.applicationPaths.metadataPath!, 'backup-poster.jpg');
  await mkdir(path.dirname(poster), { recursive: true });
  await writeFile(poster, 'original poster');
  const imageId = 'c0e0e003-0000-4000-8000-000000000001';
  await database.insert('BaseItemImageInfos', postgresTestRow('BaseItemImageInfos', { Id: imageId, ItemId: metadataMovieId,
    Path: poster, ImageType: 0, DateModified: '2021-01-01 00:00:00' }));
  const locked = quoteIdentifier(database.schemaName) + '."BaseItems"';
  let backup: ReturnType<typeof request> | undefined;
  try {
    await database.withConnection(writer => writer.transaction(async db => {
      await db.client.query('LOCK TABLE ' + locked + ' IN ACCESS EXCLUSIVE MODE');
      backup = request('/Backup/Create', { method: 'POST', body: { Database: true, Metadata: true } });
      const deadline = AbortSignal.timeout(8000);
      while (!(await db.client.query("SELECT EXISTS (SELECT FROM pg_locks WHERE relation=$1::regclass AND mode='AccessShareLock' AND NOT granted) AS waiting",
        [locked])).rows[0].waiting) await delay(20, undefined, { signal: deadline });
      await rm(poster);
      await db.delete('BaseItemImageInfos', { Id: imageId });
    }));
    assert.equal((await backup)!.status, 409);
    assert.deepEqual(await runtime.backups!.list(), []);
  } finally { await backup; }
});

function versionedBackupSource(t: import('node:test').TestContext) {
  const adapter = new MemoryStorageAdapter(), vfs = new VirtualFileSystem(testDouble<NonNullable<ConstructorParameters<typeof VirtualFileSystem>[0]>>({ getInstance: () => adapter }));
  t.after(() => adapter.close());
  const root = '/metadata', identityMap = new IdentityAccessMap();
  vfs.mount({ path: '/files', instanceId: 'metadata', capabilities: { create: true, replace: true, atomicReplace: true } });
  identityMap.addPrefix({ identityRoot: root, accessRoot: '/files', style: 'posix', returnAccess: 'Archived metadata.' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap }), generation = { fileSystem, archiveBinding: async () => 'a'.repeat(64) };
  const roots = [{ root, prefix: 'Data/metadata', api: path.posix, local: false, topOnly: false }];
  const save: SaveBackupPayload = async (_key, source) => (await buffer(Readable.from(source))).length;
  return { adapter, save, write: (content: string) => adapter.write('/poster', Buffer.from(content), { modified: '2021-01-01T00:00:00Z' }),
    snapshot: () => snapshotBackupFiles(roots, '/backups', '/config/storage.json', generation),
    copy: (inventory: readonly BackupSourceVersion [] | undefined, write = save) => captureBackupFiles(roots, '/backups', write, '/config/storage.json', generation, inventory) };
}

test('backup captures and restores URI metadata across directory bindings', async t => {
  const metadataPath = 'webdav://host.example/meta/';
  const adapters = new Map(), vfs = new VirtualFileSystem(testDouble<NonNullable<ConstructorParameters<typeof VirtualFileSystem>[0]>>({ getInstance: id => adapters.get(id) }));
  const identityMap = new IdentityAccessMap(), fileSystem = new StorageFileSystem({ vfs, identityMap });
  t.after(() => fileSystem.close());
  function bind(identityRoot: string, accessRoot: string) {
    const storage = new MemoryStorageAdapter();
    const basePath = decodeURIComponent(new URL(identityRoot).pathname).replace(/\/+$/u, '');
    const relative = (name: string) => decodeURIComponent(new URL(sourceUriFromPath(name)).pathname).slice(basePath.length) || '/';
    const adapter: Pick<MemoryStorageAdapter, 'capabilities' | 'stat' | 'listPage' | 'openRead' | 'write'> = {
      capabilities: storage.capabilities,
      stat: (name, options) => storage.stat(relative(name), options),
      listPage: (name, options) => storage.listPage(relative(name), options),
      openRead: (name, options) => storage.openRead(relative(name), options),
      write: (name, data, options) => storage.write(relative(name), data, options),
    };
    adapters.set(accessRoot, adapter);
    t.after(() => storage.close());
    vfs.mount({ path: accessRoot, instanceId: accessRoot, capabilities: { create: true, replace: true, atomicReplace: true } });
    identityMap.addPrefix(testDouble<NonNullable<Parameters<typeof identityMap.addPrefix>[0]>>({ identityRoot, accessRoot, style: 'uri' as const, returnAccess: 'Archived metadata.' }));
    return storage;
  }
  const metadata = bind(metadataPath, '/metadata'), mounted = bind(metadataPath + '%65xtra%20art/', '/extra-art');
  await metadata.mkdir('/gallery');
  await metadata.write('/gallery/Poster #1.jpg', Buffer.from('poster'));
  await mounted.write('/Backdrop 100%.jpg', Buffer.from('backdrop'));
  const roots = backupRoots({ dataPath: '/data', metadataPath }, testDouble<import('../../src/system/backup-archive.js').BackupOptions>({ Metadata: true })).filter(root => root.prefix === 'Data/metadata');
  const generation = { fileSystem, archiveBinding: async () => 'a'.repeat(64) };
  const inventory = await snapshotBackupFiles(roots, '/backups', '/config/storage.json', generation);
  const saved = new Map<string, string>();
  await captureBackupFiles(roots, '/backups', async (key, source) => {
    const bytes = await text(Readable.from(source));
    saved.set(key, bytes);
    return Buffer.byteLength(bytes);
  }, '/config/storage.json', generation, inventory);
  const expected = new Map([['Data/metadata/gallery/Poster #1.jpg', 'poster'], ['Data/metadata/extra art/Backdrop 100%.jpg', 'backdrop']] satisfies [unknown, unknown][]);
  assert.equal(inventory.length, expected.size);
  assert.deepEqual(saved, expected);

  const stagedDirectory = await mkdtemp(path.join(tmpdir(), 'mediamanager-uri-backup-'));
  t.after(() => rm(stagedDirectory, { recursive: true, force: true }));
  const key = 'Data/metadata/extra art/Backdrop 100%.jpg', target = backupDestination(roots, key);
  assert.equal(target.filename, metadataPath + 'extra%20art/Backdrop%20100%25.jpg');
  assert.equal(inventory.find(entry => entry.key === key)!.filename, target.filename);
  const stagedFile = path.join(stagedDirectory, 'entry');
  await writeFile(stagedFile, saved.get(key)!);
  await mounted.write('/Backdrop 100%.jpg', Buffer.from('changed'));
  await restoreBackupFile(target, stagedFile, { size: Buffer.byteLength(saved.get(key)!) }, fileSystem);
  assert.equal(await fileSystem.readFile(target.filename, 'utf8'), 'backdrop');
});

test('backup uses strong storage versions even for replacements with the same size and timestamp', async t => {
  const { adapter, write, snapshot, copy, save } = versionedBackupSource(t);
  await write('aaaa');
  const inventory = await snapshot(), before = await adapter.stat('/poster');
  const open = adapter.openRead.bind(adapter), reader = t.mock.method(adapter, 'openRead', open);
  await copy(inventory);
  assert.equal(reader.mock.calls[0].arguments[1]!.ifMatch, before.version);

  await write('bbbb');
  await assert.rejects(copy(inventory), { status: 409 });
  assert.equal(reader.mock.callCount(), 1);
  const replacement = await snapshot();
  reader.mock.mockImplementationOnce(async (name, options) => { await write('cccc'); return open(name, options); });
  await assert.rejects(copy(replacement), error => failureProperty(error, 'status') === 409 && fixtureField(failureProperty(error, 'cause'), 'code') === 'version-changed');
  await assert.rejects(copy(await snapshot(), async (...args) => {
    const size = await save(...args); await write('dddd'); return size;
  }), { status: 409 });
  await assert.rejects(copy(await snapshot(), async (...args) => {
    const size = await save(...args); await adapter.delete('/poster'); return size;
  }), error => failureProperty(error, 'status') === 409 && fixtureField(failureProperty(error, 'cause'), 'code') === 'ENOENT');
  await write('eeee');
  reader.mock.mockImplementationOnce(async (name, options) => { await adapter.delete(name); return open(name, options); });
  await assert.rejects(copy(await snapshot()), error => failureProperty(error, 'status') === 409 && fixtureField(failureProperty(error, 'cause'), 'code') === 'not-found');
});

test('backup distinguishes source conflicts from archive writes and reader cleanup failures', async t => {
  const { adapter, write, snapshot, copy } = versionedBackupSource(t);
  await write('data');
  const inventory = await snapshot(), open = adapter.openRead.bind(adapter);
  const missing = Object.assign(new Error('archive destination removed'), { code: 'ENOENT' });
  await assert.rejects(copy(inventory, async () => { throw missing; }), error => error === missing);
  const unavailable = Object.assign(new Error('storage unavailable'), { code: 'unavailable' });
  const cleanup = Object.assign(new Error('temporary reader state missing'), { code: 'not-found' });
  const reader = t.mock.method(adapter, 'openRead', open);
  reader.mock.mockImplementationOnce(async () => { throw unavailable; });
  await assert.rejects(copy(inventory), error => error === unavailable);
  reader.mock.mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    return { stream: handle.stream, async close() { await handle.close(); throw cleanup; } };
  });
  await assert.rejects(copy(inventory), error => error === cleanup);
  const changed = Object.assign(new Error('source replaced while reading'), { code: 'version-changed' });
  reader.mock.mockImplementationOnce(async () => ({
    stream: (async function* () { yield Buffer.from('da'); throw changed; })(), async close() { throw cleanup; },
  }));
  await assert.rejects(copy(inventory), error => error instanceof AggregateError
    && error.errors[0].status === 409 && error.errors[0].cause === changed && error.errors[1] === cleanup);
});

test('task history restores to the scheduler filesystem while a mounted volume remains independent', async t => {
  const { runtime, request, programDataPath } = await createMetadataHttpFixture(t);
  const backups = runtime.backups;
  const history = new ScheduledTaskFileStore({ ...backups!.paths, taskId: '0123456789abcdef0123456789abcdef' });
  t.after(() => history.close());
  const volume = path.resolve(programDataPath, '../task-history-volume'), basename = path.basename(history.historyPath);
  const mountedFile = path.join(volume, basename), key = 'Data/ScheduledTasks/' + basename;
  await mkdir(volume);
  await history.saveHistory({ Name: 'Scheduler history' });
  await writeFile(mountedFile, 'Archived volume history');
  const config = (await request('/Storage/Configuration')).body;
  config.instances.push({ id: 'mounted-history', type: 'local', config: { root: volume, writable: true } });
  config.mounts.push({ instanceId: 'mounted-history', path: '/mounted-history',
    capabilities: { create: true, replace: true, atomicReplace: true } });
  config.prefixes.push({ identityRoot: path.dirname(history.historyPath), accessRoot: '/mounted-history', purpose: 'metadata',
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Original task volume' });
  assert.equal((await request('/Storage/Configuration', { method: 'POST', body: config })).status, 200);
  const current = await backups!.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
  await withBackupArchive(current.Path, zip => {
    assert.equal(fixtureValue(zip.json('mediamanager.json'), 'format'), backupFormat);
    assert.deepEqual(zip.json(key), { Name: 'Scheduler history' });
  });
  await history.saveHistory({ Name: 'Newer scheduler history' });
  const lifecycle = { admit: () => ({ cancel() {} }) };
  await writeFile(mountedFile, 'Independent volume history');
  const pending = await backups!.stageRestore(current.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(lifecycle));
  assert.notEqual((await backups!.restoreStatus()).LastCommitted, pending.operationId);
  await assert.rejects(backups!.restorePending(), BackupRestored);
  assert.equal((await backups!.restoreStatus()).LastCommitted, pending.operationId);
  assert.deepEqual(await history.loadHistory(), { Name: 'Scheduler history' });
  assert.equal(await readFile(mountedFile, 'utf8'), 'Independent volume history');
});

test('restoring playlist XML keeps the archived change time read by the next metadata scan', async t => {
  const { runtime } = await createMetadataHttpFixture(t);
  const root = path.join(runtime.applicationPaths.dataPath!, 'playlists', 'timestamp-test');
  const filename = path.join(root, 'playlist.xml'), modified = '2019-01-01T04:05:06.1234567Z';
  await mkdir(root, { recursive: true });
  await runtime.fileSystem.writeFile(filename, Buffer.from('<Item><LocalTitle>Older title</LocalTitle></Item>'), { modified });
  const before = (await stat(filename, { bigint: true })).mtimeNs;
  const backups = runtime.backups, archive = await backups!.create({ Database: true, Metadata: false, Subtitles: false, Trickplay: false });
  await writeFile(filename, '<Item/>');
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  await assert.rejects(backups!.restorePending(), BackupRestored);
  assert.equal((await stat(filename, { bigint: true })).mtimeNs, before);
  assert.equal(await readFile(filename, 'utf8'), '<Item><LocalTitle>Older title</LocalTitle></Item>');
});

test('backup risk follows separately mounted data, configuration and artwork', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mm-backup-source-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const external = process.platform === 'linux' ? '/dev/shm' : tmpdir();
  const mount = await mkdtemp(path.join(external, 'mm-backup-mount-'));
  t.after(() => rm(mount, { force: true, recursive: true }));
  const programDataPath = path.join(root, 'server'), dataPath = path.join(root, 'data');
  const directory = path.join(dataPath, 'backups'), target = path.join(mount, 'export'), volume = path.join(mount, 'source');
  for (const folder of [programDataPath, dataPath, directory, target, volume]) await mkdir(folder);
  const shared = (await stat(root)).dev === (await stat(mount)).dev;
  t.diagnostic('Distinct backup fixture devices: ' + !shared);
  const paths = { programDataPath, dataPath };
  const inventory = { paths, directory, list: async () => [] };
  const service = await createBackupExport(inventory, target, async () => []);
  const first = await service.review();
  assert.equal(first.details.Available, true);
  assert.equal(first.details.SameVolume, shared);
  for (const key of ['metadataPath', 'defaultMetadataPath', 'configurationDirectoryPath', 'dataPath']) {
    inventory.paths = { ...paths, [key]: volume };
    const review = await service.review();
    assert.equal(review.details.Available, true);
    assert.equal(review.details.SameVolume, true, key);
    if (!shared) assert.notDeepEqual(review.revision, first.revision);
  }
  inventory.paths = { programDataPath, dataPath: volume };
  inventory.directory = path.join(volume, 'backups');
  assert.equal((await service.review()).details.LocalSameVolume, true);
});

test('a reviewed backup copies to an operator mount once and survives conflicting writes and mount changes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mm-export-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const target = path.join(root, '外部');
  await mkdir(target);
  const { runtime, request, programDataPath } = await createMetadataHttpFixture(t, {
    environment: { ...process.env, MEDIAMANAGER_BACKUP_EXPORT: target }
  });
  const review = () => request('/Backup/Export');
  const first = await review();
  assert.equal(first.status, 200);
  assert.equal(first.body.Available, true);
  assert.equal(first.body.Target, await realpath(target));
  assert.equal(first.body.LocalSameVolume, true);
  assert.equal(first.body.SameVolume, true);
  assert.equal(first.body.Directory, runtime.backups!.directory);
  const created = await request('/Backup/Create', { method: 'POST', body: { Database: true } });
  assert.equal(created.status, 200);
  const local: string = created.body.Path;
  const name = path.basename(local), output = path.join(target, name);
  const listing = await request('/Backup');
  assert.equal(listing.headers.get('X-MediaManager-Backup-Storage'), '1');
  assert.deepEqual(listing.body, [created.body]);
  const current = await review();
  const tag = current.headers.get('etag')!;
  assert.equal(current.body.ArchiveTag, listing.headers.get('etag'));
  const copy = (etag?: string, archive = name) => request('/Backup/Export', { method: 'POST',
    headers: etag ? { 'If-Match': etag } : {}, body: { ArchiveFileName: archive } });
  const verify = (etag?: string, archive = name) => request('/Backup/Export?' + new URLSearchParams({ ArchiveFileName: archive }),
    { headers: etag ? { 'If-Match': etag } : {} });
  assert.equal((await copy()).status, 428);
  assert.equal((await copy('*')).status, 412);
  assert.equal((await copy(first.headers.get('etag')!)).status, 412);
  assert.equal((await copy(tag, '../' + name)).status, 400);
  assert.equal((await copy(tag, 'unknown.zip')).status, 409);
  assert.equal((await verify()).status, 428);
  assert.equal((await verify('*')).status, 412);
  assert.equal((await verify(first.headers.get('etag')!)).status, 412);
  assert.equal((await verify(tag, '../' + name)).status, 400);
  assert.equal((await verify(tag, 'unknown.zip')).status, 409);
  assert.equal((await request('/Backup/Export?ArchiveFileName=a.zip&archivefilename=b.zip', { headers: { 'If-Match': tag } })).status, 400);
  assert.equal((await verify(tag)).status, 404);
  assert.deepEqual(await readdir(target), []);
  const original = await readFile(local);
  const receipt = { ArchiveFileName: name, Bytes: String(original.length),
    Sha256: createHash('sha256').update(original).digest('hex'), AlreadyPresent: false };
  assert.deepEqual((await copy(tag)).body, receipt);
  assert.deepEqual(await readFile(output), original);
  const before = await stat(output, { bigint: true });
  const recovered = await verify(tag);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('etag'), tag);
  assert.equal(recovered.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(recovered.body, { ...receipt, AlreadyPresent: true });
  const after = await stat(output, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs], [before.ino, before.mtimeNs, before.ctimeNs]);
  assert.deepEqual((await copy(tag)).body, { ...receipt, AlreadyPresent: true });
  const replaced = Buffer.alloc(original.length, 7);
  await writeFile(output, replaced);
  assert.equal((await verify(tag)).status, 409);
  assert.equal((await copy(tag)).status, 409);
  assert.deepEqual(await readFile(output), replaced);
  assert.deepEqual(await readdir(target), [name]);
  await rename(target, path.join(root, 'detached'));
  await mkdir(target);
  assert.equal((await verify(tag)).status, 412);
  assert.equal((await copy(tag)).status, 412);
  const changed = await review();
  assert.equal(changed.body.Available, false);
  assert.equal((await copy(changed.headers.get('etag')!)).status, 409);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(await readFile(local), original);
  const inside = await createBackupExport(runtime.backups!, programDataPath, async () => []);
  const media = await createBackupExport(runtime.backups!, target, async () => [root]);
  for (const service of [inside, media]) assert.equal((await service.review()).details.Available, false);
});

test('elevated Backup routes create, list and read genuine archives with selectable payloads', async t => {
  const { runtime, request, reader, errors } = await createMetadataHttpFixture(t);
  const routes = [['GET', '/Backup'], ['GET', '/Backup/Manifest'], ['POST', '/Backup/Create'], ['POST', '/Backup/Restore'],
    ['GET', '/Backup/Restore/Status'], ['GET', '/Backup/Export'], ['POST', '/Backup/Export'],
    ['GET', '/Storage/Status']] satisfies [unknown, unknown][];
  for (const [method, route] of routes) {
    assert.ok(runtime.implementedRoutes.includes(method + ' ' + route));
    for (const [token, status] of [[null, 401], [reader, 403]] satisfies [unknown, unknown][]) assert.equal((await request(route, { method, token })).status, status);
  }
  for (const [token, status] of [[null, 401], [reader, 403]] satisfies [unknown, unknown][]) {
    assert.equal((await request('/Backup/Export?ArchiveFileName=private.zip', { token })).status, status);
  }
  const status = await request('/Storage/Status');
  assert.equal(status.status, 200);
  assert.equal(Object.hasOwn(status.body, 'portableMountContract'), false);
  const unconfigured = await request('/Backup/Export');
  assert.equal(unconfigured.body.Available, false);
  assert.equal(unconfigured.body.Configured, false);
  assert.equal(Object.hasOwn(unconfigured.body, 'Target'), false);
  assert.deepEqual((await request('/Backup')).body, []);
  assert.equal((await request('/Backup/Manifest')).status, 400);
  assert.equal((await request('/Backup/Manifest?path=missing.zip')).status, 404);
  assert.equal((await request('/Backup/Restore', { method: 'POST', body: { ArchiveFileName: 'missing.zip' } })).status, 404);
  assert.equal((await request('/Backup/Create', { method: 'POST', body: { Database: 'false' } })).status, 400);
  assert.ok(runtime.libraryScanLifecycle);
  runtime.libraryScanLifecycle.isScanRunning = true;
  try {
    for (const accept of ['application/json', '*/*']) {
      const blocked = await request('/Backup/Create', { method: 'POST', body: { Database: true }, accept });
      assert.equal(blocked.status, 500);
      assert.equal(blocked.contentType, 'text/plain');
      assert.equal(blocked.bytes.toString(), 'Error processing request.');
      assert.equal(blocked.headers.get('X-MediaManager-Backup'), 'library-scan');
    }
    assert.deepEqual((await request('/Backup')).body, []);
  } finally { runtime.libraryScanLifecycle.isScanRunning = false; }
  for (const include of [false, true]) {
    const options = { Database: include, Metadata: false, Trickplay: false, Subtitles: false };
    const created = await request('/Backup/Create', { method: 'POST', body: include ? {} : { database: false } });
    assert.equal(created.status, 200, errors.map(error => failureProperty(error, 'stack')).join('\n'));
    assert.deepEqual(created.body.Options, options);
    const { Path: archive } = created.body;
    assert.equal(path.dirname(archive), path.join(runtime.applicationPaths.dataPath!, 'backups'));
    const manifest = await request('/Backup/Manifest?path=' + encodeURIComponent(archive));
    assert.equal(manifest.status, 200);
    assert.deepEqual(manifest.body, created.body);
    const file = await open(archive);
    try {
      const { entries } = readZipDirectory(file.fd, (await file.stat()).size);
      assert.ok(entries.some(entry => entry.key === 'manifest.json'));
      assert.ok(entries.some(entry => entry.key === 'Database/catalog.json') === include);
      assert.ok(entries.every(entry => !entry.key.startsWith('Data/metadata/')));
      t.diagnostic(JSON.stringify({ database: include, entries: entries.length, bytes: (await file.stat()).size }));
    } finally { await file.close(); }
    assert.deepEqual((await request('/Backup')).body[0], created.body);
  }
  await writeFile(path.join(runtime.applicationPaths.dataPath!, 'backups', 'invalid.zip'), 'not a ZIP archive');
  assert.equal((await request('/Backup/Manifest?path=invalid.zip')).status, 204);
  assert.equal((await request('/Backup')).body.length, 2);
});

test('only a committed restore correlates a lost response and legacy clients need no request ID', async t => {
  const { runtime, request } = await createMetadataHttpFixture(t, { systemLifecycle: {
    closing: false,
    admit(action) {
      assert.equal(action, 'restart');
      return { commit() {}, cancel() {} };
    },
  } });
  const backups = runtime.backups!;
  const archive = await backups.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
  const restore = (id?: string) => request('/Backup/Restore', { method: 'POST', body: {
    ArchiveFileName: path.basename(archive.Path), ...id !== undefined && { MediaManagerRequestId: id },
  } });
  const status = async () => (await request('/Backup/Restore/Status')).body;
  const client = '1c2a44215742446d9ef5dc727b4e56a7';
  assert.equal((await restore('../bad')).status, 400);
  await assert.rejects(stat(backups.pending), { code: 'ENOENT' });
  const before = await status();
  assert.deepEqual(before, { ServerId: 'metadata-http' });
  const operations = new Set<string>();
  for (const id of [client, client, undefined]) {
    const previous = await status();
    const response = await restore(id);
    assert.equal(response.status, 204);
    const operationId = response.headers.get('X-MediaManager-Restore');
    assert.ok(operationId && !operations.has(operationId) && operationId !== id);
    operations.add(operationId);
    assert.deepEqual(await status(), previous);
    await assert.rejects(backups.restorePending(), BackupRestored);
    const committed: { ServerId: string; LastCommitted: string } = { ...before, LastCommitted: operationId };
    assert.deepEqual(await backups.restoreStatus(), { ...committed, LastRequestId: id ?? null });
    // The native DTO serializer omits null properties for legacy requests.
    assert.deepEqual(await status(), id === undefined ? committed : { ...committed, LastRequestId: id });
  }
});

test('a reviewed backup cannot be replaced under the same name before or during restart admission', async t => {
  const { runtime, request } = await createMetadataHttpFixture(t);
  const backups = runtime.backups!;
  const { Path } = await backups.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
  const ArchiveFileName = path.basename(Path);
  const list = await request('/Backup');
  const tag = list.headers.get('etag');
  assert.ok(tag);
  assert.deepEqual(list.body, [(await request('/Backup/Manifest?path=' + encodeURIComponent(ArchiveFileName))).body]);
  assert.equal((await request('/Backup', { headers: { 'If-None-Match': tag } })).status, 304);
  const restore = (expected: string) => request('/Backup/Restore', { method: 'POST', headers: { 'If-Match': expected }, body: { ArchiveFileName } });
  assert.equal((await restore('invalid')).status, 400);
  const clone = Path + '.replacement';
  await writeFile(clone, await readFile(Path));
  const cancel = t.mock.fn();
  await assert.rejects(backups.stageRestore(ArchiveFileName, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({
    admit() {
      renameSync(clone, Path);
      return { cancel, commit: () => assert.fail('A replaced file must not start a restore.') };
    },
  })), { status: 412 });
  assert.equal(cancel.mock.callCount(), 1);
  assert.notEqual((await request('/Backup')).headers.get('etag'), tag);
  assert.equal((await restore(tag)).status, 412);
  await assert.rejects(stat(backups.pending), { code: 'ENOENT' });
  await backups.stageRestore(ArchiveFileName, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({
    admit: () => ({ cancel, commit: () => assert.fail('Only prepare the selected archive.') }),
  }));
  assert.ok((await stat(path.join(backups.pending, 'request.json'))).isFile());
});

test('restore checks server and engine versions before restart admission and again before cold writes', async t => {
  const { runtime, request } = await createMetadataHttpFixture(t);
  const active = runtime.backups;
  const server = (serverVersion: string) => new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...active, serverVersion }));
  const producer = server('13.10.0'), older = server('13.9.0');
  const options = { Database: false, Metadata: false, Subtitles: false, Trickplay: false };
  const config = path.join(active!.paths.configurationDirectoryPath!, 'version-marker.xml');
  await mkdir(path.dirname(config), { recursive: true });
  await writeFile(config, '<marker>archived</marker>');
  const archive = await producer.create(options);
  await writeFile(config, '<marker>current</marker>');
  const rejectAdmission = { admit() { assert.fail('An incompatible restore reserved a restart'); } };
  const pending = path.join(active!.pending, 'request.json');
  const rejected = await request('/Backup/Restore', { method: 'POST', body: { ArchiveFileName: archive.Path } });
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.body, { status: 422, title: 'Backup validation failed', code: 'newer_server_required' });
  await assert.rejects(older.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(rejectAdmission)), { status: 422 });
  await assert.rejects(stat(pending), { code: 'ENOENT' });
  for (const [field, value] of [['BackupEngineVersion', '2.0.0'], ['ServerVersion', 'invalid']] satisfies [unknown, unknown][]) {
    const file = path.join(active!.directory, field + '.zip');
    await writeBackupArchive(file, active!.directory, { ...archive, [field]: value },
      { format: backupFormat, serverId: active!.serverId, metadataPath: active!.paths.metadataPath }, async () => {});
    await assert.rejects(producer.stageRestore(file, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(rejectAdmission)), { status: 422 });
  }

  await producer.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  await assert.rejects(older.restorePending(), { status: 422 });
  assert.equal(await readFile(config, 'utf8'), '<marker>current</marker>');
  const staged = await readFile(pending, 'utf8'), incompatible = JSON.parse(staged);
  incompatible.manifest.BackupEngineVersion = '1.1.0';
  await writeFile(pending, JSON.stringify(incompatible));
  await assert.rejects(producer.restorePending(), { status: 422 });
  assert.equal(await readFile(config, 'utf8'), '<marker>current</marker>');
  await writeFile(pending, staged);
  await assert.rejects(server('13.10.0.0').restorePending(), BackupRestored);
  assert.equal(await readFile(config, 'utf8'), '<marker>archived</marker>');
});

test('a backup missing its storage definition cannot stage or modify the active instance', async t => {
  const { runtime, database } = await createMetadataHttpFixture(t);
  const backups = runtime.backups!;
  const original = await database.rows('BaseItems', { where: { Id: metadataMovieId } });
  await mkdir(backups.directory, { recursive: true });
  const stage = await mkdtemp(path.join(backups.directory, '.incomplete-'));
  const filename = path.join(backups.directory, 'incomplete.zip');
  const key = 'Config/preferences.json';
  await writeBackupArchive(filename, stage, { DateCreated: new Date().toISOString(), ServerVersion: backups.serverVersion,
    BackupEngineVersion: '1.0.0', Options: { Database: false, Metadata: false, Subtitles: false, Trickplay: false } },
    { format: backupFormat, serverId: backups.serverId }, async save => { await save(key, [Buffer.from('{}')]); });
  const restored = path.join(backups.paths.configurationDirectoryPath!, 'preferences.json');
  await writeFile(restored, 'current');
  const sourceBytes = await readFile(filename), storageBefore = await readFile(backups.storageConfigurationPath);
  const cancel = t.mock.fn();
  await assert.rejects(backups.stageRestore(filename, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({
    admit: () => ({ cancel, commit: () => assert.fail('Restore must not restart the instance.') }),
  })), { status: 422, message: /storage definition is missing/u });
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(await readFile(filename), sourceBytes);
  assert.deepEqual(await readFile(backups.storageConfigurationPath), storageBefore);
  assert.deepEqual((await readdir(backups.directory)).filter(name => name.startsWith('.prepare-')), []);
  assert.equal(await readFile(restored, 'utf8'), 'current');
  assert.deepEqual(await database.rows('BaseItems', { where: { Id: metadataMovieId } }), original);
  await assert.rejects(stat(backups.pending), { code: 'ENOENT' });
});

test('staging and cold restore reject an unidentified volume before replacing files or database rows', async t => {
  const { runtime, request, database, programDataPath } = await createMetadataHttpFixture(t);
  const backups = runtime.backups;
  const volume = path.resolve(programDataPath, '../volume'), detached = volume + '-detached';
  const key = 'poster.bin', identity = path.join(backups!.paths.metadataPath!, 'posters');
  await mkdir(volume);
  await writeFile(path.join(volume, key), 'archive');
  const config = (await request('/Storage/Configuration')).body;
  config.instances.push({ id: 'art', type: 'local', config: { root: volume, createRoot: true, writable: true } });
  config.mounts.push({ instanceId: 'art', path: '/art', capabilities: { create: true, replace: true, mkdir: true, atomicReplace: true } });
  config.prefixes.push({ identityRoot: identity, accessRoot: '/art', purpose: 'metadata',
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Original artwork' });
  assert.equal((await request('/Storage/Configuration', { method: 'POST', body: config })).status, 200);
  const marker = path.join(backups!.paths.configurationDirectoryPath!, 'preferences.json');
  await writeFile(marker, '1');
  const archive = await backups!.create({ Database: true, Metadata: true, Subtitles: false, Trickplay: false });
  const unbound = path.join(backups!.directory, 'unbound-mounted.zip');
  const stage = await mkdtemp(path.join(backups!.directory, '.unbound-'));
  await withBackupArchive(archive.Path, zip => writeBackupArchive(unbound, stage, archive, {
    format: backupFormat, serverId: backups!.serverId, metadataPath: backups!.paths.metadataPath,
  }, async save => {
    for (const file of (zip.json('mediamanager.json') as { files: Array<{ key: string }> }).files) {
      if (file.key !== 'Storage/configuration.json') await save(file.key, zip.stream(zip.directory.get(file.key)!));
    }
  }));

  const lifecycle = { admit: () => ({ cancel() {} }) };
  const readonly = path.join(backups!.directory, 'readonly-mounted.zip');
  const readonlyStage = await mkdtemp(path.join(backups!.directory, '.readonly-'));
  await withBackupArchive(archive.Path, zip => writeBackupArchive(readonly, readonlyStage, archive, {
    format: backupFormat, serverId: backups!.serverId, metadataPath: backups!.paths.metadataPath,
  }, async save => {
    for (const { key, storageBinding, mode, mtimeMs } of (zip.json('mediamanager.json') as { files: BackupFile[] }).files) {
      if (key === 'Storage/configuration.json') {
        const definition = zip.json(key) as { mounts: Array<{ instanceId: string; capabilities: Record<string, boolean> }> };
        definition.mounts.find((mount) => mount.instanceId === 'art')!.capabilities = {};
        await save(key, [Buffer.from(JSON.stringify(definition))]);
      } else await save(key, zip.stream(zip.directory.get(key)!), { storageBinding, mode, mtimeMs });
    }
  }));
  await assert.rejects(backups!.stageRestore(readonly, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(lifecycle)), { status: 422, message: /does not support/u });
  await assert.rejects(stat(backups!.pending), { code: 'ENOENT' });
  await writeFile(path.join(volume, key), 'modified on A');
  await writeFile(marker, '2');
  await database.update('BaseItems', { Id: metadataMovieId }, { Name: 'after archive' });
  const selection = await readFile(backups!.storageConfigurationPath);
  const retained = async () => {
    assert.deepEqual(await readFile(backups!.storageConfigurationPath), selection);
    assert.equal(await readFile(marker, 'utf8'), '2');
    assert.equal((await database.rows('BaseItems', { where: { Id: metadataMovieId } }))[0].Name, 'after archive');
  };
  await assert.rejects(backups!.stageRestore(unbound, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(lifecycle)), { status: 422, message: /original storage volume/u });
  await assert.rejects(stat(backups!.pending), { code: 'ENOENT' });
  await retained();
  await rename(volume, detached);
  await assert.rejects(backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(lifecycle)), { status: 422 });
  await assert.rejects(stat(volume), { code: 'ENOENT' });
  await retained();
  await rename(detached, volume);
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(lifecycle));
  await rename(volume, detached);
  await mkdir(volume);
  await writeFile(path.join(volume, key), 'independent B');
  await assert.rejects(backups!.restorePending(), { status: 422, message: /original storage volume/u });
  await retained();
  assert.equal(await readFile(path.join(detached, key), 'utf8'), 'modified on A');
  assert.equal(await readFile(path.join(volume, key), 'utf8'), 'independent B');
  assert.ok((await stat(backups!.pending)).isDirectory());

  // The volume can also change after the inventory passes preflight and the
  // original file has been journaled, just before its replacement.
  const replacement = volume + '-replacement';
  await rename(volume, replacement);
  await rename(detached, volume);
  const prepare = BackupRollback.prototype.prepare;
  const swap = t.mock.method(BackupRollback.prototype, 'prepare', async function (this: typeof BackupRollback.prototype, index: number | StorageFileSystem<Pick<IdentityAccessMap, "resolve">> | ArchiveBinding  | undefined, ...args: Parameters<typeof prepare> extends [unknown, ...infer Rest] ? Rest : never) {
    await prepare.call(this, (index as number), ...args);
    if (fixtureValue(this, "entries", (index as string | number), "key") !== 'Data/metadata/posters/' + key) return;
    await rename(volume, detached);
    await rename(replacement, volume);
  });
  await assert.rejects(backups!.restorePending(), (error: { cause: { status?: unknown } }) => error instanceof AggregateError && error.cause?.status === 422);
  assert.equal(await readFile(path.join(volume, key), 'utf8'), 'independent B');
  assert.equal(await readFile(path.join(detached, key), 'utf8'), 'modified on A');
  swap.mock.restore();
  await rename(volume, replacement);
  await rename(detached, volume);
  await assert.rejects(backups!.restorePending(), BackupRestored);
  assert.equal(await readFile(path.join(volume, key), 'utf8'), 'archive');
  assert.equal(await readFile(path.join(replacement, key), 'utf8'), 'independent B');
});

for (const offline of [false, true]) test('a lost restore commit response is reconciled against the committed receipt, temporarily offline=' + offline, async t => {
  const { runtime, database } = await createMetadataHttpFixture(t);
  const backups = runtime.backups, filename = path.join(backups!.paths.configurationDirectoryPath!, 'commit-marker.json');
  await writeFile(filename, 'archived');
  const archive = await backups!.create({ Database: true, Metadata: false, Subtitles: false, Trickplay: false });
  await writeFile(filename, 'current');
  await database.update('BaseItems', { Id: metadataMovieId }, { Name: 'after backup' });
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  let lost = false;
  const replay = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ async transaction(callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) {
    if (offline && lost) throw new Error('Receipt temporarily unavailable');
    const result = await backups!.store.transaction(callback);
    if (!lost) { lost = true; throw new Error('Commit response was lost'); }
    return result;
  } }) }));
  if (offline) {
    await assert.rejects(replay.restorePending(), AggregateError);
    assert.ok((await stat(path.join(backups!.pending, 'rollback'))).isDirectory());
    assert.equal(await readFile(filename, 'utf8'), 'archived');
    await assert.rejects(backups!.restorePending(), BackupRestored);
  } else await assert.rejects(replay.restorePending(), BackupRestored);
  assert.equal(await readFile(filename, 'utf8'), 'archived');
  assert.notEqual((await database.rows('BaseItems', { where: { Id: metadataMovieId } }))[0].Name, 'after backup');
  await assert.rejects(stat(backups!.pending), { code: 'ENOENT' });
});

test('rollback failure retains the original bytes and their mapping for cold-start recovery', async t => {
  const { runtime } = await createMetadataHttpFixture(t);
  const backups = runtime.backups, filename = path.join(backups!.paths.configurationDirectoryPath!, 'rollback-marker.json');
  await writeFile(filename, 'incoming');
  const archive = await backups!.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
  await writeFile(filename, 'original');
  const beforeRestore = await backups!.restoreStatus();
  await backups!.stageRestore(archive.Path, { closing: false, admit: () => ({ cancel() {}, commit() {} }) },
    undefined, '5be1553a61064cc5bc49f2162c1c546d');
  let fail = true;
  const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ transaction: (callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) => backups!.store.transaction(async db => {
    const result = await callback(db);
    if (fail) {
      fail = false;
      await rm(filename);
      await mkdir(filename);
      throw new Error('Injected restore failure');
    }
    return result;
  }) }) }));
  await assert.rejects(interrupted.restorePending(), AggregateError);
  assert.deepEqual(await backups!.restoreStatus(), beforeRestore);
  const journal = path.join(backups!.pending, 'rollback');
  const records = (await readdir(journal)).filter(name => name.endsWith('.json'));
  let original: Awaited<ReturnType<typeof readFile>> | undefined, originalFile: ReturnType<typeof path.join> | undefined, recordFile: string | undefined;
  for (const name of records) {
    const filename = path.join(journal, name), record = JSON.parse(await readFile(filename, 'utf8'));
    if (record.key === 'Config/rollback-marker.json') {
      recordFile = filename;
      originalFile = path.join(journal, name.replace('.json', '.original'));
      original = await readFile(originalFile, 'utf8');
    }
  }
  assert.equal(original, 'original');
  await rm(filename, { recursive: true });
  await writeFile(originalFile!, 'cut');
  await assert.rejects(backups!.restorePending(), AggregateError);
  await assert.rejects(stat(filename), { code: 'ENOENT' });
  await writeFile(originalFile!, 'replaced');
  await assert.rejects(backups!.restorePending(), AggregateError);
  await assert.rejects(stat(filename), { code: 'ENOENT' });
  await writeFile(originalFile!, original);
  const validRecord = await readFile(recordFile!, 'utf8');
  const incompleteRecord = JSON.parse(validRecord);
  delete incompleteRecord.parentOwner;
  delete incompleteRecord.size;
  delete incompleteRecord.sha256;
  await writeFile(recordFile!, JSON.stringify(incompleteRecord));
  await assert.rejects(backups!.restorePending(), AggregateError);
  await writeFile(recordFile!, validRecord);
  await assert.rejects(backups!.restorePending(), BackupRestored);
  assert.equal((await backups!.restoreStatus()).LastRequestId, '5be1553a61064cc5bc49f2162c1c546d');
  assert.equal(await readFile(filename, 'utf8'), 'incoming');
});

test('compensation leaves independent edits to both new and pre-existing targets intact', async t => {
  const { runtime } = await createMetadataHttpFixture(t);
  const backups = runtime.backups;
  const config = path.join(backups!.paths.configurationDirectoryPath!, 'owned-config.json');
  const art = path.join(backups!.paths.metadataPath!, 'owned-art.xml');
  await mkdir(path.dirname(art), { recursive: true });
  for (const file of [config, art]) await writeFile(file, 'incoming');
  const archive = await backups!.create({ Database: false, Metadata: true, Subtitles: false, Trickplay: false });
  await writeFile(config, 'original');
  await rm(art);
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  let published = false;
  const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ transaction: (callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) => backups!.store.transaction(async db => {
    const result = await callback(db);
    if (!published) {
      published = true;
      for (const file of [config, art]) await writeFile(file, 'external');
      throw new Error('Interrupted after an independent edit');
    }
    return result;
  }) }) }));
  await assert.rejects(interrupted.restorePending(), AggregateError);
  await assert.rejects(backups!.restorePending(), AggregateError);
  for (const file of [config, art]) {
    assert.equal(await readFile(file, 'utf8'), 'external');
    await rm(file);
  }
  await assert.rejects(backups!.restorePending(), BackupRestored);
  for (const file of [config, art]) assert.equal(await readFile(file, 'utf8'), 'incoming');
});

test('a cold start reclaims a partially removed retired restore after finalization loses its response', async t => {
  const { runtime } = await createMetadataHttpFixture(t);
  const backups = runtime.backups;
  const archive = await backups!.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  let transactions = 0;
  const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ async transaction(callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) {
    const result = await backups!.store.transaction(callback);
    if (++transactions === 2) throw new Error('Finalization response lost');
    return result;
  } }) }));
  await assert.rejects(interrupted.restorePending(), /Finalization response lost/u);
  await assert.rejects(stat(backups!.pending), { code: 'ENOENT' });
  const retired = (await readdir(backups!.directory)).filter(name => name.startsWith('.applied-'));
  assert.equal(retired.length, 1);
  const journal = path.join(backups!.directory, retired[0], 'rollback');
  const original = (await readdir(journal)).find(name => name.endsWith('.original'));
  assert.ok(original);
  await rm(path.join(journal, original));
  const unrelated = path.join(backups!.directory, '.applied-personal');
  await mkdir(unrelated);
  await backups!.restorePending();
  await assert.rejects(stat(path.join(backups!.directory, retired[0])), { code: 'ENOENT' });
  assert.ok((await stat(unrelated)).isDirectory());
});

test('rollback removes only its own empty directories in host configuration and mounted storage', async t => {
  const { runtime } = await createMetadataHttpFixture(t);
  const backups = runtime.backups;
  const roots = [path.join(backups!.paths.configurationDirectoryPath!, 'users', 'restore-directories'),
    path.join(backups!.paths.metadataPath!, 'restore-directories')];
  for (const root of roots) {
    for (const name of ['created/deep', 'occupied', 'replaced', 'existing']) {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, 'marker.json'), 'archived');
    }
  }
  const archive = await backups!.create({ Database: false, Metadata: true, Subtitles: false, Trickplay: false });
  for (const root of roots) {
    for (const name of ['created', 'occupied', 'replaced']) await rm(path.join(root, name), { recursive: true });
    await rm(path.join(root, 'existing', 'marker.json'));
  }
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  let fail = true;
  const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ transaction: (callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) => backups!.store.transaction(async db => {
    const result = await callback(db);
    if (fail) {
      fail = false;
      for (const root of roots) {
        await writeFile(path.join(root, 'occupied', 'other'), 'external');
        await rename(path.join(root, 'replaced'), path.join(root, 'moved'));
        await mkdir(path.join(root, 'replaced'));
        await writeFile(path.join(root, 'replaced', 'marker.json'), 'external replacement');
      }
      const journal = path.join(backups!.pending, 'rollback');
      let verifiedBinding = false;
      for (const name of (await readdir(journal)).filter(name => name.endsWith('.dir'))) {
        const file = path.join(journal, name);
        const record = JSON.parse(await readFile(file, 'utf8'));
        if (record.storageBinding && record.key.includes('/created/')) {
          assert.equal(typeof record.owner, 'string');
          assert.equal(Object.hasOwn(record, 'binding'), false);
          verifiedBinding = true;
          break;
        }
      }
      assert.equal(verifiedBinding, true);
      throw new Error('Interrupted after file publication');
    }
    return result;
  }) }) }));
  await assert.rejects(interrupted.restorePending(), /Interrupted after file publication/u);
  for (const root of roots) {
    await assert.rejects(stat(path.join(root, 'created')), { code: 'ENOENT' });
    assert.deepEqual(await readdir(path.join(root, 'existing')), []);
    assert.deepEqual(await readdir(path.join(root, 'occupied')), ['other']);
    assert.equal(await readFile(path.join(root, 'replaced', 'marker.json'), 'utf8'), 'external replacement');
    assert.equal(await readFile(path.join(root, 'moved', 'marker.json'), 'utf8'), 'archived');
  }
  await assert.rejects(stat(path.join(backups!.pending, 'rollback')), { code: 'ENOENT' });
});

test('an offline restore volume retains its original while independent host files finish rollback', async t => {
  const { runtime, request, programDataPath } = await createMetadataHttpFixture(t);
  const backups = runtime.backups, volume = path.resolve(programDataPath, '../recover-volume'), detached = volume + '-detached';
  const identity = path.join(backups!.paths.metadataPath!, 'recover-art'), remote = path.join(volume, 'marker');
  const host = path.join(backups!.paths.configurationDirectoryPath!, 'recover-host.json');
  const hostDirectory = path.join(backups!.paths.configurationDirectoryPath!, 'users', 'recover-directory');
  await mkdir(volume);
  await mkdir(hostDirectory, { recursive: true });
  await writeFile(path.join(hostDirectory, 'entry.json'), 'archived');
  await writeFile(remote, 'archived volume');
  await writeFile(host, 'archived host');
  const config = (await request('/Storage/Configuration')).body;
  config.instances.push({ id: 'recover-art', type: 'local', config: { root: volume, writable: true } });
  config.mounts.push({ instanceId: 'recover-art', path: '/recover-art', capabilities: { create: true, replace: true, atomicReplace: true } });
  config.prefixes.push({ identityRoot: identity, accessRoot: '/recover-art', purpose: 'metadata',
    style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Recoverable artwork' });
  assert.equal((await request('/Storage/Configuration', { method: 'POST', body: config })).status, 200);
  const archive = await backups!.create({ Database: false, Metadata: true, Subtitles: false, Trickplay: false });
  await rm(hostDirectory, { recursive: true });
  await writeFile(host, 'original host');
  await writeFile(remote, 'original volume');
  await backups!.stageRestore(archive.Path, testDouble<import('../../src/system/lifecycle.js').LifecycleControl>({ admit: () => testDouble<Readonly<{ commit(): void; cancel(): void; }>>(({ cancel() {} })) }));
  let offline = false;
  const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({ ...backups, withRestoreStorage(definition: unknown, operation: Parameters<NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>["withRestoreStorage"]>>[1]) {
    if (offline) throw new Error('Storage unavailable during compensation');
    return backups!.withRestoreStorage(definition, operation);
  }, store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({ transaction: (callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>["transaction"]>>[0]) => backups!.store.transaction(async db => {
    const result = await callback(db);
    if (!offline) {
      offline = true;
      await rename(volume, detached);
      await mkdir(volume);
      await writeFile(remote, 'independent replacement');
      throw new Error('Interrupted before commit');
    }
    return result;
  }) }) }));
  await assert.rejects(interrupted.restorePending(), AggregateError);
  assert.equal(await readFile(host, 'utf8'), 'original host');
  await assert.rejects(stat(hostDirectory), { code: 'ENOENT' });
  const journal = path.join(backups!.pending, 'rollback');
  const names = await readdir(journal);
  assert.ok(names.some(name => name.endsWith('.dir.done')));
  const pending = names.filter(name => /^\d+\.json$/u.test(name));
  let original: Awaited<ReturnType<typeof readFile>> | undefined;
  for (const name of pending) {
    if (JSON.parse(await readFile(path.join(journal, name), 'utf8')).key === 'Data/metadata/recover-art/marker') {
      original = await readFile(path.join(journal, name.replace('.json', '.original')), 'utf8');
    }
  }
  assert.equal(original, 'original volume');
  await writeFile(host, 'after independent rollback');
  await mkdir(hostDirectory);
  await assert.rejects(backups!.restorePending(), AggregateError);
  assert.deepEqual(await readdir(hostDirectory), []);
  assert.equal(await readFile(host, 'utf8'), 'after independent rollback');
  assert.equal(await readFile(remote, 'utf8'), 'independent replacement');
  await rename(volume, volume + '-replacement');
  await rename(detached, volume);
  await assert.rejects(backups!.restorePending(), BackupRestored);
  assert.equal(await readFile(host, 'utf8'), 'archived host');
  assert.equal(await readFile(remote, 'utf8'), 'archived volume');
});

for (const mode of [0o444, 0o400] as const) {
  test(`DATA-3/CI-03: restore and rollback respect host protections for read-only 0${mode.toString(8)} files`, async t => {
    const { runtime } = await createMetadataHttpFixture(t);
    const backups = runtime.backups!;
    const targetFile = path.join(backups.paths.configurationDirectoryPath!, `readonly-${mode.toString(8)}.json`);
    await writeFile(targetFile, 'archived-readonly-content');
    await chmod(targetFile, mode);
    const permissions = async () => (await stat(targetFile)).mode & 0o777;
    assert.equal((await permissions()) & 0o222, 0);

    const archive = await backups.create({ Database: false, Metadata: false, Subtitles: false, Trickplay: false });
    let cancellations = 0;
    const stage = () => backups.stageRestore(archive.Path, {
      closing: false,
      admit: () => ({ commit() { assert.fail('Unexpected restart'); }, cancel() { cancellations++; } }),
    });

    // POSIX permissions travel with the archive. Windows uses a destination
    // attribute and must not clear it to make an existing file replaceable.
    await rm(targetFile, { force: true });
    await stage();
    await assert.rejects(backups.restorePending(), BackupRestored);
    assert.equal(await readFile(targetFile, 'utf8'), 'archived-readonly-content');
    if (process.platform === 'win32') assert.ok((await permissions()) & 0o200);
    else assert.equal(await permissions(), mode);

    await rm(targetFile, { force: true });
    await writeFile(targetFile, 'original-readonly-content');
    const writable = await permissions();
    if (process.platform === 'win32') {
      const rejection = { status: 422, reason: 'host_file_unavailable' };
      const beforeAdmission = mode === 0o444;
      if (!beforeAdmission) await stage();
      await chmod(targetFile, mode);
      if (beforeAdmission) {
        await assert.rejects(stage(), rejection);
        assert.equal(cancellations, 1);
        await assert.rejects(stat(backups.pending), { code: 'ENOENT' });
      } else {
        await assert.rejects(backups.restorePending(), rejection);
        assert.equal(cancellations, 0);
        assert.ok((await stat(path.join(backups.pending, 'request.json'))).isFile());
      }
      assert.equal(await readFile(targetFile, 'utf8'), 'original-readonly-content');
      assert.equal((await permissions()) & 0o222, 0);
      await assert.rejects(stat(path.join(backups.pending, 'rollback')), { code: 'ENOENT' });
      await chmod(targetFile, writable);
      if (beforeAdmission) await stage();
    } else {
      await chmod(targetFile, mode);
      await stage();
    }

    // Roll back after publication, check the original file and retry the
    // pending operation with the real transaction owner.
    let injected = false;
    const interrupted = new SystemBackups(testDouble<NonNullable<ConstructorParameters<typeof SystemBackups>[0]>>({
      ...backups,
      store: testDouble<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>({
        transaction: (callback: Parameters<NonNullable<NonNullable<import('../../src/database/domain-store.js').DomainStore<import('../../src/database/postgres.js').PostgresDatabase>>['transaction']>>[0]) =>
          backups.store.transaction(async db => {
            const result = await callback(db);
            if (!injected) {
              injected = true;
              throw new Error('Injected failure after read-only file publication');
            }
            return result;
          }),
      }),
    }));
    await assert.rejects(interrupted.restorePending(), /Injected failure after read-only file publication/u);
    assert.equal(await readFile(targetFile, 'utf8'), 'original-readonly-content');
    assert.equal(await permissions(), process.platform === 'win32' ? writable : mode);
    await assert.rejects(stat(path.join(backups.pending, 'rollback')), { code: 'ENOENT' });
    await assert.rejects(backups.restorePending(), BackupRestored);
    assert.equal(await readFile(targetFile, 'utf8'), 'archived-readonly-content');
    assert.equal(await permissions(), process.platform === 'win32' ? writable : mode);
    await assert.rejects(stat(backups.pending), { code: 'ENOENT' });
  });
}
