import type { ConnectionOperation } from '../../src/database/postgres.js';
import type { exchange as exchangeDatabase } from '../../src/migration/emby/exchange.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { cloneDirectory } from '../../src/migration/emby/files.js';

interface ProviderRoundtrip {
  root: string;
  original: string;
  wireId: string;
  item: string;
  adminUser: string;
  exchange(mode: 'import' | 'export', source: string, output: string, schema: string, ...options: string[]): ReturnType<typeof exchangeDatabase>;
  postgres<Result>(schema: string, operation: ConnectionOperation<Result>): Promise<Result>;
  nativeProviders(instance: string): Promise<Record<string, string>>;
}

export async function verifyProviderRoundtrip({ root, original, wireId, item, exchange, postgres, nativeProviders, adminUser }: ProviderRoundtrip) {
  const instance = (name: string) => path.join(root, 'providers-' + name);
  const source = instance('source'), template = instance('template');
  const first = instance('manager'), emby = instance('emby'), second = instance('return'), repeated = instance('repeat');
  const originalFields = 'Tmdb=100|Imdb=tt1000|Tvdb=60|TvRage=600';
  await cloneDirectory(original, source);
  setProviders(source, originalFields);
  await exchange('import', source, first, 'migration_providers', '--admin-user', adminUser, '--admin-password-env', 'MM_TEST_ADMIN');
  await cloneDirectory(source, template);
  setProviders(template, 'Tmdb=100|IMDB=tt2000|Tvdb=62|Private=private');
  await postgres('migration_providers', async db => {
    for (const [ProviderId, ProviderValue] of [['Tmdb', '200'], ['Tvdb', '61'], ['TvRage', '601']] satisfies [string, string][])
      await db.update('BaseItemProviders', { ItemId: item, ProviderId }, { ProviderValue });
  });
  const exported = await exchange('export', first, emby, 'migration_providers', '--template', template);
  assert.equal(readProviders(emby), 'Tmdb=200|IMDB=tt2000|Tvdb=62|Private=private');
  const open = await conflicts(exported);
  assert.equal(open.length, 2);
  assert.deepEqual(open.map((i: { source: { values: unknown }; target: { values: unknown } }) => [i.source.values, i.target.values]), [
    [[['Tvdb', '61']], [['Tvdb', '62']]],
    [[['TvRage', '601']], []],
  ]);
  assert.ok(open.every((i: { source: { instanceId: string }; target: { instanceId: string } }) => i.source.instanceId.startsWith('jellyfin:') && i.target.instanceId.startsWith('emby:')));
  const imported = await exchange('import', emby, second, 'migration_providers_return');
  const state = await postgres('migration_providers_return', async db => Object.fromEntries(
    (await db.rows('BaseItemProviders', { where: { ItemId: item } })).map((r) => [r.ProviderId, r.ProviderValue] as const)));
  assert.deepEqual(state, { Tmdb: '200', Imdb: 'tt2000', Tvdb: '61', TvRage: '601', Private: 'private' });
  const reverse = await conflicts(imported);
  const final = await exchange('export', second, repeated, 'migration_providers_return');
  const again = await conflicts(final);
  assert.equal(readProviders(repeated), readProviders(emby));
  assert.deepEqual(reverse.map((i: { firstSeen: unknown }) => i.firstSeen), open.map((i: { firstSeen: unknown }) => i.firstSeen));
  assert.deepEqual(again.map((i: { firstSeen: unknown }) => i.firstSeen), open.map((i: { firstSeen: unknown }) => i.firstSeen));
  for (let i = 0; i < reverse.length; i++) {
    assert.equal(reverse[i].source.instanceId, open[i].target.instanceId);
    assert.equal(reverse[i].target.instanceId, open[i].source.instanceId);
  }
  const live = Object.fromEntries(Object.entries(await nativeProviders(repeated)).map(([key, value]) => [key.toLowerCase(), value] as const));
  assert.deepEqual(live, { tmdb: '200', imdb: 'tt2000', tvdb: '62', private: 'private' });
  const continued = await exchange('import', repeated, instance('continued'), 'migration_providers_continued');
  const persisted = await conflicts(continued);
  assert.deepEqual(persisted, reverse);
  return { merged: live, conflicts: open, returnRounds: 2 };

  function withEmbyDatabase<Result>(instance: string, operation: (arg: DatabaseSync) => Result) {
    const db = new DatabaseSync(path.join(instance, 'data/library.db'));
    try {
      return operation(db);
    } finally {
      db.close();
    }
  }
  function readProviders(instance: string) {
    return withEmbyDatabase(instance, (db) => db.prepare('SELECT ProviderIds FROM MediaItems WHERE Id=?').get(wireId)!.ProviderIds);
  }
  function setProviders(instance: string, providers: string) {
    withEmbyDatabase(instance, (db) => {
      assert.equal(db.prepare('UPDATE MediaItems SET ProviderIds=? WHERE Id=?').run(providers, wireId).changes, 1);
    });
  }
}

async function conflicts(result: { report: string }) {
  const { issues } = JSON.parse(await readFile(result.report, 'utf8'));
  return issues.filter((i: { status: string; field: string }) => i.status === 'conflict' && i.field === 'Providers').map((i: { evidence: unknown }) => i.evidence)
    .sort((a: { provider: string }, b: { provider: string }) => a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0);
}
