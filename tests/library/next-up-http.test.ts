

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { tableDefinition } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';
import { interceptPostgresRows } from '../database/postgres-faults.ts';

const fixtureBytes = await readFile(new URL('./fixtures/next-up/input.json', import.meta.url));
const fixture: typeof import('./fixtures/next-up/input.json') = JSON.parse(fixtureBytes.toString('utf8'));
const reference = JSON.parse(await readFile(new URL('./fixtures/next-up/native.json', import.meta.url), 'utf8')) as typeof import('./fixtures/next-up/native.json');
const { http, summary } = reference;
const nativeCaseStages = reference.immutableState.caseStages;
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
assert.equal(summary.passed, true);
assert.equal(summary.candidateVerified, false);
assert.equal(summary.phaseAcceptance, false);
assert.equal(summary.cases, 53);
assert.equal(summary.snapshots, 53);
assert.equal(summary.fixtureSha256, sha256(fixtureBytes));
assert.equal(reference.schemaVersion, 1);
assert.equal(summary.recorderSha256, reference.source.files['record-next-up.js'].sha256);
assert.equal(summary.fixtureSha256, reference.source.files['input.json'].sha256);
assert.deepEqual(summary.processResult, { code: 0, signal: null });
assert.equal(summary.portAvailable, true);
assert.equal(reference.immutableState.readStages.length, 3);
for (const stage of reference.immutableState.readStages) assert.equal(stage.sha256, reference.immutableState.readStages[0].sha256);
assert.equal(nativeCaseStages.length, 53);
for (const stage of nativeCaseStages) {
  assert.equal(stage.beforeSha256, stage.afterSha256);
  assert.equal(stage.beforeSha256, reference.immutableState.readStages[0].sha256);
}
// The historical capture has no separate device.txt binding. Keep every
// Native value literal, and align only the candidate's independently bound ID.
const observedNativeServerId = http.records.flatMap((record) => record.response.bodyJson?.Items ?? [])
  .find((item) => typeof item.Id === 'string' && typeof item.Type === 'string')?.ServerId;
assert.equal(typeof observedNativeServerId, 'string');
const normalizeBody = (value: unknown, serverId: string) => projectItemBody(value,
  { serverId, serverToken: observedNativeServerId, date: value => value });
const columns = tableDefinition('BaseItems').columns;
const dialect = 'postgres';
type QueryMethod = 'queryItems' | 'queryNextUpEpisodes';
interface NextUpQueryObservation {
  caseName: string | null;
  endpoint: string | null;
  method: QueryMethod;
  failure?: { error: unknown; requestOpen: boolean; message: unknown; status: unknown; code: unknown };
}
const describeError = (error: Error) => Object.fromEntries(
  Object.getOwnPropertyNames(error).map(key => [key, Reflect.get(error, key)]),
);

test(`${dialect}: tvnextup matches 53 complete native responses, immutable endpoint and shutdown state`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async t => {
  const evidenceRoot = path.resolve(process.env.MEDIAMANAGER_NEXT_UP_EVIDENCE ?? path.join(validationOutputRoot(), 'next-up'));
  const queryScope = new AsyncLocalStorage<{ active: boolean }>(), observedRuntimes = new WeakSet();
  const queryOperations: NextUpQueryObservation[] = [];
  let requestScope: { name: string; endpoints: string[]; index: number; active: boolean } | undefined;
  const observeQuery = <Args extends unknown[], Result>(method: QueryMethod, query: (...args: Args) => Promise<Result>) =>
    (...args: Args) => {
      const request = requestScope, endpointIndex = request?.index;
      const operation: NextUpQueryObservation = { caseName: request?.active ? request.name : null,
        endpoint: request?.active ? request.endpoints[request.index] : null, method };
      queryOperations.push(operation);
      const scope = { active: true };
      return queryScope.run(scope, async () => {
        try { return await query(...args); }
        catch (error) {
          operation.failure = { error, requestOpen: request?.active === true && request.index === endpointIndex,
            message: failureProperty(error, 'message'),
            status: failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? 500,
            code: failureProperty(error, 'code') ?? null };
          throw error;
        } finally { scope.active = false; }
      });
    };
  const recordDiagnostics = () => {
    const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
    const redact = (value: unknown) => typeof value === 'string' && connectionString ? value.replaceAll(connectionString, '[fixture-secret]') : value;
    const snapshot = (error: unknown) => JSON.parse(JSON.stringify(error, (_key, value: unknown) =>
      value instanceof Error ? describeError(value) : redact(value)) ?? 'null');
    const operations = queryOperations.map(({ failure, ...operation }) => ({ ...operation, failed: Boolean(failure), ...(failure
      ? { requestOpen: failure.requestOpen, failure: { status: failure.status, code: failure.code, raw: snapshot(failure.error),
        message: redact(failure.message), name: failureProperty(failure.error, 'name'), stack: redact(failureProperty(failure.error, 'stack')) } }
      : {}) }));
    t.diagnostic(JSON.stringify({ nativeErrorDiagnostics: reference.nativeErrors, nextUpQueryDiagnostics: operations }));
    return operations;
  };
  let actual: Awaited<ReturnType<typeof recordItemFilterCandidate>>;
  try {
    // Seed validation requires resolved version ids. The isolated native row
    // below restores its intentional dangling PrimaryVersionId before startup.
    const candidateFixture = structuredClone(fixture);
    const ids = new Set(candidateFixture.items.map(item => idKey(item.id)));
    for (const item of candidateFixture.items) if (item.primaryVersionId && !ids.has(idKey(item.primaryVersionId))) delete (item as Partial<typeof item>).primaryVersionId;
    actual = await recordItemFilterCandidate({
      dialect, fixture: candidateFixture, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      scenarioName: 'next-up', fields: 'SortName', captureOrder: true, captureStartIndex: true,
      captureSortNames: true, captureResponseBodies: true, captureCaseRuntimeErrors: true,
      trackUserData: true, trackFilesystem: true, captureEndpointStages: true, captureFilesystemDomains: true,
      configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false, DisplaySpecialsWithinSeasons: true },
      prepareScenario: async ({ database, programDataPath, user }) => {
        const initialPaths = { userRoot: path.join(programDataPath, 'root/default'), playlists: path.join(programDataPath, 'data/playlists') };
        const paths: typeof initialPaths & { physicalT?: string; physicalA?: string; [key: string]: unknown } = initialPaths;
        for (const letter of ['A', 'B', 'T', 'K', 'M']) {
          paths['physical' + letter] = path.join(programDataPath, 'library-content', letter);
          paths['library' + letter] = path.join(programDataPath, 'root/default', 'Library ' + letter);
        }
        for (const directory of [path.join(programDataPath, 'metadata'), path.join(programDataPath, 'data/collections'),
          path.join(programDataPath, 'root/default/Collection Library'), ...Object.values(paths)]) await mkdir((directory as string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL), { recursive: true });
        const itemPath = (item: (typeof fixture.items)[number]): string => ((item.fileName ? path.join(paths.physicalT!, item.fileName) : paths[item.pathKind]
          ?? (item.pathKind === 'view' ? path.join(programDataPath, 'metadata/views', idKey(item.id))
            : item.pathKind === 'child' ? path.join(itemPath(fixture.items.find(row => row.id === item.parentId)!) ?? paths.physicalA,
              item.key + (item.type === 'Movie' ? '.mkv' : '')) : path.join(paths.physicalA!, item.key)) as string) as string);
        for (const item of fixture.items) {
          if (item.type === 'AggregateFolder') continue;
          const native = reference.initialBaseItems.find((row) => idKey(row.Id) === idKey(item.id));
          assert.ok(native, item.key);
          const values = Object.fromEntries(columns.filter(column => !['Id', 'ParentId', 'TopParentId', 'Path', 'Data'].includes(column.name))
            .map(column => {
              const value: unknown = Reflect.get(native, column.name);
              if (value == null || column.clrType.replace('?', '') !== 'long') return [column.name, value];
              assert.ok(typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean');
              return [column.name, BigInt(value)];
            }));
          const data: Omit<NonNullable<typeof item.data>, 'PhysicalLocationsList'> & { PhysicalLocationsList?: string[] } = { ...item.data };
          if (data.UserId) data.UserId = user.Id;
          if (item.type === 'CollectionFolder') data.PhysicalLocationsList = data.PhysicalFolderIds!
            .map((id) => itemPath(fixture.items.find(child => child.id === id)!));
          assert.equal(await database.update('BaseItems', { Id: item.id.toUpperCase() },
            { ...values, Path: itemPath(item), Data: JSON.stringify(data) }), 1n, item.key);
        }
        for (const stream of fixture.mediaStreams ?? []) {
          const item = fixture.items.find(row => row.key === stream.itemKey);
          assert.equal(await database.update('MediaStreamInfos', { ItemId: item!.id.toUpperCase(), StreamIndex: stream.index ?? 0 },
            { Width: stream.width ?? null }), 1n, item!.key);
        }
        for (const data of fixture.userData) {
          const item = fixture.items.find(row => row.key === data.itemKey);
          await database.insert('UserData', { ItemId: item!.id, UserId: user.Id, CustomDataKey: data.customDataKey ?? item!.id,
            AudioStreamIndex: null, IsFavorite: data.isFavorite, LastPlayedDate: data.lastPlayedDate, Likes: null,
            PlayCount: data.played ? 1 : 0, PlaybackPositionTicks: BigInt(data.positionTicks), Played: data.played,
            Rating: null, RetentionDate: null, SubtitleStreamIndex: null });
        }
        interceptPostgresRows(database, (read, name, options) => {
          const bounded = options?.where || options?.whereIn || options?.limit !== undefined;
          if (queryScope.getStore()?.active && !bounded && ['BaseItems', 'MediaStreamInfos'].includes(name)) {
            throw new Error(`Next Up attempted an unbounded PostgreSQL ${name} read.`);
          }
          return read(name, options);
        });
      },
      prepareCase: async ({ testCase, runtime }) => {
        requestScope = { name: testCase.name, endpoints: testCase.endpoints ?? ['items', 'legacy'], index: 0, active: true };
        if (!observedRuntimes.has(runtime)) {
          observedRuntimes.add(runtime);
          runtime.library.queryItems = observeQuery('queryItems', runtime.library.queryItems.bind(runtime.library));
          runtime.library.queryNextUpEpisodes = observeQuery('queryNextUpEpisodes', runtime.library.queryNextUpEpisodes.bind(runtime.library));
        }
        if (testCase.serverConfiguration) {
          Object.assign(runtime.configuration, testCase.serverConfiguration);
          for (const [key, value] of Object.entries(testCase.serverConfiguration)) assert.equal(runtime.configuration[key], value);
        }
      },
      afterEndpoint: async () => {
        assert.ok(requestScope);
        requestScope.index++;
        requestScope.active = requestScope.index < requestScope.endpoints.length;
      },
    });
  } catch (error) {
    recordDiagnostics();
    try {
      const output = evidenceRoot;
      await mkdir(output, { recursive: true });
      await writeFile(path.join(output, `${dialect}-failure.json`), JSON.stringify({ passed: false, phaseAcceptance: false, dialect,
        error }, (_key, value: unknown) => value instanceof Error
        ? describeError(value)
        : typeof value === 'bigint' ? value.toString() : value, 2) + '\n', { flag: 'wx' });
    } catch (evidenceError) {
      throw new AggregateError([error, evidenceError], (failureProperty(error, 'message') as string), { cause: error });
    }
    throw error;
  }
  Object.assign(actual, { nextUpQueryDiagnostics: recordDiagnostics() });
  const differences: Array<{ name: string; message: unknown }> = [] as { name: string; message: unknown; }[];
  const check = (name: string, operation: () => void) => { try { operation(); } catch (error) { differences.push({ name, message: failureProperty(error, 'message') }); } };
  check('matrix count', () => { assert.equal(actual.httpCases, 53); assert.equal(actual.caseStages.length, 53); });
  for (const item of actual.cases) {
    const records = http.records.filter((record) => record.name === item.name);
    for (const [index, endpoint] of item.endpoints.entries()) check(`${item.name}:${endpoint.endpoint}: full HTTP`, () => {
      const native = records[index];
      assert.equal(endpoint.endpoint, native.endpoint);
      assert.equal(endpoint.response!.status, native.response.status);
      assert.equal(endpoint.response!.contentType, native.response.contentType);
      if (item.name === 'denied-nonparent-library') {
        // SEC-3: the frozen server discloses a continuation in the disabled
        // library K because it shares a series key with allowed library T.
        // Pin that exact discrepancy. Compare every remaining DTO in order.
        const recorded = native.response.bodyJson!;
        const denied = '80200000000000000000000000000133';
        assert.equal(recorded.TotalRecordCount, 18);
        assert.deepEqual(recorded.Items.filter(row => row.Id === denied).map(row => row.Name), ['crossScope2']);
        const allowed = recorded.Items.filter(row => row.Id !== denied);
        assert.equal(allowed.length, 17);
        assert.deepEqual(normalizeBody(endpoint.response!.body, actual.serverId),
          { ...recorded, Items: allowed, TotalRecordCount: 17 });
      } else if (native.response.status < 400) assert.deepEqual(normalizeBody(endpoint.response!.body, actual.serverId), native.response.bodyJson);
      else assert.equal(endpoint.response!.bodyText, native.response.bodyText);
      const failures = queryOperations.filter(operation => operation.failure && operation.caseName === item.name
        && operation.endpoint === endpoint.endpoint);
      if (native.response.status >= 400) {
        assert.ok(failures.some(operation => operation.failure?.status === endpoint.response!.status),
          'The actual Next Up query must reject at the matching HTTP boundary.');
        for (const operation of failures) {
          assert.equal(operation.failure?.requestOpen, true, 'A completed HTTP request cannot absorb a later query failure.');
          assert.equal(operation.failure?.status, endpoint.response!.status);
        }
      } else {
        assert.ok(!failures.length, 'Successful Next Up requests must not hide a query failure.');
      }
    });
  }
  for (const [index, stage] of actual.caseStages.entries()) check(`${stage.name}:${stage.endpoint}: immutable endpoint state`, () => {
    assert.deepEqual([stage.name, stage.endpoint], [nativeCaseStages[index].name, nativeCaseStages[index].endpoint]);
    assert.deepEqual(stage.before, stage.after);
    assert.deepEqual(stage.before!.database, actual.beforeReads);
    assert.deepEqual(stage.before!.userData, actual.userDataBeforeReads);
    assert.deepEqual(stage.before!.filesystemDomains, actual.filesystemDomainsBeforeReads);
  });
  check('reads and actual shutdown state', () => {
    assert.deepEqual(actual.beforeReads, actual.afterReads);
    assert.deepEqual(actual.afterReads, actual.afterShutdown);
    assert.deepEqual(actual.userDataBeforeReads, actual.userDataAfterReads);
    assert.deepEqual(actual.userDataAfterReads, actual.userDataAfterShutdown);
    assert.deepEqual(actual.filesystemDomainsBeforeReads, actual.filesystemDomainsAfterReads);
    assert.deepEqual(actual.filesystemDomainsAfterReads, actual.filesystemDomainsAfterShutdown);
    assert.ok(!queryOperations.some(operation => operation.failure && operation.endpoint == null),
      'A background or shutdown query failure cannot be assigned to an earlier HTTP response.');
  });
  check('cleanup', () => assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true, portReleased: true,
    postgresSchemasRemoved: true, programDataDirectoryRemoved: true }));
  {
    const output = evidenceRoot;
    await mkdir(output, { recursive: true });
    const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry, 2) + '\n';
    await writeFile(path.join(output, `${dialect}.json`), json(actual), { flag: 'wx' });
    await writeFile(path.join(output, `${dialect}-comparison.json`), json({ passed: differences.length === 0, phaseAcceptance: false,
      dialect, responses: 53, endpointSnapshots: 53, fixtureSha256: summary.fixtureSha256,
      testSha256: sha256(await readFile(new URL(import.meta.url))),
      harnessSha256: sha256(await readFile(new URL('./item-filter-http-scenario.ts', import.meta.url))),
      selectorSha256: sha256(await readFile(new URL('../../src/library/next-up.js', import.meta.url))),
      comparedFields: 'Complete list JSON/status/content type/plaintext errors; every endpoint media/UserData/directory before and after; unchanged full read and actual shutdown snapshots; cleanup.',
      normalization: 'Only isolated ServerId in successful response JSON. Candidate fixture UserId and physical paths relocate to its isolated runtime. Native stored columns are restored before requests.',
      policyDifferences: [{ name: 'denied-nonparent-library', denied: '80200000000000000000000000000133',
        nativeCount: 18, expectedCount: 17, reason: 'SEC-3 excludes the episode in disabled library K on both Items routes.' }],
      serverConfigurationSetup: 'Equivalent candidate runtime DisplaySpecialsWithinSeasons is assigned and read back; its configuration HTTP controller is not covered.',
      native: summary, differences }), { flag: 'wx' });
  }
  assert.equal(differences.length, 0, JSON.stringify(differences.slice(0, 4)));
});
