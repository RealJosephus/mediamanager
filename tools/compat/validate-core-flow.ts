import { isCliEntry } from '../cli-entry.ts';
import { failureProperty } from '../../src/core/operation-failure.ts';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { quoteIdentifier as q } from '../../src/database/model.js';
import { createSqliteTarget, getNativeEnvelope, transferDatabase } from '../../src/migration/database-transfer.js';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { recordCoreFlow } from './record-core-flow.ts';
import { filterEvidenceJson } from './filter-reference-output.ts';

export function structuredDiff(expected: unknown, actual: unknown, location = ''): Array<{ path: string; expected: unknown; actual: unknown }> {
  if (Object.is(expected, actual)) return [];
  if (Array.isArray(expected) !== Array.isArray(actual)) {
    return [{ path: location, expected, actual }];
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const differences: Array<{ path: string; expected: unknown; actual: unknown }> = [];
    if (expected.length !== actual.length) {
      differences.push({ path: `${location}/length`, expected: expected.length, actual: actual.length });
    }
    const count = Math.min(expected.length, actual.length);
    for (let index = 0; index < count; index++) {
      differences.push(...structuredDiff(expected[index], actual[index], `${location}/${index}`));
    }
    return differences;
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
      .sort()
      .flatMap(key => structuredDiff(Reflect.get(expected, key), Reflect.get(actual, key), `${location}/${key}`));
  }
  return [{ path: location, expected, actual }];
}

if (isCliEntry(import.meta)) {
const [directory, output, referenceFile = 'reference-parent-responses.json'] = process.argv.slice(2);
if (!directory || !output) throw new Error('Usage: validate-core-flow SCENARIO NEW_OUTPUT [REFERENCE_FILE]');
if (!process.env.MEDIAMANAGER_TEST_POSTGRES) throw new Error('An isolated PostgreSQL connection is required.');
await mkdir(output, { recursive: false });
const identities = JSON.parse(await readFile(path.join(directory, 'identities.json'), 'utf8'));
const settings = await readInstanceConfiguration(path.join(directory, 'reference'));
const source = new SqliteDatabase(path.join(directory, 'initial.db'), { readOnly: true, requireMigrationHistory: true });
let database: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined, runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const schema = `core_${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
const secrets = new Set(['isolated-core-flow-password', 'isolated-reader-password', 'isolated-migrated-password']);
try {
  database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  await transferDatabase(source, database);
  const errors: Array<{ message: unknown; stack: unknown }> = [] as { message: unknown; stack: unknown; }[];
  runtime = await createRuntime({ ...settings, serverName: identities.serverName, database, onError: error => errors.push({ message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack') }) });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`;
  const records = await recordCoreFlow(base, identities);
  await writeFile(path.join(output, 'responses.json'), filterEvidenceJson(records, secrets));
  await writeFile(path.join(output, 'errors.json'), filterEvidenceJson(errors, secrets));
  const expected = JSON.parse(await readFile(path.join(directory, referenceFile), 'utf8'));
  const referenceStarted = JSON.parse(await readFile(path.join(directory, 'process-seeded.json'), 'utf8')).started;
  const earliest = Date.parse(referenceStarted) - 1000;
  const normalized: string[] = [];
  function normalize(value: unknown, location = ''): unknown {
    if (Array.isArray(value)) return value.map((entry, index) => normalize(entry, `${location}/${index}`));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      if (key === 'AccessToken') { assert.match(entry, /^[0-9a-f]{32}$/); normalized.push(`${location}/${key}: independently generated token; request reuse and revocation exercised`); return [key, '<generated-token>']; }
      if (key === 'traceId') { assert.equal(typeof entry, 'string'); assert.ok(entry.length > 0); return [key, '<request-trace>']; }
      if (['LastLoginDate', 'LastActivityDate', 'LastPlaybackCheckIn', 'LastPausedDate', 'LastPlayedDate'].includes(key) && Date.parse(entry) >= earliest) {
        assert.ok(Date.parse(entry) <= Date.now() + 1000);
        normalized.push(`${location}/${key}: wall clock timestamp generated during this run`);
        return [key, '<current-time>'];
      }
      return [key, normalize(entry, `${location}/${key}`)] as const;
    }));
    return value;
  }
  const cases = expected.map((reference: { name: unknown }, index: number) => ({ name: reference.name, differences: structuredDiff((normalize(reference) as string | unknown[]), (normalize(records[index]) as Parameters<typeof structuredDiff>[1])) }));
  const recordCountMismatch = records.length !== expected.length ? { expected: expected.length, actual: records.length } : null;
  const final = await createSqliteTarget(path.join(output, 'flow-final.db'), await getNativeEnvelope(database));
  try { await transferDatabase(database, final); } finally { final.close(); }
  const migration = await exerciseMigration(base, identities);
  await writeFile(path.join(output, 'migration-state.json'), filterEvidenceJson(migration, secrets));
  const returned = await createSqliteTarget(path.join(output, 'returned.db'), await getNativeEnvelope(database));
  try { await transferDatabase(database, returned); } finally { returned.close(); }
  const compatible = cases.every((entry: { differences: { length: unknown } }) => !entry.differences.length) && !recordCountMismatch && errors.length === 0;
  const report = { engine: 'postgres', checkedAt: new Date().toISOString(), compatible, cases: cases.length, equal: cases.filter((entry: { differences: { length: unknown } }) => !entry.differences.length).length,
    differing: cases.filter((entry: { differences: { length: unknown } }) => entry.differences.length), recordCountMismatch, runtimeErrors: errors.length, normalizations: [...new Set(normalized)],
    boundaries: ['Synthetic native media records; no network scan or byte playback in this scenario.', 'Intentional removed transcoding capability remains an explicit reported difference.', 'Remaining differences are failures, not accepted compatibility.'] };
  await writeFile(path.join(output, 'report.json'), filterEvidenceJson(report, secrets));
  console.log(JSON.stringify({ engine: report.engine, compatible: report.compatible, cases: report.cases, equal: report.equal, differing: report.differing, recordCountMismatch, runtimeErrors: report.runtimeErrors }));
  if (!report.compatible) process.exitCode = 1;
} finally {
  try { source.close(); }
  finally {
    try {
      if (runtime) await runtime.close();
      else await database?.close();
    } finally {
      if (database) {
        const cleanup = await PostgresDatabase.open({
          connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
          schema,
        });
        try { await cleanup.client.query(`DROP SCHEMA IF EXISTS ${q(schema)}, ${q(`${schema}__mm`)} CASCADE`); }
        finally { await cleanup.close(); }
      }
    }
  }
}
}

async function exerciseMigration(base: string, ids: { movie: unknown }) {
  let token: unknown;
  const auth = (device: string) => `MediaBrowser Client="CoreMigration", Device="IsolatedTest", DeviceId="${device}", Version="1.0"${token ? `, Token="${token}"` : ''}`;
  async function request(route: string, method: string, body: { Username?: string; Pw?: string; Name?: string; Password?: string; PlaybackPositionTicks?: number; PlayCount?: number; IsFavorite?: boolean; Played?: boolean; LastPlayedDate?: string }, device = 'core-migration-admin') {
    const response = await fetch(base + route, { method, headers: { Authorization: auth(device), Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${route}: ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  token = (await request('/Users/AuthenticateByName', 'POST', { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' })).AccessToken;
  const user = await request('/Users/New', 'POST', { Name: 'CoreFlowMigrated', Password: 'isolated-migrated-password' });
  await request(`/Users/${user.Id}/Configuration`, 'POST', { ...user.Configuration, AudioLanguagePreference: 'zho', SubtitleLanguagePreference: 'chi', EnableNextEpisodeAutoPlay: false });
  await request(`/Users/${user.Id}/Policy`, 'POST', { ...user.Policy, EnableRemoteAccess: false, MaxActiveSessions: 3 });
  const login = await request('/Users/AuthenticateByName', 'POST', { Username: 'CoreFlowMigrated', Pw: 'isolated-migrated-password' }, 'core-migration-new-user');
  token = login.AccessToken;
  const userData = await request(`/UserItems/${ids.movie}/UserData`, 'POST', { PlaybackPositionTicks: 36000000000, PlayCount: 4,
    IsFavorite: true, Played: false, LastPlayedDate: '2026-09-26T12:00:00Z' }, 'core-migration-new-user');
  return { userId: user.Id, accessToken: login.AccessToken, username: user.Name, configuration: login.User.Configuration,
    policy: login.User.Policy, userData, movieId: ids.movie, createdByCandidateHttp: true };
}
