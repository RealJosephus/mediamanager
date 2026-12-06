import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureRows, fixtureString } from '../helpers/required-fixture.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { dependencyOrder } from '../../src/database/model.js';
import { nativeGuid } from '../../src/users/native.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'postgres'];

test('UserData preserves both transition offsets and saves wall time for the native host', async t => {
  const zone = 'Europe/Berlin', previous = process.env.TZ;
  const output = path.join(validationOutputRoot(), 'user-data-dst-' + randomUUID());
  await mkdir(output);
  const cases = [
    { name: 'summer offset', input: '2026-10-25T02:30:00.1234567+02:00', hour: '00' },
    { name: 'winter offset', input: '2026-10-25T02:30:00.1234567+01:00', hour: '01' },
    { name: 'wall time', input: '2026-10-25T02:30:00.1234567', hour: '01' },
    { name: 'UTC', input: '2026-10-25T01:30:00.1234567Z', hour: '01' },
  ];
  const exactBerlin = cases.map(({ hour }) => ({
    wire: '2026-10-25T' + hour + ':30:00.1234567Z', stored: '2026-10-25 ' + hour + ':30:00.1234567',
  }));
  // Windows uses its system zone. POSIX can test Berlin in an isolated process.
  const windows = process.platform === 'win32';
  const input = path.join(output, 'input.json');
  await writeFile(input, JSON.stringify({ cases }));
  await recordOracle({ project: 'tests/consumer-contracts/fixtures/date-roundtrip-current/Oracle.csproj',
    output: path.join(output, 'native'), args: [input, '{output}/native.json'],
    environment: windows ? process.env : { ...process.env, TZ: zone } });
  const native: unknown = JSON.parse(await readFile(path.join(output, 'native/native.json'), 'utf8'));
  const nativeZone = fixtureString(native, 'timezone');
  if (!windows) assert.equal(nativeZone, zone);
  const observed = fixtureRows(native, 'observations');
  assert.deepEqual(observed.map(row => row.name), cases.map(sample => sample.name));
  const expected = observed.map((row, i) => {
    const date = { wire: fixtureString(row, 'wire'), stored: fixtureString(row, 'stored') };
    if (!windows || cases[i].name !== 'wall time') assert.deepEqual(date, exactBerlin[i], cases[i].name);
    return date;
  });
  if (!windows) process.env.TZ = zone;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, db: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined;
  try {
    const seed: typeof import('../sessions/fixtures/user-data-binding/seed.json') = JSON.parse(await readFile(new URL('../sessions/fixtures/user-data-binding/seed.json', import.meta.url), 'utf8'),
      (_key, value) => value?.$integer ? BigInt(value.$integer) : value);
    const database = await createPostgresTestDatabase(null, 'dst_history');
    db = database;
    await database.transaction(async connection => {
      await connection.client.query('SET CONSTRAINTS ALL DEFERRED');
      for (const table of dependencyOrder()) for (const row of seed[table.name as keyof typeof seed] ?? []) await connection.insert(table.name, row);
    });
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'dst-history' });
    const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
    const headers = { Authorization: 'MediaBrowser Client="History", Device="Fixture", DeviceId="history-offset", Version="1"', 'Content-Type': 'application/json' };
    const login = await fetch(origin + '/Users/AuthenticateByName', { method: 'POST', headers,
      body: JSON.stringify({ Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' }) });
    assert.equal(login.status, 200);
    const session: unknown = await login.json();
    headers.Authorization += ', Token="' + fixtureString(session, 'AccessToken') + '"';
    const item = '22222222222222222222222222222222', uri = origin + '/UserItems/' + item + '/UserData';
    for (const [i, sample] of cases.entries()) {
      const response = await fetch(uri, { method: 'POST', headers, body: JSON.stringify({ LastPlayedDate: sample.input, PlayCount: 7 }) });
      assert.equal(response.status, 200);
      const read = await fetch(uri, { headers });
      assert.equal(read.status, 200);
      const rows = await database.rows('UserData', { where: { UserId: nativeGuid(fixtureString(session, 'User', 'Id')), ItemId: nativeGuid(item) }, columns: ['LastPlayedDate'] });
      const actual = { post: fixtureString(await response.json(), 'LastPlayedDate'), get: fixtureString(await read.json(), 'LastPlayedDate'),
        stored: rows[0]?.LastPlayedDate };
      t.diagnostic(JSON.stringify({ input: sample.input, ...actual }));
      assert.equal(rows.length, 1);
      assert.deepEqual(actual, { post: expected[i].wire, get: expected[i].wire, stored: expected[i].stored }, sample.name);
    }
  } finally {
    try { await runtime?.close(); } finally {
      if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
      await dropPostgresTestDatabase(db);
    }
  }
});
