
import { failureProperty } from '../../src/core/operation-failure.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nativeModel } from '../../src/database/model.js';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { databaseDigest } from '../../src/migration/database-transfer.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { assertSyncPlayDateImpactContract, normalizeSyncPlayDateImpact, recordSyncPlayDateImpact } from './syncplay-date-impact-scenario.ts';
import { seedPostgresRuntime } from './postgres-seed.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { dateImpactJson, datePersistenceMatches, recordCurrentSyncPlayDateImpact } from '../../tools/compat/record-syncplay-date-impact.mts';

const enabled = process.env.MEDIAMANAGER_TEST_NATIVE_INSTANCE && process.env.MEDIAMANAGER_TEST_POSTGRES;

test('SyncPlay minimum-year Ready guard matches current native HTTP/WebSocket behavior and persistence', { skip: !enabled, timeout: 180000 }, async () => {
  const output = path.join(validationOutputRoot(), 'syncplay-date-impact');
  await mkdir(output, { recursive: false });
  const privateRoot = await mkdtemp(path.join(os.tmpdir(), 'mediamanager-syncplay-date-'));
  let native: Awaited<ReturnType<typeof recordCurrentSyncPlayDateImpact>> | undefined, database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, failure;
  const errors: Array<{ status: unknown; message: unknown }> = [], actualWhens: string[] = [];
  const stages: Array<{ name: string; database: Awaited<ReturnType<typeof databaseDigest>> }> = [];
  const initialReport = { credentialsRecorded: false, historicalRecordingReused: false, phaseAcceptance: false };
  const report: typeof initialReport & {
    nodeNetworkInput?: { InternalHttpPort: number; LocalNetworkAddresses: string[]; AutoDiscovery: boolean; EnablePublishedServerUriByRequest: boolean; };
    before?: Awaited<ReturnType<typeof databaseDigest>>;
    after?: Awaited<ReturnType<typeof databaseDigest>>;
    persistenceMatches?: Awaited<ReturnType<typeof datePersistenceMatches>>;
    afterSocketShutdown?: Awaited<ReturnType<typeof databaseDigest>>;
    raw?: Awaited<ReturnType<typeof import('./syncplay-date-impact-scenario.ts').recordSyncPlayDateImpact>>;
    contract?: ReturnType<typeof normalizeSyncPlayDateImpact>;
    stages?: typeof stages;
    actualWhens?: typeof actualWhens;
    errors?: typeof errors;
    runtimeListenersAfterClose?: Array<{ scheme: "http" | "https"; address: string; port: number | undefined; listening: boolean; }>;
    failure?: null | { message: unknown; stack: unknown; };
    cleanupErrors?: Array<{ message: unknown; stack: unknown; }>;
  } = initialReport;
  try {
    native = await recordCurrentSyncPlayDateImpact({ privateRoot, outputRoot: path.join(output, 'native') });
    const source = new SqliteDatabase(native.preRequestDatabase, { readOnly: true });
    const seed: Record<string, ReturnType<typeof source.rows>> = {};
    try { for (const table of nativeModel.tables) seed[table.name] = source.rows(table.name); }
    finally { source.close(); }
    database = await createPostgresTestDatabase(null, 'syncplay_date');
    await seedPostgresRuntime(database, seed);
    const settings = await readInstanceConfiguration(native.referenceRoot);
    const networkConfiguration = { ...settings.networkConfiguration, InternalHttpPort: 0,
      LocalNetworkAddresses: ['127.0.0.1'], AutoDiscovery: false, EnablePublishedServerUriByRequest: true };
    report.nodeNetworkInput = networkConfiguration;
    runtime = await createTestRuntime({ ...settings, networkConfiguration, database, autoDiscoveryOptions: { enabled: false },
      onError: error => errors.push({ status: failureProperty(error, 'status'), message: failureProperty(error, 'message') }) });
    const raw = await recordSyncPlayDateImpact(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`, {
      credentials: native.credentials,
      async onAuthenticated() { report.before = await databaseDigest(database); },
      async onBeforeTargetReady(entry) { actualWhens.push(entry.actualWhen); },
      async onAfterTargetReady(entry) { stages.push({ name: entry.name, database: await databaseDigest(database) }); },
      async onCompleted() {
        report.after = await databaseDigest(database);
        report.persistenceMatches = await datePersistenceMatches(database, actualWhens);
        // Complete the real close handshake before the fixture terminates sockets.
        await runtime!.webSockets!.close();
        report.afterSocketShutdown = await databaseDigest(database);
      },
    });
    report.raw = raw;
    report.contract = normalizeSyncPlayDateImpact(raw);
    const expected = native.contract;
    assert.ok(expected);
    assertSyncPlayDateImpactContract(report.contract, expected);
    assert.equal(stages.length, 6);
    for (const stage of stages) assert.deepEqual(stage.database, report.before, stage.name);
    assert.deepEqual(report.after, report.before);
    assert.deepEqual(report.afterSocketShutdown, report.before);
    assert.deepEqual(report.persistenceMatches, []);
    // Prove the public comparison still detects changed state/command/echo behavior.
    const mutations: Array<(value: ReturnType<typeof normalizeSyncPlayDateImpact>) => void> = [
      value => { value.cases[0].result.command = 'Seek'; },
      value => { value.cases[1].result.state = 'Waiting'; },
      value => { value.cases[2].result.requestWhenEchoed = true; },
    ];
    for (const mutate of mutations) {
      const changed = structuredClone(expected);
      mutate(changed);
      assert.throws(() => assertSyncPlayDateImpactContract(changed, expected), assert.AssertionError);
    }
  } catch (error) { failure = error; }
  finally {
    const cleanup = [];
    for (const close of [async () => { if (runtime) { await runtime.syncPlay.drain(); await runtime.close(); } },
      () => dropPostgresTestDatabase(database), async () => {
        assert.equal(path.dirname(privateRoot), os.tmpdir());
        assert.ok(path.basename(privateRoot).startsWith('mediamanager-syncplay-date-'));
        await rm(privateRoot, { recursive: true, force: true });
      }]) try { await close(); } catch (error) { cleanup.push(error); }
    report.stages = stages; report.actualWhens = actualWhens; report.errors = errors;
    report.runtimeListenersAfterClose = runtime?.networkHost.listeners.map(entry => ({ scheme: entry.scheme,
      address: entry.address, port: entry.port, listening: entry.server.listening }));
    report.failure = failure ? { message: failureProperty(failure, 'message'), stack: failureProperty(failure, 'stack') } : null;
    report.cleanupErrors = cleanup.map(error => ({ message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }));
    let serialized = dateImpactJson(report);
    for (const secret of [process.env.MEDIAMANAGER_TEST_POSTGRES, native?.credentials.password]) {
      if (secret) serialized = serialized.replaceAll(secret, '[isolated credential redacted]');
    }
    await writeFile(path.join(output, 'postgres.json'), serialized, { flag: 'wx' });
    if (cleanup.length) failure = new AggregateError([...(failure ? [failure] : []), ...cleanup], 'SyncPlay validation or cleanup failed.');
  }
  if (failure) throw failure;
  assert.ok(runtime!.networkHost.listeners.every(entry => !entry.server.listening));
});
