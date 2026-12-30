import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pinnedNativeSqliteMigrationHistory } from '../../src/database/native-envelope.js';
import { installNativeEnvelopeSchema } from '../../src/database/native-envelope-sqlite.js';
import { canonicalNativeSqliteSchema } from '../../src/database/sqlite-schema.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { startProductionInstance } from '../../src/main.js';
import { importJellyfinSqlite } from '../database/import-jellyfin.ts';
import { verifyManagedInstall } from './release-managed.mts';

// Run from the relocated, offline-installed delivery on an isolated CI database.
const temporary = process.env.RUNNER_TEMP;
assert.ok(temporary && path.isAbsolute(temporary), 'Release health checks require an absolute runner temporary directory.');
const instance = await mkdtemp(path.join(temporary, 'release-health-'));
const serverId = randomUUID().replaceAll('-', ''), schema = 'health_' + serverId;
for (const directory of ['config', 'data/data', 'data/metadata', 'cache', 'log']) await mkdir(path.join(instance, directory), { recursive: true });
await writeFile(path.join(instance, 'data/data/device.txt'), serverId);
await writeFile(path.join(instance, 'config/system.xml'), '<ServerConfiguration><UICulture>en-US</UICulture></ServerConfiguration>');
await writeFile(path.join(instance, 'config/network.xml'), '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><AutoDiscovery>false</AutoDiscovery><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>');
const filename = path.join(instance, 'data/data/jellyfin.db');
const sqlite = new DatabaseSync(filename);
try {
  installNativeEnvelopeSchema(sqlite, canonicalNativeSqliteSchema().ddl);
  const insert = sqlite.prepare('INSERT INTO __EFMigrationsHistory VALUES(?,?)');
  for (const row of pinnedNativeSqliteMigrationHistory) insert.run(row.MigrationId, row.ProductVersion);
} finally { sqlite.close(); }
const { identity } = await discoverInstanceState({ instanceRoot: instance });
const binding = path.join(instance, 'binding.json'), mounts = path.join(instance, 'mounts.json');
await writeFile(binding, JSON.stringify({ serverId, originIdentityDigest: identity.digest }));
await writeFile(mounts, '{"mounts":[]}');
await importJellyfinSqlite(['--source', filename, '--instance-binding', binding, '--mount-contract', mounts,
  '--schema', schema, '--postgres-url-env', 'MEDIAMANAGER_TEST_POSTGRES']);
const app = await startProductionInstance({ environment: { ...process.env, MEDIAMANAGER_INSTANCE: instance,
  MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_POSTGRES_SCHEMA: schema,
  JELLYFIN_FFMPEG: process.env.MEDIAMANAGER_FFMPEG } });
let health;
try {
  const listener = app.networkHost.listeners.find(listener => listener.scheme === 'http');
  assert.ok(listener, 'The released server must bind an HTTP listener.');
  const { port } = listener;
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(10000) });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(body, 'Healthy');
  const { candidate, webClient } = JSON.parse(await readFile(new URL('../../release.json', import.meta.url), 'utf8'));
  const home = 'http://127.0.0.1:' + port + '/web/';
  const index = await fetch(home + 'index.html');
  assert.equal(await index.text(), await readFile(new URL('../../web/index.html', import.meta.url), 'utf8'));
  assert.equal(index.headers.get('cross-origin-opener-policy'), 'same-origin');
  const manifest = JSON.parse(await readFile(new URL('../../client-materials/build-manifest.json', import.meta.url), 'utf8'));
  assert.equal(webClient.clientRevision, manifest.clientRevision);
  const module = Object.keys(manifest.members).find(key => /^engine\/.+\/decode\/.+\.wasm$/.test(key));
  assert.ok(module);
  const wasm = await fetch(home + module);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal((await wasm.arrayBuffer()).byteLength, manifest.members[module].bytes);
  assert.equal(candidate.commit, process.env.GITHUB_SHA);
  health = { candidate, platform: process.platform, status: response.status, body };
} finally { await app.close(); }
const managed = await verifyManagedInstall(temporary, schema);
await writeFile(new URL('../../.test-output/health-receipt.json', import.meta.url),
  JSON.stringify({ ...health, managed }) + '\n', { flag: 'wx' });
