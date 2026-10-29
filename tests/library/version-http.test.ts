import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import { createPlaybackState } from '../playback/runtime-state.ts';
import path from 'node:path';
import { expandStatePath } from './fixture-state-path.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dependencyOrder } from '../../src/database/model.js';
import { createTestRuntime } from '../helpers/runtime.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { recordVersionHttp } from './version-http-scenario.ts';
import { createPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { projectPlaybackInfoBody, projectProblemTrace } from '../helpers/http-body-projection.ts';

const fixture: typeof import('./fixtures/media-versions/http-seed.json')=JSON.parse(await readFile(new URL('./fixtures/media-versions/http-seed.json',import.meta.url),'utf8'),(_,v)=>v&&typeof v==='object'&&'$integer' in v?BigInt(v.$integer):v);
const native = parseLosslessJson(await readFile(new URL('./fixtures/media-versions/http-native.json',import.meta.url),'utf8')) as typeof import('./fixtures/media-versions/http-native.json');
const normalize = (records: Awaited<ReturnType<typeof recordVersionHttp>> | typeof native) => records.map((record) => ({ ...record,
  body: record.name.startsWith('playback-') || record.name === 'restricted-playback'
    ? projectPlaybackInfoBody(record.body, { status: record.status }) : projectProblemTrace(record.body, record.status),
}));
const idKey = (value: unknown) => value == null ? null : String(value).replaceAll('-', '').toLowerCase();
function parentFirstBaseItems<Entry>(rows: Iterable<Entry>) {
  const pending = [...rows], ordered = [], inserted = new Set<null | string>();
  while (pending.length) {
    const index = (pending as ReadonlyArray<{ ParentId: unknown; OwnerId: unknown; }>).findIndex((row: { ParentId: unknown; OwnerId: unknown; }) => [row.ParentId, row.OwnerId]
      .every(reference => reference == null || inserted.has(idKey(reference))));
    if (index < 0) throw new Error('BaseItems seed contains an unresolved parent or owner cycle.');
    const [row] = pending.splice(index, 1);
    ordered.push(row); inserted.add(idKey(fixtureValue(row, "Id")));
  }
  return ordered;
}
test('16 actual native HTTP version/detail/permissions cases match on PostgreSQL',
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
  const db = await createPostgresTestDatabase(t, 'version_http');
  const state = await createPlaybackState();
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  try{
    for (const table of dependencyOrder()) {
      const rows = table.name === 'BaseItems'
        ? parentFirstBaseItems(fixture.tables[table.name] ?? []) : fixture.tables[(table.name as keyof typeof fixture.tables)] ?? [];
      for (const source of rows) {
        const row = { ...source };
        if (table.name === 'BaseItems') for (const macro of ['%AppDataPath%', '%MetadataPath%']) (row as { Path: unknown }).Path = expandStatePath(fixtureValue(row, "Path"), macro, macro);
        await db.insert(table.name, row);
      }
    }
    const configuration: Record<string, unknown> = { ...fixture.settings.configuration };
    runtime=await createTestRuntime({...fixture.settings,
      configuration: testDouble<NonNullable<Parameters<typeof createTestRuntime>[0]['configuration']>>(configuration),
      programDataPath:state.root,metadataPath:path.join(state.root,'metadata'),database:db,onError:()=>{}});
    const actual=await recordVersionHttp(`http://127.0.0.1:${runtime.networkHost.listeners.find(entry => entry.scheme === 'http' && entry.bound)!.port}`);
    assert.equal(actual.length,16);
    assert.deepEqual(normalize(actual),normalize(native));
  }finally{
    try { if(runtime)await runtime.close(); } finally { await state.close(); }
  }
});
