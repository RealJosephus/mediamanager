import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { collectExternalSearch } from '../../src/library/external-search.js';
import { fixturePackage, pluginFixture, readPluginEntry } from './fixture.ts';
import type { Controls } from './fixtures/catalog-search.mts';

const item = (n: number, Score: number) => ({ ItemId: n.toString().repeat(32), Score });
async function installed(t: TestContext) {
  const controls: Controls = { opened: Promise.withResolvers(), release: Promise.withResolvers(), seen: [], closed: [],
    candidates: {
      rank: [item(2, 0.75), item(3, 0.75), item(4, 0.5), item(5, 1)],
      preferred: [item(1, 0.75), item(2, 0.25)], broken: [item(4, 1)],
      invalid: [item(5, 0.5), { ItemId: 'private path', Score: 1 }],
      excessive: [item(1, Number.MAX_VALUE)],
    } };
  const { root, host } = await pluginFixture(t, { options: { fixture: controls } });
  const directory = await fixturePackage(root);
  await writeFile(path.join(directory, 'index.js'), await readPluginEntry(new URL('./fixtures/catalog-search.mts', import.meta.url)));
  await host.install(directory);
  const warnings: string[] = [];
  const types = ['Movie'];
  const find = (searchterm: string, signal?: AbortSignal, limit = 3) =>
    collectExternalSearch(host.entries('search'), { searchterm, includeitemtypes: types, limit }, 'viewer', signal,
      message => warnings.push(message));
  return { host, controls, find, warnings, types };
}

test('independent indexes preserve priority and duplicate references for SQL and close at the requested limit', async t => {
  const { find, controls, warnings, types } = await installed(t);
  assert.equal(await find('skip'), undefined);
  assert.equal(await find('rank', undefined, 0), undefined);
  const result = await find('rank');
  assert.deepEqual(result, [...controls.candidates.preferred, ...controls.candidates.rank.slice(0, 3)]
    .map(row => ({ id: row.ItemId, score: row.Score })));
  assert.deepEqual(controls.seen, [{ searchTerm: 'rank', limit: 3, user: { Id: 'viewer' }, parentId: null,
    includeItemTypes: ['Movie'], excludeItemTypes: [], mediaTypes: [] }]);
  assert.deepEqual(types, ['Movie']);
  assert.notEqual(controls.seen[0].includeItemTypes, types);
  assert.deepEqual(controls.closed, ['rank']);
  assert.deepEqual(warnings, []);
  for (const term of ['broken', 'invalid', 'excessive']) assert.equal(await find(term), undefined);
  assert.deepEqual(warnings, Array(3).fill("Search provider 'External index' failed."));
  assert.deepEqual(controls.closed, ['rank', 'broken', 'invalid', 'excessive']);
});

test('search cancellation releases a pending index cursor and prevents further reads', { timeout: 30000 }, async t => {
  const { find, controls, warnings } = await installed(t);
  const caller = new AbortController();
  const cancelled = assert.rejects(find('pending', caller.signal), { name: 'AbortError' });
  const provider = await controls.opened.promise;
  caller.abort();
  await cancelled;
  assert.equal(provider.aborted, true);
  assert.deepEqual(controls.closed, ['pending']);
  assert.deepEqual(warnings, []);
  await assert.rejects(find('rank', caller.signal), { name: 'AbortError' });
  assert.equal(controls.seen.length, 1);
});

test('disabling a search plugin waits for a late cursor and revokes its activation', { timeout: 30000 }, async t => {
  const { find, host, controls, warnings } = await installed(t);
  const late = find('late');
  const provider = await controls.opened.promise;
  const revoked = new Promise(resolve => provider.addEventListener('abort', resolve, { once: true }));
  const disabled = host.setEnabled('fixture', false);
  try { await revoked; } finally { controls.release.resolve(); }
  await disabled;
  assert.equal(await late, undefined);
  assert.deepEqual(host.entries('search'), []);
  assert.deepEqual(controls.closed, ['late']);
  assert.deepEqual(warnings, []);
  await host.setEnabled('fixture', true);
  assert.equal((await find('rank'))?.length, 5);
});

test('invalid search contracts roll back earlier registrations', async t => {
  const { root, host } = await pluginFixture(t);
  for (const missing of ["name:''", 'priority:1.5', 'canSearch:1', 'search:null']) {
    const directory = await fixturePackage(root);
    await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
      await context.register('search', {name:'Valid', search() {return [];}});
      await context.register('search', {name:'Another', search() {return [];}, ${missing}});
    }`);
    await assert.rejects(host.install(directory), /search/i);
    assert.deepEqual(host.entries('search'), []);
  }
});
