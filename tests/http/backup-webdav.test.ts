import { testDouble } from '../helpers/test-double.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createMetadataHttpFixture, metadataMovieId } from '../helpers/metadata-http-fixture.ts';
import { startActualWebDav } from '../storage/helpers/actual-webdav.ts';

export const requiredValidationServices = ['postgres', 'webdav'];

test('backup rejects an unidentifiable WebDAV volume before publishing any archive', async t => {
  const service = await startActualWebDav();
  t.after(() => service.stop());
  const envName = 'MEDIAMANAGER_BACKUP_TEST_DAV', previous = process.env[envName];
  process.env[envName] = service.authorization;
  try {
    const reservations: Array<string> = [];
    const systemLifecycle = { admit(action: string) {
      reservations.push(action);
      return { cancel: () => reservations.push('cancel'), commit: () => reservations.push('commit') };
    } };
    const { runtime, database, request } = await createMetadataHttpFixture(t, { systemLifecycle: testDouble<import('../../src/system/lifecycle.js').LifecycleControl>(systemLifecycle) });
    const backups = runtime.backups, volume = path.join(service.media!, 'volume');
    const key = 'art.bin', identity = path.join(backups!.paths.metadataPath!, 'remote-art');
    await mkdir(volume);
    await writeFile(path.join(volume, key), 'archived A');
    const config = (await request('/Storage/Configuration')).body;
    config.instances.push({ id: 'remote-art', type: 'webdav', config: { baseUrl: service.baseUrl, credentialRef: envName } });
    config.mounts.push({ path: '/remote-art', instanceId: 'remote-art', root: '/volume', capabilities: {} });
    config.prefixes.push({ identityRoot: identity, accessRoot: '/remote-art', purpose: 'metadata',
      style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'WebDAV metadata' });
    assert.equal((await request('/Storage/Configuration', { method: 'POST', body: config })).status, 200);
    const marker = path.join(backups!.paths.configurationDirectoryPath!, 'preferences.json');
    await writeFile(marker, '1');
    const refused = await request('/Backup/Create', { method: 'POST', body: { Database: true, Metadata: true } });
    assert.equal(refused.status, 422);
    assert.deepEqual(refused.body, { status: 422, title: 'Backup validation failed', code: 'missing_volume_identity' });
    assert.deepEqual(await backups!.list(), []);
    const databaseOnly = await backups!.create({ Database: true, Metadata: false, Subtitles: false, Trickplay: false });
    assert.ok(databaseOnly.Path);
    const selection = await readFile(backups!.storageConfigurationPath);
    await database.update('BaseItems', { Id: metadataMovieId }, { Name: 'current database' });
    await writeFile(marker, '2');
    assert.deepEqual(reservations, []);
    await assert.rejects(stat(backups!.pending), { code: 'ENOENT' });
    assert.equal((await database.rows('BaseItems', { where: { Id: metadataMovieId } }))[0].Name, 'current database');
    assert.deepEqual(await readFile(backups!.storageConfigurationPath), selection);
    assert.equal(await readFile(marker, 'utf8'), '2');
    assert.equal(await readFile(path.join(volume, key), 'utf8'), 'archived A');
  } finally {
    if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
  }
});
