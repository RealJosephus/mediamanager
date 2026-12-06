import { fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { recordSyncPlay, normalizeSyncPlay } from './syncplay-scenario.ts';
import { recordSyncPlayAccess } from './syncplay-access-scenario.ts';
import { recordSyncPlayWait } from './syncplay-wait-scenario.ts';
import { recordSyncPlayDisconnect } from './syncplay-disconnect-scenario.ts';
import { seedPostgresRuntime } from './postgres-seed.ts';

for (const [name, record, fixture, expectedErrors] of [['protocol', recordSyncPlay, 'reference.json', 2], ['access', recordSyncPlayAccess, 'access-reference.json', 1], ['wait', recordSyncPlayWait, 'wait-reference.json', 0]] satisfies [unknown, unknown, unknown, unknown][])
test(`SyncPlay ${name} HTTP and WebSocket reproduce native operations (postgres)`, async t => {
  const seed: typeof import('./fixtures/syncplay/seed.json') = JSON.parse(await readFile(new URL('./fixtures/syncplay/seed.json', import.meta.url), 'utf8'), (_, value) => value && typeof value === 'object' && '$integer' in value ? BigInt(value.$integer) : value);
  const database = await createPostgresTestDatabase(t, `syncplay_${name}`);
  await seedPostgresRuntime(database, seed);
  const errors: Array<{ status: unknown; message: unknown }> = [] as { status: unknown; message: unknown; }[];
  const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'syncplay-test', onError: error => errors.push({ status: failureProperty(error, 'status'), message: failureProperty(error, 'message') }) });
  try {
    const actual = await record(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`);
    const expected = parseLosslessJson(await readFile(new URL(`./fixtures/syncplay/${fixture}`, import.meta.url), 'utf8')) as typeof import('./fixtures/syncplay/reference.json') | typeof import('./fixtures/syncplay/access-reference.json') | typeof import('./fixtures/syncplay/wait-reference.json');
    const normalizedExpected = normalizeSyncPlay(expected), normalizedActual = normalizeSyncPlay(actual);
    const differences: Array<{ name: unknown; expected: unknown; actual: unknown }> = [];
    for (let index = 0; index < normalizedExpected.length; index++) {
      try { assert.deepEqual(normalizedActual[index], normalizedExpected[index]); }
      catch { differences.push({ name: fixtureValue(normalizedExpected, index, "name"), expected: normalizedExpected[index], actual: normalizedActual[index] }); }
    }
    if (process.env.MEDIAMANAGER_SYNCPLAY_EVIDENCE) {
      await writeFile(`${process.env.MEDIAMANAGER_SYNCPLAY_EVIDENCE}/postgres-${name}.json`, stringifyNativeJson({ actual, differences, errors })!, { flag: 'wx' });
    }
    assert.equal(actual.records.length, expected!.records.length);
    assert.deepEqual(differences, []);
    assert.equal(errors.length, expectedErrors);
    assert.ok(errors.every(error => error.status === 400));
  } finally {
    await runtime.syncPlay.drain();
    await runtime.close();
  }
});

test('SyncPlay disconnect releases waiting members and removes the last member through real HTTP and WebSocket (postgres)', { timeout: 120000 }, async t => {
  const seed: typeof import('./fixtures/syncplay/seed.json') = JSON.parse(await readFile(new URL('./fixtures/syncplay/seed.json', import.meta.url), 'utf8'), (_, value) => value && typeof value === 'object' && '$integer' in value ? BigInt(value.$integer) : value);
  const database = await createPostgresTestDatabase(t, 'syncplay_disconnect');
  await seedPostgresRuntime(database, seed);
  const errors: Array<{ status: unknown; message: unknown }> = [] as { status: unknown; message: unknown; }[];
  const runtime = await createTestRuntime({ database, configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true }, serverId: 'syncplay-disconnect',
    onError: error => errors.push({ status: failureProperty(error, 'status'), message: failureProperty(error, 'message') }) });
  try {
    const actual = await recordSyncPlayDisconnect(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http')!.port}`);
    assert.equal(actual.cleanup.clientSocketsClosed, true);
    assert.deepEqual(errors, []);
    if (process.env.MEDIAMANAGER_SYNCPLAY_EVIDENCE) {
      await writeFile(`${process.env.MEDIAMANAGER_SYNCPLAY_EVIDENCE}/postgres-disconnect.json`, stringifyNativeJson({ actual, errors })!, { flag: 'wx' });
    }
    t.diagnostic(stringifyNativeJson({ states: actual.states, cleanup: actual.cleanup, currentNativeCompared: false })!);
  } finally { await runtime.close(); }
  assert.ok(runtime.networkHost.listeners.every(entry => !entry.server.listening));
});
