import { fixtureObject, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import type { BackupArchive } from '../../src/system/backup-archive.js';






import type { Client } from 'pg';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdir, chmod, copyFile, readFile, stat, utimes, writeFile, unlink } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { WebSocket } from 'ws';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { publishProductionTarget, readProductionTarget } from '../../src/production-target.js';
import { nativeGuid } from '../../src/users/native.js';
import { withBackupArchive } from '../../src/system/backup-archive.js';
import { quoteIdentifier, tableDefinition } from '../../src/database/model.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import { errorObservation } from '../helpers/error-observation.ts';
import { filterEvidenceJson } from '../../tools/compat/filter-reference-output.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite'];
const enabled = process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE;
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(enabled) });
const main = fileURLToPath(new URL('../../src/main.js', import.meta.url));
const bytesValue = (value: Buffer<ArrayBuffer | SharedArrayBuffer>) => ({ bytes: value.length, sha256: createHash('sha256').update(value).digest('hex'), base64: value.toString('base64') });

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = listeningPort(server);
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

interface DdlObservation {
  database: string;
  finished?: string;
  elapsedMilliseconds?: number;
  acknowledged?: boolean;
  failure?: unknown;
  readerClosed?: boolean;
  readerConnected?: boolean;
  readerPid?: unknown;
  firstCheckpointSample?: unknown;
  firstActivitySample?: unknown;
  lastCheckpointSample?: unknown;
  databaseStateAfter?: unknown;
}

async function observeMaintenanceDdl(client: Client, sql: string, connectionString: string, backendPid: unknown,
  observation: DdlObservation, acknowledged: () => void) {
  const waitCounts: Record<string, number> = {};
  const samples: { elapsedMilliseconds: number; rows: object[] }[] = [];
  const diagnosticFailures: unknown[] = [];
  Object.assign(observation, { started: new Date().toISOString(), samples, waitCounts, diagnosticFailures });
  const started = performance.now();
  const describe = (reason: unknown) => {
    try { return errorObservation(reason); }
    catch { return { unavailable: true, reasonType: typeof reason }; }
  };
  let settled = false, failed = false, queryAcknowledged = false;
  let failure: unknown;
  const completed = Promise.withResolvers<void>();
  const operation = (async () => {
    try { await client.query(sql); queryAcknowledged = true; acknowledged(); }
    catch (reason) { failed = true; failure = reason; }
    finally {
      settled = true; observation.finished = new Date().toISOString();
      observation.elapsedMilliseconds = performance.now() - started;
      observation.acknowledged = queryAcknowledged;
      if (failed) observation.failure = describe(failure);
      completed.resolve();
    }
  })();
  const reader = new pg.Client({ connectionString, connectionTimeoutMillis: 10000,
    query_timeout: 0, statement_timeout: 1000, application_name: 'mm_lifecycle_ddl_observer' });
  const diagnosticError = (reason: unknown) => { diagnosticFailures.push(describe(reason)); };
  reader.on('error', diagnosticError);
  let readerConnected = false, closeFailed = false, closeFailure;
  const diagnose = async <Result>(action: () => Result) => {
    try { return await action(); }
    catch (reason) { diagnosticError(reason); }
  };
  const observing = (async () => {
    try {
      if (settled) return;
      await reader.connect(); readerConnected = true;
      observation.readerPid = (await reader.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      observation.firstCheckpointSample = await diagnose(async () => (await reader.query('SELECT * FROM pg_stat_checkpointer')).rows);
      while (!settled) {
        await diagnose(async () => {
          const rows = (await reader.query(`SELECT clock_timestamp() AS observed_at,pid,datname,state,backend_type,
            wait_event_type,wait_event,xact_start,query_start,pg_blocking_pids(pid) AS blocked_by
            FROM pg_stat_activity WHERE pid=$1 OR pid=ANY(pg_blocking_pids($1)) ORDER BY pid`, [backendPid])).rows;
          const sample = { elapsedMilliseconds: performance.now() - started, rows };
          observation.firstActivitySample ??= sample;
          samples.push(sample);
          if (samples.length > 64) samples.shift();
          for (const row of rows) if (row.pid === backendPid) {
            const key = JSON.stringify([row.state, row.wait_event_type, row.wait_event]);
            waitCounts[key] = (waitCounts[key] ?? 0) + 1;
          }
        });
        if (!settled) await Promise.race([completed.promise, delay(200)]);
      }
      observation.lastCheckpointSample = await diagnose(async () => (await reader.query('SELECT * FROM pg_stat_checkpointer')).rows);
      observation.databaseStateAfter = await diagnose(async () => (await reader.query(
        'SELECT oid,datname,datconnlimit,datallowconn FROM pg_database WHERE datname=$1', [observation.database])).rows);
    } catch (reason) { diagnosticError(reason); }
    finally {
      try { await reader.end(); observation.readerClosed = true; reader.off('error', diagnosticError); }
      catch (reason) { closeFailed = true; closeFailure = reason; }
      observation.readerConnected = readerConnected;
    }
  })();
  await operation; await observing;
  if (closeFailed) {
    if (failed) throw new AggregateError([failure, closeFailure], 'Database maintenance and observer cleanup failed.', { cause: failure });
    throw closeFailure;
  }
  if (failed) throw failure;
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

for (const location of ['config', 'external', 'default'] as const) test(
  'the actual production CLI retains its selected target across restarts and restores mounted files with ' + location + ' storage configuration', {
  skip: !enabled, timeout: 300000,
}, async t => discovery.run(async () => {
  const root = path.join(validationOutputRoot(), 'system-lifecycle-process-' + randomUUID()); await mkdir(root, { recursive: true });
  const initialReport = { schemaVersion: 1, actualNativeExecuted: false, phaseAcceptance: false, releaseAcceptance: false,
    scope: 'Direct production src/main.js child processes in one fixture-owned PostgreSQL database; two verified transferred targets, installed Local plugins, authenticated HTTP, WebSocket, same-port restart, next-process selection and natural process exit. Native HTTP policy comparison is independent.',
    requests: [] as Array<{ route: string; status: number; text: string; } | { phase: string; before: unknown; oldConnections: unknown; socketClose: unknown }>, stages: [] as Array<{ label: unknown; userRows: unknown; systemXml: ReturnType<typeof bytesValue>; original: ReturnType<typeof bytesValue>; resources: unknown }>, normalShutdown: {}, fixtureCleanup: {} as Record<string, unknown> };
  const report: typeof initialReport & {
    sharedPostgresPeer?: { database: unknown; schema: typeof peerSchemaName; created: boolean; retained: Array<{ label: string; rows: unknown }>; dropped: boolean; remainingSchemas?: object[] };
    isolatedPostgres?: { database: typeof isolatedDatabaseName; maintenance: { database: unknown; pid: unknown; }; created: boolean; dropped: boolean ; create?: { database: string; }; initialRuntimeSchemas?: unknown[]; allConnectionsNaturallyClosed?: boolean; drop?: { startedAt: string; } & { observation?: { database: string; }; failure?: ReturnType<typeof errorObservation>; finishedAt?: string; elapsedMilliseconds?: number; stateReadFailure?: ReturnType<typeof errorObservation>; }; dropAcknowledged?: boolean; connectionsAfterFixtureClose?: object[]; remainingDatabases?: object[] };
    input?: unknown[];
    original?: ReturnType<typeof bytesValue>;
    targets?: { initial: { instancePath: string; postgresSchema: string; storageConfigurationPath: string | null; postgresUrlEnvironment: string; }; next: { instancePath: string; postgresSchema: string; storageConfigurationPath: string; postgresUrlEnvironment: string; } };
    process?: { pid: number | undefined; executable: string; entry: string; port: number; schema: string; };
    savedUserRows?: unknown;
    savedSystemXml?: ReturnType<typeof bytesValue>;
    backup?: unknown;
    nextProcess?: { pid: undefined | number; serverId: string; target: Awaited<ReturnType<typeof readProductionTarget>>; shutdown: unknown; process: typeof childResult; resources: unknown; actualPortReboundAfterExit: boolean; originalTargetUserRows: unknown; nextSource: ReturnType<typeof bytesValue> };
    protectedInputsUnchanged?: boolean;
    failure?: ReturnType<typeof errorObservation>;
  } = initialReport;
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, nextDatabase: Awaited<ReturnType<typeof createPostgresTestDatabase>>, source: InstanceType<typeof SqliteDatabase> | undefined, storage: Awaited<ReturnType<typeof localStateStorage>>, nextStorage: Awaited<ReturnType<typeof localStateStorage>>, child: ReturnType<typeof spawn> | undefined, childResult: ChildExit | undefined, childClosed: Promise<ChildExit> | undefined, socket: InstanceType<typeof WebSocket> | undefined, failed = false, failure;
  let stdout = '', stderr = '', backupFile: string | undefined;
  const secrets = new Set<string>();
  const connectionString = ['win32', 'darwin'].includes(process.platform) ? process.env.MEDIAMANAGER_TEST_LIFECYCLE_POSTGRES
    : process.env.MEDIAMANAGER_TEST_POSTGRES;
  const isolatedDatabaseName = 'mm_system_cli_' + randomUUID().replaceAll('-', '');
  const peerSchemaName = 'mm_links_peer_' + randomUUID().replaceAll('-', '');
  let admin: InstanceType<typeof pg.Client> | undefined, isolatedConnectionString: string | undefined, childConnectionString: string | undefined, isolatedDatabaseCreated = false, peerSchemaCreated = false;
  const verifyPeerRetained = async (label: string) => {
    const rows = (await admin!.query('SELECT nspname FROM pg_namespace WHERE nspname=$1', [peerSchemaName])).rows;
    report.sharedPostgresPeer!.retained.push({ label, rows });
    assert.deepEqual(rows, [{ nspname: peerSchemaName }]);
  };
  try {
    assert.ok(connectionString, 'The selected lifecycle PostgreSQL service is required.');
    // Keep every mm_links schema in this scenario's own database, since sibling
    // files can own schemas in the same maintenance database. Windows also
    // isolates the DROP DATABASE checkpoint from the main test cluster.
    // The server retains the 15-second execution deadline. An equally timed
    // client read deadline can reject before its cancellation/ReadyForQuery
    // arrives, losing the actual outcome of a database-owning DDL command.
    admin = new pg.Client({ connectionString, connectionTimeoutMillis: 10000, query_timeout: 0, statement_timeout: 15000 });
    await admin.connect();
    const maintenance = (await admin.query(`SELECT current_database() AS database, current_user AS role,
      inet_server_addr()::text AS address, inet_server_port() AS port, pg_postmaster_start_time() AS started_at,
      pg_backend_pid() AS pid, current_setting('statement_timeout') AS statement_timeout`)).rows[0];
    assert.notEqual(isolatedDatabaseName, maintenance.database);
    report.isolatedPostgres = { database: isolatedDatabaseName, maintenance, created: false, dropped: false };
    report.sharedPostgresPeer = { database: maintenance.database, schema: peerSchemaName, created: false, retained: [], dropped: false };
    report.isolatedPostgres.create = { database: isolatedDatabaseName };
    await observeMaintenanceDdl(admin, `CREATE DATABASE ${quoteIdentifier(isolatedDatabaseName)}`,
      connectionString, maintenance.pid, report.isolatedPostgres.create, () => {
        isolatedDatabaseCreated = true; report.isolatedPostgres!.created = true;
      });
    const endpoint = new URL(connectionString); endpoint.pathname = '/' + isolatedDatabaseName;
    isolatedConnectionString = endpoint.href;
    const supplied = await currentNativeSqliteInputs(); report.input = supplied.inputs;
    const sourceFile = path.join(root, 'source.db'); await copyFile(supplied.filename, sourceFile);
    source = new SqliteDatabase(sourceFile, { requireMigrationHistory: true });
    const instance = path.join(root, 'instance'), serverId = randomUUID().replaceAll('-', ''), port = await unusedPort();
    for (const relative of ['config', 'data/data', 'data/metadata', 'cache', 'log']) await mkdir(path.join(instance, relative), { recursive: true });
    await writeFile(path.join(instance, 'data/data/device.txt'), serverId);
    await writeFile(path.join(instance, 'config/system.xml'), '<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted><IsPortAuthorized>true</IsPortAuthorized><ServerName>Before lifecycle</ServerName></ServerConfiguration>');
    await writeFile(path.join(instance, 'config/network.xml'), '<NetworkConfiguration><InternalHttpPort>' + port + '</InternalHttpPort><InternalHttpsPort>8920</InternalHttpsPort><EnableHttps>false</EnableHttps><AutoDiscovery>false</AutoDiscovery><EnableRemoteAccess>true</EnableRemoteAccess><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><LocalNetworkSubnets><string>10.44.0.0/24</string></LocalNetworkSubnets><KnownProxies><string>127.0.0.1</string></KnownProxies></NetworkConfiguration>');
    await source.snapshot(path.join(instance, 'data/data/jellyfin.db'));
    const state = await discoverInstanceState({ instanceRoot: instance });
    database = await createPostgresTestDatabase(null, 'system_cli', { connectionString: isolatedConnectionString });
    await transferDatabase(source, database, { instanceBinding: { serverId, originIdentityDigest: state.identity.digest }, portableMountContract: { mounts: [] } });
    const token = randomUUID().replaceAll('-', '');
    secrets.add(token);
    await database.insert('ApiKeys', { Name: 'System lifecycle CLI', AccessToken: token,
      DateCreated: '2026-10-27 00:00:00', DateLastActivity: '0001-01-01 00:00:00' });
    const definitionFile = location === 'config' ? path.join(instance, 'config', 'storage.json')
      : location === 'default' ? path.join(instance, 'data', 'plugins', 'node', 'storage.json') : path.join(root, 'external-storage.json');
    await mkdir(path.dirname(definitionFile), { recursive: true });
    const storageDefinition = (instanceRoot: string) => ({ instances: [{ id: 'instance', type: 'local', config: { root: instanceRoot, writable: true } }],
      mounts: [{ path: '/instance', instanceId: 'instance', root: '/', capabilities: { create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } }],
      prefixes: [{ identityRoot: instanceRoot, accessRoot: '/instance', style: process.platform === 'win32' ? 'windows' : 'posix',
        caseSensitive: process.platform !== 'win32', returnAccess: 'Controlled production instance identity.', purpose: 'application' }] });
    await writeFile(definitionFile, JSON.stringify(storageDefinition(instance)));
    storage = await localStateStorage(instance);
    const witness = path.join(instance, 'data/metadata/lifecycle-original.bin'), original = Buffer.from('Real Local source retained through CLI restart.\0\n');
    await storage.fileSystem.writeFile(witness, original); report.original = bytesValue(await storage.fileSystem.readFile(witness));
    const applicationName = 'mm_system_cli_' + randomUUID().replaceAll('-', '');
    const connection = new URL(isolatedConnectionString); connection.searchParams.set('application_name', applicationName); childConnectionString = connection.href;
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (['MEDIAMANAGER_TARGET', 'MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES',
      'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE'].includes(key.toUpperCase())) delete environment[key];
    const targetFile = path.join(root, 'current-target.json'), connectionEnvironment = 'SYSTEM_LIFECYCLE_TEST_POSTGRES';
    Object.assign(environment, { MEDIAMANAGER_TARGET: targetFile, [connectionEnvironment]: childConnectionString,
      JELLYFIN_FFMPEG: validationExecutable('ffmpeg') });
    const initialTarget = { instancePath: instance, postgresSchema: database.schemaName,
      storageConfigurationPath: location === 'default' ? null : definitionFile, postgresUrlEnvironment: connectionEnvironment };
    const nextInstance = path.join(root, 'next-instance'), nextServerId = randomUUID().replaceAll('-', '');
    for (const relative of ['config', 'data/data', 'data/metadata', 'cache', 'log']) await mkdir(path.join(nextInstance, relative), { recursive: true });
    await writeFile(path.join(nextInstance, 'data/data/device.txt'), nextServerId);
    await writeFile(path.join(nextInstance, 'config/system.xml'), '<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted><IsPortAuthorized>true</IsPortAuthorized><ServerName>Published next-process target</ServerName></ServerConfiguration>');
    await copyFile(path.join(instance, 'config/network.xml'), path.join(nextInstance, 'config/network.xml'));
    await source.snapshot(path.join(nextInstance, 'data/data/jellyfin.db'));
    const nextState = await discoverInstanceState({ instanceRoot: nextInstance });
    nextDatabase = await createPostgresTestDatabase(null, 'system_next', { connectionString: isolatedConnectionString });
    await transferDatabase(source, nextDatabase, { instanceBinding: { serverId: nextServerId, originIdentityDigest: nextState.identity.digest }, portableMountContract: { mounts: [] } });
    source.close(); source = undefined;
    const nextToken = randomUUID().replaceAll('-', ''); secrets.add(nextToken);
    await nextDatabase.insert('ApiKeys', { Name: 'Next production process', AccessToken: nextToken,
      DateCreated: '2026-10-27 00:00:00', DateLastActivity: '0001-01-01 00:00:00' });
    const nextDefinitionFile = path.join(root, 'next-storage.json');
    await writeFile(nextDefinitionFile, JSON.stringify(storageDefinition(nextInstance)));
    nextStorage = await localStateStorage(nextInstance);
    const nextWitness = path.join(nextInstance, 'data/metadata/lifecycle-next.bin'), nextOriginal = Buffer.from('Local bytes in the published next-process target.\0\n');
    await nextStorage.fileSystem.writeFile(nextWitness, nextOriginal);
    const nextTarget = { instancePath: nextInstance, postgresSchema: nextDatabase.schemaName,
      storageConfigurationPath: nextDefinitionFile, postgresUrlEnvironment: connectionEnvironment };
    await publishProductionTarget(targetFile, initialTarget, { environment });
    assert.deepEqual(await readProductionTarget(targetFile), initialTarget);
    report.targets = { initial: initialTarget, next: nextTarget };
    report.isolatedPostgres.initialRuntimeSchemas = (await database.client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'mm_links_%' ORDER BY nspname")).rows.map(row => row.nspname);
    assert.deepEqual(fixtureValue(report, "isolatedPostgres", "initialRuntimeSchemas"), []);
    // Admit this real peer only after the runtime-schema baseline. The old
    // shared-database delta would wrongly include it as this CLI's schema.
    await admin.query(`CREATE SCHEMA ${quoteIdentifier(peerSchemaName)}`);
    peerSchemaCreated = true; report.sharedPostgresPeer.created = true;
    await verifyPeerRetained('before first CLI launch');
    const launchCli = () => {
      childResult = undefined;
      child = spawn(process.execPath, [main], { env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000 });
      child.stdout!.on('data', (bytes) => { stdout += bytes; }); child.stderr!.on('data', (bytes) => { stderr += bytes; });
      child.on('error', error => { stderr += '\n' + String(error); });
      childClosed = new Promise<ChildExit>(resolve => child!.once('close', (code, signal) => { childResult = { code, signal }; resolve(childResult); }));
      return child.pid;
    };
    launchCli();
    report.process = { pid: child!.pid, executable: process.execPath, entry: main, port, schema: database.schemaName };
    const origin = 'http://127.0.0.1:' + port;
    const call = async (route: string, { method = 'GET', accessToken = token, remote, body, record = true, timeout = 2000 }: { method?: string; accessToken?: string; remote?: string; body?: unknown; record?: boolean; timeout?: number } = {}) => {
      const response = await fetch(origin + route, { method, headers: { Accept: 'application/json',
        ...(accessToken !== null && { 'X-Emby-Token': accessToken }), ...(remote && { 'X-Forwarded-For': remote }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout)]) });
      const text = await response.text(); let value: unknown = null; if (text) try { value = JSON.parse(text); } catch { value = text; }
      const result = { route, method, ...(remote && { remote }), status: response.status, contentType: response.headers.get('content-type'), text, body: value };
      if (record) report.requests.push(result);
      return result;
    };
    const until = async <Value>(label: string, operation: () => Value, accept: (value: NoInfer<Awaited<Value>>) => unknown) => {
      const deadline = Date.now() + 45000; let last;
      for (;;) {
        try { last = await operation(); if (accept(last)) return last; } catch (error) { last = error; }
        if (childResult) throw new Error('The real CLI exited before ' + label + '.', { cause: { ...childResult, stderr } });
        if (Date.now() >= deadline) throw new Error('The real CLI did not reach ' + label + '.', { cause: last });
        await delay(50, undefined, { signal: t.signal });
      }
    };
    const ready = () => until('authenticated configuration on the actual listener', () => call('/System/Configuration', { record: false }), (value: { status: number }) => value.status === 200);
    await ready();
    const created = await call('/Users/New', { method: 'POST', body: { Name: 'Lifecycle retained user' } });
    assert.equal(created.status, 200);
    const userId = fixtureString(created.body, 'Id');
    const policy = { ...fixtureObject(created.body, 'Policy'), IsAdministrator: false, EnableRemoteAccess: true };
    assert.equal((await call('/Users/' + userId + '/Policy', { method: 'POST', body: policy })).status, 204);
    const userConfiguration = { ...fixtureObject(created.body, 'Configuration'), AudioLanguagePreference: 'jpn', SubtitleLanguagePreference: 'zho', RememberAudioSelections: false };
    assert.equal((await call('/Users/' + userId + '/Configuration', { method: 'POST', body: userConfiguration })).status, 204);
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Lifecycle CLI", Device="Actual process", DeviceId="system-lifecycle", Version="1"',
    }, body: JSON.stringify({ Username: fixtureValue(created.body, "Name"), Pw: '' }), signal: t.signal });
    const loginText = await login.text();
    report.requests.push({ route: '/Users/AuthenticateByName', status: login.status, text: loginText });
    assert.equal(login.status, 200); const regularToken = JSON.parse(loginText).AccessToken;
    assert.equal(typeof regularToken, 'string'); assert.ok(regularToken.length > 0);
    secrets.add(regularToken);
    const current = await call('/System/Configuration');
    assert.equal((await call('/System/Configuration', { method: 'POST', body: { ...fixtureObject(current.body), ServerName: 'Lifecycle saved Local configuration' } })).status, 204);
    const savedConfiguration = fixtureObject((await call('/System/Configuration')).body);
    const userRows = async () => Object.fromEntries(await Promise.all(['Users', 'Permissions', 'Preferences', 'AccessSchedules'].map(async table => [table,
      await database.rows(table, { where: { [table === 'Users' ? 'Id' : 'UserId']: nativeGuid(userId) },
        orderBy: tableDefinition(table).primaryKey.map(column => ({ column, direction: 'ASC' })) })])));
    const savedRows = await userRows(), savedXml = await storage.fileSystem.readFile(path.join(instance, 'config/system.xml'));
    report.savedUserRows = savedRows; report.savedSystemXml = bytesValue(savedXml);
    const resources = async () => ({
      schemas: (await database.client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'mm_links_%' ORDER BY nspname")).rows.map(row => row.nspname),
      connections: (await database.client.query('SELECT pid,backend_start::text AS started,state FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 ORDER BY pid', [applicationName])).rows,
    });
    const verifyRetained = async (label: string) => {
      const user = await call('/Users/' + userId); assert.equal(user.status, 200); assert.deepEqual(fixtureValue(user.body, "Configuration"), userConfiguration);
      assert.deepEqual(await userRows(), savedRows); assert.deepEqual((await call('/System/Configuration')).body, savedConfiguration);
      assert.deepEqual(await storage.fileSystem.readFile(path.join(instance, 'config/system.xml')), savedXml);
      assert.deepEqual(await storage.fileSystem.readFile(witness), original);
      report.stages.push({ label, userRows: await userRows(), systemXml: bytesValue(await storage.fileSystem.readFile(path.join(instance, 'config/system.xml'))),
        original: bytesValue(await storage.fileSystem.readFile(witness)), resources: await resources() });
      await verifyPeerRetained(label);
    };
    for (const [route, accessToken, remote, expected] of [
      ['/System/Shutdown', null, undefined, 401], ['/System/Shutdown', 'invalid', undefined, 401],
      ['/System/Shutdown', regularToken, undefined, 403], ['/System/Restart', null, '203.0.113.10', 401],
      ['/System/Restart', 'invalid', '203.0.113.10', 401], ['/System/Restart', regularToken, '203.0.113.10', 403],
    ] satisfies [unknown, unknown, unknown, unknown][]) assert.equal((await call(route, { method: 'POST', accessToken, remote })).status, expected);
    await verifyRetained('after denied lifecycle requests');
    await publishProductionTarget(targetFile, nextTarget, { environment });
    assert.deepEqual(await readProductionTarget(targetFile), nextTarget);
    async function whileQueriesBlocked<Result>(lifecycle: () => Result) {
      const lock = new pg.Client({ connectionString: (isolatedConnectionString as undefined | string) });
      await lock.connect();
      const lockPid = (await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const requests: Array<Promise<null | number>> = [];
      try {
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE ' + quoteIdentifier(database.schemaName) + '."BaseItems" IN ACCESS EXCLUSIVE MODE');
        for (const route of ['/Years', '/Items/Suggestions']) {
          requests.push(fetch(origin + route, { headers: { 'X-Emby-Token': token }, signal: t.signal })
            .then(async response => { await response.text(); return response.status; }, () => null));
        }
        const waiting = async () => (await database.client.query(`SELECT pid FROM pg_stat_activity WHERE
          $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%navigation-root-ids%'`, [lockPid])).rows;
        await until('both library queries blocked in PostgreSQL', waiting, (rows: { length: number }) => rows.length === 2);
        const response = await lifecycle();
        await until('both SQL queries cancelled while the lock is held', waiting, (rows: { length: number }) => rows.length === 0);
        const statuses = await Promise.all(requests);
        assert.ok(statuses.every(status => status == null || status >= 400), JSON.stringify(statuses));
        return response;
      } finally {
        await lock.end();
        await Promise.allSettled(requests);
      }
    }
    for (const [label, accessToken, remote] of [['LAN regular restart', regularToken, '10.44.0.3'],
      ['remote elevated restart', token, '203.0.113.10'], ['loopback anonymous restart', null, undefined]] satisfies [unknown, unknown, unknown][]) {
      const before = await resources(); assert.ok(before.schemas.length > 0); assert.ok(before.connections.length > 0);
      socket = new WebSocket(origin + '/socket?api_key=' + token); await once(socket, 'open', { signal: t.signal });
      const socketClosed = once(socket, 'close', { signal: t.signal });
      const restart = () => call('/System/Restart', { method: 'POST', accessToken, remote });
      const accepted = label === 'LAN regular restart' ? await whileQueriesBlocked(restart) : await restart();
      assert.equal(accepted.status, 204); assert.equal(accepted.text, ''); assert.equal(accepted.contentType, null);
      const closedSocket = await Promise.race([socketClosed, delay(30000, undefined, { signal: t.signal, ref: false }).then(() => {
        throw new Error('The actual old WebSocket did not close after the lifecycle response.');
      })]);
      assert.equal(socket.readyState, WebSocket.CLOSED); socket = undefined;
      await until('actual old runtime schema removal', async () => (await database.client.query('SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])', [before.schemas])).rows, (value: { length: number }) => value.length === 0);
      await ready();
      // A new PostgreSQL backend can reuse an exited backend's Windows PID.
      const oldConnections = (await database.client.query(`SELECT pid,backend_start::text AS started,state FROM pg_stat_activity
        WHERE (pid,backend_start) IN (SELECT * FROM unnest($1::integer[],$2::timestamptz[]))`,
        [before.connections.map(row => row.pid), before.connections.map(row => row.started)])).rows;
      assert.deepEqual(oldConnections, []); assert.equal(childResult, undefined);
      assert.equal(child!.pid, report.process.pid);
      assert.deepEqual(await readProductionTarget(targetFile), nextTarget);
      assert.equal(fixtureValue((await call('/System/Info/Public')).body, "Id"), serverId);
      assert.deepEqual(await nextDatabase.rows('Users', { where: { Id: nativeGuid(userId) } }), []);
      report.requests.push({ phase: label + ' actual old owners released', before, oldConnections, socketClose: closedSocket });
      await verifyRetained(label);
    }
    const subtitles = path.join(instance, 'data/data/subtitles'), trickplay = path.join(instance, 'data/data/trickplay');
    await mkdir(subtitles, { recursive: true }); await mkdir(trickplay, { recursive: true });
    const inside = path.join(subtitles, 'backup.srt'), outside = path.join(trickplay, 'backup.bin');
    await writeFile(inside, 'saved subtitle'); await writeFile(outside, 'before');
    const logical = path.join(path.dirname(witness), 'mounted-artwork');
    const artworkRoot = path.join(root, 'artwork-volume'), poster = path.join(artworkRoot, 'poster.bin');
    const originalPoster = Buffer.from('Archived poster on an independent volume.\0');
    await mkdir(artworkRoot);
    await writeFile(poster, originalPoster);
    const configuration = await call('/Storage/Configuration');
    assert.equal(configuration.status, 200);
    const definition = configuration.body;
    const mounted: Array<{ name: string; identityRoot: string; accessRoot: string; file: string; ordinary: string; key: string }> = [] as { name: string; identityRoot: string; accessRoot: string; file: string; ordinary: string; key: string; }[];
    for (const name of ['subtitles', 'trickplay', 'playlists']) {
      const parent = path.join(instance, 'data/data', name), identityRoot = path.join(parent, 'separate-volume');
      const id = name + '-volume', volume = path.join(root, id), accessRoot = '/' + id;
      await mkdir(parent, { recursive: true }); await mkdir(volume);
      await assert.rejects(stat(identityRoot), { code: 'ENOENT' });
      (fixtureValue(definition, "instances") as unknown[]).push({ id, type: 'local', config: { root: volume, writable: true } });
      (fixtureValue(definition, "mounts") as unknown[]).push({ ...(fixtureValue(definition, "mounts") as Array<Record<string, unknown>>).find((mount) => mount.instanceId === 'instance'), path: accessRoot, instanceId: id });
      (fixtureValue(definition, "prefixes") as unknown[]).push({ identityRoot, accessRoot, purpose: 'metadata',
        style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Independent ' + name + ' volume.' });
      const file = path.join(volume, 'witness.txt'), ordinary = path.join(parent, 'ordinary.txt');
      const key = 'Data/' + name + '/separate-volume/witness.txt';
      await writeFile(file, 'mounted ' + name); await writeFile(ordinary, 'ordinary ' + name);
      mounted.push({ name, identityRoot, accessRoot, file, ordinary, key });
    }
    (fixtureValue(definition, "instances") as unknown[]).push({ id: 'artwork', type: 'local', config: { root: artworkRoot, writable: true } });
    (fixtureValue(definition, "mounts") as unknown[]).push({ ...(fixtureValue(definition, "mounts") as Array<Record<string, unknown>>).find((mount) => mount.instanceId === 'instance'), path: '/artwork', instanceId: 'artwork' });
    (fixtureValue(definition, "prefixes") as unknown[]).push({ identityRoot: logical, accessRoot: '/artwork', purpose: 'metadata',
      style: process.platform === 'win32' ? 'windows' : 'posix', returnAccess: 'Independent artwork volume.' });
    assert.equal((await call('/Storage/Configuration', { method: 'POST', body: definition, timeout: 30000 })).status, 200);
    await assert.rejects(stat(logical), { code: 'ENOENT' });
    const selected = { Database: true, Metadata: true, Subtitles: true, Trickplay: true };
    const configFile = path.join(instance, 'config', 'reader.json');
    const savedTime = new Date('2020-01-02T03:04:05.125Z');
    await writeFile(configFile, '{"theme":"blue"}');
    for (const file of [configFile, definitionFile]) {
      if (process.platform !== 'win32') await chmod(file, 0o640);
      await utimes(file, savedTime, savedTime);
    }
    const backup = await call('/Backup/Create', { method: 'POST', body: selected, timeout: 30000 });
    assert.equal(backup.status, 200, stderr);
    assert.deepEqual(fixtureValue(backup.body, "Options"), selected);
    const selectedBackup = fixtureString(backup.body, 'Path');
    backupFile = selectedBackup;
    assert.equal(path.dirname(selectedBackup), path.join(instance, 'data/data/backups'));
    assert.deepEqual((await call('/Backup/Manifest?path=' + encodeURIComponent(selectedBackup))).body, backup.body);
    const members = { ['Data/metadata/' + path.basename(witness)]: original, 'Data/metadata/mounted-artwork/poster.bin': originalPoster };
    for (const { name, key } of mounted) {
      members[key] = Buffer.from('mounted ' + name);
      members['Data/' + name + '/ordinary.txt'] = Buffer.from('ordinary ' + name);
    }
    const checkMembers = async (archive: BackupArchive ) => {
      const keys = (fixtureValue(archive.json('mediamanager.json'), "files") as Array<Record<string, unknown>>).map((file) => file.key);
      assert.equal(new Set(keys).size, keys.length);
      for (const [key, expected] of Object.entries(members)) {
        assert.ok(archive.directory.has(key), key);
        assert.deepEqual(await buffer(archive.stream(archive.directory.get(key)!)), expected);
      }
    };
    await withBackupArchive(selectedBackup, checkMembers);
    const replacementVolume = path.join(root, 'replacement-artwork');
    const replacementPoster = path.join(replacementVolume, 'poster.bin');
    await mkdir(replacementVolume);
    await writeFile(replacementPoster, 'independent replacement poster');
    const changedStorage = (await call('/Storage/Configuration')).body;
    ((fixtureValue(changedStorage, "instances") as Array<Record<string, unknown>>).find((binding) => binding.id === 'artwork')!.config as { root: string }).root = replacementVolume;
    assert.equal((await call('/Storage/Configuration', { method: 'POST', body: changedStorage, timeout: 30000 })).status, 200);
    assert.equal(fixtureValue((fixtureValue((await call('/Storage/Configuration')).body, "instances") as Array<Record<string, unknown>>).find((binding) => binding.id === 'artwork'), "config", "root"), replacementVolume);
    const lateUser = await call('/Users/New', { method: 'POST', body: { Name: 'After backup' } });
    assert.equal(lateUser.status, 200);
    const lateUserId = fixtureString(lateUser.body, 'Id');
    assert.equal((await call('/System/Configuration', { method: 'POST', body: { ...savedConfiguration, ServerName: 'After backup' } })).status, 204);
    assert.equal(fixtureValue((await call('/System/Configuration')).body, "ServerName"), 'After backup');
    await storage.fileSystem.writeFile(witness, Buffer.from('changed metadata'));
    await writeFile(poster, 'changed mounted poster');
    await writeFile(configFile, '{"theme":"red"}');
    if (process.platform !== 'win32') await chmod(configFile, 0o600);
    assert.equal(await readFile(witness, 'utf8'), 'changed metadata');
    assert.equal(await readFile(poster, 'utf8'), 'changed mounted poster');
    await writeFile(inside, 'changed subtitle'); await writeFile(outside, 'after');
    for (const { file, ordinary } of mounted) {
      await writeFile(file, 'changed volume'); await writeFile(ordinary, 'changed parent');
    }
    const restore = await call('/Backup/Restore', { method: 'POST', body: { ArchiveFileName: backupFile }, timeout: 30000 });
    assert.equal(restore.status, 204, stderr); assert.equal(restore.text, '');
    await until('restored configuration on the restarted listener', () => call('/System/Configuration', { record: false }),
      value => value.status === 200 && fixtureValue(value.body, 'ServerName') === savedConfiguration.ServerName);
    assert.equal((await call('/Users/' + lateUserId)).status, 404);
    assert.deepEqual(await database.rows('Users', { where: { Id: nativeGuid(lateUserId) } }), []);
    await verifyRetained('after actual backup restore');
    assert.deepEqual(await readFile(witness), original);
    assert.deepEqual(await readFile(poster), originalPoster);
    assert.equal(await readFile(configFile, 'utf8'), '{"theme":"blue"}');
    for (const file of [configFile, definitionFile]) {
      const restored = await stat(file);
      assert.equal(restored.mtime.toISOString(), savedTime.toISOString());
      if (process.platform !== 'win32') assert.equal(restored.mode & 0o777, 0o640);
      t.diagnostic(JSON.stringify({ configFile: path.basename(file), mode: (restored.mode & 0o777).toString(8), mtime: restored.mtime }));
    }
    await assert.rejects(stat(logical), { code: 'ENOENT' });
    const restoredStorage = await call('/Storage/Configuration');
    assert.equal(restoredStorage.status, 200);
    assert.equal(fixtureValue((fixtureValue(restoredStorage.body, "instances") as Array<Record<string, unknown>>).find((binding) => binding.id === 'artwork'), "config", "root"), artworkRoot);
    assert.equal(await readFile(replacementPoster, 'utf8'), 'independent replacement poster');
    t.diagnostic('Restored the archived poster on the selected original volume and retained the independent replacement poster.');
    const blockedRoot = path.join(root, 'blocked-program-data');
    await mkdir(blockedRoot);
    await writeFile(path.join(blockedRoot, 'root'), 'existing file');
    const lastGood = restoredStorage.body, proposed = structuredClone(lastGood);
    const prefix = (fixtureValue(proposed, "prefixes") as Array<Record<string, unknown>>).find((entry) => entry.identityRoot === path.join(instance, 'data') && entry.purpose === 'application');
    const programMount = (fixtureValue(proposed, "mounts") as Array<Record<string, unknown>>).find((entry) => entry.path === prefix!.accessRoot);
    ((fixtureValue(proposed, "instances") as Array<Record<string, unknown>>).find((entry) => entry.id === programMount!.instanceId)!.config as { root: string }).root = blockedRoot;
    const previousBytes = await readFile(definitionFile);
    const rejected = await call('/Storage/Configuration', { method: 'POST', body: proposed, timeout: 30000 });
    assert.equal(rejected.status, 409, rejected.text);
    assert.deepEqual((await call('/Storage/Configuration')).body, lastGood);
    assert.deepEqual(await readFile(definitionFile), previousBytes);
    assert.equal(fixtureValue((await call('/Storage/Status')).body, "application", "ready"), true);
    assert.equal(await readFile(path.join(blockedRoot, 'root'), 'utf8'), 'existing file');
    assert.equal((await call('/Storage/Configuration', { method: 'POST', body: lastGood, timeout: 30000 })).status, 200);
    assert.equal(fixtureValue((await call('/Storage/Status')).body, "application", "ready"), true);
    t.diagnostic('Conflicting program-data root returned 409, retained the live and on-disk configuration and remained ready after resubmission.');
    for (const { name, file, ordinary, identityRoot, accessRoot } of mounted) {
      assert.ok((fixtureValue(restoredStorage.body, "prefixes") as Array<Record<string, unknown>>).some((prefix) => prefix.accessRoot === accessRoot));
      assert.equal(await readFile(file, 'utf8'), 'mounted ' + name);
      assert.equal(await readFile(ordinary, 'utf8'), 'ordinary ' + name);
      await assert.rejects(stat(identityRoot), { code: 'ENOENT' });
      await mkdir(identityRoot);
      await writeFile(path.join(identityRoot, 'parent-only.bin'), 'hidden ' + name);
    }
    // A directory later created on the parent volume must not duplicate or shadow the bound tree.
    await mkdir(logical);
    await writeFile(path.join(logical, 'parent-only.bin'), 'hidden parent volume');
    const filesOnly = await call('/Backup/Create', { method: 'POST', body: { ...selected, Database: false }, timeout: 30000 });
    assert.equal(filesOnly.status, 200, stderr);
    await withBackupArchive((fixtureValue(filesOnly.body!, "Path") as string), async archive => {
      await checkMembers(archive);
      assert.ok([...archive.directory.keys()].every(key => !key.endsWith('/parent-only.bin')));
    });
    assert.equal(await storage.fileSystem.readFile(outside, 'utf8'), 'before');
    const subtitlesOnly = await call('/Backup/Create', { method: 'POST', body: { Database: false, Subtitles: true }, timeout: 30000 });
    assert.equal(subtitlesOnly.status, 200);
    await writeFile(inside, 'after subset backup'); await writeFile(outside, 'after');
    const partialRestore = await call('/Backup/Restore', { method: 'POST', body: { ArchiveFileName: fixtureString(subtitlesOnly.body, 'Path') }, timeout: 30000 });
    assert.equal(partialRestore.status, 204);
    await until('selected subtitle restored on the restarted listener', async () =>
      (await call('/System/Configuration', { record: false })).status === 200 && await readFile(inside, 'utf8'), (value) => value === 'saved subtitle');
    assert.equal(await storage.fileSystem.readFile(inside, 'utf8'), 'saved subtitle');
    assert.equal(await storage.fileSystem.readFile(outside, 'utf8'), 'after');
    assert.equal((await call('/Users/New', { method: 'POST', body: { Name: 'After backup' } })).status, 200);
    report.backup = { manifest: backup.body, restore: restore.status, savedConfigurationReloaded: true,
      lateUserRemovedAndRecreated: true, metadata: report.original.sha256, restoredMembers: Object.keys(members),
      definitionLocation: location, mountedPoster: bytesValue(await readFile(poster)), replacementPoster: bytesValue(await readFile(replacementPoster)), subtitleRestored: true, excludedTrickplayRetained: true };
    t.diagnostic(JSON.stringify(report.backup));
    const beforeShutdown = await resources();
    const shutdown = await whileQueriesBlocked(() => call('/System/Shutdown', { method: 'POST', remote: '203.0.113.10' }));
    assert.equal(shutdown.status, 204); assert.equal(shutdown.text, ''); assert.equal(shutdown.contentType, null);
    const exited = await Promise.race([childClosed, delay(30000, undefined, { signal: t.signal, ref: false }).then(() => {
      throw new Error('The actual CLI did not exit after the completed shutdown response.');
    })]);
    assert.deepEqual(exited, { code: 0, signal: null });
    const remaining = await resources(); assert.deepEqual(remaining, { schemas: [], connections: [] });
    await verifyPeerRetained('after first natural CLI shutdown');
    const listener = createServer();
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(port, '127.0.0.1', resolve); });
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(await userRows(), savedRows);
    assert.deepEqual(await storage.fileSystem.readFile(path.join(instance, 'config/system.xml')), savedXml);
    assert.deepEqual(await storage.fileSystem.readFile(witness), original);
    report.normalShutdown = { response: shutdown, process: childResult, before: beforeShutdown, remaining, actualPortReboundAfterExit: true,
      persistedUserRows: await userRows(), source: bytesValue(await storage.fileSystem.readFile(witness)) };
    const replacementPid = launchCli();
    assert.notEqual(replacementPid, report.process.pid);
    await until('authenticated replacement target on the actual listener',
      () => call('/System/Configuration', { accessToken: nextToken, record: false }), (value: { status: number }) => value.status === 200);
    assert.equal(fixtureValue((await call('/System/Info/Public', { accessToken: nextToken })).body, "Id"), nextServerId);
    assert.equal(fixtureValue((await call('/System/Configuration', { accessToken: nextToken })).body, "ServerName"), 'Published next-process target');
    assert.equal((await call('/Users/' + userId, { accessToken: nextToken })).status, 404);
    assert.equal((await call('/System/Configuration')).status, 401);
    assert.deepEqual(await userRows(), savedRows);
    assert.deepEqual(await nextDatabase.rows('Users', { where: { Id: nativeGuid(userId) } }), []);
    assert.deepEqual(await storage.fileSystem.readFile(witness), original);
    assert.deepEqual(await nextStorage.fileSystem.readFile(nextWitness), nextOriginal);
    const nextShutdown = await call('/System/Shutdown', { method: 'POST', accessToken: nextToken });
    assert.equal(nextShutdown.status, 204); assert.equal(nextShutdown.text, ''); assert.equal(nextShutdown.contentType, null);
    assert.deepEqual(await Promise.race([childClosed, delay(30000, undefined, { signal: t.signal, ref: false }).then(() => {
      throw new Error('The actual replacement CLI did not exit after its shutdown response.');
    })]), { code: 0, signal: null });
    assert.deepEqual(await resources(), { schemas: [], connections: [] });
    await verifyPeerRetained('after replacement natural CLI shutdown');
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(port, '127.0.0.1', resolve); });
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    report.nextProcess = { pid: replacementPid, serverId: nextServerId, target: await readProductionTarget(targetFile),
      shutdown: nextShutdown, process: childResult, resources: await resources(), actualPortReboundAfterExit: true,
      originalTargetUserRows: await userRows(), nextSource: bytesValue(await nextStorage.fileSystem.readFile(nextWitness)) };
    assert.deepEqual((await currentNativeSqliteInputs()).inputs, supplied.inputs); report.protectedInputsUnchanged = true;
  } catch (error) { failed = true; failure = error; report.failure = errorObservation(error); }
  finally {
    const cleanupFailures: Array<Error> = [];
    const cleanup = async (name: string, close: () => unknown) => {
      try { await close(); report.fixtureCleanup[name] = true; }
      catch (error) { cleanupFailures.push((error as Error)); }
    };
    const ownedBackup = backupFile;
    if (ownedBackup && path.dirname(ownedBackup) === path.join(root, 'instance/data/data/backups')) {
      await cleanup('isolated backup archive', () => unlink(ownedBackup));
    }
    if (socket) await cleanup('WebSocket', () => { socket!.terminate(); socket = undefined; });
    if (child && !childResult) {
      report.fixtureCleanup.forcedProcessStop = true;
      cleanupFailures.push(new Error('The production CLI required emergency termination during fixture cleanup.'));
      await cleanup('emergency child stop', async () => {
        child!.kill('SIGTERM');
        const stopped = await Promise.race([childClosed, delay(5000, undefined, { ref: false }).then(() => null)]);
        if (stopped === null) { child!.kill('SIGKILL'); await childClosed; }
      });
    }
    for (const [name, close] of [['source', () => source?.close()], ['local fixture', () => storage?.close()],
      ['next local fixture', () => nextStorage?.close()], ['first PostgreSQL fixture connections', () => database?.close()],
      ['next PostgreSQL fixture connections', () => nextDatabase?.close()]] satisfies [unknown, unknown][]) {
      await cleanup(name, close);
    }
    if (peerSchemaCreated) await cleanup('shared PostgreSQL peer before database drop', () => verifyPeerRetained('before isolated PostgreSQL database drop'));
    if (isolatedDatabaseCreated) {
      await cleanup('isolated PostgreSQL database', async () => {
        // Only the exact database acknowledged by our CREATE is owned. Never
        // terminate backends or drop a shared database to make cleanup pass.
        assert.notEqual(isolatedDatabaseName, report.isolatedPostgres!.maintenance.database);
        const deadline = Date.now() + 5000;
        let connections;
        for (;;) {
          connections = (await admin!.query('SELECT pid,backend_start::text AS started,state,application_name FROM pg_stat_activity WHERE datname=$1 ORDER BY pid', [isolatedDatabaseName])).rows;
          report.isolatedPostgres!.connectionsAfterFixtureClose = connections;
          if (connections.length === 0 || Date.now() >= deadline) break;
          await delay(50);
        }
        assert.deepEqual(connections, []);
        report.isolatedPostgres!.allConnectionsNaturallyClosed = true;
        const started = performance.now();
        const drop = report.isolatedPostgres!.drop = { startedAt: new Date().toISOString() } as { startedAt: string } & {
          observation?: { database: string; };
          failure?: ReturnType<typeof errorObservation>;
          finishedAt?: string;
          elapsedMilliseconds?: number;
          stateReadFailure?: ReturnType<typeof errorObservation>;
        };
        let dropRejected = false, dropError;
        try {
          drop.observation = { database: isolatedDatabaseName };
          await observeMaintenanceDdl(admin!, `DROP DATABASE ${quoteIdentifier(isolatedDatabaseName)}`,
            requireFixture(connectionString, 'lifecycle PostgreSQL connection'), report.isolatedPostgres!.maintenance.pid, drop.observation,
            () => { report.isolatedPostgres!.dropAcknowledged = true; });
        } catch (error) {
          dropRejected = true; dropError = error; drop.failure = errorObservation(error);
        } finally {
          drop.finishedAt = new Date().toISOString();
          drop.elapsedMilliseconds = performance.now() - started;
        }
        let remaining, stateReadRejected = false, stateReadError;
        try {
          remaining = (await admin!.query('SELECT datname,datconnlimit FROM pg_database WHERE datname=$1', [isolatedDatabaseName])).rows;
          report.isolatedPostgres!.remainingDatabases = remaining;
        } catch (error) {
          stateReadRejected = true; stateReadError = error; drop.stateReadFailure = errorObservation(error);
        }
        // A failed DDL stays failed even when its later catalog observation is
        // empty. Never replay an uncertain DROP or treat absence as its receipt.
        if (dropRejected) {
          if (stateReadRejected) throw new AggregateError([dropError, stateReadError], 'Owned PostgreSQL database drop and state observation failed.', { cause: dropError });
          throw dropError;
        }
        if (stateReadRejected) throw stateReadError;
        assert.deepEqual(remaining, []);
        report.isolatedPostgres!.dropped = true;
      });
    }
    if (peerSchemaCreated) {
      if (report.isolatedPostgres!.dropped) await cleanup('shared PostgreSQL peer after database drop', () => verifyPeerRetained('after isolated PostgreSQL database drop'));
      await cleanup('shared PostgreSQL peer schema', async () => {
        await admin!.query(`DROP SCHEMA ${quoteIdentifier(peerSchemaName)}`);
        const remaining = (await admin!.query('SELECT nspname FROM pg_namespace WHERE nspname=$1', [peerSchemaName])).rows;
        report.sharedPostgresPeer!.remainingSchemas = remaining;
        assert.deepEqual(remaining, []);
        report.sharedPostgresPeer!.dropped = true;
      });
    }
    if (admin) await cleanup('PostgreSQL maintenance connection', () => admin!.end());
    report.fixtureCleanup.processResult = childResult;
    const redact = (text: string) => {
      const connections = [childConnectionString, isolatedConnectionString, connectionString]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      let result = connections.reduce((value, secret) => value.replaceAll(secret, '[isolated PostgreSQL redacted]'), text);
      for (const secret of secrets) result = result.replaceAll(secret, '[credential-sha256:' + createHash('sha256').update(secret).digest('hex') + ']');
      return result;
    };
    // Collect any credential-bearing report fields before publishing process logs.
    try { filterEvidenceJson(report, secrets); }
    catch (error) { cleanupFailures.push((error as Error)); }
    for (const [name, text] of [['stdout.log', stdout], ['stderr.log', stderr]] satisfies [unknown, unknown][]) {
      try { await writeFile(path.join(root, name), redact(text)); }
      catch (error) { cleanupFailures.push((error as Error)); }
    }
    report.fixtureCleanup.failures = cleanupFailures.map(error => errorObservation(error));
    try { await writeFile(path.join(root, 'report.json'), redact(filterEvidenceJson(report, secrets))); }
    catch (error) { cleanupFailures.push((error as Error)); }
    if (cleanupFailures.length) throw new AggregateError([...(failed ? [failure] : []), ...cleanupFailures], 'Production lifecycle fixture cleanup failed.', { cause: failed ? failure : cleanupFailures[0] });
  }
  if (failed) throw failure;
}, { signal: t.signal }));
