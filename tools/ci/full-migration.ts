import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, statfs, writeFile } from 'node:fs/promises';
import { nativeModel } from '../../src/database/model.js';
import { pinnedNativeSqliteMigrationHistory } from '../../src/database/native-envelope.js';
import { canonicalNativeSqliteSchema } from '../../src/database/sqlite-schema.js';
import { createInstanceSeed, writeInitialSettings } from '../../src/migration/instance-seed.js';
import { exists, fileHash } from '../../src/migration/emby/files.js';
import { databaseCliExitCodes } from '../database/cli-common.ts';
import { createMigrationService } from '../database/migration-service.ts';

// Only run in the disposable container with its own limited tmpfs.
const volume = await statfs('/limited');
assert.equal(volume.type, 0x01021994);
const available = volume.bavail * volume.bsize;
assert.ok(available >= 1048576 && available <= 8388608);
const source = '/tmp/source', selector = '/tmp/current.json';
await createInstanceSeed(source, randomUUID().replaceAll('-', ''));
await writeInitialSettings(source, 8096, false);
const image = source + '/data/metadata/poster.jpg', database = source + '/data/data/jellyfin.db';
await writeFile(image, Buffer.alloc(524288, 0x41), { flag: 'wx' });
const catalog = await fileHash(database), poster = await fileHash(image);
const previous = JSON.stringify({ postgresSchema: 'live', instancePath: '/tmp/live' });
await writeFile(selector, previous, { flag: 'wx' });
const service = createMigrationService({
  MEDIAMANAGER_INSTANCE: '/tmp/live', MEDIAMANAGER_POSTGRES_SCHEMA: 'live',
  MEDIAMANAGER_POSTGRES: 'postgresql://unused.invalid/unused',
  MEDIAMANAGER_MIGRATION_WORKSPACE: '/limited', MEDIAMANAGER_MIGRATION_JELLYFIN: source,
}, selector);
const direction = 'from-jellyfin';
const review = await service.request('operator', { action: 'review', direction, compact: true, stopped: true, name: 'new' });
const { id, plan } = review.body as { id: string; plan: { estimatedCopyBytes: string; copySpaceWarning: boolean } };
assert.ok(id);
assert.equal(plan.estimatedCopyBytes, '524288');
assert.equal(plan.copySpaceWarning, false);
const request = await service.request('operator', { action: 'execute', id, confirm: true, maintenance: true });
assert.ok(request.restart);
request.restart.commit();
// Consume the space after approval, while the writer would be draining.
await writeFile('/limited/other', Buffer.alloc(available - 65536), { flag: 'wx' });
assert.equal(await service.beforeStart(), undefined);
const { body } = await service.request('operator', { action: 'status' });
assert.deepEqual(body, { id, direction, state: 'failed', problem: 'storage-full', activation: undefined });
assert.ok(await exists('/limited/new/.staging'));
assert.equal(await exists('/limited/new/instance'), false);
assert.equal(await readFile(selector, 'utf8'), previous);
assert.equal(await fileHash(database), catalog);
assert.equal(await fileHash(image), poster);

// Even an empty native catalog needs more than 64 KiB for its schema.
// Send the same complete stream to both volumes, with a second attempt on
// the limited one to check that no lock, journal or staging file survives.
const serverId = randomUUID().replaceAll('-', '');
const header = ['MediaManager Jellyfin SQLite', serverId, canonicalNativeSqliteSchema().fingerprint,
  pinnedNativeSqliteMigrationHistory, []];
const records = [header, ...nativeModel.tables.flatMap(table => [table.name, 0])];
const payload = records.map(record => JSON.stringify(record) + '\n').join('');
const digest = createHash('sha256').update(payload).digest('hex');
function receive(output: string) {
  const child = spawnSync(process.execPath, ['tools/database/stream-jellyfin.ts', 'receiver', '--output', output,
    '--expect-server-id', serverId], { encoding: 'utf8', timeout: 30000, input: payload + JSON.stringify(digest) + '\n' });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  const lines = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines[0].output, output);
  assert.equal(lines[0].serverId, serverId);
  return { ...child, lines };
}
const accepted = receive('/tmp/returned.db');
assert.equal(accepted.status, databaseCliExitCodes.success);
assert.equal(accepted.lines[1].verified, true);
assert.equal(accepted.lines[1].streamSha256, digest);
assert.equal(accepted.lines[1].tables, nativeModel.tables.length);
for (let attempt = 0; attempt < 2; attempt++) {
  const refused = receive('/receipt/returned.db');
  assert.equal(refused.lines[0].availableBytes, '65536');
  assert.equal(refused.lines.length, 1);
  assert.equal(refused.status, databaseCliExitCodes.receiverSpace);
  assert.match(refused.stderr, /"code":"RECEIVER_SPACE"/u);
  assert.deepEqual(await readdir('/receipt'), []);
}
