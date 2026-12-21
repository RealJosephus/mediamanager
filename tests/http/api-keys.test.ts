import { testDouble } from '../helpers/test-double.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresResult, PostgresRow } from '../../src/database/postgres-contracts.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { DomainStore } from '../../src/database/domain-store.js';
import { AuthenticationService, ApiKeyService } from '../../src/users/index.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';
import { normalizeKeyRows, projectKeyObservation } from './api-keys-current-observations.ts';
import { currentApiKeys, input } from './api-keys-current.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];
const enabled = { skip: !postgresTestConnectionString };
const stringify = (value: unknown) => JSON.stringify(value, (_, entry) => typeof entry === 'bigint' ? JSON.rawJSON(entry.toString()) : entry, 2) + '\n';

test('API-key recording binds actual MVC, manager, EF SQLite and independent repeated observations', async () => {
  const { native, repeat: repeated, report } = await currentApiKeys();
  assert.equal(report.nativeExecutionRecorded, true);
  assert.deepEqual(repeated.results.map(projectKeyObservation), native.results.map(projectKeyObservation));
  assert.deepEqual(native.results.map((row: { name: unknown }) => row.name), input.map(row => row.name));
});

for (const sample of input) test('postgres: native API-key HTTP, state and failure prefix: ' + sample.name, enabled, async t => {
  const { native } = await currentApiKeys();
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, store: DomainStore<PostgresDatabase>, apiKeys: InstanceType<typeof ApiKeyService>, app: Awaited<ReturnType<typeof createTestApplication>>;
  const releases = [] as Array<() => Promise<PostgresResult<PostgresRow>>>, calls: Array<{ method: string; arguments: unknown }> = [], errors: unknown[] = [];
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    app?.beginClose(); await attempt(() => apiKeys?.close()); await attempt(() => app?.drainRequests());
    await attempt(async () => { if (app?.server.listening) await new Promise<void>((resolve, reject) => app.server.close((error) => error ? reject(error) : resolve())); });
    for (const release of releases.reverse()) await attempt(release);
    await attempt(() => store?.close()); await attempt(() => dropPostgresTestDatabase(database));
    if (failures.length) throw new AggregateError(failures, 'API-key HTTP cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'api_keys'); store = new DomainStore<PostgresDatabase>(database);
  const expected = native.results.find((row: { name: string }) => row.name === sample.name);
  for (const row of expected.before) await database.insert('ApiKeys', row);
  await database.resetSequences(); apiKeys = new ApiKeyService({ store });
  const list = apiKeys.list.bind(apiKeys), create = apiKeys.create.bind(apiKeys), revoke = apiKeys.revoke.bind(apiKeys);
  apiKeys.list = () => { calls.push({ method: 'GetApiKeys', arguments: [] }); return list(); };
  apiKeys.create = (...args) => { calls.push({ method: 'CreateApiKey', arguments: args }); return create(...args); };
  apiKeys.revoke = (...args) => { calls.push({ method: 'DeleteApiKey', arguments: args }); return revoke(...args); };
  if (sample.fail) {
    await database.client.query(`CREATE FUNCTION "${database.schemaName}".fail_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled database failure'; END $$`);
    releases.push(() => database.client.query(`DROP FUNCTION "${database.schemaName}".fail_key()`));
    await database.client.query(`CREATE TRIGGER controlled_failure BEFORE ${sample.fail === 'delete' ? 'DELETE' : 'INSERT'} ON "ApiKeys" FOR EACH ROW EXECUTE FUNCTION "${database.schemaName}".fail_key()`);
    releases.push(() => database.client.query('DROP TRIGGER controlled_failure ON "ApiKeys"'));
  }
  const authentication = new AuthenticationService({ store, users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'api-key-http' });
  authentication.authenticate = async request => {
    const identity = sample.identity ?? 'admin';
    const admin = identity === 'admin';
    const account = admin || identity === 'regular';
    const id = 'a4d20000000000000000000000000001';
    return fixtureAuthentication(authentication, request, {
      IsAuthenticated: identity !== 'anonymous', IsAdministrator: admin || identity === 'api', IsApiKey: identity === 'api',
      ...(account && { UserId: id, User: { Id: id, Policy: { IsAdministrator: admin, IsDisabled: false } } }),
    });
  };
  app = await createTestApplication({ configuration: { IsStartupWizardCompleted: true }, authentication, apiKeys, onError: error => errors.push(failureProperty(error, 'message')) });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const snapshots = () => store.run(database => database.rows('ApiKeys'));
  const initialActual = { name: sample.name, before: await snapshots(), observations: [] as Array<{ status: (Awaited<ReturnType<typeof fetch>>)['status']; body: string; json: unknown; contentType: string | null; allow: string; state: Awaited<ReturnType<typeof snapshots>>; started: string; completed: string }>, calls };
  const actual: typeof initialActual & { after?: Awaited<ReturnType<typeof snapshots>> } = initialActual;
  assert.deepEqual(normalizeKeyRows(actual.before), normalizeKeyRows(expected.before));
  for (const step of sample.steps ?? [sample]) {
    let route = step.path;
    const generated = (step as ObservationVariants<typeof step>).generated;
    if (generated !== undefined) {
      let token = (await snapshots())[generated].AccessToken;
      if ((step as ObservationVariants<typeof step>).uppercase) token = token.toUpperCase(); route = route.replace('{key}', token);
    }
    const started = new Date().toISOString();
    const response = await fetch(`http://127.0.0.1:${listeningPort(app.server)}${route}`, { method: step.method ?? 'GET',
      headers: { Accept: (step as ObservationVariants<typeof step>).accept ?? 'application/json', ...((step as ObservationVariants<typeof step>).body !== undefined && { 'Content-Type': (step as ObservationVariants<typeof step>).contentType ?? 'application/json' }) },
      ...((step as ObservationVariants<typeof step>).body !== undefined && { body: (step as ObservationVariants<typeof step>).body }) });
    const body = await response.text(), completed = new Date().toISOString(); let json = null; try { json = JSON.parse(body); } catch { }
    actual.observations.push({ status: response.status, body, json, contentType: response.headers.get('content-type'), allow: response.headers.get('allow') ?? '', state: await snapshots(), started, completed });
  }
  actual.after = actual.observations.at(-1)!.state;
  const projected = projectKeyObservation({ ...actual, after: actual.after! }), contract = projectKeyObservation(expected);
  await fs.writeFile(path.join(validationOutputRoot(), 'api-key-' + sample.name + '.json'), stringify({ actual, projected, contract, errors }), { flag: 'wx' });
  assert.deepEqual(projected, contract);
});
