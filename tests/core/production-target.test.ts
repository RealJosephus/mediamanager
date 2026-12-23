import { fixtureField, fixtureObject, fixtureString, fixtureValue } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { transferDatabase } from '../../src/migration/database-transfer.js';
import { discoverInstanceState } from '../../src/migration/instance-state.js';
import { readProductionTarget } from '../../src/production-target.js';
import { nativeGuid } from '../../src/users/native.js';
import { currentNativeSqliteInputs } from '../../tools/validation/current-native-sqlite-inputs.ts';
import { validationExecutable, validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite'];
const enabled = process.env.MEDIAMANAGER_TEST_POSTGRES && process.env.MEDIAMANAGER_TEST_CURRENT_NATIVE_SQLITE;
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(enabled) });
const sourceUrlName = 'PRODUCTION_TARGET_TEST_POSTGRES';
const helper = fileURLToPath(new URL('../helpers/production-target-process.ts', import.meta.url));
const publisher = fileURLToPath(new URL('../../tools/publish-target.ts', import.meta.url));

function launch(script: string, args: string[], environment: { [x: string]: string | undefined; JELLYFIN_FFMPEG: string; TMPDIR: string; TMP: string; TEMP: string; }, ipc = false) {
  const child = spawn(process.execPath, [script, ...args], { env: environment, windowsHide: true, timeout: 120000,
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout!.on('data', bytes => { stdout += bytes; }); child.stderr!.on('data', bytes => { stderr += bytes; });
  child.on('error', error => { stderr += error.message; });
  const closed = new Promise<{ code: null | number; signal: null | string; stdout: string; stderr: string }>(resolve => child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
  const next = () => Promise.race([once(child, 'message').then(([value]) => value),
    closed.then(result => { throw new Error('Target process exited before its message: ' + result.stderr); })]);
  return { child, closed, next, async stop() {
    if (child.exitCode === null && child.signalCode === null && child.connected) child.send({ type: 'close' });
    return closed;
  } };
}

test('verified target publication preserves active HTTP writers and cold PostgreSQL and configuration state', {
  skip: !enabled, timeout: 300000,
}, async t => discovery.run(async () => {
  const root = path.join(validationOutputRoot(), 'production-target-' + randomUUID()); await mkdir(root);
  const temporary = path.join(root, 'temporary'); await mkdir(temporary);
  const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
  const sourceEnvironmentName = process.platform === 'win32' ? sourceUrlName.toLowerCase() : sourceUrlName;
  const targetEnvironmentName = process.platform === 'win32' ? 'mediamanager_target' : 'MEDIAMANAGER_TARGET';
  const environment = { ...process.env, [sourceEnvironmentName]: connectionString,
    JELLYFIN_FFMPEG: validationExecutable('ffmpeg'), TMPDIR: temporary, TMP: temporary, TEMP: temporary };
  for (const name of ['MEDIAMANAGER_TARGET', 'MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES', 'MEDIAMANAGER_POSTGRES_SCHEMA',
    'MEDIAMANAGER_STORAGE']) delete environment[name];
  const currentFile = path.join(root, 'current.json'), proposal = path.join(root, 'proposal.json');
  const databases: PostgresDatabase[] = [], processes = [], tokens: string[] = [];
  const initialReport = { publications: [] as Array<Awaited<(ReturnType<typeof launch>)['closed']>>, processes: [] as Array<Awaited<Promise<unknown>>>, observedSelections: [] as Array<(Awaited<ReturnType<typeof readProductionTarget>>)['postgresSchema']>, requests: [] as Array<{ status: number; contentType: string | null; text: string; body: unknown; request?: object; pid: number | undefined; schema: unknown; route: string; method: string; }>, persistedUsers: [] as Array<{ stage: string; schema: string; userId: unknown; value: {}; }>, cleanup: {},
    fullInstanceVerified: false, productionScaleVerified: false };
  const report: typeof initialReport & {
    input?: { inputs: unknown[]; mountContract: unknown };
    protectedInputsUnchanged?: boolean;
    activeWriterAndColdStateVerified?: boolean;
    failure?: unknown;
    cleanupErrors?: unknown;
  } = initialReport;
  let source: InstanceType<typeof SqliteDatabase> | undefined, failure, failed = false, firstProcess: Awaited<ReturnType<typeof start>>['worker'];
  const publish = async (target: unknown) => {
    await writeFile(proposal, JSON.stringify(target));
    const worker = launch(publisher, ['--source', proposal, '--output', currentFile], environment); processes.push(worker);
    const result = await worker.closed; report.publications.push(result);
    assert.equal(result.stdout.includes(connectionString!), false); assert.equal(result.stderr.includes(connectionString!), false);
    return result;
  };
  const start = async () => {
    const worker = launch(helper, [], { ...environment, [targetEnvironmentName]: currentFile }, true); processes.push(worker);
    const ready = await worker.next(); assert.equal(ready.type, 'ready'); report.processes.push(ready);
    return { worker, ready };
  };
  const call = async (active: { ready: { port?: unknown; schema?: unknown; }; worker?: undefined | { child: { pid: undefined | number; }; } | ReturnType<typeof launch> }, targetIndex: number, route: string, { method = 'GET', body }: { method?: string; body?: object } = {}) => {
    const response = await fetch(`http://127.0.0.1:${active.ready.port}${route}`, { method,
      headers: { 'X-Emby-Token': tokens[targetIndex], Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) });
    const text = await response.text();
    let value: unknown = null;
    if (text) try { value = JSON.parse(text); } catch { value = text; }
    const observation = { pid: active.worker!.child.pid, schema: active.ready.schema, route, method,
      ...(body === undefined ? {} : { request: body }), status: response.status,
      contentType: response.headers.get('content-type'), text, body: value };
    report.requests.push(observation);
    return observation;
  };
  const persistedUser = async (targetIndex: number, id: unknown, stage: string) => {
    const database = databases[targetIndex], key = nativeGuid(id);
    const value: Partial<Record<string, import('../../src/database/postgres-contracts.js').PostgresRow[]>> = {};
    for (const table of ['Users', 'Permissions', 'Preferences', 'AccessSchedules']) {
      value[table] = await database.rows(table, { where: { [table === 'Users' ? 'Id' : 'UserId']: key } });
    }
    report.persistedUsers.push({ stage, schema: database.schemaName, userId: id, value });
    return value;
  };
  const createUser = async (active: Awaited<ReturnType<typeof start>>, targetIndex: number, name: string) => {
    const created = await call(active, targetIndex, '/Users/New', { method: 'POST', body: { Name: name } });
    assert.equal(created.status, 200, created.text);
    assert.equal(fixtureValue(created.body, "Name"), name); assert.equal(fixtureValue(created.body, "ServerId"), active.ready.serverId);
    const configuration = { ...fixtureObject(created.body, 'Configuration'), AudioLanguagePreference: 'jpn', SubtitleLanguagePreference: 'zho',
      SubtitleMode: 'Always', RememberAudioSelections: false, EnableNextEpisodeAutoPlay: false,
      OrderedViews: ['11111111111111111111111111111111', '22222222222222222222222222222222'] };
    const saved = await call(active, targetIndex, `/Users/${fixtureValue(created.body, "Id")}/Configuration`, { method: 'POST', body: configuration });
    assert.equal(saved.status, 204); assert.equal(saved.text, '');
    const current = await call(active, targetIndex, `/Users/${fixtureValue(created.body, "Id")}`);
    assert.equal(current.status, 200); assert.deepEqual(fixtureValue(current.body, "Configuration"), configuration);
    const persisted = await persistedUser(targetIndex, fixtureString(created.body, 'Id'), 'created');
    assert.equal(persisted.Users!.length, 1); assert.equal(persisted.Users![0].Username, name);
    assert.equal(persisted.Users![0].AudioLanguagePreference, 'jpn');
    assert.equal(persisted.Users![0].SubtitleLanguagePreference, 'zho');
    assert.equal(persisted.Users![0].RememberAudioSelections, false);
    return { dto: fixtureObject(current.body), persisted };
  };
  const saveServerName = async (active: Awaited<ReturnType<typeof start>>, targetIndex: number, name: string) => {
    const current = await call(active, targetIndex, '/System/Configuration');
    assert.equal(current.status, 200);
    const saved = await call(active, targetIndex, '/System/Configuration', { method: 'POST', body: { ...fixtureObject(current.body), ServerName: name } });
    assert.equal(saved.status, 204); assert.equal(saved.text, '');
    const selected = await call(active, targetIndex, '/System/Configuration');
    assert.equal(selected.status, 200); assert.equal(fixtureValue(selected.body, "ServerName"), name);
    return selected.body;
  };
  try {
    const supplied = await currentNativeSqliteInputs(), sourceFile = path.join(root, 'source.db');
    report.input = { inputs: supplied.inputs, mountContract: supplied.receipt.mountContract };
    await copyFile(supplied.filename, sourceFile); source = new SqliteDatabase(sourceFile, { requireMigrationHistory: true });
    const targets: Array<{ instancePath: string; postgresSchema: string; storageConfigurationPath: string; postgresUrlEnvironment: string }> = [] as { instancePath: string; postgresSchema: string; storageConfigurationPath: string; postgresUrlEnvironment: string; }[];
    for (const [index, suffix] of ['a', 'b'].entries()) {
      const instance = path.join(root, 'instance-' + suffix), serverId = String(index + 1).repeat(32);
      await mkdir(path.join(instance, 'config'), { recursive: true }); await mkdir(path.join(instance, 'data', 'data'), { recursive: true });
      for (const relative of ['cache', 'log', 'data/metadata']) await mkdir(path.join(instance, relative), { recursive: true });
      await writeFile(path.join(instance, 'data', 'data', 'device.txt'), serverId);
      await writeFile(path.join(instance, 'config', 'system.xml'), '<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted></ServerConfiguration>');
      await writeFile(path.join(instance, 'config', 'network.xml'), '<NetworkConfiguration><InternalHttpPort>0</InternalHttpPort><InternalHttpsPort>8920</InternalHttpsPort><EnableHttps>false</EnableHttps><AutoDiscovery>false</AutoDiscovery><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>');
      const storage = path.join(root, 'storage-' + suffix + '.json');
      await writeFile(storage, JSON.stringify({ instances: [], mounts: [], prefixes: [] }));
      await source.snapshot(path.join(instance, 'data', 'data', 'jellyfin.db'));
      const instanceState = await discoverInstanceState({ instanceRoot: instance });
      const database = await createPostgresTestDatabase(null, 'target_' + suffix); databases.push(database);
      await transferDatabase(source, database, { instanceBinding: { serverId, originIdentityDigest: instanceState.identity.digest }, portableMountContract: { mounts: [] } });
      const token = randomUUID().replaceAll('-', ''); tokens.push(token);
      await database.insert('ApiKeys', { Name: 'Production target ' + suffix, AccessToken: token,
        DateCreated: '2026-10-26 00:00:00', DateLastActivity: '0001-01-01 00:00:00' });
      targets.push({ instancePath: instance, postgresSchema: database.schemaName, storageConfigurationPath: storage, postgresUrlEnvironment: sourceUrlName });
    }
    source.close(); source = undefined;
    const initialPublication = await publish(targets[0]);
    assert.equal(initialPublication.code, 0, initialPublication.stderr); assert.deepEqual(await readProductionTarget(currentFile), targets[0]);
    const originalSelection = await readFile(currentFile);
    const duplicateFile = path.join(root, 'duplicate-storage.json');
    const mount = { path: '/library', instanceId: 'local-test', root: '/', capabilities: {} };
    for (const duplicate of ['/library', '//library/']) {
      await writeFile(duplicateFile, JSON.stringify({ instances: [{ id: mount.instanceId, type: 'local', config: { root } }],
        mounts: [mount, { ...mount, path: duplicate }], prefixes: [] }));
      const rejected = await publish({ ...targets[1], storageConfigurationPath: duplicateFile });
      assert.equal(rejected.code, 1);
      assert.match(rejected.stderr, /virtual mount path already exists/iu);
      assert.deepEqual(await readFile(currentFile), originalSelection);
    }
    const ignored = { identityRoot: '/incoming', accessRoot: 'relative', style: 'posix', returnAccess: 'Local' };
    const explicit = path.join(root, 'invalid-ignore.json');
    const implicit = path.join(targets[1].instancePath, 'data', 'plugins', 'node', 'storage.json');
    await mkdir(path.dirname(implicit), { recursive: true });
    await writeFile(explicit, JSON.stringify({ instances: [], mounts: [], prefixes: [], ignorePrefixes: [ignored] }));
    await writeFile(implicit, JSON.stringify({ instances: [], mounts: [] }));
    for (const [storageConfigurationPath, reason] of [[explicit, /absolute/iu], [null, /prefixes arrays/iu]] satisfies [unknown, unknown][]) {
      const candidate = { ...targets[1], storageConfigurationPath };
      const rejected = await publish(candidate);
      assert.equal(rejected.code, 1);
      assert.match(rejected.stderr, reason);
      assert.deepEqual(await readFile(currentFile), originalSelection);
      const invalid = launch(helper, [], { ...environment, [targetEnvironmentName]: proposal }, true);
      processes.push(invalid);
      const failedStart = await invalid.next();
      assert.equal(failedStart.type, 'failure');
      assert.match(failedStart.message, reason);
      assert.equal((await invalid.closed).code, 1);
    }
    const requestedRoot = path.join(root, 'created-only-at-startup');
    const requestedMount = { ...mount, capabilities: { create: true } };
    const definition = <Value>(type: Value, config: unknown) => ({ instances: [{ id: mount.instanceId, type, config }],
      mounts: [requestedMount], prefixes: [] });
    const locked = definition('webdav', { baseUrl: 'https://example.invalid/', username: 'test', capabilities: { create: true } });
    Object.assign(locked.instances[0], { credentials: { password: 'unreadable' } });
    await writeFile(explicit, JSON.stringify(locked));
    const unavailable = await publish({ ...targets[1], storageConfigurationPath: explicit });
    assert.equal(unavailable.code, 1);
    assert.match(unavailable.stderr, /writable mount.*unavailable/iu);
    assert.deepEqual(await readFile(currentFile), originalSelection);
    for (const [type, config, storageConfigurationPath] of [
      ['local', { root, writable: false }, explicit], ['local', { root }, null],
      ['http', {}, explicit], ['webdav', { baseUrl: 'https://example.invalid/', capabilities: { replace: true } }, explicit],
      ['alist', { baseUrl: 'https://example.invalid/' }, explicit],
    ] satisfies [unknown, unknown, unknown][]) {
      await writeFile(storageConfigurationPath ?? implicit, JSON.stringify(definition(type, config)));
      const rejected = await publish({ ...targets[1], storageConfigurationPath });
      assert.equal(rejected.code, 1, rejected.stderr);
      assert.match(rejected.stderr, /capability create cannot exceed/iu);
      assert.deepEqual(await readFile(currentFile), originalSelection);
      if (storageConfigurationPath === null) {
        const invalid = launch(helper, [], { ...environment, [targetEnvironmentName]: proposal }, true);
        processes.push(invalid);
        const failedStart = await invalid.next();
        assert.equal(failedStart.type, 'failure'); assert.match(failedStart.message, /capability create cannot exceed/iu);
        assert.equal((await invalid.closed).code, 1);
      }
    }
    await writeFile(explicit, JSON.stringify(definition('local', { root: requestedRoot, createRoot: true, writable: true })));
    const allowed = await publish({ ...targets[1], storageConfigurationPath: explicit });
    assert.equal(allowed.code, 0, allowed.stderr);
    await assert.rejects(stat(requestedRoot), { code: 'ENOENT' });
    assert.equal((await publish(targets[0])).code, 0);
    const started = await start(); firstProcess = started.worker;
    assert.equal(started.ready.schema, targets[0].postgresSchema); assert.equal(started.ready.instancePath, targets[0].instancePath);
    assert.equal(started.ready.serverId, '1'.repeat(32));
    const ping = await fetch(`http://127.0.0.1:${started.ready.port}/System/Ping`, { signal: AbortSignal.timeout(10000) });
    assert.equal(ping.status, 200); await ping.body?.cancel();
    const firstUser = await createUser(started, 0, 'Target A before replacement');
    await saveServerName(started, 0, 'Target A before replacement');
    const before = await readFile(currentFile);
    assert.equal((await publish({ ...targets[1], instancePath: targets[0].instancePath })).code, 1);
    assert.deepEqual(await readFile(currentFile), before, 'Failed binding verification must retain the published choice.');
    const badStorage = path.join(root, 'invalid-storage.json'); await writeFile(badStorage, '{"prefixes":[],"mounts":[]}');
    assert.equal((await publish({ ...targets[1], storageConfigurationPath: badStorage })).code, 1);
    assert.deepEqual(await readFile(currentFile), before, 'Invalid storage structure must retain the published choice.');
    let publishing = true;
    const published = publish(targets[1]).finally(() => { publishing = false; });
    while (publishing) {
      const observed = await readProductionTarget(currentFile);
      assert.ok(targets.some(target => Object.entries(target).every(([name, value]) => fixtureField(observed, name) === value)));
      report.observedSelections.push(observed.postgresSchema); await delay(1);
    }
    const replacement = await published;
    assert.equal(replacement.code, 0, replacement.stderr); assert.deepEqual(await readProductionTarget(currentFile), targets[1]);
    const inspect = firstProcess.next(); firstProcess.child.send({ type: 'inspect' });
    assert.deepEqual(await inspect, started.ready, 'Publication must not change an existing runtime owner.');
    const retainedUser = await createUser(started, 0, 'Target A after replacement');
    const retainedConfiguration = await saveServerName(started, 0, 'Target A remains active after replacement');
    assert.deepEqual(await persistedUser(1, fixtureValue(firstUser.dto!, "Id"), 'replacement-not-started'),
      { Users: [], Permissions: [], Preferences: [], AccessSchedules: [] });
    assert.deepEqual(await persistedUser(1, fixtureValue(retainedUser.dto!, "Id"), 'replacement-not-started'),
      { Users: [], Permissions: [], Preferences: [], AccessSchedules: [] });
    const firstClosed = firstProcess.next(); const firstExit = firstProcess.stop();
    assert.equal((await firstClosed).listenersClosed, true); assert.equal((await firstExit).code, 0);
    const deviceFile = path.join(targets[1].instancePath, 'data', 'data', 'device.txt');
    await writeFile(deviceFile, '3'.repeat(32));
    const changed = launch(helper, [], { ...environment, [targetEnvironmentName]: currentFile }, true); processes.push(changed);
    assert.equal((await changed.next()).type, 'failure'); assert.equal((await changed.closed).code, 1);
    assert.deepEqual(await readProductionTarget(currentFile), targets[1], 'Startup failure must retain the selected target.');
    await writeFile(deviceFile, '2'.repeat(32));
    const next = await start();
    assert.equal(next.ready.schema, targets[1].postgresSchema); assert.equal(next.ready.instancePath, targets[1].instancePath);
    assert.equal(next.ready.serverId, '2'.repeat(32));
    for (const user of [firstUser, retainedUser]) {
      const missing = await call(next, 1, '/Users/' + fixtureString(user.dto, 'Id'));
      assert.equal(missing.status, 404);
    }
    const secondUser = await createUser(next, 1, 'Target B independent user');
    const secondConfiguration = await saveServerName(next, 1, 'Target B independent configuration');
    const closed = next.worker.next(), exited = next.worker.stop();
    assert.equal((await closed).listenersClosed, true); assert.equal((await exited).code, 0);
    assert.equal((await publish(targets[0])).code, 0, 'The selected target must remain publishable after its own runtime writes.');
    const restored = await start();
    assert.equal(restored.ready.schema, targets[0].postgresSchema); assert.equal(restored.ready.serverId, '1'.repeat(32));
    for (const user of [firstUser, retainedUser]) {
      const current = await call(restored, 0, '/Users/' + fixtureString(user.dto, 'Id'));
      assert.equal(current.status, 200); assert.deepEqual(current.body, user.dto);
      assert.deepEqual(await persistedUser(0, fixtureValue(user.dto!, "Id"), 'target-a-cold'), user.persisted);
    }
    const coldConfiguration = await call(restored, 0, '/System/Configuration');
    assert.equal(coldConfiguration.status, 200); assert.deepEqual(coldConfiguration.body, retainedConfiguration);
    assert.equal((await call(restored, 0, '/Users/' + fixtureString(secondUser.dto, 'Id'))).status, 404);
    assert.deepEqual(await persistedUser(0, fixtureValue(secondUser.dto!, "Id"), 'target-a-cold'),
      { Users: [], Permissions: [], Preferences: [], AccessSchedules: [] });
    const restoredClosed = restored.worker.next(), restoredExit = restored.worker.stop();
    assert.equal((await restoredClosed).listenersClosed, true); assert.equal((await restoredExit).code, 0);
    assert.equal((await publish(targets[1])).code, 0);
    const secondCold = await start();
    assert.equal(secondCold.ready.schema, targets[1].postgresSchema); assert.equal(secondCold.ready.serverId, '2'.repeat(32));
    const secondCurrent = await call(secondCold, 1, '/Users/' + fixtureString(secondUser.dto, 'Id'));
    assert.equal(secondCurrent.status, 200); assert.deepEqual(secondCurrent.body, secondUser.dto);
    assert.deepEqual(await persistedUser(1, fixtureValue(secondUser.dto!, "Id"), 'target-b-cold'), secondUser.persisted);
    const secondColdConfiguration = await call(secondCold, 1, '/System/Configuration');
    assert.equal(secondColdConfiguration.status, 200); assert.deepEqual(secondColdConfiguration.body, secondConfiguration);
    const secondColdClosed = secondCold.worker.next(), secondColdExit = secondCold.worker.stop();
    assert.equal((await secondColdClosed).listenersClosed, true); assert.equal((await secondColdExit).code, 0);
    await writeFile(currentFile, '{');
    const invalid = launch(helper, [], { ...environment, [targetEnvironmentName]: currentFile }, true); processes.push(invalid);
    assert.equal((await invalid.next()).type, 'failure'); assert.equal((await invalid.closed).code, 1);
    assert.equal((await readFile(currentFile, 'utf8')), '{', 'An invalid current target must fail without choosing an earlier schema.');
    assert.ok(!(await readdir(root)).some(name => /^\.current\.json\..*\.tmp$/u.test(name)));
    assert.deepEqual((await currentNativeSqliteInputs()).inputs, supplied.inputs);
    report.protectedInputsUnchanged = true;
    report.activeWriterAndColdStateVerified = true;
  } catch (error) { failure = error; failed = true; }
  finally {
    const errors = [];
    for (const worker of processes) try { const result = await worker.stop(); report.processes.push(result); } catch (error) { errors.push(error); }
    try { source?.close(); } catch (error) { errors.push(error); }
    let schemasRemoved = 0;
    for (const database of databases) try { await dropPostgresTestDatabase(database); schemasRemoved++; } catch (error) { errors.push(error); }
    report.cleanup = { processesClosed: processes.every(worker => worker.child.exitCode !== null || worker.child.signalCode !== null),
      schemasRemoved: schemasRemoved === databases.length };
    report.failure = failed ? failureProperty(failure, 'stack') ?? String(failure) : null;
    report.cleanupErrors = errors.map(error => failureProperty(error, 'stack') ?? String(error));
    const serialized = JSON.stringify(report, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2)
      .replaceAll(connectionString!, '[isolated PostgreSQL redacted]');
    try { await writeFile(path.join(root, 'report.json'), serialized + '\n'); } catch (error) { errors.push(error); }
    t.diagnostic(JSON.stringify(report.cleanup));
    if (errors.length) throw new AggregateError([...(failed ? [failure] : []), ...errors], 'Production target verification or cleanup failed.');
  }
  if (failed) throw failure;
}, { signal: t.signal }));
