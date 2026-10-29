import { recordedPostgresValues } from '../database/postgres-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { tableDefinition } from '../../src/database/model.js';
import { idKey } from '../../src/library/records.js';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { writeHttpEndpointEvidence } from './http-endpoint-evidence.ts';
import { projectItemBody } from '../helpers/http-body-projection.ts';

const fixtureBytes = await readFile(new URL('./fixtures/boxset-display-order/null-user-input.json', import.meta.url));
const nativeBytes = await readFile(new URL('./fixtures/boxset-display-order/null-user-native.json', import.meta.url));
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha256(nativeBytes), 'db33c68d08cd4d84c5845fca850ec2e619053792340bc588d5584c9562258cb8');
const fixture: typeof import('./fixtures/boxset-display-order/null-user-input.json') = JSON.parse(fixtureBytes.toString('utf8')), native: typeof import('./fixtures/boxset-display-order/null-user-native.json') = JSON.parse(nativeBytes.toString('utf8'));
assert.equal(native.format, 1);
assert.equal(native.frozenJellyfin, true);
assert.equal(native.fixtureInputSha256, sha256(fixtureBytes));
assert.equal(native.summary.passed, false);
assert.equal(native.audit.passed, true);
assert.equal(native.summary.cases, 14);
assert.equal(native.summary.portAvailable, true);
assert.deepEqual(native.summary.processResult, { code: 0, signal: null });
assert.equal(native.nativeStateInvariant.beforeEqualsAfterReadsEqualsAfterShutdown, true);
assert.equal(native.nativeStateInvariant.tableCounts.userData, 91);
assert.equal(native.seedBaseItems.length, 124);
assert.equal(native.http.records.length, 14);
assert.deepEqual(native.http.records.map(row => [row.name, row.endpoint]), fixture.cases
  .flatMap(item => (item.endpoints ?? ['items', 'legacy']).map(endpoint => [item.name, endpoint])));
for (const row of native.http.records) {
  const key = /SortBy=([^&]+)/u.exec(row.query)![1];
  assert.equal(row.response.status, ['DatePlayed', 'PlayCount', 'IsUnplayed', 'IsFavoriteOrLiked'].includes(key) ? 400 : 200);
}
const columns = tableDefinition('BaseItems').columns;
// The historical capture has no separate device.txt binding. Keep every
// Native value literal, and align only the candidate's independently bound ID.
const observedNativeServerId = native.http.records.flatMap(record => record.response.bodyJson?.Items ?? [])
  .find(item => typeof item.Id === 'string' && typeof item.Type === 'string')?.ServerId;
assert.equal(typeof observedNativeServerId, 'string');
const normalize = (value: unknown, serverId: string) => projectItemBody(value,
  { serverId, serverToken: observedNativeServerId, date: value => value });

for (const dialect of ['postgres']) {
  test(`${dialect}: null-user in-memory sort keys match 14 complete frozen HTTP responses including empty-result errors`, {
    skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES,
  }, async () => {
    const actual = await recordItemFilterCandidate({ dialect, fixture, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
      scenarioName: 'memory-sort-null-user', fields: 'SortName', captureOrder: true, captureStartIndex: true,
      captureSortNames: true, captureResponseBodies: true, captureEndpointStages: true, captureCaseRuntimeErrors: true,
      captureFilesystemDomains: true, trackFilesystem: true, trackUserData: true,
      configuration: { EnableGroupingMoviesIntoCollections: false, EnableGroupingShowsIntoCollections: false },
      prepareScenario: async ({ database, programDataPath, user }) => {
        const initialPaths = { userRoot: path.join(programDataPath, 'root/default'), physicalA: path.join(programDataPath, 'library-content/A'),
          physicalB: path.join(programDataPath, 'library-content/B'), collections: path.join(programDataPath, 'data/collections'),
          libraryA: path.join(programDataPath, 'root/default/Library A'), libraryB: path.join(programDataPath, 'root/default/Library B'),
          collectionLibrary: path.join(programDataPath, 'root/default/Collection Library') };
        const paths: Record<string, string> = initialPaths;
        for (const value of Object.values(paths)) await mkdir((value as string | Buffer<ArrayBuffer | SharedArrayBuffer> | URL), { recursive: true });
        const itemPath = (item: typeof fixture['items'][number]): string => (item.pathKind == null ? undefined : paths[item.pathKind]) ?? (item.pathKind === 'child'
          ? path.join(itemPath(fixture.items.find(row => row.id === item.parentId)!), item.key + (item.type === 'Movie' ? '.mkv' : ''))
          : path.join(paths.physicalA, item.key));
        for (const item of fixture.items) {
          if (item.type === 'AggregateFolder') continue;
          const row = native.seedBaseItems.find(value => idKey(value.Id) === idKey(item.id));
          assert.ok(row, item.key);
          const values = recordedPostgresValues(columns.filter(column => !['Id', 'ParentId', 'TopParentId', 'Path', 'Data'].includes(column.name)), row);
          const data: Record<string, unknown> = { ...(item.data ?? {}) };
          if (item.type === 'CollectionFolder') data.PhysicalLocationsList = item.data!.PhysicalFolderIds!.map((id) => itemPath(fixture.items.find(value => value.id === id)!));
          assert.equal(await database.update('BaseItems', { Id: item.id.toUpperCase() },
            { ...values, Path: itemPath(item), Data: JSON.stringify(data) }), 1n, item.key);
        }
        for (const data of fixture.userData) {
          const item = fixture.items.find(row => row.key === data.itemKey);
          await database.insert('UserData', { ItemId: item!.id, UserId: user.Id, CustomDataKey: item!.id,
            AudioStreamIndex: null, IsFavorite: data.isFavorite, LastPlayedDate: data.lastPlayedDate,
            Likes: null, PlayCount: data.playCount, PlaybackPositionTicks: BigInt(data.positionTicks), Played: data.played,
            Rating: null, RetentionDate: null, SubtitleStreamIndex: null });
        }
      },
    });
    const differences: Array<{ name: string; scope: string; message: unknown }> = [] as { name: string; scope: string; message: unknown; }[];
    const check = (name: string, scope: string, operation: () => void) => { try { operation(); } catch (error) { differences.push({ name, scope, message: failureProperty(error, 'message') }); } };
    check('matrix', 'response/snapshot counts', () => {
      assert.equal(actual.httpCases, 14); assert.equal(actual.caseStages.length, 14);
    });
    const flattened = actual.cases.flatMap(item => item.endpoints.map(endpoint => ({ name: item.name, ...endpoint })));
    for (const [index, endpoint] of flattened.entries()) check(endpoint.name, endpoint.endpoint + ': complete HTTP', () => {
      const expected = native.http.records[index];
      assert.deepEqual([endpoint.name, endpoint.endpoint], [expected.name, expected.endpoint]);
      assert.equal(endpoint.response!.status, expected.response.status);
      assert.equal(endpoint.response!.contentType, expected.response.contentType);
      if (expected.response.status >= 400) assert.equal(endpoint.response!.bodyText, expected.response.bodyText);
      else assert.deepEqual(normalize(endpoint.response!.body, actual.serverId), expected.response.bodyJson);
    });
    for (const stage of actual.caseStages) for (const timing of (['before', 'after'] as const)) {
      check(stage.name + ':' + stage.endpoint + ':' + timing, 'candidate recorded media state', () => assert.deepEqual(fixtureValue(stage, timing, "database"), actual.beforeReads));
      check(stage.name + ':' + stage.endpoint + ':' + timing, 'UserData', () => assert.deepEqual(fixtureValue(stage, timing, "userData"), actual.userDataBeforeReads));
      check(stage.name + ':' + stage.endpoint + ':' + timing, 'four filesystem domains', () => assert.deepEqual(fixtureValue(stage, timing, "filesystemDomains"), actual.filesystemDomainsBeforeReads));
    }
    check('shutdown', 'complete candidate state after all hosts stopped', () => {
      assert.deepEqual(actual.afterReads, actual.beforeReads); assert.deepEqual(actual.afterShutdown, actual.beforeReads);
      assert.deepEqual(actual.userDataAfterShutdown, actual.userDataBeforeReads);
      assert.deepEqual(actual.filesystemDomainsAfterShutdown, actual.filesystemDomainsBeforeReads);
    });
    check('cleanup', 'resource ownership', () => assert.deepEqual(actual.cleanup, { runtimeClosed: true, databaseClosed: true,
      portReleased: true, postgresSchemasRemoved: dialect === 'postgres' ? true : null, programDataDirectoryRemoved: true }));
    const output = path.resolve(process.env.MEDIAMANAGER_MEMORY_SORT_NULL_USER_EVIDENCE
      ?? path.join(validationOutputRoot(), 'memory-sort-null-user'));
    await writeHttpEndpointEvidence(output, dialect, actual, { passed: differences.length === 0,
        phaseAcceptance: false, dialect, responses: 14, endpointSnapshots: 14, nativeProjectionSha256: sha256(nativeBytes),
        fixtureSha256: sha256(fixtureBytes), testSha256: sha256(await readFile(new URL(import.meta.url))),
        comparedFields: 'Complete HTTP JSON/status/contentType/error body with isolated ServerId normalization only; candidate per-endpoint recorded media tables/UserData/four filesystem domains unchanged, final post-host state and resource cleanup. Runtime diagnostics are retained separately. Original native evidence has three unchanged state windows, not per-endpoint snapshots or complete database coverage.', differences });
    assert.deepEqual(differences, []);
  });
}
