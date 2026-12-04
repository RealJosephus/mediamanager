import { fixtureString, requireFixture } from '../helpers/required-fixture.ts';
import type { UserSnapshot } from '../../src/users/user-contracts.js';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresResult, PostgresRow } from '../../src/database/postgres-contracts.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';


import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createTestApplication } from '../helpers/application.ts';
import { DomainStore } from '../../src/database/domain-store.js';
import { UserService } from '../../src/users/user-service.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { StartupService } from '../../src/users/startup-service.js';
import { nativeGuid, wireGuid } from '../../src/users/native.js';
import { NamedConfigurationStore } from '../../src/core/named-configuration-store.js';
import { ServerConfigurationStore } from '../../src/core/server-configuration-store.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { recordCurrentOracleOnce } from '../helpers/current-oracle.ts';
import { projectStartupObservation, startupTables, type StartupObservation } from './startup-current-observations.mts';
import { localStateStorage } from '../helpers/local-state-storage.ts';

const fixture = new URL('./fixtures/startup/', import.meta.url);
export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const inputBytes = await fs.readFile(new URL('input.json', fixture)), input: typeof import('./fixtures/startup/input.json') = JSON.parse(inputBytes.toString('utf8'));
const enabled = { skip: !postgresTestConnectionString || !process.env.MEDIAMANAGER_JELLYFIN_DLL }, diskInputs: Array<{ name: string; system: string; network: string; expected: { disk: unknown; networkDisk: unknown } }> = [] as { name: string; system: string; network: string; expected: { disk: unknown; networkDisk: unknown; }; }[];
const currentStartup = (label = 'startup-current') => recordCurrentOracleOnce({ owner: import.meta.url, label,
  project: 'tests/http/fixtures/startup/current/Oracle.csproj', input: 'tests/http/fixtures/startup/input.json' });
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? JSON.rawJSON(entry.toString()) : entry, 2) + '\n';

test('current Startup MVC, user/configuration managers and EF repeat preserve public and persisted behavior', enabled, async () => {
  const { native } = await currentStartup(), { native: repeat } = await currentStartup('startup-current-repeat');
  for (const flag of ['actualController', 'actualBinding', 'actualAuthorizationHandlers', 'actualUserManager', 'actualEfSqlite', 'actualConfigurationManager']) assert.equal(native[flag], true);
  assert.equal(native.inputSha256, hash(inputBytes)); assert.equal(repeat.inputSha256, native.inputSha256);
  assert.deepEqual(native.results.map((row: { name: unknown }) => row.name), input.map(sample => sample.name));
  assert.deepEqual(repeat.results.map((row: { name: unknown }) => row.name), input.map(sample => sample.name));
  for (const sample of input) assert.deepEqual(await projectStartupObservation(repeat.results.find((row: { name: string }) => row.name === sample.name), sample, repeat.environmentUserName),
    await projectStartupObservation(native.results.find((row: { name: string }) => row.name === sample.name), sample, native.environmentUserName));
});

for (const sample of input) test(`postgres: native startup HTTP, rows, configuration and failure prefix: ${sample.name}`, enabled, async t => {
  const { native } = await currentStartup();
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'startup-http-'));
  const configuration = { ServerName: 'Initial', UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en',
    IsStartupWizardCompleted: Boolean(sample.completed) };
  const networkConfiguration = { EnableRemoteAccess: true, BaseUrl: '/media' };
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, store: DomainStore<PostgresDatabase>, startup: StartupService<UserSnapshot>, configurationStore: InstanceType<typeof ServerConfigurationStore>, namedConfiguration: InstanceType<typeof NamedConfigurationStore>, app: Awaited<ReturnType<typeof createTestApplication>>, storage: Awaited<ReturnType<typeof localStateStorage>>;
  const cleanup = [] as Array<() => Promise<PostgresResult<PostgresRow>>>, events: Array<{ name: string; userId: string; username: unknown }> = [] as { name: string; userId: string; username: unknown; }[], errors: Array<{ message: unknown; status: unknown; stack: unknown }> = [] as { message: unknown; status: unknown; stack: unknown; }[];
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    app?.beginClose(); await attempt(() => startup?.close()); await attempt(() => app?.drainRequests());
    await attempt(async () => { if (app?.server.listening) await new Promise<void>((resolve, reject) => app.server.close((error) => error ? reject(error) : resolve())); });
    for (const release of cleanup.reverse()) await attempt(release);
    await attempt(() => namedConfiguration?.close()); await attempt(() => configurationStore?.close()); await attempt(() => storage?.close()); await attempt(() => store?.close()); await attempt(() => dropPostgresTestDatabase(database));
    await attempt(async () => {
      for (const name of ['system.xml', 'network.xml']) await fs.chmod(path.join(root, name), 0o666);
      assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('startup-http-'));
      assert.equal(path.relative(path.toNamespacedPath(root), path.toNamespacedPath(await fs.realpath(root))), '');
      await fs.rm(root, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Startup test cleanup failed.');
  });
  await fs.writeFile(path.join(root, 'system.xml'), `<ServerConfiguration><ServerName>Initial</ServerName><UICulture>en-US</UICulture><MetadataCountryCode>US</MetadataCountryCode><PreferredMetadataLanguage>en</PreferredMetadataLanguage><IsStartupWizardCompleted>${Boolean(sample.completed)}</IsStartupWizardCompleted></ServerConfiguration>`);
  await fs.writeFile(path.join(root, 'network.xml'), '<NetworkConfiguration><EnableRemoteAccess>true</EnableRemoteAccess><BaseUrl>/media</BaseUrl></NetworkConfiguration>');
  database = await createPostgresTestDatabase(null, 'startup'); store = new DomainStore<PostgresDatabase>(database);
  const expected = native.results.find((row: { name: string }) => row.name === sample.name);
  for (const seed of sample.users ?? []) await database.insert('Users', expected.before.tables.Users.find((row: { Id: string }) => row.Id === nativeGuid(`e5100000-0000-0000-0000-${String(seed.index).padStart(12, '0')}`)));
  for (const table of startupTables.filter(name => name !== 'Users')) for (const row of expected.before.tables[table]) await database.insert(table, row);
  await database.resetSequences();
  const users = new UserService({ store, serverId: 'startup-http', isLocalNetwork: () => !sample.remote });
  for (const name of ['UserCreated', 'UserUpdated', 'UserPasswordChanged'] as const) users.on<typeof name>(name, (user) => {
    assert.ok(user, name + ' must carry the changed user');
    events.push({ name, userId: wireGuid(user.Id), username: user.Username });
    if (sample.fail === 'event-' + name) throw new Error('Controlled event failure');
  });
  if (['save-user', 'rename', 'password'].includes(sample.fail!)) {
    const table = sample.fail === 'save-user' ? 'AccessSchedules' : 'Users', event = sample.fail === 'save-user' ? 'DELETE' : 'UPDATE';
    const when = sample.fail === 'save-user' ? '' : ` WHEN (NEW."${sample.fail === 'rename' ? 'Username' : 'Password'}" IS DISTINCT FROM OLD."${sample.fail === 'rename' ? 'Username' : 'Password'}")`;
    await database.client.query(`CREATE FUNCTION "${database.schemaName}".fail_startup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled startup failure'; END $$`);
    cleanup.push(() => database.client.query(`DROP FUNCTION "${database.schemaName}".fail_startup()`));
    await database.client.query(`CREATE TRIGGER controlled_failure BEFORE ${event} ON "${table}" FOR EACH ROW${when} EXECUTE FUNCTION "${database.schemaName}".fail_startup()`);
    cleanup.push(() => database.client.query(`DROP TRIGGER controlled_failure ON "${table}"`));
  }
  if (sample.readOnlySystem) await fs.chmod(path.join(root, 'system.xml'), 0o444);
  if (sample.readOnlyNetwork) await fs.chmod(path.join(root, 'network.xml'), 0o444);
  storage = await localStateStorage(root);
  const programDataPath = path.join(root, 'data');
  configurationStore = new ServerConfigurationStore({ configuration, configurationDirectoryPath: root,
    applicationPaths: { programDataPath, defaultMetadataPath: path.join(programDataPath, 'metadata'),
      metadataPath: path.join(programDataPath, 'metadata'), cachePath: path.join(programDataPath, 'cache') },
    metadataFileSystem: storage.fileSystem });
  await configurationStore.initialize();
  namedConfiguration = new NamedConfigurationStore({ configurationDirectoryPath: root, loadedConfigurations: [['network', networkConfiguration]] });
  startup = new StartupService<UserSnapshot>({ users, get configuration() { return configurationStore.configuration; }, configurationStore, namedConfiguration });
  const authentication = new AuthenticationService({ store, users, serverId: 'startup-http', isLocalNetwork: () => !sample.remote });
  const authenticated = authentication.authorize.bind(authentication);
  authentication.authenticate = async request => ({
    ...authentication.read(request), IsAuthenticated: Boolean(sample.identity && sample.identity !== 'anonymous'), IsApiKey: sample.identity === 'api',
    IsAdministrator: ['admin', 'api'].includes(sample.identity ?? ''),
    UserId: sample.identity === 'api' ? '00000000000000000000000000000000' : wireGuid('e5100000-0000-0000-0000-000000000001'),
    User: ['user', 'admin'].includes(sample.identity ?? '') ? await users.getUser('e5100000-0000-0000-0000-000000000001') : null
  });
  authentication.authorize = (auth, options) => authenticated(auth, options);
  app = await createTestApplication({ get configuration() { return configurationStore.configuration; },
    authentication, startup, onError: error => errors.push({ message: failureProperty(error, 'message'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }) });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  let position = 0;
  async function snapshot(expectedState: { disk: unknown; networkDisk: unknown }) {
    const tables = await store.run(async (database) => Object.fromEntries(await Promise.all(startupTables.map(async table => [table, await database.rows(table)]))));
    diskInputs.push({ name: sample.name + ':' + position++, system: (await fs.readFile(path.join(root, 'system.xml'))).toString('base64'),
      network: (await fs.readFile(path.join(root, 'network.xml'))).toString('base64'), expected: { disk: expectedState.disk, networkDisk: expectedState.networkDisk } });
    return { tables, live: Object.fromEntries(['ServerName', 'UICulture', 'MetadataCountryCode', 'PreferredMetadataLanguage', 'IsStartupWizardCompleted']
      .map(name => [name, configurationStore.configuration[name]] as const)), networkLive: { ...networkConfiguration } };
  }
  const before = await snapshot(expected.before), observations: StartupObservation['observations'] = [];
  for (const [index, step] of (sample.steps ?? [sample]).entries()) {
    const body = 'body' in step && typeof step.body === 'string' ? step.body : undefined;
    const contentType = 'contentType' in step && typeof step.contentType === 'string' ? step.contentType : 'application/json';
    const response = await fetch(`http://127.0.0.1:${listeningPort(app.server)}` + fixtureString(step, 'path'), { method: step.method ?? 'GET',
      headers: { Accept: 'application/json', ...(body !== undefined && { 'Content-Type': contentType }) }, body });
    const text = await response.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    observations.push({ status: response.status, body: text, json, contentType: response.headers.get('content-type'),
      allow: response.headers.get('allow') ?? '', state: await snapshot(expected.observations[index].state) });
  }
  const actual = { name: sample.name, before, observations, events,
    after: requireFixture(observations.at(-1), 'final startup exchange').state };
  const projected = await projectStartupObservation(actual, sample, os.userInfo().username),
    contract = await projectStartupObservation(expected, sample, native.environmentUserName);
  await fs.writeFile(path.join(output, 'startup-' + sample.name + '.json'), json({ actual, projected, contract, errors }), { flag: 'wx' });
  assert.deepEqual(projected, contract);
});

test('actual native XML reader consumes every candidate startup snapshot and unchanged failure-prefix file', enabled, async () => {
  const root = path.join(path.resolve(validationOutputRoot()), 'startup-config-reader'); await fs.mkdir(root, { recursive: true });
  assert.equal(diskInputs.length, input.length + input.reduce((total, sample) => total + (sample.steps?.length ?? 1), 0));
  const manifest = path.join(root, 'input.json'); await fs.writeFile(manifest, json(diskInputs.map(({ expected, ...row }) => row)), { flag: 'wx' });
  await recordOracle({ project: fileURLToPath(new URL('./fixtures/startup/current/Oracle.csproj', import.meta.url)), output: path.join(root, 'oracle'),
    args: ['read-config', manifest, '{output}/native.json'] });
  const result = JSON.parse(await fs.readFile(path.join(root, 'oracle/native.json'), 'utf8'));
  assert.equal(result.actualNativeReader, true); assert.equal(result.manifestSha256, hash(await fs.readFile(manifest)));
  assert.deepEqual(result.rows, diskInputs.map(row => ({ name: row.name, ...row.expected })));
  await fs.writeFile(path.join(root, 'proof.json'), json({ snapshots: diskInputs.length, actualNativeReader: true, equal: true, fullInstanceVerified: false, phaseAcceptance: false }), { flag: 'wx' });
});
