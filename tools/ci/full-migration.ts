import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, statfs, writeFile } from 'node:fs/promises';
import { createInstanceSeed, writeInitialSettings } from '../../src/migration/instance-seed.js';
import { exists, fileHash } from '../../src/migration/emby/files.js';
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
