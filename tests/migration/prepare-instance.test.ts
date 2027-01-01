import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createPasswordHash } from '../../src/core/password.js';
import { defaultServerVersion } from '../../src/core/server-identity.js';
import { startProductionInstance } from '../../src/main.js';
import { publishProductionTarget } from '../../src/production-target.js';
import { bindMetadataVolume, metadataVolumeIdentity } from '../../src/migration/metadata-volume.js';
import { beginHandoff, offlineHandoff } from '../../src/migration/offline-handoff.js';
import { serveHandoff } from '../../src/http/handoff-receipt.js';
import { SystemLifecycle } from '../../src/system/lifecycle.js';
import { backupFormat, writeBackupArchive } from '../../src/system/backup-archive.js';
import { backupEngineVersion } from '../../src/system/backups.js';
import { createMigrationService } from '../../tools/database/migration-service.ts';
import { migrationWriteFailure } from '../../tools/database/migration-write-failure.ts';
import { executeRecovery, reviewRecovery, reviewRecoveryFolders, recoverySummary } from '../../tools/database/recover-backup.ts';
import { setupResume } from '../../tools/database/setup-resume.ts';
import { serverSelection, stageHandoffSetup } from '../../tools/database/first-start.ts';
import { postgresFootprint, previousJellyfinHandoff } from '../../tools/database/handoff-schema.ts';
import { planActivation } from '../../tools/database/migration-switch.ts';
import { planStorage } from '../../tools/database/plan-storage.ts';
import { exchangeWithReceiver, receiverName } from '../../tools/database/ssh-receiver.ts';
import { toBlob } from '../../src/migration/emby/format.js';
import { exists, fileHash } from '../../src/migration/emby/files.js';
import { createInstanceSeed, writeInitialSettings } from '../../src/migration/instance-seed.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { pendingJellyfinLogins, receiveJellyfinDatabase } from '../../src/migration/jellyfin-stream.js';
import { fileURLToPath } from 'node:url';
import { databaseCliExitCodes, reserveStoppedSqlite } from '../../tools/database/cli-common.ts';
import { migrateInstance } from '../../tools/database/migrate-instance.ts';
import { MissingJellyfinAsset, verifyJellyfinAssets } from '../../src/migration/jellyfin-assets.js';
import { AccountDraft, describePlan, executeMigration, planMigration, revalidateMigration, reviewFolders, storageRecovery } from '../../tools/database/migration-plan.ts';
import { describeInstallation, inspectInstallation, installationLocation, InstallationFiles } from '../../tools/database/installation-storage.ts';
import { accountForCatalogs, readCatalogReceipts } from '../../tools/database/retained-catalogs.ts';
import { inspectMetadata } from '../../src/migration/metadata-inventory.js';
import { containingVolume, parseLinuxVolumes } from '../../src/storage/host-capacity.js';
import { runEmby } from '../../tools/database/emby.ts';
import { exportJellyfinSqlite } from '../../tools/database/export-jellyfin.ts';
import { prepareInstance } from '../../tools/database/prepare-instance.ts';
import { dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { waitForLibraryScan } from '../helpers/wait-for-reviewed-scan.ts';
import { exchangeFixture, exchangeId, stoppedEmby } from './emby-exchange-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a large Emby account review binds every source and destination once across requests', () => {
  const managerAccounts = Array.from({ length: 1100 }, (_, i) => ({ id: exchangeId(i), name: 'Viewer ' + i }));
  const embyAccounts = managerAccounts.map((account, i) => ({ ...account, id: exchangeId(i + 2000) }));
  const pairs = managerAccounts.map(({ id }, i) => [id, embyAccounts[1099 - i]!.id]);
  const draft = new AccountDraft({ managerAccounts, embyAccounts });
  assert.throws(() => draft.complete(undefined), /changed/);
  assert.throws(() => draft.append({ pairs: pairs.slice(0, 513) }), /request/);
  assert.throws(() => draft.append({ pairs: [pairs[1]] }), /accounts/);
  const first = draft.append({ pairs: pairs.slice(0, 512) });
  assert.equal(first.accepted, 512);
  assert.throws(() => draft.complete(first.cursor), /accounts/);
  const duplicate = (target: string) => draft.append({ cursor: first.cursor,
    pairs: [pairs[512], [managerAccounts[513]!.id, target]] });
  assert.throws(() => duplicate(randomUUID()), /accounts/);
  assert.throws(() => duplicate(pairs[0]![1]!), /accounts/);
  assert.throws(() => duplicate(pairs[512]![1]!), /accounts/);
  const second = draft.append({ pairs: pairs.slice(512, 1024), cursor: first.cursor });
  assert.equal(second.accepted, 1024);
  assert.throws(() => draft.append({ pairs: pairs.slice(1024), cursor: first.cursor }), /changed/);
  const last = draft.append({ pairs: pairs.slice(1024), cursor: second.cursor });
  assert.equal(last.accepted, 1100);
  assert.throws(() => draft.complete(second.cursor), /changed/);
  assert.deepEqual(draft.complete(last.cursor), Object.fromEntries(pairs));
});

test('migration errors distinguish SQLite and filesystem limits from PostgreSQL disk exhaustion', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec('PRAGMA max_page_count=2; CREATE TABLE example (value BLOB)');
    assert.throws(() => sqlite.exec('INSERT INTO example VALUES(zeroblob(131072))'), error =>
      migrationWriteFailure(new Error('conversion', { cause: error })) === 'storage-full');
    assert.throws(() => sqlite.exec('SELECT * FROM missing'), error => migrationWriteFailure(error) === 'operator');
  } finally { sqlite.close(); }
  const client = new pg.Client({ connectionString: postgresTestConnectionString });
  await client.connect();
  try {
    // Let PostgreSQL send the real protocol error without exhausting the shared cluster.
    await assert.rejects(client.query("DO $$ BEGIN RAISE SQLSTATE '53100' USING MESSAGE = 'private detail'; END $$"),
      error => migrationWriteFailure(error) === 'postgres-full');
    await assert.rejects(client.query("DO $$ BEGIN RAISE SQLSTATE '53200' USING MESSAGE = 'ENOSPC'; END $$"),
      error => migrationWriteFailure(error) === 'operator');
  } finally { await client.end(); }
  const quota = Object.assign(new Error(), { code: 'EDQUOT' });
  assert.equal(migrationWriteFailure(new AggregateError([quota], 'rollback', { cause: quota })), 'storage-full');
  const primary = new Error('ENOSPC');
  primary.cause = primary;
  assert.equal(migrationWriteFailure(new AggregateError([primary, quota], 'rollback', { cause: primary })), 'operator');
});

test('installation review groups files by volume and counts linked artwork once on disk', async t => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-capacity-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const separate = process.platform === 'linux' && await exists('/dev/shm');
  const metadata = await realpath(await mkdtemp(path.join(separate ? '/dev/shm' : workspace, 'metadata-')));
  t.after(() => rm(metadata, { recursive: true, force: true }));
  const poster = path.join(metadata, 'cover.jpg');
  await writeFile(poster, Buffer.alloc(4100));
  await link(poster, path.join(metadata, 'backdrop.jpg'));
  const usage = new InstallationFiles();
  const inventory = await inspectMetadata(metadata, false, (kind, state) => usage.record(kind, state));
  const plan = await inspectInstallation({ source: workspace, metadata, destination: path.join(workspace, 'new') }, usage);
  const view = describeInstallation(plan, true);
  const [data, artwork, destination] = view.folders;
  const file = await lstat(poster, { bigint: true });
  const same = file.dev === (await lstat(workspace, { bigint: true })).dev;
  assert.equal(view.volumes.length, same ? 1 : 2);
  assert.equal(data.volume, destination.volume);
  assert.equal(artwork.volume === destination.volume, same);
  assert.ok(view.volumes.every(volume => BigInt(volume.availableBytes!) >= 0n));
  assert.equal(inventory.metadataBytes, '8200');
  assert.deepEqual(view.volumes[artwork.volume!].files, [{ kind: 'metadata', bytes: '8200',
    ...process.platform !== 'win32' && { allocatedBytes: String(file.blocks * 512n) } }]);
  assert.doesNotMatch(JSON.stringify(view), /"device"|directoryId|mountId|cover\.jpg|backdrop\.jpg/);
});

test('earlier SQLite usage follows the original files without opening databases or charging the return template twice', async t => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-earlier-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const emby = path.join(workspace, 'Private prior', 'data');
  const jellyfin = path.join(workspace, 'Returned', 'instance', 'data', 'data');
  await mkdir(emby, { recursive: true });
  await mkdir(jellyfin, { recursive: true });
  const library = path.join(emby, 'library.db'), users = path.join(emby, 'users.db');
  const catalog = path.join(jellyfin, 'jellyfin.db');
  await writeFile(library, Buffer.alloc(4097));
  await writeFile(users, Buffer.alloc(256));
  await writeFile(users + '-wal', Buffer.alloc(27));
  await link(library, catalog);
  const source = { kind: 'emby', root: emby, importing: true } as const;
  const first = await accountForCatalogs(workspace, new InstallationFiles(), [], source);
  const both = await accountForCatalogs(workspace, new InstallationFiles(), first, {
    kind: 'jellyfin', root: jellyfin, importing: true,
  });
  const recheck = async (template = false) => {
    const usage = new InstallationFiles();
    const history = await accountForCatalogs(workspace, usage, both,
      template ? { ...source, importing: false } : undefined);
    assert.deepEqual(history, both);
    const preview = describeInstallation(await inspectInstallation({ destination: path.join(workspace, 'New') }, usage), true);
    assert.doesNotMatch(JSON.stringify(preview), /Private prior|Returned|identity|jellyfin\.db|library\.db|users\.db/);
    assert.equal(preview.volumes.length, 1);
    assert.deepEqual(preview.volumes[0].files, []);
    return { counts: preview.earlierCatalogs, files: preview.volumes[0].earlierFiles ?? [] };
  };
  const measured = await recheck();
  assert.deepEqual(measured.counts, { verified: 2, unavailable: 0 });
  assert.deepEqual(measured.files.map(file => [file.kind, file.bytes]),
    [['earlierEmby', '4353'], ['earlierJellyfin', '4097'], ['earlierJournal', '27']]);
  if (process.platform !== 'win32') {
    const states = await Promise.all([library, users, users + '-wal'].map(file => lstat(file, { bigint: true })));
    assert.equal(measured.files.reduce((sum, file) => sum + BigInt(file.allocatedBytes!), 0n),
      states.reduce((sum, file) => sum + file.blocks * 512n, 0n));
  }
  const returning = await recheck(true);
  assert.deepEqual(returning.counts, { verified: 1, unavailable: 0 });
  assert.deepEqual(returning.files.map(file => file.kind), ['earlierJellyfin']);
  await rename(users, users + '.original');
  assert.deepEqual((await recheck()).counts, { verified: 1, unavailable: 1 });
  await copyFile(users + '.original', users);
  const replaced = await recheck();
  assert.deepEqual(replaced.counts, { verified: 1, unavailable: 1 });
  assert.deepEqual(replaced.files.map(file => file.kind), ['earlierJellyfin']);
  await rename(users, users + '.replacement');
  await rename(users + '.original', users);
  assert.deepEqual(await recheck(), measured);
  for (const folder of [['..', 'data'], ['/tmp', 'data'], ['C:', 'data'], ['nest/..', 'data'], ['nested', 'not-data']])
    assert.throws(() => readCatalogReceipts([{ ...first[0], folder }]), /Invalid catalog receipt/);
  assert.throws(() => readCatalogReceipts([...first, ...first]), /Invalid catalog receipt/);
});

test('installation review distinguishes nested bind mounts, application files, memory and the container layer', () => {
  const volumes = parseLinuxVolumes([
    'invalid entry',
    '101 100 8:1 / / rw - overlay overlay rw,upperdir=/private',
    '102 101 0:3 / /tmp rw - tmpfs tmpfs rw',
    '103 102 8:1 /private /tmp/shared\\040volume ro - ext4 /dev/hidden ro',
    '104 101 8:1 /app /server ro - ext4 /dev/hidden ro',
    '105 104 8:1 /data /server/data rw - ext4 /dev/hidden rw',
  ].join('\n'));
  const location = (folder: string) => installationLocation(folder, '/server', volumes, true);
  assert.equal(location('/tmp/shared volume'), 'mounted');
  assert.equal(location('/tmp/shared volume/art'), 'mounted');
  assert.equal(location('/tmp/shared volume-old'), 'memory');
  assert.equal(location('/server/data'), 'mounted');
  assert.equal(location('/server/data2'), 'program');
  assert.equal(location('/server2/data'), 'container');
  assert.equal(installationLocation('/data', '/server', volumes, false), 'unknown');
  assert.equal(installationLocation('/data', '/server', [], true), 'unknown');
  assert.equal(installationLocation('/var/db', '/server', undefined, false), 'host');
  assert.equal(containingVolume('/tmp/shared volume/art', volumes)?.id, '103');
  assert.doesNotMatch(JSON.stringify(volumes), /private|hidden/);
});

test('Jellyfin reuse checks virtual artwork, avatars, chapters and VobSub pairs without following unreviewed paths', async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'shared-assets-')));
  t.after(() => rm(work, { force: true, recursive: true }));
  const metadata = path.join(work, 'mounted'), programData = path.join(work, 'jellyfin'), root = path.join(work, 'media');
  const roots = { metadata, programData, metadataIdentity: '/old/art', programDataIdentity: programData,
    folders: [{ identityRoot: '/movies', root, directoryId: 'approved' }] };
  for (const dir of [metadata, path.join(programData, 'data'), root]) await mkdir(dir, { recursive: true });
  const file = path.join(work, 'db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE BaseItems(Id, Path); INSERT INTO BaseItems VALUES (1, '/movies/Winter.mkv');
      CREATE TABLE MediaStreamInfos(ItemId, Codec, IsExternal, Path);
      INSERT INTO MediaStreamInfos VALUES (1,'dvdsub',1,'Winter.en.idx'), (1,'aac',0,'not-a-file');
      CREATE TABLE BaseItemImageInfos(ItemId, Path);
      INSERT INTO BaseItemImageInfos VALUES (1,'%MetadataPath%/poster.jpg|/old/art/backdrop.jpg'),(1,'https://example.invalid/photo');
      CREATE TABLE Chapters(ItemId, ImagePath); INSERT INTO Chapters VALUES (1,'%MetadataPath%/chapter.png');
      CREATE TABLE ImageInfos(Path); INSERT INTO ImageInfos VALUES ('%AppDataPath%/user.png');`);
  } finally { db.close(); }
  const files = [path.join(root, 'Winter.en.idx'), path.join(root, 'Winter.en.SUB'), path.join(metadata, 'poster.jpg'),
    path.join(metadata, 'backdrop.jpg'), path.join(metadata, 'chapter.png'), path.join(programData, 'data/user.png')];
  for (const filename of files) await writeFile(filename, 'one copy');
  await verifyJellyfinAssets(file, roots);
  for (const filename of files) {
    await rename(filename, filename + '.missing');
    await assert.rejects(verifyJellyfinAssets(file, roots), /Check the original Jellyfin/u);
    await rename(filename + '.missing', filename);
  }
  await assert.rejects(verifyJellyfinAssets(file, { ...roots, folders: [] }), /external stream/u);
  const changed = new DatabaseSync(file);
  try { changed.prepare('UPDATE Chapters SET ImagePath=?').run('%MetadataPath%/../media/Winter.en.idx'); }
  finally { changed.close(); }
  await assert.rejects(verifyJellyfinAssets(file, roots), /chapter file/u);
});

test('Jellyfin handoff verifies both subtitle files on the owning volume, even with a complete stale parent', async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'nested-assets-')));
  t.after(() => rm(work, { force: true, recursive: true }));
  const parent = path.join(work, 'library'), child = path.join(work, 'mounted');
  const programData = path.join(work, 'data'), metadata = path.join(work, 'artwork');
  const stale = path.join(parent, 'Series');
  await mkdir(stale, { recursive: true });
  await mkdir(child);
  const file = path.join(work, 'catalog.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE BaseItems(Id, Path); INSERT INTO BaseItems VALUES (1, 'E:/Media/Series/Winter.mkv');
      CREATE TABLE MediaStreamInfos(ItemId, Codec, IsExternal, Path);
      INSERT INTO MediaStreamInfos VALUES (1,'dvdsub',1,'Winter.en.idx');
      CREATE TABLE BaseItemImageInfos(ItemId, Path);
      CREATE TABLE Chapters(ItemId, ImagePath);
      CREATE TABLE ImageInfos(Path);`);
  } finally { db.close(); }
  const roots = { metadata, programData, metadataIdentity: metadata, programDataIdentity: programData };
  const broad = { identityRoot: 'E:/Media', root: parent, directoryId: 'original' };
  const offline = { identityRoot: 'e:/media/SERIES', root: child };
  const online = { ...offline, directoryId: 'reconnected' };
  const check = (folders: (typeof offline & { directoryId?: string })[]) => verifyJellyfinAssets(file, { ...roots, folders });
  const missing = (suffix: string) => (error: unknown) =>
    error instanceof MissingJellyfinAsset && error.reference === 'E:\\Media\\Series\\Winter.en.' + suffix;
  for (const suffix of ['idx', 'sub']) await writeFile(path.join(stale, 'Winter.en.' + suffix), 'stale');
  await assert.rejects(check([broad, online]), missing('idx'));
  await writeFile(path.join(child, 'Winter.en.idx'), 'index');
  await assert.rejects(check([broad, online]), missing('sub'));
  await assert.rejects(check([online, broad]), missing('sub'));
  await writeFile(path.join(child, 'Winter.en.SUB'), 'packets');
  await assert.rejects(check([broad, offline]), missing('idx'));
  await check([broad, online]);
  await rm(path.join(stale, 'Winter.en.idx'));
  await check([broad, online]);
  for (const url of ['https://example.invalid/track', 'x://host/track', 'E:/track?token=private', 'file:///E:/track'])
    assert.equal(new MissingJellyfinAsset('missing', url).reference, undefined);
});

test('a cold handoff survives restart and only the exporting administrator can retrieve its receipt', async t => {
  const instance = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-handoff-')));
  t.after(() => rm(instance, { recursive: true, force: true }));
  await createInstanceSeed(instance, randomUUID().replaceAll('-', ''));
  await writeInitialSettings(instance, 0, true);
  const cut = await beginHandoff(instance);
  await assert.rejects(offlineHandoff(instance), /interrupted/);
  await assert.rejects(beginHandoff(instance), { code: 'EEXIST' });
  await cut.cancel();
  assert.equal(await offlineHandoff(instance), undefined);
  const token = randomUUID();
  const status = { id: randomUUID(), direction: 'to-emby', state: 'done' as const, receipt: { handedOff: true } };
  await (await beginHandoff(instance)).seal({ status, session: createHash('sha256').update(token).digest('hex'),
    expires: Date.now() + 60000 });
  await assert.rejects(startProductionInstance({ environment: { MEDIAMANAGER_INSTANCE: instance,
    MEDIAMANAGER_POSTGRES: 'postgresql://unused.invalid/unused', MEDIAMANAGER_POSTGRES_SCHEMA: 'unused' } }), /handed off/);
  const saved = await offlineHandoff(instance);
  assert.ok(saved);
  const listener = await serveHandoff(instance, saved);
  try {
    const address = listener.networkHost.listeners.find(entry => entry.address === '127.0.0.1' || entry.address === '0.0.0.0')!.server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const read = (action: string, key = token) => fetch(base + '/System/Migrations', { method: 'POST',
      headers: { Authorization: 'MediaBrowser Token="' + key + '"', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, direction: status.direction }) });
    assert.equal((await fetch(base + '/System/Info/Public')).status, 503);
    const preflight = await fetch(base + '/System/Migrations', { method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:3100', 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type' } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers')!, /authorization/);
    assert.equal((await read('execute')).status, 403);
    assert.equal((await read('status', randomUUID())).status, 403);
    assert.deepEqual(await (await read('status')).json(), status);
    saved.expires = Date.now() - 1;
    assert.equal((await read('status')).status, 403);
  } finally { await listener.close(); }
});

test('first start gives a recovery path before creating an instance on a busy port', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-busy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { MEDIAMANAGER_DATA_DIR: root };
  await assert.rejects(serverSelection(env), /MEDIAMANAGER_POSTGRES.*create a schema/);
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { listener.close(); });
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await assert.rejects(serverSelection({ ...env, MEDIAMANAGER_POSTGRES: 'unused', MEDIAMANAGER_HTTP_PORT: String(address.port) }),
    /MEDIAMANAGER_HTTP_PORT.*No instance was created/);
  assert.equal(await exists(path.join(root, 'server')), false);
  assert.equal(await exists(path.join(root, 'current.json')), false);
  for (const name of ['setup-' + 'd'.repeat(24), 'previous-' + randomUUID() + '.json', 'setup-resume.json']) {
    const retained = path.join(root, name);
    if (name.endsWith('.json')) await writeFile(retained, '{}');
    else await mkdir(retained);
    await assert.rejects(serverSelection({ ...env, MEDIAMANAGER_POSTGRES: 'unused', MEDIAMANAGER_HTTP_PORT: String(address.port) }),
      /without current.json.*target:publish/);
    assert.ok(await exists(retained));
    assert.equal(await exists(path.join(root, 'server')), false);
    await rm(retained, { recursive: true });
  }
});

test('first start prepares one server, keeps credentials out of its selector and rejects ambiguous restarts', {
  skip: !postgresTestConnectionString, timeout: 90000,
}, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-first-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { MEDIAMANAGER_DATA_DIR: root, MEDIAMANAGER_HTTP_PORT: '8177', MEDIAMANAGER_POSTGRES: postgresTestConnectionString! };
  await assert.rejects(serverSelection({ ...env, MEDIAMANAGER_DATA_DIR: '.' }), /absolute/);
  const explicit = await serverSelection({ ...env, MEDIAMANAGER_INSTANCE: path.join(root, 'existing') });
  assert.equal(explicit.MEDIAMANAGER_POSTGRES_SCHEMA, undefined);
  assert.equal(await exists(path.join(root, 'server')), false);
  const missing = new URL(env.MEDIAMANAGER_POSTGRES);
  missing.pathname = '/missing_' + randomUUID().replaceAll('-', '');
  const readOnly = new URL(env.MEDIAMANAGER_POSTGRES);
  readOnly.searchParams.set('options', '-c default_transaction_read_only=on');
  for (const [url, message] of [
    ['postgresql://owner:private-draft@localhost:invalid/name', /Cannot connect to PostgreSQL/],
    [missing.href, /Cannot connect to PostgreSQL/],
    [readOnly.href, /writable PostgreSQL database.*CREATE/],
  ] as const) {
    await assert.rejects(serverSelection({ ...env, MEDIAMANAGER_POSTGRES: url }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, message);
      assert.match(error.message, /MEDIAMANAGER_POSTGRES.*restart.*No instance was created/);
      assert.doesNotMatch(error.message, /private-draft|postgresql:\/\//);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(await readdir(root), []);
  }
  const first = await serverSelection(env);
  await assert.rejects(serverSelection(env, true), /completed offline handoff/);
  await assert.rejects(serverSelection(first, true), /managed installation/);
  const schema = first.MEDIAMANAGER_POSTGRES_SCHEMA!;
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema })));
  assert.equal(first.MEDIAMANAGER_INSTANCE, path.join(root, 'server'));
  const selector = path.join(root, 'current.json');
  const content = await readFile(selector, 'utf8');
  assert.ok(!content.includes(env.MEDIAMANAGER_POSTGRES));
  assert.equal(JSON.parse(content).postgresSchema, schema);
  const network = await readFile(path.join(root, 'server/config/network.xml'), 'utf8');
  assert.match(network, /<InternalHttpPort>8177<\/InternalHttpPort>/);
  const again = await serverSelection({ ...env, MEDIAMANAGER_HTTP_PORT: '8188' });
  assert.deepEqual(again.MEDIAMANAGER_POSTGRES_SCHEMA, schema);
  assert.equal(await readFile(selector, 'utf8'), content);
  const second = 'new_' + randomUUID().replaceAll('-', '');
  const output = path.join(root, 'replacement');
  await prepareInstance(['--new', output, '--port', '8190', '--schema', second, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES'], env);
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema: second })));
  const receipt = { output, verified: true, ready: true, schema: second };
  assert.equal(await planActivation(selector, first, { ...receipt, ready: false }, root), undefined);
  const art = path.join(output, 'data/metadata/library/movie');
  await mkdir(art, { recursive: true });
  const image = path.join(art, 'poster.jpg');
  await writeFile(image, 'selected poster');
  const moved = await planActivation(selector, first, receipt, root);
  assert.ok(moved);
  await writeFile(image, 'different poster');
  await assert.rejects(moved.verify(), /changed/);
  await assert.rejects(moved.prepare(() => {}), /changed/);
  assert.equal(await readFile(selector, 'utf8'), content);
  const stale = await planActivation(selector, first, receipt, root);
  assert.ok(stale);
  const configuration = path.join(output, 'config/system.xml');
  await writeFile(configuration, (await readFile(configuration, 'utf8')).replace('MediaManager', 'Replacement'));
  await assert.rejects(stale.verify(), /changed/);
  await assert.rejects(stale.prepare(() => {}), /changed/);
  const proposal = await planActivation(selector, first, receipt, root);
  assert.ok(proposal);
  assert.equal(proposal.summary.httpPort, 8190);
  assert.equal(proposal.summary.remote, false);
  let failed = false;
  const aborted = await proposal.prepare(() => { failed = true; });
  assert.equal(aborted.environment.MEDIAMANAGER_POSTGRES_SCHEMA, second);
  await aborted.cancel();
  assert.ok(failed);
  assert.equal(await readFile(selector, 'utf8'), content);
  const approved = await planActivation(selector, first, receipt, root);
  assert.ok(approved);
  const accepted = await approved.prepare(() => assert.fail('Unexpected cancellation'));
  await accepted.commit();
  assert.equal((await serverSelection(env)).MEDIAMANAGER_POSTGRES_SCHEMA, second);
  assert.deepEqual(JSON.parse(await readFile(approved.summary.previous, 'utf8')), JSON.parse(content));
  const outbound = await readFile(selector, 'utf8');
  const metadata = path.join(output, 'data/metadata');
  const original = path.join(root, 'saved-artwork');
  const device = (await readFile(path.join(output, 'data/data/device.txt'), 'utf8')).trim();
  await bindMetadataVolume(output, device, await metadataVolumeIdentity(metadata));
  await rename(metadata, original);
  await mkdir(metadata);
  await assert.rejects(publishProductionTarget(selector, JSON.parse(outbound), { environment: env }), /original writable metadata volume/);
  assert.equal(await readFile(selector, 'utf8'), outbound);
  await rm(metadata, { recursive: true });
  await rename(original, metadata);
  await publishProductionTarget(selector, JSON.parse(outbound), { environment: env });
  assert.equal(await readFile(selector, 'utf8'), outbound);
  const stopped = await beginHandoff(output);
  await assert.rejects(serverSelection(env, true), /interrupted/);
  const delivered = path.join(root, 'Latest Library', 'instance');
  await mkdir(delivered, { recursive: true });
  await stopped.seal({ session: 'f'.repeat(64), expires: Date.now() - 1, status: {
    id: randomUUID(), direction: 'to-jellyfin', state: 'done', receipt: { handedOff: true, output: delivered } } });
  assert.equal((await serverSelection(env)).MEDIAMANAGER_POSTGRES_SCHEMA, second);
  await assert.rejects(startProductionInstance({ environment: await serverSelection(env) }), /handed off/);
  await assert.rejects(publishProductionTarget(selector, JSON.parse(outbound), { environment: env }), /handed off/);
  assert.equal(await readFile(selector, 'utf8'), outbound);
  // Power loss after the new database and setup target were verified must
  // not reopen the old writer or allocate another schema on explicit retry.
  const interrupted = await stageHandoffSetup(env, root);
  const candidates = (await readdir(root)).filter(name => /^\.setup-[a-f0-9]{24}-[a-f0-9]{64}\.json$/u.test(name));
  assert.equal(candidates.length, 1);
  const pending = path.join(root, candidates[0]);
  const planned = JSON.parse(await readFile(pending, 'utf8'));
  const proposed = await readFile(pending, 'utf8');
  await writeFile(pending, JSON.stringify({ ...planned, postgresSchema: schema }));
  await assert.rejects(serverSelection(env, true), /prepared setup changed/);
  await writeFile(pending, proposed);
  assert.equal((await serverSelection(env)).MEDIAMANAGER_POSTGRES_SCHEMA, second);
  assert.equal(await readFile(selector, 'utf8'), outbound);
  const preparedSettings = path.join(planned.instancePath, 'config/network.xml');
  const originalSettings = await readFile(preparedSettings, 'utf8');
  await writeFile(preparedSettings, originalSettings + '\n');
  await assert.rejects(serverSelection(env, true), /prepared setup changed/);
  await writeFile(preparedSettings, originalSettings);
  const previous = path.join(output, '.mediamanager-handoff/previous-target.json');
  await writeFile(previous, content);
  await assert.rejects(serverSelection(env, true), /prepared setup changed/);
  await writeFile(previous, outbound);
  await writeFile(selector, content);
  await assert.rejects(interrupted.publish(), /prepared setup changed/);
  assert.equal(await readFile(selector, 'utf8'), content);
  await writeFile(selector, outbound);
  const clean = await serverSelection(env, true);
  const fresh = clean.MEDIAMANAGER_POSTGRES_SCHEMA!;
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema: fresh })));
  assert.notEqual(fresh, second);
  assert.equal(fresh, planned.postgresSchema);
  assert.equal(clean.MEDIAMANAGER_INSTANCE, planned.instancePath);
  assert.equal(await exists(pending), false);
  await assert.rejects(interrupted.publish(), /prepared setup changed/);
  assert.equal(path.dirname(clean.MEDIAMANAGER_INSTANCE!), root);
  assert.equal(clean.MEDIAMANAGER_MIGRATION_JELLYFIN, delivered);
  assert.equal((await serverSelection(env)).MEDIAMANAGER_MIGRATION_JELLYFIN, delivered);
  const override = { ...env, MEDIAMANAGER_MIGRATION_JELLYFIN: output };
  assert.equal((await serverSelection(override)).MEDIAMANAGER_MIGRATION_JELLYFIN, output);
  assert.equal((await serverSelection(env)).MEDIAMANAGER_POSTGRES_SCHEMA, fresh);
  await assert.rejects(serverSelection(env, true), /completed offline handoff/);
  assert.equal(await readFile(path.join(output, '.mediamanager-handoff/previous-target.json'), 'utf8'), outbound);
  assert.ok(await offlineHandoff(output));
  await rm(selector);
  await assert.rejects(serverSelection(env, true), /No managed handoff/);
  await assert.rejects(serverSelection(env), /without current.json/);
});

test('migration review is bound to the operator and refuses replay, disconnection and source drift', async t => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-review-')));
  const root = path.join(workspace, 'native');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await createInstanceSeed(root, randomUUID().replaceAll('-', ''));
  await writeInitialSettings(root, 8096, false);
  const environment = { MEDIAMANAGER_POSTGRES: 'postgresql://unused.invalid/unused' };
  const removable = path.join(workspace, 'transfer');
  await mkdir(removable);
  const install = createMigrationService({ ...environment, MEDIAMANAGER_INSTANCE: path.join(workspace, 'live'),
    MEDIAMANAGER_POSTGRES_SCHEMA: 'live', MEDIAMANAGER_MIGRATION_WORKSPACE: removable });
  const { body } = await install.request('owner', { action: 'review', direction: 'create', name: 'new', schema: 'setup' });
  const selection = body as { id: string; plan: object };
  assert.ok(selection.id);
  assert.equal('workspaceId' in selection.plan, false);
  await rename(removable, removable + '-original');
  await mkdir(removable);
  const replaced = await install.request('owner', { action: 'execute', id: selection.id, maintenance: true, confirm: true });
  assert.deepEqual(replaced.body, { problem: 'changed' });
  assert.equal(replaced.restart, undefined);
  assert.deepEqual(await readdir(removable), []);
  const lib = path.join(root, 'data/root/default/Archive'), mounted = path.join(workspace, 'cloud');
  await mkdir(lib, { recursive: true });
  await mkdir(mounted);
  await writeFile(path.join(lib, 'original.mblink'), path.join(workspace, 'offline'));
  await writeFile(path.join(mounted, 'film.mkv'), 'movie');
  const migration = createMigrationService({ ...environment, MEDIAMANAGER_INSTANCE: path.join(workspace, 'live'),
    MEDIAMANAGER_POSTGRES_SCHEMA: 'live', MEDIAMANAGER_MIGRATION_JELLYFIN: root });
  const request = async (input: Record<string, unknown>, owner = 'operator') =>
    (await migration.request(owner, input)).body as { id: string; plan: { source: string; command?: string; output: string;
      storage: { folders: { root: string; status: string; returnAction: string }[]; ready: boolean } };
      installations?: string[]; suggestedName?: string; state?: string; problem?: string };
  const status = { action: 'status' };
  const ready = await request(status);
  assert.equal(ready.state, 'idle');
  assert.equal(ready.installations, undefined);
  const inbound = await request({ ...status, direction: 'from-jellyfin' });
  assert.deepEqual(inbound.installations, [root]);
  assert.equal(inbound.suggestedName, 'MediaManager-new');
  await mkdir(path.join(workspace, 'MediaManager-new'));
  await writeFile(path.join(workspace, 'MediaManager-new-2.storage.json'), 'preserve');
  assert.equal((await request({ ...status, direction: 'from-emby' })).suggestedName, 'MediaManager-new-3');
  assert.equal((await request({ ...status, direction: 'to-jellyfin' })).suggestedName, 'Jellyfin-new');
  assert.equal(await exists(path.join(workspace, 'MediaManager-new-3')), false);
  assert.equal(await readFile(path.join(workspace, 'MediaManager-new-2.storage.json'), 'utf8'), 'preserve');
  assert.ok(!JSON.stringify(ready).includes(environment.MEDIAMANAGER_POSTGRES));
  const review = { action: 'review', direction: 'from-jellyfin', schema: 'setup', name: 'reviewed', compact: true };
  await mkdir(path.join(workspace, 'separate'));
  await writeFile(path.join(workspace, 'separate/poster.jpg'), 'selected artwork');
  await writeFile(path.join(workspace, 'separate/film.NfO'), 'source sidecar');
  await writeFile(path.join(workspace, 'separate/key.private'), 'opaque');
  const mappedArt = await request({ ...review, stopped: true, metadataFolder: 'separate' });
  assert.ok('metadata' in mappedArt.plan && mappedArt.plan.metadata === path.join(workspace, 'separate'));
  assert.ok('metadataFormats' in mappedArt.plan);
  assert.deepEqual(mappedArt.plan.metadataFormats, { JPG: 1, NFO: 1, other: 1 });
  assert.ok('estimatedCopyBytes' in mappedArt.plan);
  assert.equal(mappedArt.plan.estimatedCopyBytes, String(Buffer.byteLength('selected artwork' + 'source sidecar' + 'opaque')));
  assert.ok(!JSON.stringify(mappedArt).includes('key.private'));
  await request({ action: 'cancel', id: mappedArt.id });
  const art = path.join(root, 'data/metadata/library/movie');
  await mkdir(art, { recursive: true });
  const image = path.join(art, 'poster.jpg');
  await writeFile(image, 'selected poster');
  const approved = await request({ ...review, stopped: true, reuse: true });
  assert.ok(approved.plan);
  assert.equal('retainedPostgresBytes' in approved.plan, false);
  assert.equal('artworkId' in approved.plan, false);
  assert.ok('estimatedCopyBytes' in approved.plan && approved.plan.estimatedCopyBytes === '0');
  assert.ok('metadataOutput' in approved.plan && approved.plan.metadataOutput === path.join(root, 'data/metadata'));
  assert.ok(!JSON.stringify(approved.plan).includes('poster.jpg'));
  await writeFile(image, 'different poster');
  assert.equal((await request({ action: 'folders', id: approved.id, paths: [mounted] })).problem, 'changed');
  await request({ action: 'cancel', id: approved.id });
  assert.equal((await request(review)).problem, 'stopped');
  assert.equal((await request({ ...review, stopped: true, installation: workspace })).problem, 'source');
  assert.equal((await request({ ...review, stopped: true, installation: root, source: 'native' })).problem, 'source');
  const selected = await request({ ...review, stopped: true, installation: root });
  assert.equal(selected.plan.source, path.join(root, 'data'));
  await request({ action: 'cancel', id: selected.id });
  const automatic = await request({ action: 'review', direction: 'from-jellyfin', name: 'automatic', stopped: true });
  assert.ok('estimatedCopyBytes' in automatic.plan && 'databaseBytes' in automatic.plan);
  assert.equal(automatic.plan.estimatedCopyBytes, String(Number(automatic.plan.databaseBytes) + Buffer.byteLength('different poster')));
  assert.ok('schema' in automatic.plan && typeof automatic.plan.schema === 'string');
  assert.match(automatic.plan.schema, /^media_[a-f0-9]{32}$/);
  assert.equal(await exists(automatic.plan.output), false);
  await request({ action: 'cancel', id: automatic.id });
  assert.equal((await request({ ...review, stopped: true, name: '../escape' })).problem, 'name');
  const shortName = { ...review, stopped: true, name: '库' };
  const shortPlan = await request(shortName);
  assert.equal(shortPlan.plan.output, path.join(workspace, '库'));
  await request({ action: 'cancel', id: shortPlan.id });
  await writeFile(shortPlan.plan.output + '.storage.json', '{}');
  assert.equal((await request(shortName)).problem, 'exists');
  for (const [file, element] of [['system.xml', 'ServerConfiguration'], ['network.xml', 'NetworkConfiguration']]) {
    const config = path.join(root, 'config', file);
    const previous = await readFile(config);
    await writeFile(config, '<' + element + ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true" />');
    assert.ok((await request({ ...review, stopped: true })).problem);
    await writeFile(config, previous);
  }
  const offline = path.join(workspace, 'offline');
  await mkdir(offline);
  const blank = await request({ ...review, stopped: true });
  assert.equal(blank.plan.storage.ready, false);
  const keep = await request({ action: 'folders', id: blank.id, paths: [offline] });
  assert.equal(keep.plan.storage.ready, true);
  assert.equal(keep.plan.storage.folders[0].status, 'empty');
  assert.equal('directoryId' in keep.plan.storage.folders[0], false);
  const permit = { action: 'execute', id: keep.id, confirm: true, maintenance: true };
  assert.equal((await request(permit)).problem, 'confirm');
  await rename(offline, offline + '-original');
  await mkdir(offline);
  const swapped = await migration.request('operator', { ...permit, allowEmpty: true });
  assert.deepEqual(swapped.body, { problem: 'mounts' });
  assert.equal(swapped.restart, undefined);
  await rm(offline, { recursive: true });
  await rename(offline + '-original', offline);
  const accepted = await migration.request('operator', { ...permit, allowEmpty: true });
  assert.ok(accepted.restart);
  accepted.restart.cancel();
  await rm(offline, { recursive: true });
  const { id, plan } = await request({ ...review, stopped: true });
  assert.ok(id);
  assert.equal(plan.source, path.join(root, 'data'));
  assert.equal(plan.command, undefined);
  assert.equal(plan.storage.folders[0].status, 'missing');
  assert.ok((await request({ action: 'folders', id, paths: ['relative'] })).problem);
  assert.equal((await request({ action: 'folders', id, paths: [mounted] }, 'other')).problem, 'changed');
  const remap = await request({ action: 'folders', id, paths: [mounted] });
  assert.notEqual(remap.id, id);
  assert.equal(remap.plan.storage.folders[0].root, mounted);
  assert.equal(remap.plan.storage.folders[0].returnAction, 'restore-original-path');
  assert.equal(remap.plan.storage.ready, true);
  assert.equal((await request({ action: 'execute', id, stopped: true, confirm: true })).problem, 'changed');
  const submit = { action: 'execute', id: remap.id, stopped: true, maintenance: true };
  assert.equal((await request(submit)).problem, 'confirm');
  assert.equal((await request({ ...submit, confirm: true }, 'other')).problem, 'changed');
  const abandoned = await migration.request('operator', { ...submit, confirm: true });
  assert.ok(abandoned.restart);
  abandoned.restart.cancel();
  abandoned.restart.commit();
  await migration.beforeStart();
  assert.equal((await request(status)).state, 'idle');
  assert.equal(await exists(plan.output), false);
  const retry = await request({ ...review, stopped: true });
  const file = path.join(root, 'config/system.xml');
  await writeFile(file, (await readFile(file, 'utf8')).replace('MediaManager', 'Changed'));
  const stale = await migration.request('operator', { ...submit, id: retry.id, confirm: true });
  assert.deepEqual(stale.body, { problem: 'changed' });
  assert.equal(stale.restart, undefined);
  assert.equal((await request(status)).state, 'idle');
  assert.equal(await exists(plan.output), false);
  const current = await request({ ...review, stopped: true });
  const execute = { ...submit, id: current.id, confirm: true };
  const next = await migration.request('operator', execute);
  assert.ok(next.restart);
  assert.equal((await request(execute)).problem, 'active');
  next.restart.commit();
  next.restart.cancel();
  await writeFile(image, 'changed during shutdown');
  await migration.beforeStart();
  const state = await request(status);
  assert.equal(state.state, 'failed');
  assert.equal(state.problem, 'changed');
  assert.equal(await exists(plan.output), false);
  await request({ action: 'acknowledge', id: current.id });
  const options = { '--workspace': workspace, '--jellyfin': root };
  const fields = { ...review, stopped: true };
  const recoveryPlan = await planMigration(options, fields, environment);
  const preservation = describePlan(recoveryPlan).preservation;
  assert.ok(preservation && recoveryPlan.preservation);
  assert.equal(preservation.program, path.resolve(import.meta.dirname, '../..'));
  assert.deepEqual(Object.fromEntries(preservation.folders.map(folder => [folder.role, folder.path])), {
    source: path.join(root, 'data'), configuration: path.join(root, 'config'), catalog: path.join(root, 'data/data'),
    metadata: path.join(root, 'data/metadata'), destination: recoveryPlan.output,
  });
  assert.ok(preservation.folders.every(folder => !('mountId' in folder)));
  const savedSpace = structuredClone(recoveryPlan);
  savedSpace.preservation!.storage[0].availableBytes = '1';
  await revalidateMigration(options, fields, savedSpace, environment);
  const mapped = await reviewFolders(options, fields, savedSpace, [mounted], environment);
  assert.equal(mapped.plan.storage?.folders[0].root, mounted);
  const incomplete = structuredClone(recoveryPlan);
  Reflect.deleteProperty(incomplete, 'preservation');
  await assert.rejects(reviewFolders(options, fields, incomplete, [mounted], environment), /changed/);
  assert.ok('databaseBytes' in recoveryPlan && 'metadataBytes' in recoveryPlan);
  const materials = preservation.volumes.flatMap(volume => volume.files);
  assert.equal(materials.find(row => row.kind === 'catalog')?.bytes, recoveryPlan.databaseBytes);
  assert.equal(materials.find(row => row.kind === 'metadata')?.bytes, recoveryPlan.metadataBytes);
  const remounted = structuredClone(recoveryPlan);
  remounted.preservation!.folders[0].mountId = 'replacement';
  await assert.rejects(revalidateMigration(options, fields, remounted, environment), /changed/);
  await assert.rejects(reviewFolders(options, fields, remounted, [mounted], environment), /changed/);
  assert.equal(await exists(recoveryPlan.output), false);
  assert.equal(await exists(recoveryPlan.output + '.storage.json'), false);
  assert.equal(describePlan({ ...recoveryPlan, availableBytes: '1' }).copySpaceWarning, true);
  assert.equal(describePlan({ ...recoveryPlan, availableBytes: '4294967296' }).copySpaceWarning, false);
  const pending = path.join(workspace, 'offline-import');
  await createInstanceSeed(pending, randomUUID().replaceAll('-', ''));
  await writeInitialSettings(pending, 8096, false);
  const pendingArt = path.join(pending, 'data/metadata/library');
  await mkdir(pendingArt, { recursive: true });
  await writeFile(path.join(pendingArt, 'poster.jpg'), 'approved');
  const recover = await storageRecovery(options, fields, recoveryPlan, pending, environment);
  assert.ok(recover);
  await writeFile(path.join(pendingArt, 'poster.jpg'), 'changed while the volume was offline');
  await assert.rejects(recover(), /changed/);
  assert.equal(await exists(recoveryPlan.output + '.storage.json'), false);
  const source = path.join(root, 'data/data/jellyfin.db');
  const fixture = new DatabaseSync(source);
  try { fixture.exec('CREATE TABLE FutureSchema (Key TEXT PRIMARY KEY)'); }
  finally { fixture.close(); }
  const before = await fileHash(source);
  const unsupported = await request({ ...review, stopped: true, compact: false });
  const checked = await migration.request('operator', { ...execute, id: unsupported.id });
  assert.ok(checked.restart);
  checked.restart.commit();
  await migration.beforeStart();
  assert.equal((await request(status)).problem, 'incompatible');
  assert.equal(await exists(plan.output), false);
  assert.equal(await fileHash(source), before);
  await request({ action: 'acknowledge', id: unsupported.id });
  await writeFile(source + '-wal', 'recover', { flag: 'wx' });
  assert.equal((await request({ ...review, stopped: true })).problem, 'recovery');
  assert.equal(await readFile(source + '-wal', 'utf8'), 'recover');
  assert.equal(await fileHash(source), before);
});

test('a stopped Emby import starts with its selected owner and refuses anonymous setup', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const fixture = await exchangeFixture(t);
  // First start creates library roots. A native catalog records their
  // playback keys and the transitive ancestry of their children.
  fixture.emby.exec(`CREATE TABLE UserDataKeys2(Id INTEGER PRIMARY KEY, UserDataKey TEXT UNIQUE);
    CREATE TABLE AncestorIds2(ItemId INTEGER NOT NULL, AncestorId INTEGER NOT NULL, Distance INTEGER NOT NULL,
      PRIMARY KEY(ItemId, AncestorId));`);
  const users = fixture.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)');
  users.run(1, toBlob(exchangeId(1)), JSON.stringify({ Name: 'Viewer', Password: 'never print credentials' }));
  users.run(2, toBlob(exchangeId(2)), JSON.stringify({ Name: 'Alice', Password: createHash('sha1').update(randomUUID()).digest('hex'),
    Policy: { IsDisabled: false, IsAdministrator: true, EnableVideoPlaybackTranscoding: false,
      EnableContentDownloading: true, EnableAllDevices: true, EnableUserPreferenceAccess: false,
      RemoteClientBitrateLimit: 7000000, SimultaneousStreamLimit: 3, BlockedTags: ['Spoiler'] } }));
  const readerPassword = randomUUID();
  const readerVerifier = await createPasswordHash(readerPassword);
  users.run(3, toBlob(exchangeId(3)), JSON.stringify({ Name: 'Reader', Password: readerVerifier, UsesIdForConfigurationPath: true,
    Policy: { IsDisabled: true, EnableContentDeletion: true }, Configuration: { AudioLanguagePreference: 'de' } }));
  users.run(4, toBlob(exchangeId(4)), JSON.stringify({ Name: 'Inactive', Password: readerVerifier,
    Policy: { IsDisabled: true, IsAdministrator: true, EnableMediaPlayback: true, EnableAllDevices: true } }));
  users.run(5, toBlob(exchangeId(5)), JSON.stringify({ Name: 'Local', Password: createHash('sha1').update(readerPassword).digest('hex'),
    Configuration: { EnableNextEpisodeAutoPlay: false, PlayDefaultAudioTrack: false, EnableLocalPassword: true, IntroSkipMode: 'FutureMode' },
    Policy: { IsDisabled: false, IsAdministrator: false, EnableAllDevices: true, EnableAllFolders: false } }));
  const secondPassword = randomUUID();
  users.run(6, toBlob(exchangeId(6)), JSON.stringify({ Name: 'CoOwner', Password: await createPasswordHash(secondPassword),
    Policy: { IsDisabled: false, IsAdministrator: true, EnableAllDevices: true, EnableAllFolders: true,
      EnableMediaPlayback: true, EnableRemoteAccess: false } }));
  const source = await stoppedEmby(fixture), instance = path.join(fixture.directory, 'Imported');
  await mkdir(path.join(source, 'metadata/library'), { recursive: true });
  await writeFile(path.join(source, 'metadata/library/private-poster.jpg'), 'image bytes');
  const reader = path.join(source, 'config/users', exchangeId(3).replaceAll('-', ''));
  await mkdir(reader, { recursive: true });
  const playbackSettings = '<UserConfiguration><AudioLanguagePreference>fr,zh-CN</AudioLanguagePreference>' +
    '<SubtitleLanguagePreference>ja</SubtitleLanguagePreference><SubtitleMode>HearingImpaired</SubtitleMode>' +
    '<HidePlayedInLatest>false</HidePlayedInLatest><RememberSubtitleSelections>false</RememberSubtitleSelections>' +
    '<IntroSkipMode>ShowButton</IntroSkipMode><ResumeRewindSeconds>12</ResumeRewindSeconds>' +
    '<EnableLocalPassword>true</EnableLocalPassword><EnableContentDeletion>true</EnableContentDeletion></UserConfiguration>';
  await writeFile(path.join(reader, 'config.xml'), playbackSettings);
  await writeFile(path.join(reader, 'policy.xml'), '<UserPolicy><IsAdministrator>false</IsAdministrator><IsDisabled>false</IsDisabled>' +
    '<EnableAllDevices>true</EnableAllDevices><EnableMediaPlayback>true</EnableMediaPlayback><EnableAllFolders>true</EnableAllFolders>' +
    '<BlockedTags><string>Restricted</string></BlockedTags><EnableRemoteAccess>false</EnableRemoteAccess>' +
    '<MaxParentalRating>12</MaxParentalRating><SimultaneousStreamLimit>2</SimultaneousStreamLimit></UserPolicy>');
  const schema = 'emby_setup_' + randomUUID().replaceAll('-', '').slice(0, 20), password = randomUUID();
  const args = ['--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', schema];
  const inspect = ['--source', source];
  const control = createMigrationService({ MEDIAMANAGER_INSTANCE: path.join(fixture.directory, 'setup'),
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString!, MEDIAMANAGER_POSTGRES_SCHEMA: 'prior',
    MEDIAMANAGER_MIGRATION_EMBY: source, MEDIAMANAGER_MIGRATION_WORKSPACE: fixture.directory });
  const local = { name: 'Alice', verifier: await createPasswordHash(password) };
  const review = { action: 'review', direction: 'from-emby', name: 'Automatic', stopped: true };
  const setup = 'setup:' + randomUUID();
  const status = { action: 'status', direction: review.direction };
  assert.deepEqual((await control.request(setup, status)).body, { problem: 'changed' });
  const welcome = (await control.request(setup, status, undefined, true)).body;
  assert.ok('canMapMetadata' in welcome && welcome.canMapMetadata);
  assert.ok(!('schema' in welcome) && !('receiver' in welcome) && !('instance' in welcome));
  for (const extra of [{ direction: 'to-emby' }, { direction: 'create' }, { schema }, { receiver: true },
    { port: '8010' }, { templateFolder: 'test' }, { password }, { users: { guest: 'new' } }]) {
    assert.deepEqual((await control.request(setup, { ...review, ...extra })).body, { problem: 'request' });
  }
  for (const folder of [source, '../other'])
    assert.deepEqual((await control.request(setup, { ...review, source: folder })).body, { problem: 'source' });
  const external = path.join(fixture.directory, 'separate');
  for (const metadataFolder of ['..', '../outside', source, 'missing', '.mediamanager-exchange', 'C:outside'])
    assert.deepEqual((await control.request(setup, { ...review, metadataFolder })).body, { problem: 'artwork' });
  await rename(path.join(source, 'metadata'), external);
  const mapped = (await control.request(setup, { ...review, metadataFolder: 'separate' })).body as {
    plan: { metadata: string; metadataFiles: number } };
  assert.equal(mapped.plan.metadata, await realpath(external));
  assert.equal(mapped.plan.metadataFiles, 1);
  await rename(external, path.join(source, 'metadata'));
  await mkdir(external);
  assert.deepEqual((await control.request(setup, { ...review, metadataFolder: 'separate' })).body, { problem: 'metadata' });
  const start = (await control.request(setup, review)).body as { id: string;
    plan: { originalLogins: boolean; embyAccounts: unknown[]; managerAccounts: unknown[]; output: string;
      preservation: ReturnType<typeof describeInstallation>;
      metadataOutput: string; metadataFiles: number; metadataBytes: string; databaseBytes: string } };
  assert.ok(!('program' in start.plan.preservation));
  assert.equal(start.plan.preservation.folders.find(folder => folder.role === 'catalog')?.path, path.join(source, 'data'));
  assert.ok(start.plan.preservation.folders.every(folder => !('mountId' in folder)));
  const reviewedFiles = start.plan.preservation.volumes.flatMap(volume => volume.files);
  assert.equal(reviewedFiles.find(row => row.kind === 'catalog')?.bytes, start.plan.databaseBytes);
  assert.equal(reviewedFiles.find(row => row.kind === 'metadata')?.bytes, start.plan.metadataBytes);
  assert.doesNotMatch(JSON.stringify(start.plan.preservation), /"device"|directoryId|mountId/);
  assert.equal(start.plan.metadataFiles, 1);
  assert.ok('metadataFormats' in start.plan);
  assert.deepEqual(start.plan.metadataFormats, { JPG: 1 });
  assert.equal(start.plan.metadataBytes, '11');
  assert.ok('estimatedCopyBytes' in start.plan);
  assert.equal(start.plan.estimatedCopyBytes, String(BigInt(start.plan.databaseBytes) + 2n * BigInt(start.plan.metadataBytes)));
  assert.equal(start.plan.metadataOutput, path.join(start.plan.output, 'data/metadata'));
  assert.equal(Number(start.plan.databaseBytes), (await readFile(path.join(source, 'data/library.db'))).length +
    (await readFile(path.join(source, 'data/users.db'))).length);
  assert.ok(!JSON.stringify(start).includes('private-poster.jpg'));
  assert.equal(start.plan.originalLogins, true);
  assert.deepEqual(start.plan.embyAccounts, []);
  assert.deepEqual(start.plan.managerAccounts, []);
  assert.doesNotMatch(JSON.stringify(start), /Alice|CoOwner|Reader|Inactive/);
  const automatic = { action: 'execute', direction: review.direction, id: start.id, confirm: true, maintenance: true };
  for (const extra of [{ owner: exchangeId(2) }, { keepOwner: true }, { useEmbyLogin: true },
    { password, repeat: password }, { verifier: local.verifier }, { users: {} }])
    assert.deepEqual((await control.request(setup, { ...automatic, ...extra })).body, { problem: 'request' });
  assert.deepEqual((await control.request('setup:another', automatic)).body, { problem: 'changed' });
  const poster = path.join(source, 'metadata/library/private-poster.jpg');
  await rename(poster, path.join(fixture.directory, 'previous.jpg'));
  await writeFile(poster, 'new artwork');
  const changedArtwork = await control.request(setup, automatic);
  assert.deepEqual(changedArtwork.body, { problem: 'changed' });
  assert.equal(changedArtwork.restart, undefined);
  assert.equal(await exists(start.plan.output), false);
  const revised = (await control.request(setup, review)).body as { id: string };
  assert.notEqual(revised.id, start.id);
  const approved = await control.request(setup, { ...automatic, id: revised.id });
  assert.ok(approved.restart);
  approved.restart.cancel();
  assert.deepEqual((await control.request(setup, { ...automatic, id: revised.id })).body, { problem: 'changed' });
  assert.deepEqual((await control.request(setup, automatic)).body, { problem: 'changed' });
  for (const name of ['Reader', 'Inactive', 'Viewer']) {
    const ordinary = (await control.request('session', review, { ...local, name })).body as { plan: { currentOwner?: string } };
    assert.equal(ordinary.plan.currentOwner, undefined);
  }
  const viewed = (await control.request('session', review, local)).body as {
    id: string; plan: { currentOwner?: string; embyAccounts: { name: string }[] };
  };
  assert.equal(viewed.plan.currentOwner, exchangeId(2));
  assert.deepEqual(viewed.plan.embyAccounts.map(a => a.name), ['Alice', 'CoOwner']);
  assert.ok(!JSON.stringify(viewed).includes(local.verifier));
  const approve = { action: 'execute', id: viewed.id, confirm: true, maintenance: true, keepOwner: true, owner: exchangeId(2) };
  for (const index of [1, 3, 4, 5]) {
    const invalid = await control.request('session', { ...approve, keepOwner: false, owner: exchangeId(index),
      password: 'override', repeat: 'override' }, local);
    assert.deepEqual(invalid.body, { problem: 'owner' });
    assert.equal(invalid.restart, undefined);
  }
  for (const invalid of [{ password: 'a', repeat: 'b' }, { password: ' ', repeat: ' ' }, {}]) {
    const attempt = await control.request('session', { ...approve, keepOwner: false, ...invalid }, local);
    assert.deepEqual(attempt.body, { problem: 'password' });
    assert.equal(attempt.restart, undefined);
  }
  for (const result of [await control.request('session', { ...approve, verifier: local.verifier }),
    await control.request('session', { ...approve, useEmbyLogin: true }, local),
    await control.request('session', { ...approve, keepOwner: false, useEmbyLogin: true, owner: exchangeId(3) }, local),
    await control.request('session', { ...approve, keepOwner: false, useEmbyLogin: true, owner: exchangeId(4) }, local),
    await control.request('session', { ...approve, keepOwner: false, useEmbyLogin: true, password: 'override' }, local),
    await control.request('session', { ...approve, owner: exchangeId(1) }, local),
    await control.request('session', { ...approve, password: 'override' }, local),
    await control.request('session', approve, { ...local, name: 'Different' })])
    assert.deepEqual(result.body, { problem: 'owner' });
  const original = await control.request('session', { ...approve, keepOwner: false, useEmbyLogin: true });
  assert.ok(original.restart);
  original.restart.cancel();
  const refreshed = (await control.request('session', review, local)).body as { id: string };
  const approval = await control.request('session', { ...approve, id: refreshed.id }, local);
  assert.ok(approval.restart);
  approval.restart.cancel();
  assert.equal(Object.hasOwn(await runEmby('inspect', inspect), 'embyAccounts'), false);
  const accounts = ['Viewer', 'Alice', 'Reader', 'Inactive', 'Local', 'CoOwner'].map((name, i) => ({ id: exchangeId(i + 1), name }));
  const inventory = await runEmby('inspect', [...inspect, '--accounts', 'list']);
  const embyAccounts = accounts.map(account => ['Alice', 'CoOwner'].includes(account.name) ? { ...account, administrator: true, canKeepPassword: true }
    : account.name === 'Viewer' ? account : { ...account, administrator: false });
  assert.deepEqual(inventory.embyAccounts, embyAccounts);
  assert.doesNotMatch(JSON.stringify(inventory), /never print credentials/);
  await assert.rejects(runEmby('inspect', [...inspect, '--compare-instance', instance, ...args]), /requires --accounts list/);
  await assert.rejects(runEmby('import', ['--source', source, '--output', instance, ...args,
    '--admin-user', 'Alice', '--admin-password-env', 'MM_NEW_PASSWORD'], { ...process.env, MM_NEW_PASSWORD: undefined }),
    /nonempty password/);
  await assert.rejects(runEmby('import', ['--source', source, '--output', instance, ...args,
    '--admin-user', 'Alice', '--admin-password-env', 'MM_NEW_PASSWORD'], { ...process.env, MM_NEW_PASSWORD: '  ' }),
    /nonempty password/);
  assert.equal(await exists(instance), false);
  const imported = await runEmby('import', ['--source', source, '--output', instance, ...args,
    '--admin-user', 'Alice', '--admin-password-env', 'MM_NEW_PASSWORD'], { ...process.env, MM_NEW_PASSWORD: password });
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema })));
  assert.equal(imported.loginReviews, 1);
  assert.deepEqual(imported.loginAccountIds, [exchangeId(1)]);
  assert.equal(imported.issueCounts['requires-action'], 1);
  assert.equal(imported.playbackNotes, 1);
  assert.equal(imported.issueCounts['origin-only'], 1);
  assert.deepEqual(imported.originOnlyCounts, { accounts: 1 });
  assert.equal(imported.issues, 2);
  const outstanding = async () => {
    const db = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema,
      deferRuntimeSchemaInitialization: true });
    try { return await pendingJellyfinLogins(db); } finally { await db.close(); }
  };
  assert.equal(await outstanding(), 1);
  assert.ok(!(await readFile(imported.report, 'utf8')).includes(readerVerifier));
  const root = await realpath(fixture.directory), selector = path.join(root, 'current.json');
  const previous = path.join(root, 'previous');
  const env = { MEDIAMANAGER_INSTANCE: previous, MEDIAMANAGER_POSTGRES_SCHEMA: 'prior',
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString };
  await writeFile(selector, JSON.stringify({ instancePath: previous, postgresSchema: 'prior',
    storageConfigurationPath: null, postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }));
  const receipt = { ...imported, output: await realpath(instance), schema, verified: false, ready: true,
    administratorIds: [exchangeId(2), exchangeId(6)] };
  assert.equal(await planActivation(selector, env, receipt, root), undefined);
  assert.equal(await planActivation(selector, env, { ...receipt, issues: 3 }, root, exchangeId(2)), undefined);
  assert.equal(await planActivation(selector, env, { ...receipt, playbackNotes: 0 }, root, exchangeId(2)), undefined);
  assert.equal(await planActivation(selector, env, { ...receipt, ready: false }, root, exchangeId(2)), undefined);
  assert.equal(await planActivation(selector, env, { ...receipt, playbackNotes: -1 }, root, exchangeId(2)), undefined);
  const notesOnly = await planActivation(selector, env, { ...receipt, issues: 1, loginReviews: 0, loginAccountIds: [] }, root, exchangeId(2));
  assert.equal(notesOnly?.summary.disabledAccounts, 0);
  assert.equal(await planActivation(selector, env, { ...receipt, conflicts: 1 }, root, exchangeId(2)), undefined);
  assert.equal(await planActivation(selector, env, receipt, root, exchangeId(1)), undefined);
  await assert.rejects(planActivation(selector, env, { ...receipt, administratorIds: [exchangeId(2)] }, root, exchangeId(2)), /changed/);
  await assert.rejects(planActivation(selector, env, { ...receipt, administratorIds: [exchangeId(2), exchangeId(3)] }, root, exchangeId(2)), /changed/);
  // The disabled source administrator must not stand in for the account
  // that needs a new password. Check the actual reviewed identity.
  await assert.rejects(planActivation(selector, env, { ...receipt, loginAccountIds: [exchangeId(3)] }, root, exchangeId(2)), /changed/);
  const activation = await planActivation(selector, env, receipt, root, exchangeId(2));
  assert.equal(activation?.summary.disabledAccounts, 1);
  assert.deepEqual(activation?.summary.loginNames, ['Viewer']);
  {
    // The operator may close setup with an Emby account pending review.
    // Only the private resume record can carry the approved identities.
    await mkdir(previous);
    const startup = await planActivation(selector, env, receipt, root, exchangeId(2), [], true);
    assert.ok(startup);
    const { loginAccountIds: _pending, administratorIds: _admins, loginNames: _names, ...visible } = receipt;
    const resume = setupResume(env, selector, root);
    const id = randomUUID();
    await resume.save({ id, direction: review.direction, result: { state: 'done', receipt: visible },
      activation: startup, expires: Date.now() + 60000 });
    const code = (await resume.load())!.code;
    const restored = createMigrationService(env, selector);
    const response = await restored.request(setup, { ...status, resume: code }, undefined, true);
    assert.equal((response.body as { id: string }).id, id);
    assert.equal((response.body as { activation: { disabledAccounts: number } }).activation.disabledAccounts, 1);
    assert.doesNotMatch(JSON.stringify(response.body), /Alice|CoOwner|Viewer|loginNames|loginAccountIds|administratorIds/);
    assert.ok(!JSON.stringify(response.body).includes(code));
    await resume.clear(id);
  }
  const compare = (root: string) => runEmby('inspect', [...inspect, '--accounts', 'list', '--compare-instance', root, ...args]);
  const other = path.join(fixture.directory, 'different-instance');
  await mkdir(path.join(other, 'data/data'), { recursive: true });
  await writeFile(path.join(other, 'data/data/device.txt'), randomUUID().replaceAll('-', ''));
  await assert.rejects(compare(other), /different MediaManager instance/);
  const pairs = await compare(instance);
  assert.deepEqual(pairs.managerAccounts, accounts);
  assert.deepEqual(pairs.embyAccounts, embyAccounts);
  assert.ok(!JSON.stringify(pairs).includes(password));
  const newNames = ['New member', ...Array.from({ length: 24 }, (_, i) => 'Member ' + i + ' ' + 'x'.repeat(82))];
  assert.ok(newNames.join('\n').length > 2048);
  const network = path.join(instance, 'config/network.xml'), xml = await readFile(network, 'utf8');
  assert.match(xml, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  await writeFile(network, xml.replace('8096', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const runtime = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instance,
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString, MEDIAMANAGER_POSTGRES_SCHEMA: schema } });
  try {
    const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const info = await (await fetch(base + '/System/Info/Public')).json();
    assert.equal(info.StartupWizardCompleted, true);
    for (const route of ['/Startup/User', '/Startup/Configuration']) assert.equal((await fetch(base + route)).status, 401);
    const login = await fetch(base + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="emby", Version="1"' },
      body: JSON.stringify({ Username: 'Alice', Pw: password }) });
    assert.equal(login.status, 200);
    const { User } = await login.json();
    assert.equal(User.Name, 'Alice');
    assert.equal(User.Policy.IsAdministrator, true);
    assert.equal(User.Policy.EnableMediaPlayback, true);
    assert.equal(User.Policy.EnableAudioPlaybackTranscoding, true);
    assert.equal(User.Policy.EnableVideoPlaybackTranscoding, false);
    assert.equal(User.Policy.EnablePlaybackRemuxing, true);
    assert.equal(User.Policy.EnableContentDownloading, true);
    assert.equal(User.Policy.EnableAllDevices, true);
    assert.equal(User.Policy.EnableUserPreferenceAccess, false);
    assert.equal(User.Policy.RemoteClientBitrateLimit, 7000000);
    assert.equal(User.Policy.MaxActiveSessions, 3);
    assert.deepEqual(User.Policy.BlockedTags, ['Spoiler']);
    assert.equal(User.Policy.EnableContentDeletion, false);
    assert.equal(User.Policy.EnableRemoteAccess, false);
    assert.equal(User.Configuration.PlayDefaultAudioTrack, true);
    assert.equal(User.Configuration.EnableNextEpisodeAutoPlay, true);
    const signIn = (Username: string, Pw = readerPassword) => fetch(base + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="reader", Version="1"' },
      body: JSON.stringify({ Username, Pw }) });
    const coOwner = await signIn('CoOwner', secondPassword);
    assert.equal(coOwner.status, 200);
    const coPolicy = (await coOwner.json()).User.Policy;
    assert.equal(coPolicy.IsAdministrator, true);
    assert.equal(coPolicy.EnableRemoteAccess, false);
    const reply = await signIn('Reader');
    assert.equal(reply.status, 200);
    const { User: { Policy, Configuration }, AccessToken } = await reply.json();
    assert.equal(Configuration.AudioLanguagePreference, 'fr');
    assert.equal(Configuration.SubtitleLanguagePreference, 'ja');
    assert.equal(Configuration.SubtitleMode, 'Always');
    assert.equal(Configuration.EnableLocalPassword, false);
    assert.equal(Configuration.HidePlayedInLatest, false);
    assert.equal(Configuration.RememberSubtitleSelections, false);
    const profile = await fetch(base + '/emby/Users/Me', { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="reader", Version="1", Token="' + AccessToken + '"' } });
    assert.equal(profile.status, 200);
    const projected = (await profile.json()).Configuration;
    assert.equal(projected.AudioLanguagePreference, 'fr,zh-CN');
    assert.equal(projected.SubtitleMode, 'HearingImpaired');
    assert.equal(projected.IntroSkipMode, 'ShowButton');
    assert.equal(projected.ResumeRewindSeconds, 12);
    assert.equal(Policy.IsAdministrator, false);
    assert.equal(Policy.IsDisabled, false);
    assert.equal(Policy.EnableAllFolders, true);
    assert.equal(Policy.EnableContentDeletion, false);
    assert.equal(Policy.EnableMediaPlayback, true);
    assert.equal(Policy.EnableRemoteAccess, false);
    assert.equal(Policy.MaxParentalRating, 12);
    assert.deepEqual(Policy.BlockedTags, ['Restricted']);
    assert.equal(Policy.MaxActiveSessions, 2);
    assert.ok([401, 403].includes((await signIn('Inactive')).status));
    const localLogin = await signIn('Local');
    assert.equal(localLogin.status, 200);
    const localUser = (await localLogin.json()).User;
    assert.equal(localUser.Policy.EnableAllFolders, false);
    assert.equal(localUser.Configuration.EnableNextEpisodeAutoPlay, false);
    assert.equal(localUser.Configuration.PlayDefaultAudioTrack, false);
    assert.equal(localUser.Configuration.EnableLocalPassword, false);
    assert.equal(await outstanding(), 0);
    await runtime.users.createUser({ Name: 'New member', Password: readerPassword });
    for (const Name of newNames.slice(1)) await runtime.users.createUser({ Name });
  } finally { await runtime.close(); }
  const returned = path.join(fixture.directory, 'Returned');
  const exported = await runEmby('export', ['--source', instance, '--output', returned, ...args]);
  const catalog = new DatabaseSync(path.join(returned, 'data/library.db'), { readOnly: true });
  try {
    assert.ok(catalog.prepare('SELECT 1 FROM MediaItems LIMIT 1').get());
    assert.equal(catalog.prepare(`SELECT 1 FROM MediaItems child JOIN MediaItems parent ON child.ParentId=parent.Id
      WHERE NOT EXISTS (SELECT 1 FROM AncestorIds2 a WHERE a.ItemId=child.Id AND a.AncestorId=parent.Id AND a.Distance=1)
      LIMIT 1`).get(), undefined);
    assert.equal(catalog.prepare(`SELECT 1 FROM AncestorIds2 a LEFT JOIN MediaItems item ON item.Id=a.ItemId
      LEFT JOIN MediaItems ancestor ON ancestor.Id=a.AncestorId
      WHERE item.Id IS NULL OR ancestor.Id IS NULL OR (a.ItemId=a.AncestorId)<>(a.Distance=0) LIMIT 1`).get(), undefined);
  } finally { catalog.close(); }
  assert.doesNotMatch(await readFile(exported.report, 'utf8'), /Emby\.Server\.Implementations\.Playlists\.PlaylistsFolder/);
  assert.equal(await readFile(path.join(returned, path.relative(source, reader), 'config.xml'), 'utf8'), playbackSettings);
  assert.equal((await runEmby('inspect', ['--source', returned])).counts.users, 6 + newNames.length);
  assert.equal(exported.loginReviews, newNames.length);
  assert.deepEqual(new Set(exported.loginNames), new Set(newNames));
  const returnedUsers = new DatabaseSync(path.join(returned, 'data/users.db'), { readOnly: true });
  try {
    const lookup = returnedUsers.prepare("SELECT json_extract(data, '$.Name') AS name FROM LocalUsersv2 WHERE guid=?");
    for (const [index, accountId] of exported.loginAccountIds.entries()) {
      assert.equal(lookup.get(toBlob(accountId))?.name, exported.loginNames?.[index]);
      const policy = await readFile(path.join(returned, 'config/users', accountId.replaceAll('-', '').toLowerCase(), 'policy.xml'), 'utf8');
      assert.match(policy, /<IsDisabled>true<\/IsDisabled>/);
      assert.match(policy, /<IsAdministrator>false<\/IsAdministrator>/);
    }
  } finally { returnedUsers.close(); }
  const savedId = (await readFile(path.join(instance, 'data/data/device.txt'), 'utf8')).trim();
  const restore = await runEmby('inspect', ['--source', returned, '--accounts', 'list']);
  assert.equal(restore.restoredServerId, savedId);
  const returning = (await control.request('session', { ...review, source: 'Returned', name: 'Again' }, local)).body as {
    id: string; plan: { restoredServerId: string; embyAccounts: unknown[]; currentOwner?: string; schema: string };
  };
  assert.equal(returning.plan.restoredServerId, savedId);
  assert.deepEqual(returning.plan.embyAccounts, []);
  assert.equal(returning.plan.currentOwner, undefined);
  const execute = { action: 'execute', id: returning.id, confirm: true, maintenance: true };
  const reset = await control.request('session', { ...execute, password: 'override', repeat: 'override', owner: exchangeId(2) });
  assert.deepEqual(reset.body, { problem: 'changed' });
  assert.equal(reset.restart, undefined);
  const accept = await control.request('session', execute, local);
  assert.ok(accept.restart);
  accept.restart.commit();
  await control.beforeStart();
  const done = (await control.request('session', { action: 'status' })).body as {
    state: string; problem?: string; receipt: { output: string; restoredServerId: string };
  };
  assert.equal(done.state, 'done', done.problem);
  assert.equal(done.receipt.restoredServerId, savedId);
  const next = returning.plan.schema;
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: next })));
  const restored = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: done.receipt.output,
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString, MEDIAMANAGER_POSTGRES_SCHEMA: next } });
  try {
    const url = 'http://127.0.0.1:' + restored.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const auth = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="again", Version="1"' },
      body: JSON.stringify({ Username: 'Alice', Pw: password }) });
    assert.equal(auth.status, 200);
    assert.equal((await auth.json()).User.Policy.IsAdministrator, true);
    const newMember = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="member", Version="1"' },
      body: JSON.stringify({ Username: 'New member', Pw: readerPassword }) });
    assert.equal(newMember.status, 200);
    assert.equal((await newMember.json()).User.Policy.IsAdministrator, false);
  } finally { await restored.close(); }
});

test('preparation rejects ambiguous plans before creating a directory or opening PostgreSQL', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'instance-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = path.join(root, 'future');
  const environment = { MM_PG: 'postgresql://unused.invalid/unused' };
  const run = (...args: string[]) => prepareInstance(['--postgres-url-env', 'MM_PG', '--schema', 'unused', ...args], environment);
  await assert.rejects(run('--new', instance, '--jellyfin', root), /either --new or --jellyfin/);
  await assert.rejects(run('--new', instance, '--port', '65536'), /HTTP port/);
  await assert.rejects(run('--new', instance, '--paths', 'unchanged'), /no imported media paths/);
  await assert.rejects(run('--jellyfin', root), /paths unchanged/);
  await assert.rejects(run('--jellyfin', root, '--paths', 'unchanged', '--mount-contract', 'source.json'), /paths unchanged/);
  await assert.rejects(run('--new', root), { code: 'EEXIST' });
  await mkdir(instance);
});

test('per-user discovery keeps separate Linux XDG roots and nested Windows and macOS settings', async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-xdg-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const env = { LOCALAPPDATA: path.join(work, 'local'), XDG_DATA_HOME: path.join(work, 'files'), XDG_CONFIG_HOME: path.join(work, 'settings'),
    XDG_CACHE_HOME: path.join(work, 'cache') };
  const separate = process.platform !== 'win32' && process.platform !== 'darwin';
  const data = process.platform === 'win32' ? path.join(env.LOCALAPPDATA, 'Jellyfin') : path.join(env.XDG_DATA_HOME, 'jellyfin');
  const config = separate ? path.join(env.XDG_CONFIG_HOME, 'jellyfin') : path.join(data, 'config');
  const cache = separate ? path.join(env.XDG_CACHE_HOME, 'jellyfin') : path.join(data, 'cache');
  await createInstanceSeed(work, randomUUID().replaceAll('-', ''));
  await writeInitialSettings(work, 8096, false);
  await mkdir(path.dirname(data));
  if (separate) await mkdir(env.XDG_CONFIG_HOME);
  await rename(path.join(work, 'data'), data);
  await rename(path.join(work, 'config'), config);
  await mkdir(cache);
  const selection = createMigrationService({ ...env, MEDIAMANAGER_INSTANCE: path.join(work, 'current'),
    MEDIAMANAGER_POSTGRES: 'postgresql://unused.invalid/unused', MEDIAMANAGER_POSTGRES_SCHEMA: 'prior' });
  const direction = 'from-jellyfin';
  const status = (await selection.request('admin', { action: 'status', direction })).body as { installations: string[] };
  assert.ok(status.installations.includes(data));
  const result = await selection.request('admin', { action: 'review', direction, installation: data, name: 'new', stopped: true });
  const { paths } = (result.body as { plan: { paths: { data: string; config: string; cache: string } } }).plan;
  assert.deepEqual([paths.data, paths.config, paths.cache], [data, config, cache]);
  assert.equal(await exists(path.join(work, 'new')), false);
});

test('native directory discovery and compact reservations reject unsafe source or output generations', async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-direct-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const root = path.join(work, 'state'), output = path.join(work, 'output');
  const serverId = randomUUID().replaceAll('-', '');
  await createInstanceSeed(root, serverId);
  await writeInitialSettings(root, 8096, false);
  const db = path.join(root, 'data/data/jellyfin.db');
  const before = await fileHash(db);
  const environment = { JELLYFIN_DATA_DIR: path.join(root, 'data'), JELLYFIN_CONFIG_DIR: path.join(root, 'config') };
  const plan = (to: string, ...args: string[]) => migrateInstance(['--jellyfin', 'auto', '--output', to, '--mode', 'compact', ...args], environment);
  const review = await plan(output);
  assert.equal(review.reviewOnly, true);
  assert.equal(review.serverId, serverId);
  assert.equal(review.databaseMode, 'reserved-source');
  assert.equal(await exists(output), false);
  const mounts = path.join(work, 'rclone.json');
  for (const point of [work, path.dirname(db)]) {
    await writeFile(mounts, JSON.stringify({ mountPoints: [{ MountPoint: point }] }));
    await assert.rejects(plan(output, '--rclone-mounts', mounts), /outside rclone/);
  }
  await writeFile(mounts, JSON.stringify({ mountPoints: [{ MountPoint: path.join(work, 'media') }] }));
  assert.equal((await plan(output, '--rclone-mounts', mounts)).databaseMode, 'reserved-source');
  const external = path.join(work, 'artwork'), unused = path.join(root, 'data/metadata');
  await mkdir(external);
  await writeFile(path.join(external, 'poster.jpg'), 'active');
  assert.equal((await plan(output, '--metadata-root', external)).paths.metadata, external);
  await writeFile(path.join(unused, 'poster.jpg'), 'other');
  await assert.rejects(plan(output, '--metadata-root', external), /active and inactive metadata/);
  assert.equal(await readFile(path.join(unused, 'poster.jpg'), 'utf8'), 'other');
  assert.equal(await readFile(path.join(external, 'poster.jpg'), 'utf8'), 'active');
  assert.equal(await exists(output), false);
  await assert.rejects(plan(work), /already exist/);
  await assert.rejects(plan(path.join(root, 'data', 'nested')), /overlaps/);
  await assert.rejects(plan(output, '--expect-server-id', randomUUID()), /identity changed/);
  const reserved = await reserveStoppedSqlite(db);
  try {
    const snapshot = path.join(work, 'offline.db');
    await reserved.copyTo(snapshot);
    // A second connection in this process only exercises SQLite's local
    // lock table. Another process must still see the OS lock after copying.
    const result = execFileSync(process.execPath, ['-e',
      "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);" +
      "try { db.exec('BEGIN IMMEDIATE'); } catch (e) { if (e.errcode !== 5) throw e; process.stdout.write('busy'); } finally { db.close(); }", db],
    { encoding: 'utf8' });
    assert.equal(result, 'busy');
    const writer = new DatabaseSync(db);
    try { assert.throws(() => writer.exec('BEGIN IMMEDIATE'), /locked|busy/i); }
    finally { writer.close(); }
    await reserved.assertUnchanged();
  } finally { await reserved.close(); }
  await writeFile(db + '-journal', 'unfinished');
  await assert.rejects(plan(output), /sidecar present/);
  assert.equal(await exists(output), false);
  await assert.rejects(reserveStoppedSqlite(db), /sidecar present/);
  assert.equal(await readFile(db + '-journal', 'utf8'), 'unfinished');
  assert.equal(await fileHash(db), before);
});

test('a new production instance completes startup and keeps its identity and account across SQLite export and import', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-new-')));
  const instance = path.join(work, 'New server'), copy = path.join(work, 'Stopped copy');
  t.after(() => rm(work, { recursive: true, force: true }));
  const schema = () => 'prepare_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const pg = (name: string) => ['--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', name];
  const release = async (name: string) => {
    const database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: name });
    await database.close();
    t.after(() => dropPostgresTestDatabase(database));
  };
  const first = schema(), second = schema();
  const prepared = await prepareInstance(['--new', instance, '--port', '8176', ...pg(first)]);
  assert.equal(prepared.verified, true);
  assert.equal(prepared.instancePath, instance);
  await release(first);
  const network = path.join(instance, 'config/network.xml');
  const settings = await readFile(network, 'utf8');
  assert.match(settings, /<InternalHttpPort>8176<\/InternalHttpPort>/);
  assert.match(settings, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  // Reserve a private ephemeral listener for each CI process.
  await writeFile(network, settings.replace('8176', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const password = randomUUID();
  async function check(root: string, name: string, setup: boolean, storage?: string) {
    const environment = { ...process.env, MEDIAMANAGER_INSTANCE: root,
      ...storage && { MEDIAMANAGER_STORAGE: storage },
      MEDIAMANAGER_POSTGRES: postgresTestConnectionString!, MEDIAMANAGER_POSTGRES_SCHEMA: name };
    const running = await startProductionInstance({ environment, migration: createMigrationService(environment),
      systemLifecycle: { closing: false, admit() { throw new Error('Unexpected restart'); } } });
    try {
      const base = 'http://127.0.0.1:' + running.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
      const get = (route: string) => fetch(base + route, { signal: t.signal });
      const post = (route: string, body?: object) => fetch(base + route, { method: 'POST', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Setup", Device="Isolated", DeviceId="first", Version="1"' },
        body: JSON.stringify(body) });
      const info = await (await get('/System/Info/Public')).json();
      assert.equal(info.Id, prepared.serverId);
      assert.equal(info.StartupWizardCompleted, !setup);
      if (setup) {
        const start = { action: 'status', startupServerId: info.Id, direction: 'from-jellyfin' };
        const entry = '/Startup/Import';
        assert.deepEqual((await (await get('/System/Info/Public?setup=true')).json()).SetupProgress,
          { HasAccount: false, HasPassword: false });
        assert.equal((await post('/System/Migrations', start)).status, 401);
        assert.equal((await post(entry, { ...start, direction: 'to-jellyfin' })).status, 403);
        assert.equal((await post(entry, { ...start, startupServerId: randomUUID() })).status, 403);
        assert.equal((await post(entry + '?key=no', start)).status, 403);
        const preview = await (await get('/Startup/User?preview=true')).json();
        assert.equal(preview.Name, '');
        assert.equal(preview.Password ?? null, null);
        const opened = await post(entry, start);
        assert.equal(opened.status, 200);
        assert.equal(opened.headers.get('cache-control'), 'no-store');
        const { ticket, state } = await opened.json();
        assert.equal(state, 'idle');
        assert.match(ticket, /^[0-9a-f-]{36}$/);
        assert.equal((await (await post(entry, { ...start, ticket })).json()).state, 'idle');
        for (const stale of [{ ...start, ticket: randomUUID() }, { ...start, ticket, direction: 'from-emby' }])
          assert.deepEqual(await (await post(entry, stale)).json(), { problem: 'changed' });
        const roots = await get('/Environment/Drives?purpose=library');
        assert.equal(roots.status, 200);
        assert.deepEqual(await roots.json(), [], 'Application storage is not a media collection');
        assert.equal((await get('/Startup/User')).status, 200);
        assert.equal((await post(entry, { ...start, ticket })).status, 403);
        assert.equal((await post('/Startup/User', { Name: 'First Owner', Password: password })).status, 204);
        assert.deepEqual((await (await get('/System/Info/Public?setup=true')).json()).SetupProgress,
          { HasAccount: true, HasPassword: true });
        assert.equal((await (await get('/System/Info/Public')).json()).SetupProgress, undefined);
        // Completing the wizard queues a real library scan. Listen before
        // the HTTP request so even an empty, fast scan is observed.
        const [scan, completed] = await Promise.all([
          waitForLibraryScan(running.tasks, { signal: t.signal }), post('/Startup/Complete'),
        ]);
        assert.equal(completed.status, 204);
        assert.ok(scan);
        assert.equal(scan[0].Result.Status, 'Completed', scan[0].Result.ErrorMessage);
      }
      assert.equal((await get('/Startup/Configuration')).status, 401);
      const login = await post('/Users/AuthenticateByName', { Username: 'First Owner', Pw: password });
      assert.equal(login.status, 200);
      const session = await login.json();
      assert.equal(session.User.Policy.IsAdministrator, true);
      if (setup) {
        const headers = { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Token="' + session.AccessToken + '"' };
        const backup = await fetch(base + '/Backup/Create', { method: 'POST', headers,
          body: JSON.stringify({ Database: true, Metadata: true, Subtitles: true, Trickplay: true }) });
        assert.equal(backup.status, 200);
        await copyFile((await backup.json()).Path, path.join(work, 'restore.zip'));
      }
    } finally { await running.close(); }
  }
  await check(instance, first, true);
  // Only the real lifecycle owner can drain the source and admit a migration.
  const selected = { ...process.env, MEDIAMANAGER_INSTANCE: instance,
    MEDIAMANAGER_POSTGRES: postgresTestConnectionString!, MEDIAMANAGER_POSTGRES_SCHEMA: first };
  {
    const archive = path.join(work, 'restore.zip'), hash = await fileHash(archive);
    const manifest = { DateCreated: new Date().toISOString(), ServerVersion: defaultServerVersion,
      BackupEngineVersion: backupEngineVersion, Options: { Database: true, Metadata: true, Subtitles: true, Trickplay: true } };
    const rejected = [
      ['backup-newer', { ...manifest, ServerVersion: '999.0.0' }],
      ['backup-engine', { ...manifest, BackupEngineVersion: '99.0.0' }],
      ['backup-invalid', { ...manifest, ServerVersion: 'missing' }],
      ['backup-database', { ...manifest, Options: { ...manifest.Options, Database: false } }],
    ] as const;
    for (const [problem, header] of rejected) {
      const filename = path.join(work, problem + '.zip');
      await writeBackupArchive(filename, work, header, { format: backupFormat, serverId: prepared.serverId }, async () => {});
      const before = await readdir(work);
      await assert.rejects(reviewRecovery({ ...selected, MEDIAMANAGER_RECOVERY_ARCHIVE: filename }, work), { message: problem });
      assert.deepEqual(await readdir(work), before);
    }
    const corrupt = path.join(work, 'corrupt.zip');
    await writeFile(corrupt, 'not a ZIP');
    await assert.rejects(reviewRecovery({ ...selected, MEDIAMANAGER_RECOVERY_ARCHIVE: corrupt }, work), { message: 'backup-invalid' });
    assert.equal(await fileHash(archive), hash);
    const switched = path.join(work, 'replacement.zip');
    const stale = await reviewRecovery(selected, work);
    await rename(archive, switched);
    await copyFile(switched, archive);
    await assert.rejects(executeRecovery(stale, selected), /changed/);
    assert.equal(await exists(stale.output), false);
    const plan = await reviewRecovery(selected, work);
    assert.equal(plan.summary.serverId, prepared.serverId);
    const disk = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-replacement-')));
    t.after(() => rm(disk, { recursive: true, force: true }));
    const old = path.join(disk, 'offline'), instanceId = 'local1', accessRoot = '/library';
    const remap = { ...plan, definition: {
      instances: [{ id: instanceId, type: 'local', config: { root: old, writable: false } }],
      mounts: [{ path: accessRoot, instanceId, root: '/', capabilities: {} }],
      prefixes: [{ identityRoot: old, accessRoot, returnAccess: 'Keep mounted.' }],
    }, media: [{ instanceId, identityRoot: old, root: old, status: 'missing', editable: true }] };
    for (const value of [instance, work, '../relative', path.parse(disk).root, 'https://example.invalid/'])
      await assert.rejects(reviewRecoveryFolders(remap, [value], instance), /mounts/);
    const mapped = await reviewRecoveryFolders(remap, [disk], instance);
    assert.deepEqual(recoverySummary(mapped).mappings, [{ identityRoot: old, root: disk, status: 'empty', editable: true }]);
    assert.equal(mapped.definition.instances[0].config.root, disk);
    assert.equal(remap.definition.instances[0].config.root, old);
    assert.equal(mapped.definition.prefixes[0].identityRoot, old);
    await assert.rejects(reviewRecoveryFolders({ ...remap, media: [{ ...remap.media[0], editable: false }] }, [disk], instance), /request/);
    const recovered = await executeRecovery(plan, selected);
    await release(recovered.schema);
    assert.notEqual(recovered.schema, first);
    assert.notEqual(recovered.output, instance);
    await check(recovered.output, recovered.schema, false, recovered.storage);
    assert.equal(await fileHash(archive), hash);
    const selector = path.join(work, 'before-switch.json');
    await writeFile(selector, JSON.stringify({ instancePath: instance, postgresSchema: first,
      postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES', storageConfigurationPath: null }), { flag: 'wx', mode: 0o600 });
    const listener = path.join(recovered.output, 'config/network.xml');
    await writeFile(listener, settings);
    const activation = await planActivation(selector, selected, recovered, work, undefined, [], true);
    assert.ok(activation);
    const id = randomUUID(), direction = 'from-backup', status = { action: 'status', direction };
    const plain = createMigrationService(selected, selector);
    assert.deepEqual((await plain.request('setup:plain', status, undefined, true)).body, { state: 'idle', archive });
    const preview = await plain.request('setup:plain', { action: 'review', direction });
    const reviewed = (preview.body as { id: string }).id;
    assert.ok(reviewed);
    await rename(archive, archive + '-original');
    await copyFile(switched, archive);
    const drift = await plain.request('setup:plain', { action: 'execute', id: reviewed, direction,
      maintenance: true, confirm: true, allowEmpty: true });
    assert.equal(drift.restart, undefined);
    assert.deepEqual(drift.body, { problem: 'changed' });
    assert.equal(await plain.beforeStart(), undefined);
    await rm(archive);
    await rename(archive + '-original', archive);
    const relocated = createMigrationService({ ...selected, MEDIAMANAGER_RECOVERY_ARCHIVE: switched }, selector);
    assert.deepEqual((await relocated.request('setup:relocated', status, undefined, true)).body,
      { state: 'idle', archiveConfigured: true });
    const resume = setupResume(selected, selector, work);
    await resume.save({ id, direction, result: { state: 'done', receipt: recovered }, activation, expires: Date.now() + 60000 });
    const secret = (await resume.load())!.code;
    const control = createMigrationService(selected, selector);
    const owner = 'setup:' + randomUUID();
    assert.deepEqual((await control.request(owner, status, undefined, true)).body, { problem: 'resume' });
    assert.deepEqual((await control.request(owner, { ...status, resume: randomUUID() })).body, { problem: 'resume-denied' });
    await writeFile(listener, settings + '\n');
    assert.deepEqual((await control.request(owner, { ...status, resume: secret })).body, { problem: 'changed' });
    await writeFile(listener, settings);
    const resumed = await control.request(owner, { ...status, resume: secret });
    assert.equal((resumed.body as { id: string }).id, id);
    assert.equal(JSON.stringify(resumed.body).includes(secret), false);
    assert.deepEqual((await control.request('setup:another', { ...status, resume: secret }, undefined, true)).body,
      { problem: 'resume-denied' });
    await control.request(owner, { action: 'acknowledge', id, direction });
    assert.equal(await resume.load(), undefined);
  }
  // A fresh MediaManager server has no sealed Emby origin. An operator
  // can provide the stopped installation in the workspace from Client.
  {
    const native = await exchangeFixture(t);
    native.emby.prepare('INSERT INTO accounts.LocalUsersv2 VALUES(?,?,?)').run(1, toBlob(exchangeId(1)),
      JSON.stringify({ Name: 'First Owner', Policy: { IsAdministrator: true, IsDisabled: false } }));
    const template = await stoppedEmby(native);
    const workspace = await realpath(native.directory);
    const target = createMigrationService({ ...selected, MEDIAMANAGER_MIGRATION_WORKSPACE: workspace,
      MEDIAMANAGER_MIGRATION_METADATA: path.join(workspace, 'old-source-artwork') });
    const review = { action: 'review', direction: 'to-emby', name: 'For Emby', templateFolder: 'emby', stopped: true };
    const status = (await target.request('session', { action: 'status', direction: 'to-emby' })).body as { template?: boolean };
    assert.equal(status.template, true);
    for (const [extra, problem] of [[{ stopped: false }, 'stopped'], [{ templateFolder: '../outside' }, 'template'],
      [{ installation: template }, 'template'], [{ templateFolder: undefined, installation: instance }, 'template']] as const) {
      const refused = await target.request('session', { ...review, ...extra });
      assert.deepEqual(refused.body, { problem });
      assert.equal(refused.restart, undefined);
    }
    const mapping = (await target.request('session', review)).body as { id: string; plan: {
      template: string; source: string; metadata: string; embyAccounts: { id: string }[]; managerAccounts: { id: string }[] } };
    assert.equal(mapping.plan.template, await realpath(template));
    assert.equal(mapping.plan.source, instance);
    assert.equal(mapping.plan.metadata, path.join(instance, 'data/metadata'));
    assert.equal(mapping.plan.embyAccounts[0]?.id, exchangeId(1));
    assert.equal(mapping.plan.managerAccounts.length, 1);
    const accepted = await target.request('session', { action: 'execute', id: mapping.id, confirm: true, maintenance: true,
      users: { [mapping.plan.managerAccounts[0]!.id]: exchangeId(1) } });
    assert.ok(accepted.restart);
    accepted.restart.cancel();
    const next = (await target.request('session', review)).body as typeof mapping;
    const batch = { action: 'accounts', id: next.id, pairs: [[next.plan.managerAccounts[0]!.id, exchangeId(1)]] };
    const execute = { action: 'execute', id: next.id, confirm: true, maintenance: true };
    assert.deepEqual((await target.request('other', batch)).body, { problem: 'changed' });
    assert.deepEqual((await target.request('session', { ...batch, confirm: true })).body, { problem: 'request' });
    const staged = await target.request('session', batch);
    assert.equal(staged.restart, undefined);
    const first = staged.body as { cursor: string };
    assert.deepEqual(staged.body, { id: next.id, cursor: first.cursor, accepted: 1 });
    const retried = (await target.request('session', batch)).body as typeof first;
    assert.notEqual(retried.cursor, first.cursor);
    for (const extra of [{}, { accountCursor: first.cursor }, { accountCursor: retried.cursor, users: Object.fromEntries(batch.pairs) }]) {
      const refused = await target.request('session', { ...execute, ...extra });
      assert.deepEqual(refused.body, { problem: 'changed' });
      assert.equal(refused.restart, undefined);
    }
    const confirmed = await target.request('session', { ...execute, accountCursor: retried.cursor });
    assert.ok(confirmed.restart);
    confirmed.restart.cancel();
    assert.deepEqual((await target.request('session', { ...execute, accountCursor: retried.cursor })).body, { problem: 'changed' });
    assert.equal(await exists(path.join(workspace, review.name)), false);
    const configured = createMigrationService({ ...selected, MEDIAMANAGER_MIGRATION_WORKSPACE: workspace,
      MEDIAMANAGER_MIGRATION_EMBY_TEMPLATE: await realpath(template) });
    assert.deepEqual((await configured.request('session', review)).body, { problem: 'template' });
  }
  const migration = createMigrationService(selected);
  let listening = Promise.withResolvers<string>();
  const lifecycle = new SystemLifecycle<Awaited<ReturnType<typeof startProductionInstance>>>({
    async start(ownership) {
      await migration.beforeStart();
      return startProductionInstance({ ...ownership, migration, environment: selected });
    },
    onReady(app) { listening.resolve('http://127.0.0.1:' + app.networkHost.listeners.find(row => row.scheme === 'http')!.port); },
  });
  const lifetime = lifecycle.run().catch(error => { listening.reject(error); throw error; });
  try {
    let base = await listening.promise;
    const header = 'MediaBrowser Client="Migration", Device="Web", DeviceId="migrate", Version="1"';
    const send = async (input: object, token = '', route = '/System/Migrations') => fetch(base + route, {
      method: 'POST', signal: t.signal, body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json', Authorization: token ? header + ', Token="' + token + '"' : header },
    });
    assert.equal((await send({ action: 'status' })).status, 401);
    const { AccessToken } = await (await send({ Username: 'First Owner', Pw: password }, '', '/Users/AuthenticateByName')).json();
    assert.ok(AccessToken);
    assert.equal((await send({ action: 'status', startupServerId: prepared.serverId, direction: 'from-emby' },
      AccessToken, '/Startup/Import')).status, 403);
    const status = await (await send({ action: 'status' }, AccessToken)).json();
    assert.equal(status.instance, instance);
    assert.equal(status.schema, first);
    assert.ok(!JSON.stringify(status).includes(selected.MEDIAMANAGER_POSTGRES));
    const review = { action: 'review', direction: 'to-jellyfin', name: 'Cold export' };
    const { id, plan } = await (await send(review, AccessToken)).json();
    assert.ok(id);
    assert.equal(plan.source, instance);
    assert.equal(plan.schema, first);
    assert.equal(plan.command, undefined);
    const execute = { action: 'execute', id, confirm: true };
    assert.equal((await (await send(execute, AccessToken)).json()).problem, 'confirm');
    assert.equal(await exists(plan.output), false);
    listening = Promise.withResolvers<string>();
    assert.equal((await send({ ...execute, maintenance: true }, AccessToken)).status, 202);
    base = await listening.promise;
    const completed = await (await send({ action: 'status' }, AccessToken)).json();
    assert.equal(completed.state, 'done', completed.problem);
    assert.equal(completed.receipt.serverId, prepared.serverId);
    assert.equal(completed.receipt.verified, true);
    assert.ok(await exists(path.join(plan.output, 'instance/data/data/jellyfin.db')));
    assert.deepEqual((await migration.request('other', { action: 'status' })).body, { problem: 'active' });
    assert.deepEqual((await migration.request('other', { action: 'acknowledge', id })).body, { problem: 'changed' });
    assert.deepEqual(await (await send({ action: 'acknowledge', id }, AccessToken)).json(), { state: 'idle' });
    assert.equal((await (await send({ ...execute, maintenance: true }, AccessToken)).json()).problem, 'changed');
  } finally { await lifecycle.close(); await lifetime; }
  for (const dir of ['data/data', 'data/metadata', 'config', 'cache', 'log']) await mkdir(path.join(copy, dir), { recursive: true });
  for (const file of ['data/data/device.txt', 'config/network.xml', 'config/system.xml']) {
    await copyFile(path.join(instance, file), path.join(copy, file));
  }
  const output = path.join(copy, 'data/data/jellyfin.db');
  const reference = await exportJellyfinSqlite(['--output', path.join(work, 'reference.db'), ...pg(first)]);
  assert.equal(reference.verified, true);
  // Capture this small fixture to exercise corrupt, split and short pipes
  // against the same committed snapshot, including the new administrator.
  const cli = fileURLToPath(new URL('../../tools/database/stream-jellyfin.ts', import.meta.url));
  const expected = ['--expect-server-id', prepared.serverId];
  const pipe = execFileSync(process.execPath, [cli, 'send', ...pg(first), ...expected],
    { maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(pipe.includes('CREATE TABLE'), false);
  const fragment = async function* (bytes: Buffer) {
    for (let i = 0; i < bytes.length; i += 23) yield bytes.subarray(i, i + 23);
  };
  await assert.rejects(receiveJellyfinDatabase(fragment(pipe), output, randomUUID()), /identity/);
  const damaged = Buffer.from(pipe);
  damaged[damaged.length - 4] = damaged[damaged.length - 4] === 48 ? 49 : 48;
  for (const broken of [pipe.subarray(0, -8), damaged, Buffer.concat([pipe, Buffer.from('null\n')])]) {
    await assert.rejects(receiveJellyfinDatabase(fragment(broken), output, prepared.serverId), /database stream/);
    assert.equal(await exists(output), false);
  }
  const protectedFile = path.join(work, 'protected.db');
  await writeFile(protectedFile + '-wal', 'recover');
  await assert.rejects(receiveJellyfinDatabase(fragment(pipe), protectedFile, prepared.serverId), /recovery/);
  assert.equal(await readFile(protectedFile + '-wal', 'utf8'), 'recover');
  assert.equal(await exists(protectedFile), false);
  const received = JSON.parse(execFileSync(process.execPath, [cli, 'receive', '--output', output, ...expected],
    { input: pipe, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  assert.equal(received.verified, true);
  assert.equal(received.serverId, prepared.serverId);
  assert.deepEqual(received.tables, reference.tables);
  const accepted = await fileHash(output);
  await assert.rejects(receiveJellyfinDatabase(fragment(pipe), output, prepared.serverId), /already exists/);
  assert.equal(await fileHash(output), accepted);
  // Run the same bidirectional receiver over isolated OS pipes. No network
  // credentials are needed to verify the announcement and delivery checks.
  const receiverRoot = path.join(work, 'Receiving volume');
  await mkdir(receiverRoot);
  const remote = path.join(receiverRoot, 'Remote copy.db');
  const start = () => spawn(process.execPath, [cli, 'receiver', '--output', remote, ...expected]);
  const alias = 'library-receiver';
  assert.equal(receiverName(alias), alias);
  for (const invalid of ['-F', 'user@host', 'host command', '../remote', 'host:1234'])
    assert.equal(receiverName(invalid), undefined);
  const review = await exchangeWithReceiver(start(), alias, prepared.serverId);
  assert.equal(review.output, remote);
  assert.match(review.destination, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readdir(receiverRoot), []);
  const greeting = (availableBytes: string, destination?: string) => {
    const hello = JSON.stringify({ receiver: 'MediaManager', serverId: prepared.serverId, output: remote, availableBytes, destination });
    return spawn(process.execPath, ['-e', 'console.log(process.argv[1]); process.stdin.resume()', hello]);
  };
  await assert.rejects(exchangeWithReceiver(greeting('128'), alias, prepared.serverId), /SSH receiver/);
  await assert.rejects(exchangeWithReceiver(greeting('0', review.destination), alias, prepared.serverId), { problem: 'receiver-space' });
  const pgSource = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: first,
    deferRuntimeSchemaInitialization: true });
  try {
    await assert.rejects(exchangeWithReceiver(start(), alias, randomUUID()), /SSH receiver/);
    const delivery = { database: pgSource, output: remote, destination: review.destination };
    // A real SSH pipe may close during the first write or after EOF. Only
    // the dedicated status of an approved receiver indicates a full volume.
    const interrupted = (exit: number, when: 'data' | 'end') => {
      const hello = JSON.stringify({ receiver: 'MediaManager', serverId: prepared.serverId,
        output: remote, availableBytes: '65536', destination: review.destination });
      return spawn(process.execPath, ['-e', [
        'console.log(process.argv[1])',
        'process.stdin.once(process.argv[2], () => process.exit(Number(process.argv[3])))',
        'process.stdin.resume()',
      ].join('\n'), hello, when, String(exit)]);
    };
    const full = databaseCliExitCodes.receiverSpace;
    for (const phase of ['data', 'end'] as const) {
      await assert.rejects(exchangeWithReceiver(interrupted(full, phase), alias, prepared.serverId, delivery),
        { problem: 'receiver-space' });
    }
    await assert.rejects(exchangeWithReceiver(interrupted(full, 'end'), alias, prepared.serverId), /SSH receiver/);
    await assert.rejects(exchangeWithReceiver(interrupted(255, 'end'), alias, prepared.serverId, delivery), /SSH receiver/);
    assert.deepEqual(await readdir(receiverRoot), []);
    await assert.rejects(exchangeWithReceiver(start(), alias, prepared.serverId, { ...delivery, output }),
      { problem: 'receiver-destination' });
    // Replace the directory, keeping the SSH user, path and server ID.
    // Reject both a new handshake and an already-open receiver before staging.
    await rename(receiverRoot, receiverRoot + '-old');
    await mkdir(receiverRoot);
    await assert.rejects(exchangeWithReceiver(start(), alias, prepared.serverId, delivery), { problem: 'receiver-destination' });
    await assert.rejects(receiveJellyfinDatabase(fragment(pipe), remote, prepared.serverId, { destination: review.destination }),
      /destination directory changed/);
    assert.deepEqual(await readdir(receiverRoot), []);
    assert.deepEqual(await readdir(receiverRoot + '-old'), []);
    await rename(receiverRoot, receiverRoot + '-replacement');
    await rename(receiverRoot + '-old', receiverRoot);
    const sent = await exchangeWithReceiver(start(), alias, prepared.serverId, delivery);
    assert.equal(sent.destination, review.destination);
    assert.equal(sent.streamSha256, received.streamSha256);
    assert.ok(await exists(remote));
    const final = await fileHash(remote);
    await assert.rejects(exchangeWithReceiver(start(), alias, prepared.serverId), /SSH receiver/);
    assert.equal(await fileHash(remote), final);
  } finally { await pgSource.close(); }
  const imported = await prepareInstance(['--jellyfin', copy, '--paths', 'unchanged', ...pg(second)]);
  await release(second);
  assert.equal(imported.serverId, prepared.serverId);
  assert.equal(imported.verified, true);
  await check(copy, second, false);
  const wrong = path.join(work, 'other.db');
  await assert.rejects(exportJellyfinSqlite([...pg(first), '--output', wrong, '--expect-server-id', randomUUID()]), /different MediaManager/);
  assert.equal(await exists(wrong), false);
  const art = path.join(instance, 'data/metadata', 'poster.jpg');
  await writeFile(art, 'original artwork');
  const mapping = path.join(work, 'active-storage.json'), library = path.join(instance, 'data/root/default/Remapped');
  const oldMedia = path.join(work, 'Old media'), currentMedia = path.join(work, 'Current media');
  await mkdir(library, { recursive: true });
  for (const dir of [oldMedia, currentMedia]) {
    await mkdir(dir);
    await writeFile(path.join(dir, 'clip.mkv'), path.basename(dir));
  }
  await writeFile(path.join(library, 'original.mblink'), oldMedia);
  const inventory = ['--instance', instance, ...pg(first)];
  const outputPlan = await planStorage([...inventory, '--output', mapping], process.env, new Map([[oldMedia, currentMedia]]));
  assert.equal(outputPlan.output, mapping);
  const returning = await migrateInstance(['--return', instance, ...pg(first)],
    { ...process.env, MEDIAMANAGER_INSTANCE: instance, MEDIAMANAGER_STORAGE: mapping });
  const restoredFolder = returning.storage.folders.find(row => row.identityRoot === oldMedia);
  assert.equal(restoredFolder?.root, currentMedia);
  assert.equal(restoredFolder?.returnAction, 'restore-original-path');
  assert.equal(await readFile(path.join(oldMedia, 'clip.mkv'), 'utf8'), 'Old media');
  await rm(library, { recursive: true });
  const returned = path.join(work, 'Returned');
  const run = await migrateInstance(['--return', instance, ...pg(first), '--output', returned, '--stopped', 'confirmed']);
  assert.equal(run.verified, true);
  if (run.reviewOnly) throw new Error('No Jellyfin output');
  assert.equal(run.serverId, prepared.serverId);
  assert.equal(await readFile(path.join(run.instancePath, 'data/metadata/poster.jpg'), 'utf8'), 'original artwork');
  const file = path.join(run.instancePath, 'data/data/jellyfin.db'), original = await fileHash(file);
  for (const mode of ['compact', 'copy']) {
    const next = schema();
    const artwork = mode === 'compact' ? 'reuse' : 'copy';
    const result = await migrateInstance(['--jellyfin', run.instancePath, '--mode', mode, '--metadata', artwork,
      '--output', path.join(work, mode), '--stopped', 'confirmed', ...pg(next)]);
    await release(next);
    if (result.reviewOnly) throw new Error('No imported server');
    assert.equal(result.verified, true);
    assert.equal(result.serverId, prepared.serverId);
    assert.equal(await exists(path.join(result.instancePath, 'data/data/jellyfin.db')), mode === 'copy');
    assert.equal(await fileHash(file), original);
    await check(result.instancePath, next, false);
    assert.equal(await readFile(art, 'utf8'), 'original artwork');
    if (mode === 'compact') {
      // Some installs retain an empty default folder after moving artwork.
      // Returning to Jellyfin must copy the active artwork, never the stub.
      await mkdir(path.join(result.instancePath, 'data/metadata'), { recursive: true });
      const restored = await migrateInstance(['--return', result.instancePath, ...pg(next), '--stopped', 'confirmed',
        '--output', path.join(work, 'after compact')]);
      assert.equal(restored.verified, true);
      if (restored.reviewOnly) throw new Error('No returned server');
      assert.equal(await readFile(path.join(restored.instancePath, 'data/metadata/poster.jpg'), 'utf8'), 'original artwork');
      assert.equal(await exists(path.join(restored.instancePath, 'config/.mediamanager-metadata-volume.json')), false);
      assert.equal(await exists(path.join(result.instancePath, 'data/metadata/poster.jpg')), false);
      const service = createMigrationService({ MEDIAMANAGER_MIGRATION_WORKSPACE: work,
        MEDIAMANAGER_POSTGRES: postgresTestConnectionString, MEDIAMANAGER_POSTGRES_SCHEMA: next,
        MEDIAMANAGER_INSTANCE: result.instancePath });
      const request = (input: Record<string, unknown>) => service.request('owner', input, undefined, false, 'a'.repeat(64));
      const empty = path.join(work, 'Empty'), link = path.join(result.instancePath, 'data/root/default/Empty');
      await mkdir(link, { recursive: true });
      await writeFile(path.join(link, 'folder.mblink'), empty);
      const offline = (await request({ action: 'review', direction: 'to-jellyfin', name: 'ReturnInPlace', reuse: true })).body as { id: string };
      assert.ok(offline.id);
      const refused = await request({ action: 'execute', id: offline.id, maintenance: true, exclusive: true, confirm: true, allowEmpty: true });
      assert.deepEqual(refused.body, { problem: 'mounts' });
      assert.equal(refused.restart, undefined);
      assert.equal(await offlineHandoff(result.instancePath), undefined);
      await mkdir(empty);
      const review = (await request({ action: 'review', direction: 'to-jellyfin', name: 'ReturnInPlace', reuse: true })).body as
        { id: string; plan: { metadataOutput: string; retainedPostgresBytes: string } };
      assert.ok(BigInt(review.plan.retainedPostgresBytes) > 0n);
      const shared = path.join(run.instancePath, 'data/metadata');
      assert.equal(review.plan.metadataOutput, shared);
      await rename(shared, shared + '-offline');
      await mkdir(shared);
      const wrongArtwork = await request({ action: 'execute', id: review.id, confirm: true, maintenance: true,
        exclusive: true, allowEmpty: true });
      assert.equal(wrongArtwork.restart, undefined);
      assert.deepEqual(wrongArtwork.body, { problem: 'mounts' });
      assert.equal(await offlineHandoff(result.instancePath), undefined);
      await assert.rejects(startProductionInstance({ environment: { MEDIAMANAGER_INSTANCE: result.instancePath,
        MEDIAMANAGER_POSTGRES: postgresTestConnectionString!, MEDIAMANAGER_POSTGRES_SCHEMA: next } }), /original writable metadata volume/);
      await rm(shared, { recursive: true });
      await rename(shared + '-offline', shared);
      // Another owner occupies the destination after the restart is
      // approved. Their directory must not be mistaken for our publication.
      const occupied = await request({ action: 'review', direction: 'to-jellyfin', name: 'Occupied', reuse: true });
      const submit = { action: 'execute', id: (occupied.body as { id: string }).id, confirm: true, maintenance: true,
        exclusive: true, allowEmpty: true };
      const occupiedPath = path.join(work, 'Occupied/instance');
      await mkdir(occupiedPath, { recursive: true });
      const early = await request(submit);
      assert.deepEqual(early.body, { problem: 'exists' });
      assert.equal(early.restart, undefined);
      await rename(path.dirname(occupiedPath), path.join(work, 'temporarily-away'));
      const late = await request(submit);
      assert.ok(late.restart);
      late.restart.commit();
      await rename(path.join(work, 'temporarily-away'), path.dirname(occupiedPath));
      await writeFile(path.join(occupiedPath, 'owned'), 'keep');
      await service.beforeStart();
      assert.equal(await offlineHandoff(result.instancePath), undefined);
      assert.equal(await readFile(path.join(occupiedPath, 'owned'), 'utf8'), 'keep');
      const failed = await request({ action: 'status' });
      assert.equal((failed.body as { problem?: string }).problem, 'exists');
      await request({ action: 'acknowledge', id: submit.id });
      // The remount can change ctime even when the same volume comes back.
      const fresh = (await request({ action: 'review', direction: 'to-jellyfin', name: 'ReturnInPlace', reuse: true })).body as { id: string };
      const execute = { action: 'execute', id: fresh.id, confirm: true, maintenance: true };
      assert.deepEqual((await request(execute)).body, { problem: 'confirm' });
      assert.deepEqual((await request({ ...execute, exclusive: true })).body, { problem: 'confirm' });
      const queued = await request({ ...execute, exclusive: true, allowEmpty: true });
      assert.ok(queued.restart);
      queued.restart.commit();
      await service.beforeStart();
      assert.equal((await offlineHandoff(result.instancePath))?.status.direction, 'to-jellyfin');
      const target = path.join(work, 'ReturnInPlace/instance');
      assert.equal(await exists(path.join(target, 'config/.mediamanager-metadata-volume.json')), true);
      assert.equal((await discoverInstanceState({ instanceRoot: target })).identity.serverId, prepared.serverId);
      assert.equal(await exists(path.join(target, 'data/metadata/poster.jpg')), false);
      assert.equal(await readFile(path.join(shared, 'poster.jpg'), 'utf8'), 'original artwork');
      assert.ok((await readFile(path.join(target, 'config/system.xml'), 'utf8')).includes(shared));
      const reviewAgain = describePlan(await planMigration({ '--workspace': work, '--jellyfin': target },
        { direction: 'from-jellyfin', stopped: true, reuse: true, compact: true, name: 'OnlyReview', schema: schema() },
        { MEDIAMANAGER_POSTGRES: postgresTestConnectionString }));
      const connection = postgresTestConnectionString!;
      assert.ok('retainedPostgresBytes' in reviewAgain && reviewAgain.retainedPostgresBytes);
      assert.equal(reviewAgain.retainedPostgresBytes, (await postgresFootprint(connection, next)).retainedPostgresBytes);
      assert.equal(reviewAgain.estimatedCopyBytes, '0');
      assert.ok(!JSON.stringify(reviewAgain).includes(next));
      assert.equal(await exists(path.join(work, 'OnlyReview')), false);
      const data = path.join(target, 'data'), artwork = await metadataVolumeIdentity(shared);
      assert.equal(await previousJellyfinHandoff(connection, randomUUID(), data, artwork), undefined);
      assert.equal(await previousJellyfinHandoff(connection, prepared.serverId, path.join(run.instancePath, 'data'), artwork), undefined);
      assert.equal(await previousJellyfinHandoff(connection, prepared.serverId, data, await metadataVolumeIdentity(empty)), undefined);
      // Reinstall alongside an empty wizard and the previous catalog. The
      // original server shares the same server ID, but is not an ancestor.
      const wizard = schema(), installed = schema();
      await prepareInstance(['--new', path.join(work, 'Wizard'), ...pg(wizard)]);
      await release(wizard);
      const args = { '--workspace': work, '--jellyfin': target };
      const options = { direction: 'from-jellyfin', stopped: true, reuse: true, compact: true, managedSetup: true,
        name: 'Reinstalled', schema: installed };
      const env = { MEDIAMANAGER_POSTGRES: connection, MEDIAMANAGER_POSTGRES_SCHEMA: wizard };
      const saved = await planMigration(args, options, env);
      const preview = describePlan(saved);
      assert.ok('setupPostgres' in preview && preview.setupPostgres?.count === 1);
      assert.ok(BigInt(preview.setupPostgres.bytes) > 0n);
      assert.ok(!('retainedInstallations' in preview) && !('earlierPostgres' in preview));
      assert.ok(!JSON.stringify(preview).includes(wizard) && !JSON.stringify(preview).includes(next));
      await executeMigration(args, options, saved, { confirm: true, exclusive: true, maintenance: true, allowEmpty: true }, env);
      await release(installed);
      const usage = await postgresFootprint(connection, installed);
      assert.equal(usage.earlierPostgres?.count, 1);
      assert.equal(usage.earlierPostgres?.bytes, (await postgresFootprint(connection, next)).retainedPostgresBytes);
      assert.equal(usage.setupPostgres?.count, 1);
      assert.equal(usage.setupPostgres?.bytes, (await postgresFootprint(connection, wizard)).retainedPostgresBytes);
      assert.equal(usage.retainedInstallations?.catalogs.length, 2);
      const history = usage.retainedInstallations?.native;
      assert.equal(history?.length, 1);
      assert.ok(history);
      const retained = new InstallationFiles();
      await accountForCatalogs(work, retained, history);
      assert.deepEqual(retained.earlierCatalogs, { verified: 1, unavailable: 0 });
      const retainedView = describeInstallation(await inspectInstallation({ destination: path.join(work, 'Future') }, retained), true);
      const currentFile = await lstat(path.join(target, 'data/data/jellyfin.db'), { bigint: true });
      assert.equal(retainedView.volumes.flatMap(row => row.earlierFiles ?? [])
        .find(row => row.kind === 'earlierJellyfin')?.bytes, String(currentFile.size));
      assert.equal((await postgresFootprint(connection, first)).earlierPostgres, undefined);
    }
  }
  // Recover a disconnected volume without touching the imported database
  // again. No second cold restart, path replacement or silent empty mount.
  const missing = path.join(work, 'late-volume'), late = path.join(run.instancePath, 'data/root/default/Late');
  await mkdir(late, { recursive: true });
  await writeFile(path.join(late, 'folder.mblink'), missing);
  // Hold the imported listener through the first real cutover attempt.
  const blocker = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => blocker.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { if (blocker.listening) blocker.close(); });
  const occupied = blocker.address();
  assert.ok(occupied && typeof occupied !== 'string');
  await writeFile(path.join(run.instancePath, 'config/network.xml'), settings.replaceAll('8176', String(occupied.port))
    .replace('</NetworkConfiguration>', '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses>' +
      '<AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const selector = path.join(work, 'current.json');
  const originalSelection = JSON.stringify({ instancePath: instance, postgresSchema: first,
    postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES', storageConfigurationPath: null });
  await writeFile(selector, originalSelection, { flag: 'wx' });
  const targetSchema = schema();
  const service = createMigrationService({ ...selected, MEDIAMANAGER_MIGRATION_WORKSPACE: work,
    MEDIAMANAGER_MIGRATION_JELLYFIN: run.instancePath }, selector);
  const request = async (input: Record<string, unknown>, owner = 'admin') => {
    const response = await service.request(owner, input);
    assert.equal(response.restart, undefined);
    return response.body as { problem?: string; state: string; id: string;
      receipt: { ready: boolean; output: string; schema: string; storage?: string; mediaReview?: string[] } };
  };
  const { id } = await request({ action: 'review', direction: 'from-jellyfin', name: 'retry', schema: targetSchema,
    stopped: true, compact: true });
  const startImport = await service.request('admin', { action: 'execute', id, maintenance: true, confirm: true });
  assert.ok(startImport.restart);
  startImport.restart.commit();
  await service.beforeStart();
  const status = await request({ action: 'status' });
  assert.equal(status.state, 'done', status.problem);
  await release(targetSchema);
  assert.equal(status.receipt.ready, false);
  assert.deepEqual(status.receipt.mediaReview, [missing]);
  const destination = status.receipt.output;
  const device = path.join(destination, 'data/data/device.txt'), before = await fileHash(device);
  const recheck = { action: 'recheck', id, confirm: true };
  assert.equal((await request(recheck, 'other')).problem, 'changed');
  assert.equal((await request({ ...recheck, id: randomUUID() })).problem, 'changed');
  assert.equal((await request({ ...recheck, paths: [currentMedia] })).problem, 'confirm');
  assert.equal((await request(recheck)).problem, 'mounts');
  await mkdir(missing);
  assert.equal((await request(recheck)).problem, 'mounts');
  await writeFile(path.join(missing, 'clip.mkv'), 'movie');
  const recovered = await request(recheck);
  assert.equal(recovered.id, id);
  assert.equal(recovered.receipt.output, destination);
  assert.equal(recovered.receipt.schema, targetSchema);
  assert.equal(recovered.receipt.ready, true);
  assert.equal(recovered.receipt.mediaReview, undefined);
  assert.ok(recovered.receipt.storage);
  const { instances } = JSON.parse(await readFile(recovered.receipt.storage, 'utf8'));
  assert.deepEqual(instances[0].config, { root: missing, writable: false });
  assert.equal(await fileHash(device), before);
  assert.equal((await request(recheck)).problem, 'changed');
  const activate = { action: 'activate', id, confirm: true, serverId: prepared.serverId };
  const clip = path.join(missing, 'clip.mkv');
  await rm(clip);
  assert.equal((await request(activate)).problem, 'mounts');
  assert.equal((await request({ action: 'status' })).receipt.output, destination);
  await writeFile(clip, 'movie');
  const retry = await service.request('admin', activate);
  assert.ok(retry.restart);
  retry.restart.commit();
  // A second disconnect after the response must still prevent the switch.
  await rm(clip);
  assert.equal(await service.beforeStart(), undefined);
  const failed = await request({ action: 'status' });
  assert.equal(failed.problem, 'startup');
  assert.equal(failed.receipt.output, destination);
  assert.equal(await readFile(selector, 'utf8'), originalSelection);
  assert.equal(await fileHash(file), original);

  // Repeat through first-run setup, this time with a reviewed replacement
  // path. Kill both the browser session and the service before remounting.
  const mapped = path.join(work, 'replacement-volume');
  const intentional = path.join(work, 'empty-library');
  const reviewedRoot = path.join(work, 'approved-movies');
  await mkdir(reviewedRoot);
  await writeFile(path.join(reviewedRoot, 'movie.mkv'), 'original');
  await writeFile(path.join(late, 'movies.mblink'), reviewedRoot);
  await mkdir(intentional);
  await writeFile(path.join(late, 'empty.mblink'), intentional);
  const open = () => createMigrationService({ ...selected, MEDIAMANAGER_MIGRATION_WORKSPACE: work,
    MEDIAMANAGER_MIGRATION_JELLYFIN: run.instancePath }, selector);
  const initial = open(), owner = 'setup:' + randomUUID(), direction = 'from-jellyfin';
  const setupStatus = { action: 'status', direction };
  await initial.request(owner, setupStatus, undefined, true);
  const preview = await initial.request(owner, { action: 'review', direction, name: 'resumable', stopped: true, compact: true });
  const pendingReview = preview.body as { id: string; plan: { storage: { folders: { root: string }[] } } };
  const paths = pendingReview.plan.storage.folders.map(({ root }) => root === missing ? mapped : root);
  assert.deepEqual(new Set(paths), new Set([mapped, intentional, reviewedRoot]));
  // Large mappings travel in bounded requests. No prefix, superseded
  // cursor or other setup ticket can start an import or mix two drafts.
  const folderRequest = { action: 'folders', direction, id: pendingReview.id };
  const sendPart = async (rows: string[], cursor?: string) => {
    const response = await initial.request(owner, { ...folderRequest, paths: rows, more: true, ...cursor && { cursor } });
    assert.equal(response.restart, undefined);
    const part = response.body as { id: string; cursor: string; accepted: number };
    assert.deepEqual(Object.keys(part).sort(), ['accepted', 'cursor', 'id']);
    assert.equal(part.id, pendingReview.id);
    assert.match(part.cursor, /^[a-f0-9-]{36}$/u);
    return part;
  };
  const assertDraftBlocked = async () => {
    const attempt = await initial.request(owner, { action: 'execute', direction, id: pendingReview.id,
      maintenance: true, confirm: true, allowEmpty: true });
    assert.equal(attempt.restart, undefined);
    assert.deepEqual(attempt.body, { problem: 'changed' });
    assert.equal(await initial.beforeStart(), undefined);
  };
  const invalid = await sendPart(['invalid\npath']);
  const invalidTail = { ...folderRequest, paths: paths.slice(1), cursor: invalid.cursor };
  assert.deepEqual((await initial.request(owner, invalidTail)).body, { problem: 'source' });
  assert.deepEqual((await initial.request(owner, invalidTail)).body, { problem: 'changed' });
  await assertDraftBlocked();
  const abandoned = await sendPart(['relative']);
  const firstPart = await sendPart(paths.slice(0, 1));
  assert.equal(firstPart.accepted, 1);
  assert.notEqual(firstPart.cursor, abandoned.cursor);
  const tail = { ...folderRequest, paths: paths.slice(1), cursor: firstPart.cursor };
  assert.deepEqual((await initial.request('setup:other', tail)).body, { problem: 'changed' });
  assert.deepEqual((await initial.request(owner, { ...tail, cursor: abandoned.cursor })).body, { problem: 'changed' });
  assert.deepEqual((await initial.request(owner, { ...tail, more: true })).body, { problem: 'request' });
  assert.deepEqual((await initial.request(owner, { ...tail, paths: [] })).body, { problem: 'request' });
  const secondPart = await sendPart(paths.slice(1, 2), firstPart.cursor);
  assert.equal(secondPart.accepted, 2);
  assert.deepEqual((await initial.request(owner, tail)).body, { problem: 'changed' });
  await assertDraftBlocked();
  const finalPart = { ...folderRequest, paths: paths.slice(2), cursor: secondPart.cursor };
  const folders = await initial.request(owner, finalPart);
  const job = (folders.body as { id: string }).id;
  assert.ok(job, JSON.stringify(folders.body));
  assert.notEqual(job, pendingReview.id);
  assert.deepEqual((await initial.request(owner, finalPart)).body, { problem: 'changed' });
  const confirmed = { action: 'execute', id: job, direction, maintenance: true, confirm: true };
  assert.deepEqual((await initial.request(owner, confirmed)).body, { problem: 'confirm' });
  const execute = await initial.request(owner, { ...confirmed, allowEmpty: true });
  assert.ok(execute.restart);
  execute.restart.commit();
  await initial.beforeStart();
  type Pending = { id: string; receipt: { output: string; schema: string; mediaReview?: string[]; storage?: string;
      mediaIssues?: { index: number; status: string }[] };
    resumable: boolean; state: string; problem?: string; activation?: { serverId: string; httpPort: number; previous: string } };
  const result = (await initial.request(owner, setupStatus)).body as Pending;
  assert.equal(result.resumable, true, JSON.stringify(result));
  await release(result.receipt.schema);
  assert.equal(result.activation, undefined);
  assert.deepEqual(new Set(result.receipt.mediaReview), new Set(paths));
  const index = result.receipt.mediaReview!.indexOf(mapped);
  const approvedEmpty = result.receipt.mediaReview!.indexOf(intentional);
  const approvedReadable = result.receipt.mediaReview!.indexOf(reviewedRoot);
  assert.ok(approvedReadable >= 0);
  assert.deepEqual(result.receipt.mediaIssues, [{ index, status: 'missing' }]);
  const resume = setupResume(selected, selector, work);
  const saved = (await resume.load())!;
  for (const secret of [password, owner, postgresTestConnectionString!, 'loginNames', 'postgres-url-env'])
    assert.ok(!JSON.stringify(saved).includes(secret));
  const next = open(), fresh = 'setup:' + randomUUID();
  const restore = async (code?: string) => (await next.request(fresh, { ...setupStatus, resume: code }, undefined, true)).body;
  assert.deepEqual(await restore(), { problem: 'resume' });
  assert.deepEqual(await restore(randomUUID()), { problem: 'resume-denied' });
  await writeFile(selector, originalSelection + '\n');
  assert.deepEqual(await restore(saved.code), { problem: 'changed' });
  await writeFile(selector, originalSelection);
  assert.equal((await resume.load())!.code, saved.code);
  // Reconnection must work without the original SQLite file.
  await rename(file, file + '.detached');
  const reopened = await restore(saved.code) as Pending;
  assert.equal(reopened.id, job);
  assert.deepEqual(reopened.receipt, saved.receipt);
  assert.equal(reopened.activation, undefined);
  assert.ok(!JSON.stringify(reopened).includes(saved.code));
  const rotated = (await resume.load())!.code;
  assert.notEqual(rotated, saved.code);
  assert.deepEqual((await open().request(owner, { ...setupStatus, resume: saved.code }, undefined, true)).body, { problem: 'resume-denied' });
  const retryFolder = { action: 'recheck', id: job, direction, confirm: true };
  const submit = async () => (await next.request(fresh, retryFolder)).body;
  assert.deepEqual((await next.request(fresh, { ...retryFolder, paths: [missing] })).body, { problem: 'request' });
  assert.deepEqual(await submit(), { problem: 'mounts', mediaIssues: [{ index, status: 'missing' }] });
  await mkdir(mapped);
  assert.deepEqual(await submit(), { problem: 'mounts', mediaIssues: [{ index, status: 'empty' }] });
  await writeFile(path.join(mapped, 'clip.mkv'), 'movie');
  await rename(intentional, intentional + '.offline');
  await mkdir(intentional);
  const replacement = { problem: 'mounts', mediaIssues: [{ index: approvedEmpty, status: 'changed' }] };
  assert.deepEqual(await submit(), replacement);
  await writeFile(path.join(intentional, 'wrong.mkv'), 'replacement drive');
  assert.deepEqual(await submit(), replacement);
  assert.deepEqual(((await next.request(fresh, setupStatus)).body as Pending).receipt.mediaIssues, replacement.mediaIssues);
  await rm(intentional, { recursive: true });
  await rename(intentional + '.offline', intentional);
  // Only the missing volume needed recovery. Even an identical filename
  // on a nonempty replacement for its healthy sibling must not be trusted.
  await rename(reviewedRoot, reviewedRoot + '.offline');
  await mkdir(reviewedRoot);
  await writeFile(path.join(reviewedRoot, 'movie.mkv'), 'other volume');
  const wrongVolume = { problem: 'mounts', mediaIssues: [{ index: approvedReadable, status: 'changed' }] };
  assert.deepEqual(await submit(), wrongVolume);
  const blocked = (await next.request(fresh, setupStatus)).body as Pending;
  assert.equal(blocked.activation, undefined);
  assert.equal(blocked.receipt.storage, undefined);
  assert.equal(blocked.receipt.schema, result.receipt.schema);
  assert.deepEqual(blocked.receipt.mediaIssues, wrongVolume.mediaIssues);
  assert.equal(await exists(path.join(work, 'resumable.storage.json')), false);
  assert.equal(await readFile(selector, 'utf8'), originalSelection);
  await rename(reviewedRoot, reviewedRoot + '.replacement');
  await rename(reviewedRoot + '.offline', reviewedRoot);
  const ready = await submit() as Pending;
  assert.equal(ready.receipt.mediaIssues, undefined);
  assert.equal(ready.receipt.mediaReview, undefined);
  assert.equal(ready.id, job);
  assert.equal(ready.activation?.serverId, prepared.serverId);
  assert.equal(ready.receipt.schema, result.receipt.schema);
  assert.equal(ready.receipt.output, result.receipt.output);
  assert.ok(ready.receipt.storage);
  const definition: { instances: { config: { root: string } }[] } = JSON.parse(await readFile(ready.receipt.storage, 'utf8'));
  assert.deepEqual(new Set(definition.instances.map(row => row.config.root)), new Set(paths));
  const finalCode = (await resume.load())!.code;
  assert.notEqual(finalCode, rotated);
  const last = open();
  const final = (await last.request(owner, { ...setupStatus, resume: finalCode }, undefined, true)).body as Pending;
  assert.equal(final.activation?.serverId, prepared.serverId);
  assert.equal(final.activation.httpPort, occupied.port);
  assert.deepEqual((await last.request(owner, retryFolder)).body, { problem: 'changed' });
  const switchRequest = { ...activate, id: job, direction };
  const switchOnce = await last.request(owner, switchRequest);
  assert.ok(switchOnce.restart);
  switchOnce.restart.commit();
  const attempt = await last.beforeStart();
  assert.ok(attempt);
  assert.equal(attempt.environment.MEDIAMANAGER_POSTGRES_SCHEMA, result.receipt.schema);
  const sealedGeneration = () => Promise.all([attempt.environment.MEDIAMANAGER_STORAGE!,
    ...['system.xml', 'network.xml'].map(name => path.join(attempt.environment.MEDIAMANAGER_INSTANCE!, 'config', name))]
    .map(file => fileHash(file)));
  const beforeLaunch = await sealedGeneration();
  await assert.rejects(startProductionInstance({ environment: attempt.environment }), { code: 'EADDRINUSE', port: occupied.port });
  await attempt.cancel();
  assert.deepEqual(await sealedGeneration(), beforeLaunch);
  const stopped = (await last.request(owner, setupStatus)).body as Pending;
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.problem, 'startup');
  assert.deepEqual(stopped.activation, final.activation);
  assert.deepEqual(stopped.receipt, final.receipt);
  assert.equal(stopped.resumable, true);
  assert.equal(await readFile(selector, 'utf8'), originalSelection);
  await check(instance, first, false);
  const backup = await readFile(final.activation.previous, 'utf8');
  assert.deepEqual(JSON.parse(backup), JSON.parse(originalSelection));
  await writeFile(final.activation.previous, '{}');
  assert.deepEqual((await last.request(owner, switchRequest)).body, { problem: 'changed' });
  await writeFile(final.activation.previous, backup);
  const beforeRetry = await last.request(owner, switchRequest);
  assert.ok(beforeRetry.restart, JSON.stringify(beforeRetry.body));
  beforeRetry.restart.commit();
  const stagedAgain = await last.beforeStart();
  assert.ok(stagedAgain);
  await stagedAgain.cancel();
  assert.equal(await readFile(final.activation.previous, 'utf8'), backup);
  await new Promise<void>((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()));
  const retryCode = (await resume.load())!.code;
  assert.notEqual(retryCode, finalCode);
  const cold = open();
  const retried = (await cold.request(fresh, { ...setupStatus, resume: retryCode }, undefined, true)).body as Pending;
  assert.equal(retried.problem, 'startup');
  assert.equal(retried.id, job);
  assert.equal(retried.receipt.schema, result.receipt.schema);
  assert.deepEqual((await cold.request(fresh, { ...switchRequest, confirm: false })).body, { problem: 'confirm' });
  assert.deepEqual((await cold.request(owner, switchRequest)).body, { problem: 'changed' });
  assert.equal(await readFile(selector, 'utf8'), originalSelection);
  const approvedRetry = await cold.request(fresh, switchRequest);
  assert.ok(approvedRetry.restart);
  approvedRetry.restart.commit();
  const activated = await cold.beforeStart();
  assert.ok(activated);
  const running = await startProductionInstance({ environment: activated.environment });
  try {
    await activated.commit();
    const info = await fetch('http://127.0.0.1:' + occupied.port + '/System/Info/Public', { signal: t.signal });
    assert.equal((await info.json()).Id, prepared.serverId);
    assert.equal(JSON.parse(await readFile(selector, 'utf8')).postgresSchema, result.receipt.schema);
  } finally { await running.close(); }
  await check(result.receipt.output, result.receipt.schema, false, ready.receipt.storage);
  assert.equal(await resume.load(), undefined);
  assert.equal(await fileHash(file + '.detached'), original);
});
