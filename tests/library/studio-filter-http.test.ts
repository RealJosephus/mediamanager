import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { recordItemFilterCandidate } from './item-filter-http-scenario.ts';

const input: typeof import('./fixtures/current-byname-filters/studio-input.json') = JSON.parse(await readFile(new URL('./fixtures/current-byname-filters/studio-input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/current-byname-filters/studio-recording.json') = JSON.parse(await readFile(new URL('./fixtures/current-byname-filters/studio-recording.json', import.meta.url), 'utf8'));
const expected: typeof import('./fixtures/current-byname-filters/studio-expected.json') = JSON.parse(await readFile(new URL('./fixtures/current-byname-filters/studio-expected.json', import.meta.url), 'utf8'));
const byName = new Map(native.cases.map(entry => [entry.name, entry]));
const dialect = 'postgres';

function response(source: { status: unknown; contentType: unknown; problem: unknown;
  startIndex?: unknown; totalRecordCount?: unknown; keys?: unknown; orderedKeys?: unknown; items?: unknown }) {
  const { status, contentType, problem, startIndex, totalRecordCount, keys, orderedKeys, items } = source;
  return { status, contentType, startIndex, totalRecordCount, keys, orderedKeys, items, problem };
}
const idKey = (value: unknown) => String(value).replaceAll('-', '').toLowerCase();

test(`${dialect}: Studio Items filters and GET mutations match frozen Jellyfin`, {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES,
}, async () => {
  const actual = await recordItemFilterCandidate({
    dialect, fixture: input, connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    scenarioName: 'studio-filter', fields: 'ParentId', captureOrder: true,
    captureParentItems: true, captureStartIndex: true, trackFilesystem: true,
  });
  assert.equal(actual.cases.length, input.cases.length);
  assert.equal(actual.httpCases, input.cases.reduce((sum, entry) => sum + (entry.endpoints ?? ['items', 'legacy']).length, 0));
  for (const entry of actual.cases) {
    const pinned = byName.get(entry.name);
    assert.ok(pinned, entry.name);
    assert.deepEqual(entry.endpoints.map(value => value.endpoint), pinned.endpoints, entry.name);
    for (const endpoint of entry.endpoints) {
      assert.deepEqual(response(endpoint.contract), response(pinned), `${dialect}:${entry.name}:${endpoint.endpoint}`);
    }
  }
  const before = actual.beforeReads, after = actual.afterReads;
  const originalIds = new Set(before.BaseItems.map((item: { Id: unknown }) => idKey(item.Id)));
  const added = after.BaseItems.filter((item: { Id: unknown }) => !originalIds.has(idKey(item.Id)));
  assert.equal(after.BaseItems.length, before.BaseItems.length + expected.mutations.baseItemsAdded.length);
  assert.deepEqual(added.map(item => {
    assert.ok(typeof item.Name === 'string' && typeof item.Path === 'string');
    return {
      name: item.Name, cleanName: item.CleanName,
      pathSuffix: item.Path.replaceAll('\\', '/').split('/').slice(1).join('/'),
    };
  }).sort((a, b) => a.name.localeCompare(b.name, 'en')),
  [...expected.mutations.baseItemsAdded].sort((a, b) => a.name.localeCompare(b.name, 'en')));
  assert.ok(added.every((item: { Type: unknown }) => item.Type === 'MediaBrowser.Controller.Entities.Studio'));
  for (const table of Object.keys(before).filter(name => name !== 'BaseItems')) {
    assert.deepEqual(after[table as keyof typeof after], before[table as keyof typeof before], `${dialect}:${table}`);
  }
  assert.deepEqual(actual.filesystemBeforeReads, []);
  assert.ok(actual.filesystemAfterReads);
  assert.deepEqual(actual.filesystemAfterReads.map(entry => entry.path).sort(),
    [...expected.mutations.directoriesAdded].sort());
  assert.ok(actual.filesystemAfterReads);
  assert.ok(actual.filesystemAfterReads.every(entry => entry.type === 'directory'));
  assert.deepEqual(actual.filesystemAfterShutdown, actual.filesystemAfterReads);
  assert.deepEqual(actual.cleanup, {
    runtimeClosed: true,
    databaseClosed: true,
    portReleased: true,
    postgresSchemasRemoved: true,
    programDataDirectoryRemoved: true,
  });
});
