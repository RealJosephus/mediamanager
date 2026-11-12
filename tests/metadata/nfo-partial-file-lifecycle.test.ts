import type { NativeItemRow } from '../../src/database/postgres-item-query-contracts.js';
import { fixtureObject, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import { registerFixtureNfo } from '../helpers/installed-nfo.ts';


import type { BinaryLike } from 'node:crypto';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { XmlNode } from '../../src/core/xml.js';
import type { PostgresRow } from '../../src/database/postgres-contracts.js';
import { fixturePathStyle, projectStatePath } from '../library/fixture-state-path.ts';
import { testFileSystem } from '../storage/plugin-files.ts';
import { installPeopleImageSaveProbe, type PeopleFileObservation, type PeopleImageFixtureOptions } from './people-image-save-probe.ts';
import { decodeNativeText } from '../../src/core/native-text.js';
import test from 'node:test';
import { readXml } from '../../src/core/xml.js';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setupChildrenFixture, useIdentityPathReversalControl } from './children-fixture.ts';
import { PeopleMetadataLifecycleHost } from '../../src/metadata/people-lifecycle.js';
import { saveMetadataItem } from '../../src/metadata/save-item.js';
import { tableDefinition } from '../../src/database/model.js';
import { dateText, MIN_DATE } from '../../src/library/records.js';
import { assertProjectedEqual } from '../comparison-observations.ts';

const root = new URL('./fixtures/nfo-partial-file-lifecycle/', import.meta.url);
const [native, input, provenance] = await Promise.all(['native.json', 'input.json', 'provenance.json'].map(async filename => JSON.parse(await readFile(new URL(filename, root), 'utf8')))) as [typeof import('./fixtures/nfo-partial-file-lifecycle/native.json'), typeof import('./fixtures/nfo-partial-file-lifecycle/input.json'), typeof import('./fixtures/nfo-partial-file-lifecycle/provenance.json')];
const parentId = '96000000-0000-0000-0000-000000000001', oldId = '96000000-0000-0000-0000-000000000002';
const originalDate = '2025-01-02T03:04:05.0000000Z';
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const comparison = ({ exception, calls, signalAborted: _signalAborted, ...value }: PeopleFileObservation) => ({
  ...value, failed: exception != null,
  calls: calls.filter(call => call.action !== 'log').map(call => call.action === 'save'
    ? { ...call, item: Object.fromEntries(Object.entries(requireFixture(call.item, 'saved item trace'))
      .filter(([key]) => key !== 'ProviderIds' && key !== 'imageCount')) } : call),
});


interface XmlProjection {
  name: string;
  attributes: XmlNode['attributes'];
  text: string;
  children: XmlProjection[];
}
const xmlValue = (node: XmlNode): XmlProjection => ({ name: node.name, attributes: node.attributes,
  text: node.children.length || ['movie', 'art', 'fileinfo', 'streamdetails'].includes(node.name) ? node.text.replace(/^\s+$/, '') : node.text,
  children: node.children.map(xmlValue) });
// These input controls fail while copying text into the NFO writer. Preserve
// every original byte and partial-file prefix independently of error logging.
const nfoControls = new Map(['invalid-numeric-entity', 'invalid-zero-entity', 'invalid-surrogate-entity']
  .map(name => [name, 'invalid-nfo-text'] as const));
const snapshot = (value: PeopleFileObservation) => ({ ...comparison(value),
  files: value.files.map((file) => file.text == null || nfoControls.get(value.name) === 'invalid-nfo-text'
    ? file : { Path: file.Path, xml: xmlValue(readXml(file.text.replace(/\r\n?/g, '\n'))) }) });
const compare = (actual: PeopleFileObservation | undefined, expected: PeopleFileObservation | undefined) =>
  assert.deepEqual(snapshot(requireFixture(actual, 'candidate outcome')), snapshot(requireFixture(expected, 'native outcome')));


test('partial NFO file lifecycle recording binds real image/NFO savers, assembly and image bytes', async () => {
  for (const file of Object.values(provenance.files)) assert.equal(hash(await readFile(new URL('../../' + file.path, import.meta.url))), file.sha256, file.path);
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.imageSha256, provenance.files.image.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(provenance.runtime.jellyfinDll.sha256, '29c34541350089dc0522c4309ecd617e78fd402774681f32491d089803939c03');
  assert.equal(input.length, 50); assert.equal(native.results.length, input.length);
  assert.equal(new Set(native.results.map(sample => sample.name)).size, input.length);
  assert.deepEqual(native.results.map(sample => sample.exception != null), input.map(sample => Boolean(fixtureValue(sample, "expectException"))));
});

test('partial NFO comparison detects lost prefixes, namespace bindings and original file changes', () => {
  for (const name of ['complete-unknown-before-truncated', 'unknown-namespace-before-truncated', ...nfoControls.keys()]) {
    const expected = native.results.find(sample => sample.name === name), changed = structuredClone(expected);
    if (name.startsWith('invalid')) changed!.files[0].sha256 = '0'.repeat(64);
    else changed!.files[0].text = '<movie><title>Saved Parent</title></movie>';
    assert.throws(() => compare(changed!, expected), { code: 'ERR_ASSERTION' });
  }
});

async function fixtureFor(t: test.TestContext, _dialect: string, sample: PeopleImageFixtureOptions) {
  const fixture = await setupChildrenFixture(t);
  useIdentityPathReversalControl(fixture);
  fixture.configuration.EnableCaseSensitiveItemIds = sample.caseSensitive ?? false;
  fixture.configuration.EnableNormalizedItemByNameIds = sample.normalized ?? true;

  const media = path.join(fixture.stateRoot, 'media');
  fixture.vfs.mount({ path: '/file-fixture', instanceId: 'fixture', capabilities: { create: true, replace: true, delete: true, mkdir: true } });
  fixture.identityMap.addPrefix({ identityRoot: media, accessRoot: '/file-fixture/media', style: fixturePathStyle, returnAccess: 'isolated native saver control' });
  await fixture.adapter.mkdir!('/media');
  if (sample.nfoBlock) await fixture.adapter.mkdir!('/media/movie.nfo');
  if (sample.nfoText != null) await fixture.adapter.write!('/media/movie.nfo', Buffer.from(sample.nfoText));

  const calls: Array<{ action: string; level?: string; exception?: { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown }; message?: string; url?: string; cancellable?: boolean; item?: ReturnType<typeof projection>; parent?: null | string; reason?: undefined | number; people?: Array<{ Name: string | null | undefined; Type: string | number | null | undefined; Role: string | null; SortOrder: {} | null; ProviderIds: { [x: string]: unknown; }; }> }> = [];
  const logger = { error: (error: { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown }, message: string) => {
    if (!['Error reading existing nfo', 'Error in metadata saver'].includes(message) && !message.startsWith('Error reading existing xml tags from')) return;
    calls.push({ action: 'log', level: 'Error', exception: { name: error.name, message: error.message,
      code: error.code, status: error.status, nativeException: error.nativeException, stack: error.stack }, message });
  } };
  (fixture.host.updates as WritableTestDouble<typeof fixture.host.updates>).logger = logger;
  registerFixtureNfo(fixture.registry, {fileSystem: testFileSystem,  vfs: fixture.vfs, logger });
  await fixture.seed({ target: 'parent', items: [{ key: 'parent', type: sample.unsupported ? 'Person' : 'Movie', Id: parentId, Name: 'Original Parent',
    Path: path.join(media, 'movie.mkv'), DateCreated: originalDate, DateModified: originalDate }] });
  await fixture.database.insert('Peoples', { Id: oldId, Name: 'Old Credit', PersonType: 'Actor' });
  await fixture.database.insert('PeopleBaseItemMap', { ItemId: parentId, PeopleId: oldId, Role: 'Old Role', ListOrder: 0, SortOrder: null });

  const loaded = await fixture.loadContext(parentId), updates = fixture.host.updates;
  const libraryOptions = { MetadataSavers: ['Nfo'], SaveLocalMetadata: true };
  loaded.libraryOptions = libraryOptions;
  loaded.saveLocalMetadataEnabled = true;
  const lifecycle = new PeopleMetadataLifecycleHost({ store: fixture.store, loaded, updates });
  for (const definition of (sample.existing ?? [])) {
    const person = await lifecycle.createPerson(definition.Name);
    person.item.DateCreated = person.item.DateModified = person.item.DateLastSaved = originalDate;
    person.item.Overview = 'Original Person'; person.item.ProviderIds = definition.ProviderIds ?? {};
    if (definition.primary) {
      const imagePath = definition.primary === 'local' ? path.join(person.item.Path!, 'folder.png') : definition.primary;
      if (definition.primary === 'local') await writeFile(imagePath, await readFile('tests/images/fixtures/processor/original-http.png'));
      person.context.images!.push({ Path: imagePath, Type: 'Primary', Width: 1, Height: 1, Blurhash: Buffer.from('controlled'), DateModified: MIN_DATE });
    }
    await lifecycle.createItems(person);
  }
  if (sample.directoryFailure) {
    const failedPath = loaded.personIdentity(sample.directoryFailure).Path;
    await mkdir(path.dirname(failedPath), { recursive: true }); await writeFile(failedPath, 'blocked directory');
  }
  const cancellation = new AbortController();
  if (sample.cancelled) cancellation.abort();
  const projection = (value: unknown, images: readonly unknown[] = []) => {
    const item = fixtureObject(value);
    return { Id: fixtureString(item, 'Id').toLowerCase(), Name: item.Name, Type: item.Type,
      Path: projectStatePath(item.Path, fixture.stateRoot) ?? null,
      saved: item.DateLastSaved != null && dateText(item.DateLastSaved) !== MIN_DATE,
      ProviderIds: { ...Object(item.ProviderIds) }, imageCount: images.length };
  };
  fixture.host.images.processor.getImageSize = async () => {
    if (sample.dimensionFailure) throw Object.assign(new Error('Injected image dimension failure'), { code: 'io' });
    return sample.dimensions ?? { Width: 1, Height: 1 };
  };
  fixture.host.images.processor.getImageBlurHash = async () => {
    if (sample.blurFailure) throw Object.assign(new Error('Injected image BlurHash failure'), { code: 'io' });
    return 'controlled';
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
    const item = { ...row, ...changes, Type: type.split('.').at(-1) };
    calls.push({ action: 'save', item: projection(item), cancellable: item.Type === 'Movie' });
    if (item.Type === 'Person' && ++personSaves === (sample.failureAt ?? 1) && sample.failure === 'person'
      || item.Type === 'Movie' && sample.failure === 'parent') throw Object.assign(new Error('Injected save failure'), { code: 'io' });
  };
  fixture.database.insert = async (table: string, row: PostgresRow) => {
    if (table === 'BaseItems') inspect(row, {});
    return originalInsert(table, row);
  };
  fixture.database.update = async (table, where, changes) => {
    if (table === 'BaseItems') inspect(requireFixture((await fixture.database.rows(table, { where }))[0], 'stored item before save'), changes);
    return originalUpdate(table, where, changes);
  };
  updates.on('ItemAdded', ({ Item, Parent }) => {
    calls.push({ action: 'added', item: projection(Item, Item.Type === 'Person' ? activePerson?.context?.images : undefined), parent: Parent?.Id.toLowerCase() ?? null });
    if (sample.cancelOnAdded) cancellation.abort();
    if (sample.eventThrows) throw new Error('Injected event failure');
  });
  updates.on('ItemUpdated', ({ Item, UpdateReason }) => calls.push({ action: 'updated', item: projection(Item, Item.Type === 'Person' ? activePerson?.context?.images : undefined), reason: UpdateReason }));
  const originalPeople = updates.updatePeople.bind(updates);
  updates.updatePeople = async (context, people, options) => {
    if (!sample.unsupported && people != null) calls.push({ action: 'credits', people: people.filter((value): value is NonNullable<typeof value> => Boolean(value)).map(person => ({ Name: person!.Name, Type: person!.Type,
      Role: person!.Role ?? null, SortOrder: person!.SortOrder ?? null, ProviderIds: { ...person!.ProviderIds } })) });
    if (sample.failure === 'credits') throw Object.assign(new Error('Injected credits failure'), { code: 'io' });
    return originalPeople(context, people, options);
  };
  return { ...fixture, loaded, updates, calls, cancellation };
}

async function capture(fixture: Awaited<ReturnType<typeof fixtureFor>>, sample: { name: string }, exception: null | { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown; }) {
  const { database, calls, stateRoot } = fixture;
  const names = await database.rows('Peoples');
  const credits = (await database.rows('PeopleBaseItemMap', { where: { ItemId: parentId } })).sort((a, b) => (a.ListOrder ?? 0) - (b.ListOrder ?? 0))
    .map((row) => ({ Name: names.find((person) => person.Id === (row as ObservationVariants<typeof row>).PeopleId)!.Name, Type: names.find((person) => person.Id === (row as ObservationVariants<typeof row>).PeopleId)!.PersonType,
      Role: (row as ObservationVariants<typeof row>).Role, ListOrder: row.ListOrder, SortOrder: (row as ObservationVariants<typeof row>).SortOrder }));
  const columns = new Map(tableDefinition('BaseItems').columns.map(column => [column.name, column] as const));
  const items = (await database.rows('BaseItems')).filter((row) => row.Id !== parentId && row.Type !== 'PLACEHOLDER').sort((a, b) => a.Id.toLowerCase().localeCompare(b.Id.toLowerCase()))
    .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => {
      if (value != null && columns.get(key)?.clrType.includes('Guid')) value = value.toLowerCase();
      if (value != null && ['DateCreated', 'DateModified', 'DateLastSaved'].includes(key)) value = value.startsWith('2025-') ? dateText(value) : '$RECENT';
      else if (value != null && columns.get(key)?.clrType.includes('DateTime')) value = dateText(value);
      if (typeof value === 'bigint') value = Number(value);
      if (key === 'Path' && value) value = projectStatePath(value, stateRoot);
      return [key, value] as const;
    })));
  const providers = (await database.rows('BaseItemProviders')).filter((row) => row.ItemId !== parentId).map((row) => ({ ...row, ItemId: row.ItemId.toLowerCase() }))
    .sort((a, b) => a.ItemId.localeCompare(b.ItemId) || a.ProviderId.localeCompare(b.ProviderId));
  let directories: string[] = [];
  try { directories = (await readdir(path.join(stateRoot, 'metadata'), { recursive: true, withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => projectStatePath(path.join(entry.parentPath, entry.name), stateRoot)).sort(); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
  const imageRows = (await database.rows('BaseItemImageInfos'))
    .sort((a, b) => fixtureString(a, 'ItemId').localeCompare(fixtureString(b, 'ItemId')))
    .map(row => {
      assert.ok(row.Blurhash == null || row.Blurhash instanceof Uint8Array, 'The image hash is stored as a BLOB.');
      const modified = row.DateModified == null ? null : fixtureString(row, 'DateModified');
      return { ItemId: fixtureString(row, 'ItemId').toLowerCase(), Path: projectStatePath(row.Path, stateRoot),
        Type: 'Primary', Width: row.Width, Height: row.Height,
        Blurhash: row.Blurhash == null ? null : Buffer.from(row.Blurhash).toString('utf8'),
        DateModified: modified == null ? null : Number(modified.slice(0, 4)) > 2025 ? '$RECENT' : dateText(modified) };
    });
  let files: { Path: string; bytes: number; sha256: string; text: string | null }[] = [];
  try { files = await Promise.all((await readdir(path.join(stateRoot, 'metadata'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(async entry => { const filename = path.join(entry.parentPath, entry.name), bytes = await readFile(filename); return { Path: projectStatePath(filename, stateRoot), bytes: bytes.length, sha256: hash(bytes), text: null }; })); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }

  try {
    const handle = await fixture.vfs.openRead('/file-fixture/media/movie.nfo');
    try {
      const chunks: Array<Buffer<ArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(Buffer.from(chunk)); const bytes = Buffer.concat(chunks);
      files.push({ Path: '$STATE\\media\\movie.nfo', bytes: bytes.length, sha256: hash(bytes), text: decodeNativeText(bytes) });
    } finally { await handle.close(); }
  } catch (error) { if (!['not-found', 'is-directory'].includes((failureProperty(error, 'code') as string))) throw error; }
  files.sort((a,b) => a.Path < b.Path ? -1 : a.Path > b.Path ? 1 : 0);
  return { name: sample.name, exception, signalAborted: fixture.cancellation.signal.aborted, calls, credits, items, providers, directories,
    parentName: (await database.rows('BaseItems', { where: { Id: parentId } }))[0].Name,
    ancestors: (await database.rows('AncestorIds')).length, images: imageRows, files };
}

for (const dialect of ['postgres']) for (const source of input) test(`${dialect}: native partial NFO file lifecycle ${source.name}`, async t => {
  const sample: PeopleImageFixtureOptions & { mode?: string; people: typeof source.people } = structuredClone(source);
  const fixture = await fixtureFor(t, dialect, sample);
  let exception: { name: unknown; message: unknown; code: unknown; status: unknown; nativeException: unknown; stack: unknown; } | null = null;
  try {
    if (sample.mode === 'save-item') {
      fixture.loaded.item.Name = 'Saved Parent';
      await saveMetadataItem(fixture.updates, fixture.loaded, { Item: fixture.loaded.item, People: sample.people }, 8, { signal: fixture.cancellation.signal });
    } else await fixture.updates.updatePeople(fixture.loaded, sample.people, { signal: fixture.cancellation.signal });
  } catch (error) {
    exception = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status'),
      nativeException: failureProperty(error, 'nativeException'), stack: failureProperty(error, 'stack') };
    if (sample.cancelled || sample.cancelOnAdded) assert.ok(fixture.cancellation.signal.aborted
      && (failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'ABORT_ERR' || failureProperty(error, 'code') === 'cancelled'), (failureProperty(error, 'stack') as string | Error | undefined));
    if (sample.failure) assert.equal(failureProperty(error, 'code'), 'io', (failureProperty(error, 'stack') as string | Error | undefined));
    if (fixtureValue(sample, "imageFailureAt")) assert.equal(failureProperty(error, 'code'), 'image-insert-failure', (failureProperty(error, 'stack') as string | Error | undefined));
  }
  assert.equal(fixture.cancellation.signal.aborted, Boolean(sample.cancelled || sample.cancelOnAdded));
  assertProjectedEqual(t, sample.name, await capture(fixture, sample, exception), native.results.find(result => result.name === sample.name)!, snapshot);
});
