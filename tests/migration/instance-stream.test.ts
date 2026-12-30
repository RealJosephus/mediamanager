import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { exists, fileHash } from '../../src/migration/emby/files.js';
import { bindMetadataVolume, metadataVolumeIdentity, metadataVolumeMarker } from '../../src/migration/metadata-volume.js';
import { Input, inventoryDigest, line, mainCatalog, member, type InstanceGreeting } from '../../tools/database/instance-channel.ts';
import { receiveInstance } from '../../tools/database/instance-receiver.ts';
import { sendInstance } from '../../tools/database/instance-sender.ts';
import { prepareInstance } from '../../tools/database/prepare-instance.ts';
import { dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

export const requiredValidationServices = ['postgres'];

test('a remote instance never accepts a path outside the reviewed roots or reserves an impossible transfer', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-receiver-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const serverId = randomUUID(), libraries = path.join(root, 'libraries.json'), output = path.join(root, 'bundle');
  const media = path.join(root, 'Media');
  await mkdir(media);
  const settings = { output, libraries, serverId };
  await writeFile(libraries, JSON.stringify([{ root: media }]));
  await assert.rejects(receiveInstance(settings, new PassThrough(), new PassThrough()), /instance transfer/);
  await writeFile(libraries, JSON.stringify([{ root: media, allowEmpty: true }]));
  const from = new PassThrough(), to = new PassThrough(), input = new Input(to);
  const result = receiveInstance(settings, from, to);
  const greeting = await input.record() as InstanceGreeting;
  const entries = ['config', 'log', 'cache', 'data', 'data/data', 'data/metadata'].map(name =>
    member({ name, sha256: null, mode: 0o700, mtimeUs: '0', bytes: 0 }));
  for (const name of ['data/../outside', 'config/CON', 'data/C:/secret', mainCatalog, mainCatalog + '-wal',
    'log//child', 'cache/a\\b', 'config/' + metadataVolumeMarker]) assert.throws(() => member({ ...entries[0], name }));
  const header = { destination: greeting.destination, serverId, databaseBytes: Number.MAX_SAFE_INTEGER,
    streamSha256: 'a'.repeat(64), count: entries.length };
  await line(from, { ...header, generation: inventoryDigest(header, entries) });
  for (const entry of entries) await line(from, entry);
  from.end();
  await assert.rejects(result, /Insufficient receiver space/);
  assert.equal(await exists(output), false);
});

test('Jellyfin instance delivery resumes verified files and the catalog, and never publishes another generation', {
  skip: !postgresTestConnectionString, timeout: 120000,
}, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'mm-direct-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = 'direct_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const source = path.join(root, 'Source'), output = path.join(root, 'New machine');
  const { serverId } = await prepareInstance(['--new', source, '--port', '8192',
    '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES', '--schema', schema]);
  const database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString,
    schema, deferRuntimeSchemaInitialization: true });
  t.after(async () => { await database.close(); await dropPostgresTestDatabase(database); });
  const libraries = path.join(root, 'mounts.json'), media = path.join(root, 'Films');
  const library = path.join(source, 'data/root/default/Films');
  await mkdir(library, { recursive: true });
  await mkdir(media);
  await writeFile(path.join(media, 'Lake.mkv'), 'Media stays on its mount.');
  await writeFile(path.join(library, 'film.mblink'), media);
  await writeFile(libraries, JSON.stringify([{ root: media }]));
  const settings = { libraries, output, serverId };
  const art = path.join(root, 'Separate artwork'), system = path.join(source, 'config/system.xml');
  await rename(path.join(source, 'data/metadata'), art);
  await writeFile(system, (await readFile(system, 'utf8')).replace('</ServerConfiguration>',
    '<MetadataPath>' + art + '</MetadataPath></ServerConfiguration>'));
  await bindMetadataVolume(source, serverId, await metadataVolumeIdentity(art));
  const poster = path.join(art, 'opening.jpg'), content = Buffer.alloc(250000, 0xab);
  await writeFile(poster, content);
  const privateFile = 'data/plugins/example/private.db';
  await mkdir(path.dirname(path.join(source, privateFile)), { recursive: true });
  await writeFile(path.join(source, privateFile), Buffer.from([8, 0, 255, 13, 10]));
  const prior = await fileHash(system);
  const stage = path.join(output, '.receiving'), target = path.join(output, 'instance');
  const device = 'data/data/device.txt';
  const attempt = async (during?: (bytes: Buffer) => Promise<void>) => {
    const from = new PassThrough(), to = new PassThrough(), input = new Input(to);
    const result = receiveInstance(settings, from, to).finally(() => { to.end(); });
    result.catch(() => {});
    const stream = new Writable({ write(bytes: Buffer, _encoding, done) {
      Promise.resolve(during?.(bytes)).then(() => { from.write(bytes, done); }, done);
    } });
    stream.on('error', () => {});
    try {
      const greeting = await input.record() as InstanceGreeting;
      const sent = await sendInstance(greeting, source, database, input, stream);
      from.end();
      const receipt = await result;
      assert.equal(receipt.verified, true);
      assert.equal(receipt.generation, sent.generation);
      assert.equal(receipt.streamSha256, sent.streamSha256);
      return sent;
    } finally { from.end(); await result.catch(() => {}); }
  };
  await assert.rejects(attempt(async bytes => {
    if (bytes[0] === 0xab) throw new Error('disconnected during artwork');
  }), /disconnected/);
  assert.equal(await exists(target), false);
  const saved = path.join(stage, device), original = await readFile(saved);
  const inode = (await lstat(saved, { bigint: true })).ino;
  await writeFile(saved, Buffer.alloc(original.length, 48));
  await assert.rejects(attempt(), /instance transfer/);
  assert.deepEqual(await readFile(saved), Buffer.alloc(original.length, 48));
  await writeFile(saved, original);
  // Lose the final seal after the remote database has been independently
  // verified. The receiver can finish from that catalog on the next try.
  await assert.rejects(attempt(async bytes => {
    if (bytes.toString('utf8', 0, 9).startsWith('{"seal":')) throw new Error('seal lost');
  }), /seal lost/);
  assert.equal(await exists(target), false);
  const catalog = path.join(stage, mainCatalog);
  const digest = await fileHash(catalog);
  await rename(catalog, path.join(output, '.incoming'));
  const resumed = await attempt();
  assert.equal(resumed.sent, 0);
  assert.ok(resumed.reused >= 6);
  assert.equal((await lstat(path.join(target, device), { bigint: true })).ino, inode);
  assert.equal(await fileHash(path.join(target, mainCatalog)), digest);
  assert.equal(await fileHash(system), prior);
  assert.equal(await exists(path.join(target, 'config', metadataVolumeMarker)), false);
  assert.ok(!(await readFile(path.join(target, 'config/system.xml'), 'utf8')).includes(art));
  assert.deepEqual(await readFile(path.join(target, 'data/metadata/opening.jpg')), content);
  assert.equal(await fileHash(path.join(target, privateFile)), await fileHash(path.join(source, privateFile)));
  const db = new DatabaseSync(path.join(target, mainCatalog), { readOnly: true });
  try { assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok'); }
  finally { db.close(); }
  assert.deepEqual(await attempt(), resumed);
  await rename(media, media + '.old');
  await mkdir(media);
  await writeFile(path.join(media, 'Lake.mkv'), 'replacement drive');
  await assert.rejects(attempt(), /instance transfer/);
  await rename(media, media + '.new');
  await rename(media + '.old', media);
  settings.output = path.join(root, 'Interrupted');
  await assert.rejects(attempt(async bytes => {
    if (bytes[0] === 0xab) await writeFile(path.join(source, 'config/another.xml'), '<Changed/>');
  }), /instance transfer/);
  assert.equal(await exists(path.join(settings.output, 'instance')), false);
  await assert.rejects(attempt(), /different transfer/);
  assert.equal(await fileHash(path.join(target, mainCatalog)), digest);
});
