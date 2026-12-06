import { fixtureValue } from '../../tests/helpers/required-fixture.ts';
import { fixtureField } from '../../tests/helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.ts';
// Record the original six Ready cases against this workflow's actual reference.
// Historical recordings remain archived; no expected response is an input.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteDatabase } from '../../src/database/sqlite.js';
import { nativeModel } from '../../src/database/model.js';
import { databaseDigest } from '../../src/migration/database-transfer.js';
import { describeFile } from '../validation/inventory.ts';
import { assertIsolatedOutput, assertValidationOutputChild } from '../validation/paths.ts';
import { currentNativeReference } from './current-native-reference.ts';
import { normalizeSyncPlayDateImpact, recordSyncPlayDateImpact } from '../../tests/sessions/syncplay-date-impact-scenario.ts';

export const dateImpactJson = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? { $integer: entry.toString() } : entry, 2) + '\n';

export async function datePersistenceMatches(database: { rows: (arg1: string, arg2: { limit: number; offset: number; }) => PromiseLike<unknown[]> | unknown[] }, values: readonly string[]) {
  const matches: Array<{ table: string; value: string }> = [] as { table: string; value: string; }[];
  for (const table of nativeModel.tables) {
    for (let offset = 0;;) {
      const rows = await database.rows(table.name, { limit: 500, offset });
      for (const row of rows) for (const value of values) if (dateImpactJson(row).includes(value)) matches.push({ table: table.name, value });
      if (rows.length < 500) break;
      offset += rows.length;
    }
  }
  return matches;
}

function availablePort(): Promise<number>;
function availablePort(port: number): Promise<boolean>;
async function availablePort(port = 0) {
  return new Promise<number | boolean>((resolve, reject) => {
    const server = createServer();
    server.once('error', error => port && failureProperty(error, 'code') === 'EADDRINUSE' ? resolve(false) : reject(error));
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const chosen = address.port;
      server.close(error => error ? reject(error) : resolve(port ? true : chosen));
    });
  });
}

export async function recordCurrentSyncPlayDateImpact({ privateRoot, outputRoot }: { privateRoot: string; outputRoot: string }) {
  assertIsolatedOutput(privateRoot);
  assertValidationOutputChild(outputRoot);
  await mkdir(outputRoot, { recursive: false });
  const current = await currentNativeReference();
  const referenceRoot = path.join(privateRoot, 'reference');
  await cp(current.sourceRoot, referenceRoot, { recursive: true, force: false, errorOnExist: true });
  const port = await availablePort(), origin = `http://127.0.0.1:${port}`;
  await current.prepareClone(referenceRoot, (port as number));
  const databasePath = path.join(referenceRoot, 'data/data/jellyfin.db');
  const source = new SqliteDatabase(databasePath);
  let username;
  try {
    username = source.rows('Users', { where: { Id: current.userId } })[0].Username;
    // Retain the original two-hour queue item's duration; no media is decoded.
    source.update('BaseItems', { Id: '22222222-2222-2222-2222-222222222222' }, { RunTimeTicks: 72000000000n });
  } finally { source.close(); }
  assert.ok(typeof username === 'string');
  const credentials = { username, password: randomUUID() };
  const preRequestDatabase = path.join(privateRoot, 'before-requests.db');
  const actualWhens: string[] = [], stages: ({ cases: Array<{ name: undefined | string | Error; database: unknown; }>; }) & {
    afterAuthentication?: { name: string; rows: number; sha256: string; }[];
    afterCases?: { name: string; rows: number; sha256: string; }[];
    persistenceMatches?: { table: string; value: string; }[];
    afterShutdown?: { name: string; rows: number; sha256: string; }[];
  } = { cases: [] as Array<{ name: undefined | string | Error; database: unknown; }> };
  const initialReceipt = { source: current.preparation,
    recorder: await describeFile(fileURLToPath(import.meta.url)),
    scenario: await describeFile(fileURLToPath(new URL('../../tests/sessions/syncplay-date-impact-scenario.ts', import.meta.url))),
    nativeSources: await current.sourceBindings(['MediaBrowser.Controller/SyncPlay/GroupStates/WaitingGroupState.cs',
      'Emby.Server.Implementations/SyncPlay/Group.cs', 'Jellyfin.Api/Controllers/SyncPlayController.cs',
      'Emby.Server.Implementations/Session/SessionManager.cs', 'Emby.Server.Implementations/Session/WebSocketController.cs']),
    credentialsRecorded: false, historicalRecordingReused: false, phaseAcceptance: false };
  const receipt: typeof initialReceipt & {
    preRequestDatabase?: Awaited<ReturnType<typeof describeFile>>;
    process?: { cleanShutdown: boolean; pidGone: boolean; portAvailable: boolean };
    failure?: unknown;
  } = initialReceipt;
  const snapshot = async <Result,>(callback: (arg: SqliteDatabase) => Result) => {
    const database = new SqliteDatabase(databasePath, { readOnly: true });
    try { return await callback(database); } finally { database.close(); }
  };
  const request = async (route: string, body?: { NewPw: `${string}-${string}-${string}-${string}-${string}`; }) => {
    const response = await fetch(origin + route, { method: 'POST', headers: {
      Authorization: `MediaBrowser Token="${current.accessToken}"`, 'Content-Type': 'application/json',
    }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    await response.body?.cancel();
    return response.status;
  };
  let referenceProcess: ReturnType<typeof current.start> | undefined, raw: Awaited<ReturnType<typeof recordSyncPlayDateImpact>> | undefined, contract: ReturnType<typeof normalizeSyncPlayDateImpact> | undefined, failure;
  try {
    referenceProcess = current.start({ referenceRoot, outputRoot: privateRoot, label: 'native', origin });
    await referenceProcess.ready();
    // Administrator self-update without an explicit target follows the real API.
    assert.equal(await request('/Users/Password', { NewPw: credentials.password }), 204);
    await snapshot((database) => database.snapshot(preRequestDatabase));
    receipt.preRequestDatabase = await describeFile(preRequestDatabase);
    raw = await recordSyncPlayDateImpact(origin, { credentials,
      async onAuthenticated() { stages.afterAuthentication = await snapshot(databaseDigest); },
      async onBeforeTargetReady(entry) { assert.ok(typeof entry.actualWhen === 'string'); actualWhens.push(entry.actualWhen); },
      async onAfterTargetReady(entry: { name: undefined | string | Error }) { stages.cases.push({ name: entry.name, database: await snapshot(databaseDigest) }); },
      async onCompleted() {
        stages.afterCases = await snapshot(databaseDigest);
        stages.persistenceMatches = await snapshot((database) => datePersistenceMatches(database, actualWhens));
      },
    });
    contract = normalizeSyncPlayDateImpact(raw);
    for (const stage of stages.cases) assert.deepEqual(stage.database, fixtureField(stages, "afterAuthentication"), stage.name);
    assert.deepEqual(fixtureField(stages, "afterCases"), fixtureField(stages, "afterAuthentication"));
    assert.deepEqual(fixtureField(stages, "persistenceMatches"), []);
  } catch (error) { failure = error; }
  finally {
    if (referenceProcess) {
      try {
        receipt.process = await referenceProcess.stop(() => request('/System/Shutdown'), () => availablePort(port));
        assert.equal(receipt.process.cleanShutdown, true);
        assert.equal(receipt.process.pidGone, true);
        assert.equal(receipt.process.portAvailable, true);
        await current.finish();
        stages.afterShutdown = await snapshot(databaseDigest);
        const before = new Map((fixtureValue(stages, "afterCases") as Array<{ name: unknown }>)?.map((table: { name: unknown }) => [table.name, table] as const));
        for (const table of stages.afterShutdown) if (table.name !== 'ActivityLogs' && before.has(table.name)) {
          assert.deepEqual(table, before.get(table.name), `shutdown:${table.name}`);
        }
      } catch (error) { failure = failure ? new AggregateError([failure, error], 'Native Ready scenario and cleanup failed.') : error; }
    }
    const secrets = [current.accessToken, credentials.password];
    const redact = (text: string) => secrets.reduce((value, secret) => value.replaceAll(secret, '[isolated credential redacted]'), text);
    for (const name of ['native-stdout.log', 'native-stderr.log']) {
      try { await writeFile(path.join(outputRoot, name), redact(await readFile(path.join(privateRoot, name), 'utf8')), { flag: 'wx' }); }
      catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') failure ??= error; }
    }
    receipt.failure = failure ? { message: failureProperty(failure, 'message'), stack: failureProperty(failure, 'stack') } : null;
    await writeFile(path.join(outputRoot, 'native.json'), redact(dateImpactJson({ receipt, raw, contract, stages, actualWhens })), { flag: 'wx' });
  }
  if (failure) throw failure;
  return { contract, preRequestDatabase, referenceRoot, credentials, receipt };
}
