import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import type { PostgresResult, PostgresRow } from '../../src/database/postgres-contracts.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createTestApplication } from '../helpers/application.ts';
import { DomainStore } from '../../src/database/domain-store.js';
import { DisplayPreferencesService } from '../../src/users/display-preferences-service.js';
import { nativeGuid } from '../../src/users/native.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString, postgresTestRow } from '../database/postgres-fixture.ts';
import { preferenceTables, projectPreferenceObservation } from './fixtures/display-preferences/observations.mts';
import { captureDisplayPreferences, captureDisplayPreferenceSnapshot, currentPreferenceInputsAvailable } from './fixtures/display-preferences-current/capture.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'nativeInstance', 'postgres'];
const input: typeof import('./fixtures/display-preferences-current/input.json') = JSON.parse(await fs.readFile(new URL('./fixtures/display-preferences-current/input.json', import.meta.url), 'utf8'));
const enabled = { skip: !postgresTestConnectionString || !currentPreferenceInputsAvailable, timeout: 300000 };

test('display preference fixture binds actual MVC, manager, EF SQLite and independent repeated observations', enabled, async () => {
  const http = await captureDisplayPreferences(), snapshot = await captureDisplayPreferenceSnapshot();
  for (const observation of [http, snapshot]) {
    assert.equal(observation!.report.phaseAcceptance, true); assert.equal(observation!.report.releaseAcceptance, false);
    assert.equal(observation!.report.historicalRecordingReused, false); assert.equal(observation!.report.independentRepeatMatched, true);
    assert.equal(observation!.report.captures.length, 2);
    assert.ok(Object.values(observation!.report.cleanup).every(value => value === true));
    assert.ok(observation!.report.captures.every((row) => fixtureValue(row, "inputsStable") && fixtureValue(row, "receipt", "passed")));
  }
  assert.deepEqual(http!.native.observation.results.map((row: { name: unknown }) => row.name), input.map(row => row.name));
  assert.equal(snapshot!.native.observation.mutationBeforeItemLookup, true);
});

for (const sample of input) test(`postgres: actual native display preferences HTTP and committed rows: ${sample.name}`, enabled, async t => {
  const { native } = await captureDisplayPreferences();
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, store: DomainStore<PostgresDatabase>, service: InstanceType<typeof DisplayPreferencesService>, app: Awaited<ReturnType<typeof createTestApplication>>;
  const cleanup = [] as Array<() => Promise<PostgresResult<PostgresRow>>>, errors: Array<{ message: unknown; code: unknown }> = [] as { message: unknown; code: unknown; }[];
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    app?.beginClose(); await attempt(() => service?.close()); await attempt(() => app?.drainRequests());
    await attempt(async () => { if (app?.server.listening) await new Promise<void>((resolve, reject) => app.server.close((error) => error ? reject(error) : resolve())); });
    for (const release of cleanup.reverse()) await attempt(release);
    await attempt(() => store?.close()); await attempt(() => dropPostgresTestDatabase(database));
    if (failures.length) throw new AggregateError(failures, 'Display preference test cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'display_prefs'); store = new DomainStore<PostgresDatabase>(database);
  for (const index of [1, 2]) await database.insert('Users', postgresTestRow('Users', {
    Id: nativeGuid(`df100000000000000000${String(index).padStart(12, '0')}`), Username: 'User' + index, NormalizedUsername: 'USER' + index,
    AuthenticationProviderId: 'provider', PasswordResetProviderId: 'reset'
  }));
  const expected = native.observation.results.find((row: { name: string }) => row.name === sample.name);
  for (const table of preferenceTables) for (const row of expected.before[table]) await database.insert(table, row);
  await database.resetSequences();
  if (sample.fail) {
    const [table, event] = ({ 'custom-insert': ['CustomItemDisplayPreferences', 'INSERT'], 'custom-delete': ['CustomItemDisplayPreferences', 'DELETE'],
      'item-update': ['ItemDisplayPreferences', 'UPDATE'], 'display-update': ['DisplayPreferences', 'UPDATE'], 'home-insert': ['HomeSection', 'INSERT'] })[sample.fail] ?? ['DisplayPreferences', 'INSERT'];
    await database.client.query(`CREATE FUNCTION "${database.schemaName}".fail_preferences() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled database failure'; END $$`);
    cleanup.push(() => database.client.query(`DROP FUNCTION "${database.schemaName}".fail_preferences()`));
    await database.client.query(`CREATE TRIGGER controlled_failure BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${database.schemaName}".fail_preferences()`);
    cleanup.push(() => database.client.query(`DROP TRIGGER controlled_failure ON "${table}"`));
  }
  service = new DisplayPreferencesService(testDouble<NonNullable<ConstructorParameters<typeof DisplayPreferencesService>[0]>>({ store, onError: (error: { message: unknown; code: unknown; }) => errors.push(error) }));
  const userId = 'df100000000000000000000000000001';
  const authentication = {
    read: () => ({}), authenticate: async () => ({ IsAuthenticated: !sample.anonymous, IsApiKey: Boolean(sample.apiKey), IsAdministrator: !sample.regular,
      UserId: sample.apiKey ? undefined : userId }),
    authorize: (auth: { IsAuthenticated: unknown }) => { if (!auth.IsAuthenticated) throw Object.assign(new Error('Unauthorized'), { status: 401 }); }
  };
  app = await createTestApplication({ configuration: { IsStartupWizardCompleted: true }, authentication, displayPreferences: service, onError: (error: { message: unknown; code: unknown; }) => errors.push(error) });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const snapshot = () => store.run(async (database) => Object.fromEntries(await Promise.all(preferenceTables.map(async table => [table, await database.rows(table)]))));
  const initialActual = { name: sample.name, before: await snapshot(), observations: [] as Array<{ status: (Awaited<ReturnType<typeof fetch>>)['status']; body: string; json: unknown; contentType: string | null; allow: string; state: Awaited<ReturnType<typeof snapshot>> }> };
  for (const step of sample.steps ?? [sample]) {
    const body = fixtureValue(step, 'body');
    const response = await fetch(`http://127.0.0.1:${listeningPort(app.server)}${step.path}`, { method: (fixtureValue(step, "method") as undefined | string | null | undefined) ?? 'GET',
      headers: { Accept: 'application/json', ...(typeof body === 'string' && { 'Content-Type': (fixtureValue(step, 'contentType') as string | null | undefined) ?? 'application/json' }) },
      body: typeof body === 'string' ? body : undefined });
    const text = await response.text(); let json = null; try { json = JSON.parse(text); } catch { }
    initialActual.observations.push({ status: response.status, body: text, json, contentType: response.headers.get('content-type'), allow: response.headers.get('allow') ?? '', state: await snapshot() });
  }
  const actual = { ...initialActual, after: await snapshot() };
  const output = path.join(validationOutputRoot(), 'display-preferences'); await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(output, sample.name + '.json'), JSON.stringify({ ...actual, errors: errors.map(error => ({ message: error.message, code: error.code })) }, null, 2) + '\n');
  assert.deepEqual(projectPreferenceObservation(actual), projectPreferenceObservation(expected));
});
