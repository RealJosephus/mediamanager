import { requireFixture } from '../helpers/required-fixture.ts';
import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { parseLosslessJson } from '../../src/core/json.js';
import { persistVideoVersionRelations } from '../../src/library/video-version-relations.js';
import { persistMetadata, persistImageMetadata } from '../../src/metadata/persistence.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { DomainStore } from '../../src/database/domain-store.js';
import { tableDefinition } from '../../src/database/model.js';
import { setupChildrenFixture } from '../metadata/children-fixture.ts';
import { applyNativeItemValues, newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { assertProjectedEqual } from '../comparison-observations.ts';

const root = new URL('./fixtures/video-version-relations/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8')))) as [typeof import('./fixtures/video-version-relations/input.json'), LosslessFixture<typeof import('./fixtures/video-version-relations/native.json'), 'runTimeTicks'>, typeof import('./fixtures/video-version-relations/provenance.json')];
const blank = (table: string) => Object.fromEntries(tableDefinition(table).columns.filter(column => !column.generated)
  .map(column => [column.name, column.nullable ? null : column.clrType === 'bool' ? false
    : column.type === 'TEXT' ? '' : column.type === 'BLOB' ? new Uint8Array() : column.clrType === 'long' ? 0n : 0] as const));
const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const functional = <Row extends { exception: unknown }>({ exception, ...value }: Row) => ({ ...value, failed: exception != null });
type VersionCase = (typeof input.cases)[number];
type SeedRow = { Id: string; RunTimeTicks?: bigint | number | string | null; [field: string]: unknown };
const seedRows = (sample: VersionCase) => {
  const rows: SeedRow[] = structuredClone(input.common.rows);
  for (const change of sample.rows ?? []) {
    const row = rows.find(row => row.Id === change.Id);
    if (row) Object.assign(row, change);
    else rows.push({ ...change });
  }
  for (const row of rows) if (row.RunTimeTicks != null) row.RunTimeTicks = BigInt(row.RunTimeTicks);
  return rows;
};
const itemFor = (sample: { item?: {} } | undefined) => {
  const { Type, ...values } = { ...structuredClone(input!.common.item), ...structuredClone(requireFixture(sample, "sample").item ?? {}) };
  const nativeType = Type === 'Audio' ? 'MediaBrowser.Controller.Entities.Audio.Audio'
    : 'MediaBrowser.Controller.Entities.Movies.Movie';
  return applyNativeItemValues(newNativeItemEntity(nativeType),
    { Genres: [], Studios: [], Tags: [], ProviderIds: {}, LockedFields: [] }, values);
};

test('video version relation oracle seals actual EF execution, sources, failure boundaries and exact Int64', async () => {
  for (const file of provenance!.fixtureFiles) {
    const filename = file.path === 'tests/Directory.Build.props' ? new URL('../../../Directory.Build.props', root)
      : new URL(file.path.split('/').at(-1)!, root);
    assert.equal(createHash('sha256').update(await readFile(filename)).digest('hex'), file.sha256, file.path);
  }
  assert.equal(native!.actualFrozenVideoVersionRelations, true);
  assert.equal(native!.inputSha256, provenance!.fixtureFiles[0].sha256);
  assert.equal(native!.scope, provenance!.scope); assert.deepEqual(native!.assemblies, provenance!.assemblies);
  assert.deepEqual(native!.results.map((row) => row.name), input!.cases.map((row) => row.name));
  assert.equal(native!.results.length, 26);
  assert.equal(native!.results[0].items.find((row) => row.id === input!.common.rows.find((row) => row.RunTimeTicks)!.Id)!.runTimeTicks, 9007199254740995n);
  assert.deepEqual(native!.results.map((row) => row.exception != null), input!.cases.map((row) => Boolean(row.expectException)));
});

async function fixture(t: import('node:test').TestContext, dialect: string, sample: VersionCase) {
  const schema = 'version_relations_' + randomUUID().replaceAll('-', '').slice(0, 18);
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, schema, create: true });
  const store = new DomainStore<PostgresDatabase>(database);
  t.after(async () => {
    if (dialect === 'postgres') {
      await database.client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await database.client.query(`DROP SCHEMA "${schema}__mm" CASCADE`);
    }
    await store.close();
  });
  for (const row of seedRows(sample)) await database.insert('BaseItems', { ...blank('BaseItems'), ...row });
  for (const row of sample.links ?? []) await database.insert('LinkedChildren', row);
  for (const table of sample.tables ?? []) for (const row of table.rows) {
    const values: Record<string, unknown> = { ...blank(table.name), ...row };
    if (Array.isArray(values.KeyframeTicks)) values.KeyframeTicks = JSON.stringify(values.KeyframeTicks);
    await database.insert(table.name, values);
  }
  if (sample.trigger) {
    // EF stores Guid parameters in upper case; these controlled Node seeds
    // retain input spelling. Match the same identity in each raw SQL trigger.
    const trigger = sample.trigger.replace(/'([0-9A-F-]{36})'/gu, (_, value) => "'" + value.toLowerCase() + "'");
    const event = /AFTER (.+?) WHEN/u.exec(trigger)![1];
    const condition = /WHEN (.+?) BEGIN/u.exec(trigger)![1].replace(/\b(OLD|NEW)\.([A-Za-z]+)/gu, '$1."$2"');
    const table = / ON ([A-Za-z]+)/u.exec(event)![1], action = event.slice(0, event.indexOf(' ON '));
    const quotedAction = action.replace(/UPDATE OF ([A-Za-z]+)/u, 'UPDATE OF "$1"');
    await database.client.query(`CREATE FUNCTION "${schema}".fail_save() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Controlled version relation failure'; END $$`);
    await database.client.query(`CREATE TRIGGER fail_save AFTER ${quotedAction} ON "${schema}"."${table}"
      FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION "${schema}".fail_save()`);
  }
  return { database, store };
}

async function project<Value>(database: PostgresDatabase, sample: VersionCase, exception: Value) {
  const items = (await database.rows('BaseItems')).filter(row => row.Type !== 'PLACEHOLDER').map(row => ({
    id: row.Id.toLowerCase(), name: row.Name, path: row.Path, ownerId: row.OwnerId?.toLowerCase() ?? null,
    primaryVersionId: row.PrimaryVersionId?.toLowerCase() ?? null, presentationUniqueKey: row.PresentationUniqueKey,
    runTimeTicks: row.RunTimeTicks
  })).sort((a, b) => ordinal(a.id, b.id));
  const links = (await database.rows('LinkedChildren')).map(row => ({ parentId: row.ParentId.toLowerCase(),
    childId: row.ChildId!.toLowerCase(), childType: row.ChildType, sortOrder: row.SortOrder }))
    .sort((a, b) => ordinal(a.parentId, b.parentId) || a.sortOrder - b.sortOrder);
  const tables: Array<{ name: unknown; rows: unknown }> = [];
  for (const table of sample.tables ?? []) {
    const rows = (await database.rows(table.name)).map(row => table.projection.map((column: string | number) => row[column] == null ? null : String(row[column]).toLowerCase()))
      .sort((a, b) => ordinal(a.join('|'), b.join('|')));
    tables.push({ name: table.name, rows });
  }
  return { name: sample.name, exception, items, links, tables };
}

for (const dialect of ['postgres']) for (const sample of input!.cases) for (const mode of ['relations', 'metadata']) {
  test(`${dialect}: native video version ${mode} ${sample.name}`,
    { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
      const { database, store } = await fixture(t, dialect, sample), item = itemFor(sample);
      const loaded = { item, snapshot: (await database.rows('BaseItems', { where: { Id: item.Id } }))[0], relationships: {},
        parents: [], collectionFolders: [], sortName: () => 'controlled-sort-name',
        capturePathScope: () => ({ reversePath: <Value>(value: Value) => value }) };
      const cancellation = new AbortController();
      if (sample.cancelled) cancellation.abort();
      let exception = null;
      try {
        for (let iteration = 0; iteration < (sample.repeat ?? 1); iteration++) {
          if (mode === 'metadata') await persistMetadata(store, loaded, { Item: item }, { signal: cancellation.signal });
          else await store.transaction(async db => {
            cancellation.signal.throwIfAborted();
            await db.update('BaseItems', { Id: item.Id }, { Name: item.Name, Path: item.Path,
              PrimaryVersionId: item.PrimaryVersionId ?? null, PresentationUniqueKey: item.PresentationUniqueKey });
            await persistVideoVersionRelations(db, item);
          });
        }
      } catch (error) {
        exception = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status'),
          nativeException: failureProperty(error, 'nativeException'), parameterName: failureProperty(error, 'parameterName'), stack: failureProperty(error, 'stack') };
        if (sample.cancelled) assert.ok(cancellation.signal.aborted
          && (failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'ABORT_ERR' || failureProperty(error, 'code') === 'cancelled'), (failureProperty(error, 'stack') as string | Error | undefined));
        if (sample.trigger) assert.equal(failureProperty(error, 'code'), 'P0001', (failureProperty(error, 'stack') as string | Error | undefined));
        if (['owned-extra-blocks-direct-orphan-delete', 'foreign-link-blocks-direct-orphan-delete'].includes(sample.name)) assert.equal(failureProperty(error, 'code'), '23503', (failureProperty(error, 'stack') as string | Error | undefined));
        if (sample.name === 'manual-sort-collision-rolls-back') {
          assert.equal(failureProperty(error, 'code'), 'version-link-conflict'); assert.equal(failureProperty(error, 'status'), 500);
        }
      }
      assert.equal(cancellation.signal.aborted, sample.cancelled === true);
      assertProjectedEqual(t, sample.name, await project(database, sample, exception), native!.results.find((row) => row.name === sample.name)!, functional);
    });
}

for (const mode of ['version-link-conflict', 'database-failure']) test(
  `postgres: converted remote image keeps its bytes across ${mode} during relation save`,
  { skip: !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
    const value = await setupChildrenFixture(t), { database, store } = value;
    const sample = input!.cases.find((entry) => entry.name === (mode === 'version-link-conflict'
      ? 'manual-sort-collision-rolls-back' : 'failure-insert-links'));
    for (const row of seedRows(sample!)) await database.insert('BaseItems', { ...blank('BaseItems'), ...row });
    for (const row of sample!.links ?? []) await database.insert('LinkedChildren', row);
    if (mode === 'database-failure') await database.client.query(`
      CREATE FUNCTION version_image_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Controlled image relation failure'; END; $$;
      CREATE TRIGGER version_image_failure BEFORE INSERT ON "LinkedChildren"
      FOR EACH ROW EXECUTE FUNCTION version_image_failure()`);
    const item = itemFor(sample), remotePath = 'https://version-image.invalid/original.png';
    await database.insert('BaseItemImageInfos', { Id: randomUUID(), ItemId: item.Id, ImageType: 0,
      Path: remotePath, DateModified: '0001-01-01T00:00:00.0000000Z', Width: 0, Height: 0, Blurhash: null });
    const loaded = await value.loadContext(item.Id);
    try {
      loaded.saveLocalMetadataEnabled = false;
      const beforeRows = await database.rows('BaseItems'), beforeLinks = await database.rows('LinkedChildren');
      const imageHost = value.host.images, images = loaded.context.images, logs: Array<{ name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown }> = [] as { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; }[];
      const bytes = await readFile(new URL('../images/fixtures/processor/original-http.png', import.meta.url));
      let requests = 0, persistedImages = 0, convertedPath: undefined | string, convertedBytes: Awaited<ReturnType<typeof loaded.imageAssets.read>> | undefined;
      imageHost.lookup = async host => {
        assert.equal(host, 'version-image.invalid');
        return ['93.184.216.34'];
      };
      imageHost.fetch = async url => {
        assert.equal(url, remotePath); requests++;
        return new Response(bytes, { headers: { 'content-type': 'image/png' } });
      };
      imageHost.logger = { error: error => logs.push({ name: failureProperty(error, 'name'), message: failureProperty(error, 'message'),
        code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }) };
      loaded.onImageRemoteChange = async () => {
        convertedPath = images[0].Path; assert.equal(convertedPath.startsWith('http'), false);
        convertedBytes = await loaded.imageAssets.read(convertedPath); assert.deepEqual(convertedBytes, bytes);
        await store.transaction(db => persistVideoVersionRelations(db, item));
      };
      const update = () => imageHost.updateImages(loaded, images, { persistImages: async current => {
        persistedImages++; return persistImageMetadata(store, loaded, current);
      } });
      if (mode === 'version-link-conflict') {
        assert.equal(await update(), true);
      } else {
        await assert.rejects(update, { code: 'P0001' });
      }
      t.diagnostic(JSON.stringify({ mode, logs }));
      assert.equal(requests, 1); assert.equal(persistedImages, mode === 'version-link-conflict' ? 1 : 0);
      assert.deepEqual(await loaded.imageAssets.read(convertedPath!), convertedBytes);
      assert.deepEqual(await imageHost.processor.getImageSize(requireFixture(convertedBytes, 'converted image bytes'), requireFixture(convertedPath, 'converted image path'), {}), { Width: 1, Height: 1 });
      assert.deepEqual(await database.rows('BaseItems'), beforeRows);
      assert.deepEqual(await database.rows('LinkedChildren'), beforeLinks);
      const [savedImage] = await database.rows('BaseItemImageInfos', { where: { ItemId: item.Id } });
      assert.equal(savedImage.Path, mode === 'version-link-conflict' ? convertedPath : remotePath);
    } finally { await loaded.dispose(); }
  });

for (const dialect of ['postgres']) test(`${dialect}: the version snapshot rejects external links without advancing the baseline`,
  { skip: dialect === 'postgres' && !process.env.MEDIAMANAGER_TEST_POSTGRES }, async t => {
    const fixture = await setupChildrenFixture(t);
    await fixture.seed({ target: 'owner', items: [{ key: 'owner', type: 'Movie', Id: input!.common.item.Id },
      { key: 'child', type: 'Movie', Id: input!.common.rows[2].Id }] });
    const loaded = await fixture.loadContext(input!.common.item.Id), baseline = structuredClone(loaded.versionLinks);
    await fixture.database.insert('LinkedChildren', { ParentId: loaded.item.Id, ChildId: input!.common.rows[2].Id, ChildType: 3, SortOrder: 0 });
    const before = await fixture.database.rows('BaseItems'), links = await fixture.database.rows('LinkedChildren');
    loaded.item.Overview = 'Must not replace an external version relation';
    await assert.rejects(persistMetadata(fixture.store, loaded, { Item: loaded.item }), { code: 'metadata-conflict', status: 409 });
    assert.deepEqual(await fixture.database.rows('BaseItems'), before);
    assert.deepEqual(await fixture.database.rows('LinkedChildren'), links);
    assert.deepEqual(loaded.versionLinks, baseline);
  });
