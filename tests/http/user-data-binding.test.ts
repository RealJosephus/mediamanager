import type { LosslessFixture } from '../helpers/lossless-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { dependencyOrder } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { recordUserDataBinding, normalizeUserDataBinding } from '../sessions/user-data-binding-scenario.ts';
import { platformUserDataDates } from '../sessions/runtime-date-fixture.ts';

test('UserData HTTP native comparison accounts for runtime dates and rejects non-finite ratings on PostgreSQL', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES
}, async () => {
  const fixtures = new URL('../sessions/fixtures/user-data-binding/', import.meta.url);
  const seed: typeof import('../sessions/fixtures/user-data-binding/seed.json') = JSON.parse(await readFile(new URL('seed.json', fixtures), 'utf8'), (_key, value) => value?.$integer ? BigInt(value.$integer) : value);
  const schema = `ud_${randomUUID().replaceAll('-', '')}`;
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined, database: Awaited<ReturnType<typeof PostgresDatabase.open>> | undefined;
  const errors: Array<{ status: unknown; message: unknown }> = [];
  try {
    database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
    await database.transaction(async db => {
      await db.client.query('SET CONSTRAINTS ALL DEFERRED');
      for (const table of dependencyOrder()) for (const row of seed[table.name as keyof typeof seed] ?? []) await db.insert(table.name, row);
    });
    runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'user-data-binding-test', onError: error => errors.push({ status: failureProperty(error, 'status'), message: failureProperty(error, 'message') }) });

    const actual = await recordUserDataBinding(`http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`);
    const expected = parseLosslessJson(await readFile(new URL('http-reference.json', fixtures), 'utf8')) as LosslessFixture<typeof import('../sessions/fixtures/user-data-binding/http-reference.json'), 'PlaybackPositionTicks'>;
    const normalizedExpected = normalizeUserDataBinding(expected), normalizedActual = normalizeUserDataBinding(actual);
    for (const { name, recorded, local } of platformUserDataDates()) {
      const record = normalizedExpected.find(entry => entry.name === name);
      assert.ok(record, name);
      for (const { body } of [record.response, record.state]) {
        assert.ok(body && typeof body === 'object' && 'LastPlayedDate' in body);
        // Both HTTP recordings used whole-second values and retained seven fractional digits.
        assert.equal(body.LastPlayedDate, recorded.stored.replace(' ', 'T') + '.0000000Z');
        body.LastPlayedDate = local.stored.replace(' ', 'T') + '.0000000Z';
      }
    }
    const differences: Array<{ name: unknown; expected: unknown; actual: unknown }> = [];
    for (let index = 0; index < normalizedExpected.length; index++) {
      try { assert.deepEqual(normalizedActual[index], normalizedExpected[index]); }
      catch { differences.push({ name: normalizedExpected[index].name, expected: normalizedExpected[index], actual: normalizedActual[index] }); }
    }
    const finalRows = await runtime.store.run(db => db.rows('UserData'));
    if (process.env.MEDIAMANAGER_USER_DATA_EVIDENCE) await writeFile(`${process.env.MEDIAMANAGER_USER_DATA_EVIDENCE}/postgres.json`, JSON.stringify({ compatible: differences.length === 0, actual, differences, errors, finalRows }, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value, 2), { flag: 'wx' });
    assert.equal(actual.records.length, expected!.records.length);
    const nativeRating = normalizedExpected.find(entry => entry.name === 'Rating-14');
    const actualRating = normalizedActual.find(entry => entry.name === 'Rating-14');
    assert.ok(nativeRating && actualRating);
    assert.equal(nativeRating.response.status, 500);
    assert.deepEqual(actualRating.response, nativeRating.response);
    assert.deepEqual(actualRating.state, nativeRating.state);
    assert.deepEqual(differences, []);
  } finally {
    if (database) {
      await database.client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`);
    }
    if (runtime) await runtime.close(); else await database?.close();
  }
});
