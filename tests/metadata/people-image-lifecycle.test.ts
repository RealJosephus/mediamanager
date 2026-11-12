import { fixtureValue, fixtureObject, fixtureRows, fixtureString } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import type { MetadataExistingImageRow } from '../../src/metadata/images.js';
import { installPeopleImageSaveProbe } from './people-image-save-probe.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setupChildrenFixture, useIdentityPathReversalControl } from './children-fixture.ts';
import { projectStatePath } from '../library/fixture-state-path.ts';
import { PeopleMetadataLifecycleHost } from '../../src/metadata/people-lifecycle.js';
import { saveMetadataItem } from '../../src/metadata/save-item.js';
import { tableDefinition } from '../../src/database/model.js';
import { dateText, MIN_DATE } from '../../src/library/records.js';
import { assertProjectedEqual } from '../comparison-observations.ts';

const root = new URL('./fixtures/people-image-lifecycle/', import.meta.url);
const [native, input, provenance] = await Promise.all(['native.json', 'input.json', 'provenance.json'].map(async filename => JSON.parse(await readFile(new URL(filename, root), 'utf8')))) as [typeof import('./fixtures/people-image-lifecycle/native.json'), typeof import('./fixtures/people-image-lifecycle/input.json'), typeof import('./fixtures/people-image-lifecycle/provenance.json')];
const parentId = '96000000-0000-0000-0000-000000000001', oldId = '96000000-0000-0000-0000-000000000002';
const originalDate = '2025-01-02T03:04:05.0000000Z';
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
function comparison(record: unknown) {
  const { exception, signalAborted, calls, ...value } = fixtureObject(record);
  const events = fixtureRows(calls).filter(call => call.action !== 'log');
  return { ...value, failed: exception != null, calls: events.map(call => call.action === 'save'
    ? { ...call, item: Object.fromEntries(Object.entries(fixtureObject(call.item)).filter(([key]) => key !== 'ProviderIds' && key !== 'imageCount')) } : call) };
}
const compare = (actual: unknown, expected: unknown) => assert.deepEqual(comparison(actual), comparison(expected));

test('person image recording binds real assembly, SQL failure controls and exact image bytes', async () => {
  for (const file of Object.values(provenance.files)) assert.equal(hash(await readFile(new URL('../../' + file.path, import.meta.url))), file.sha256, file.path);
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.imageSha256, provenance.files.image.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(input.length, 17); assert.equal(native.results.length, input.length);
  assert.equal(new Set(native.results.map(sample => sample.name)).size, input.length);
  assert.deepEqual(native.results.map(sample => sample.exception != null), input.map(sample => Boolean(sample.expectException)));
});

test('person image comparison detects omitted image saves and reverted partial commits', () => {
  for (const name of ['new-remote-primary', 'final-save-io-retains-local-image', 'existing-image-insert-failure-retains-deletion'] as const) {
    const expected = native.results.find(sample => sample.name === name);
    assert.ok(expected);
    const changed: Record<string, unknown> = structuredClone(expected);
    if (name === 'new-remote-primary') changed.calls = fixtureRows(changed, 'calls').filter(call => call.action !== 'images');
    else if (name.includes('final-save')) changed.files = [];
    else changed.images = [{ ItemId: expected.items[0].Id, Path: expected.files[0].Path, Width: 1, Height: 1 }];
    assert.throws(() => compare(changed, expected), { code: 'ERR_ASSERTION' });
  }
});

async function fixtureFor(t: test.TestContext, _dialect: string, sample: { imageFailureAt?: number;
  caseSensitive?: false | true;
  normalized?: false | true;
  unsupported?: unknown;
  existing?: Array<{ Name: string; primary: string; }>;
  directoryFailure?: unknown;
  cancelled?: unknown;
  dimensionFailure?: boolean;
  dimensions?: { Width: number; Height: number; };
  blurFailure?: boolean;
  failureAt?: number;
  failure?: string;
  cancelOnAdded?: unknown;
  eventThrows?: unknown;
}) {
  const fixture = await setupChildrenFixture(t);
  useIdentityPathReversalControl(fixture);
  fixture.configuration.EnableCaseSensitiveItemIds = sample.caseSensitive ?? false;
  fixture.configuration.EnableNormalizedItemByNameIds = sample.normalized ?? true;
  await fixture.seed({ target: 'parent', items: [{ key: 'parent', type: sample.unsupported ? 'Person' : 'Movie', Id: parentId, Name: 'Original Parent' }] });
  await fixture.database.insert('Peoples', { Id: oldId, Name: 'Old Credit', PersonType: 'Actor' });
  await fixture.database.insert('PeopleBaseItemMap', { ItemId: parentId, PeopleId: oldId, Role: 'Old Role', ListOrder: 0, SortOrder: null });
  const loaded = await fixture.loadContext(parentId), updates = fixture.host.updates;
  const lifecycle = new PeopleMetadataLifecycleHost({ store: fixture.store, loaded, updates });
  for (const definition of sample.existing ?? []) {
    const person = await lifecycle.createPerson(definition.Name);
    person.item.DateCreated = person.item.DateModified = person.item.DateLastSaved = originalDate;
    person.item.Overview = 'Original Person'; person.item.ProviderIds = (fixtureValue(definition, "ProviderIds") as null | import('../../src/library/native-item-entity-contracts.js').NativeProviderIds | null | undefined) ?? {};
    if (definition.primary) {
      const imagePath = definition.primary === 'local' ? path.join(person.item.Path!, 'folder.png') : definition.primary;
      if (definition.primary === 'local') await writeFile(imagePath, await readFile('tests/images/fixtures/processor/original-http.png'));
      person.context.images!.push({ Path: imagePath, Type: 'Primary', Width: 1, Height: 1, Blurhash: Buffer.from('controlled'), DateModified: MIN_DATE });
    }
    await lifecycle.createItems(person);
  }
  if (sample.directoryFailure) {
    const failedPath = loaded.personIdentity((sample.directoryFailure as string)).Path;
    await mkdir(path.dirname(failedPath), { recursive: true }); await writeFile(failedPath, 'blocked directory');
  }
  const calls: Array<{ action: string; url?: string; cancellable?: boolean; item?: ReturnType<typeof projection>; parent?: null | string; reason?: undefined | number; people?: Array<{ Name: string | null | undefined; Type: string | number | null | undefined; Role: string | null; SortOrder: {} | null; ProviderIds: { [x: string]: unknown; }; }> }> = [], cancellation = new AbortController();
  if (sample.cancelled) cancellation.abort();
  const projection = (item: import('../../src/metadata/update-host.js').MetadataEventItem, images: readonly MetadataExistingImageRow[] = []) => ({ Id: item.Id!.toLowerCase(), Name: item.Name, Type: item.Type,
    Path: projectStatePath((fixtureValue(item, "Path") as string)!, fixture.stateRoot) ?? null,
    saved: fixtureValue(item, "DateLastSaved") != null && dateText(item.DateLastSaved) !== MIN_DATE,
    ProviderIds: { ...item.ProviderIds }, imageCount: images.length });
  fixture.host.images.processor.getImageSize = async () => {
    if (sample.dimensionFailure) throw Object.assign(new Error('Injected image dimension failure'), { code: 'io' });
    return sample.dimensions ?? { Width: 1, Height: 1 };
  };
  fixture.host.images.processor.getImageBlurHash = async () => {
    if (sample.blurFailure) throw Object.assign(new Error('Injected image BlurHash failure'), { code: 'io' });
    return 'controlled';
  };
  fixture.host.images.lookup = async host => {
    assert.equal(host, 'isolated.invalid');
    return ['93.184.216.34'];
  };
  fixture.host.images.fetch = async url => {
    calls.push({ action: 'fetch', url, cancellable: false });
    if (url.endsWith('404')) return new Response('Missing', { status: 404 });
    if (url.endsWith('500')) return new Response('Retryable', { status: 500 });
    if (url.endsWith('io')) throw Object.assign(new Error('Injected image download failure'), { code: 'io' });
    return new Response(await readFile('tests/images/fixtures/processor/original-http.png'), { headers: { 'content-type': 'image/png' } });
  };
  let activePerson: Awaited<ReturnType<typeof reload>>;
  const reload = loaded.reloadMetadataContext;
  loaded.reloadMetadataContext = async (reference: null | string | { Id: string; }, options: import('../../src/metadata/loaded-context.js').MetadataLoadOptions) => {
    const context = await reload(reference, options);
    if (context.item.Type === 'Person') activePerson = context;
    return context;
  };
  installPeopleImageSaveProbe(fixture, sample, calls, projection);
  let personSaves = 0;
  const originalInsert = fixture.database.insert.bind(fixture.database), originalUpdate = fixture.database.update.bind(fixture.database);
  const inspect = (row: PostgresRow | NativeItemRow, changes: PostgresRow) => {
    const type = fixtureString(row, 'Type');
    if (!['MediaBrowser.Controller.Entities.Person', 'MediaBrowser.Controller.Entities.Movies.Movie'].includes(type)) return;
    const updated = { ...row, ...changes };
    const Name = fixtureValue(updated, 'Name');
    assert.ok(Name == null || typeof Name === 'string');
    const item = { ...updated, Id: fixtureString(updated, 'Id'), Name, Type: type.split('.').at(-1) };
    calls.push({ action: 'save', item: projection(item), cancellable: item.Type === 'Movie' });
    if (item.Type === 'Person' && ++personSaves === (sample.failureAt ?? 1) && sample.failure === 'person'
      || item.Type === 'Movie' && sample.failure === 'parent') throw Object.assign(new Error('Injected save failure'), { code: 'io' });
  };
  fixture.database.insert = async (table: string, row: PostgresRow) => {
    if (table === 'BaseItems') inspect(row, {});
    return originalInsert(table, row);
  };
  fixture.database.update = async (table, where, changes) => {
    if (table === 'BaseItems') inspect((await fixture.database.rows(table, { where }))[0], changes);
    return originalUpdate(table, where, changes);
  };
  updates.on('ItemAdded', ({ Item, Parent }) => {
    calls.push({ action: 'added', item: projection(Item, ((fixtureValue(Item, "Type") === 'Person' ? activePerson?.context!.images ?? [] : [] as Parameters<typeof projection>[1]) as Parameters<typeof projection>[1])), parent: Parent?.Id.toLowerCase() ?? null });
    if (sample.cancelOnAdded) cancellation.abort();
    if (sample.eventThrows) throw new Error('Injected event failure');
  });
  updates.on('ItemUpdated', ({ Item, UpdateReason }) => calls.push({ action: 'updated', item: projection(Item, ((fixtureValue(Item, "Type") === 'Person' ? activePerson?.context!.images ?? [] : [] as Parameters<typeof projection>[1]) as Parameters<typeof projection>[1])), reason: UpdateReason }));
  const originalPeople = updates.updatePeople.bind(updates);
  updates.updatePeople = async (context, people, options) => {
    if (!sample.unsupported && people != null) calls.push({ action: 'credits', people: people.filter((value): value is NonNullable<typeof value> => Boolean(value)).map(person => ({ Name: person!.Name, Type: person!.Type,
      Role: person!.Role ?? null, SortOrder: person!.SortOrder ?? null, ProviderIds: { ...person!.ProviderIds } })) });
    if (sample.failure === 'credits') throw Object.assign(new Error('Injected credits failure'), { code: 'io' });
    return originalPeople(context, people, options);
  };
  return { ...fixture, loaded, updates, calls, cancellation };
}

async function capture(fixture: Awaited<ReturnType<typeof fixtureFor>>, sample: { name: unknown },
  exception: null | { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown }) {
  const { database, calls, stateRoot } = fixture;
  const names = await database.rows('Peoples');
  const credits = ((await database.rows('PeopleBaseItemMap', { where: { ItemId: parentId } })) as Array<{ ListOrder: number; }>).sort((a: { ListOrder: number; }, b: { ListOrder: number; }) => a.ListOrder - b.ListOrder)
    .map((row) => ({ Name: names.find((person) => person.Id === fixtureValue(row, "PeopleId"))!.Name, Type: names.find((person) => person.Id === fixtureValue(row, "PeopleId"))!.PersonType,
      Role: fixtureValue(row, "Role"), ListOrder: row.ListOrder, SortOrder: fixtureValue(row, "SortOrder") }));
  const columns = new Map(tableDefinition('BaseItems').columns.map(column => [column.name, column] as const));
  const items = (await database.rows('BaseItems')).filter((row) => row.Id !== parentId && row.Type !== 'PLACEHOLDER').sort((a, b) => (fixtureValue(a, "Id") as string).toLowerCase().localeCompare((fixtureValue(b, "Id") as string).toLowerCase()))
    .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => {
      if (value != null && columns.get(key)?.clrType.includes('Guid')) value = (value as string).toLowerCase();
      if (value != null && ['DateCreated', 'DateModified', 'DateLastSaved'].includes(key)) value = (value as string).startsWith('2025-') ? dateText(value) : '$RECENT';
      else if (value != null && columns.get(key)?.clrType.includes('DateTime')) value = dateText(value);
      if (typeof value === 'bigint') value = Number(value);
      if (key === 'Path' && value) value = projectStatePath((value as string), stateRoot);
      return [key, value] as const;
    })));
  const providers = (await database.rows('BaseItemProviders')).filter((row) => row.ItemId !== parentId).map((row) => ({ ...row, ItemId: row.ItemId.toLowerCase() }))
    .sort((a, b) => a.ItemId.localeCompare(b.ItemId) || a.ProviderId.localeCompare(b.ProviderId));
  let directories: string[] = [];
  try { directories = (await readdir(path.join(stateRoot, 'metadata'), { recursive: true, withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => projectStatePath(path.join(entry.parentPath, entry.name), stateRoot)).sort(); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  const imageRows = (await database.rows('BaseItemImageInfos')).sort((a,b) => a.ItemId.localeCompare(b.ItemId))
    .map((row) => ({ ItemId: row.ItemId.toLowerCase(), Path: projectStatePath(fixtureValue(row, "Path"), stateRoot), Type: 'Primary', Width: fixtureValue(row, "Width"), Height: fixtureValue(row, "Height"),
      Blurhash: fixtureValue(row, "Blurhash") == null ? null : (fixtureValue(row, "Blurhash") as { toString: (arg1: string) => unknown }).toString('utf8'), DateModified: fixtureValue(row, "DateModified") == null ? null : Number((fixtureValue(row, "DateModified") as { slice: (arg1: number, arg2: number) => unknown }).slice(0,4)) > 2025 ? '$RECENT' : dateText(fixtureValue(row, "DateModified")) }));
  let files: Array<{ Path: string; bytes: number; sha256: string; }> = [];
  try { files = await Promise.all((await readdir(path.join(stateRoot, 'metadata'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(async entry => { const filename = path.join(entry.parentPath, entry.name), bytes = await readFile(filename); return { Path: projectStatePath(filename, stateRoot), bytes: bytes.length, sha256: hash(bytes) }; })); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  files.sort((a,b) => a.Path < b.Path ? -1 : a.Path > b.Path ? 1 : 0);
  return { name: sample.name, exception, signalAborted: fixture.cancellation.signal.aborted, calls, credits, items, providers, directories,
    parentName: (await database.rows('BaseItems', { where: { Id: parentId } }))[0].Name,
    ancestors: (await database.rows('AncestorIds')).length, images: imageRows, files };
}

for (const dialect of ['postgres']) for (const source of input) test(`${dialect}: real person image lifecycle ${source.name}`, async t => {
  const sample = structuredClone(source), fixture = await fixtureFor(t, dialect, sample);
  let exception: { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown; } | null = null;
  try {
    if (sample.mode === 'save-item') {
      fixture.loaded.item.Name = 'Saved Parent';
      await saveMetadataItem(fixture.updates, fixture.loaded, { Item: fixture.loaded.item, People: sample.people }, 8, { signal: fixture.cancellation.signal });
    } else await fixture.updates.updatePeople(fixture.loaded, sample.people, { signal: fixture.cancellation.signal });
  } catch (error) {
    exception = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status'),
      nativeException: failureProperty(error, 'nativeException'), stack: failureProperty(error, 'stack') };
    if (fixtureValue(sample, "cancelled") || fixtureValue(sample, "cancelOnAdded")) assert.ok(fixture.cancellation.signal.aborted
      && (failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'ABORT_ERR' || failureProperty(error, 'code') === 'cancelled'), (failureProperty(error, 'stack') as string | Error | undefined));
    if (sample.failure) assert.equal(failureProperty(error, 'code'), 'io', (failureProperty(error, 'stack') as string | Error | undefined));
    if (sample.imageFailureAt) assert.equal(failureProperty(error, 'code'), 'image-insert-failure', (failureProperty(error, 'stack') as string | Error | undefined));
  }
  assert.equal(fixture.cancellation.signal.aborted, Boolean(fixtureValue(sample, "cancelled") || fixtureValue(sample, "cancelOnAdded")));
  assertProjectedEqual(t, sample.name, await capture(fixture, sample, exception), native.results.find(result => result.name === sample.name), comparison);
});
