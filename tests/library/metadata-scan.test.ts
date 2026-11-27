import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { ScanItem } from '../../src/library/metadata-scan-service.js';
import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { LibraryMetadataScanService } from '../../src/library/metadata-scan-service.js';
import { LibraryTaskScheduler } from '../../src/library/library-task-scheduler.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { idKey } from '../../src/library/records.js';
import { readCachedFolderChildren, setFolderChildren } from '../../src/library/folder-cache.js';
import { observeComparison } from '../comparison-observations.ts';
import { errorObservation } from '../helpers/error-observation.ts';

const input: typeof import('./fixtures/metadata-scan/input.json') = JSON.parse(await readFile(new URL('./fixtures/metadata-scan/input.json', import.meta.url), 'utf8'));
const native: typeof import('./fixtures/metadata-scan/native.json') = JSON.parse(await readFile(new URL('./fixtures/metadata-scan/native.json', import.meta.url), 'utf8'));
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const errorDetails = (error: unknown) => errorObservation(error);
const failureValue = (error: unknown): unknown => error == null || typeof error !== 'object' ? error : Array.isArray(error) ? error.map(failureValue)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(error),
    ...['message', 'code', 'status', 'statusCode', 'cause', 'errors', 'name', 'stack'].filter(key => key in error)])]
    .filter(key => !(error instanceof Error && ['name', 'stack'].includes(key))).map(key => [key, failureValue((error as Record<string, unknown>)[key])] as const));

test('metadata traversal oracle seals native sources, callbacks, input and recorded output', async () => {
  const provenance: typeof import('./fixtures/metadata-scan/provenance.json') = JSON.parse(await readFile(new URL('./fixtures/metadata-scan/provenance.json', import.meta.url), 'utf8'));
  for (const [name, filename] of Object.entries({ input: './fixtures/metadata-scan/input.json', native: './fixtures/metadata-scan/native.json',
    oracle: './fixtures/metadata-scan/Program.cs', project: './fixtures/metadata-scan/Oracle.csproj', buildProperties: '../Directory.Build.props' })) {
    assert.equal(hash(await readFile(new URL(filename, import.meta.url))), fixtureValue(provenance, "files", name, "sha256"), name);
  }
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(native.results.length, input.length);
  for (const scenario of native.results) assert.equal(fixtureValue(scenario, "error") ?? null, null, `${scenario.name} must not hide an oracle callback failure`);
});

interface ScanDefinition {
  type: string;
  name: string;
  path?: string | null;
  virtual?: boolean;
  premiere?: string;
  artists?: string[];
  albumArtists?: string[];
  children?: ScanDefinition[];
  links?: string[];
  byName?: boolean;
  updateType?: number;
}
interface ScanScenario {
  root: ScanDefinition;
  external?: ScanDefinition[];
  metadataMode?: string;
  imageMode?: string;
  automated?: boolean;
  replaceAllMetadata?: boolean;
  forceSave?: boolean;
  refreshPaths?: string[];
  fail?: string;
  cancelAfter?: string;
}

function fixture(scenario: ScanScenario) {
  const byName = new Map<string, ScanItem>(), byId = new Map<string, ScanItem>();
  const children = new Map<string, ScanItem[]>(), definitions = new Map<string, ScanDefinition>();
  const links: Array<{ ParentId: string; ChildId: string; SortOrder: number }> = [];
  const itemNamed = (name: string) => requireFixture(byName.get(name), name);
  let sequence = 0;
  const create = (definition: ScanDefinition, parent?: ScanItem): ScanItem => {
    const item = testDouble<ScanItem>({
      Id: String(++sequence), Type: definition.type, Name: definition.name, ParentId: parent?.Id,
      IsFolder: ['Folder', 'Series', 'Season', 'MusicAlbum'].includes(definition.type),
      Path: Object.hasOwn(definition, 'path') ? definition.path : definition.virtual ? null : `https://media.invalid/${definition.name}`,
      PremiereDate: definition.premiere, Artists: definition.artists ?? [], AlbumArtists: definition.albumArtists ?? [],
    });
    item.LocationType = item.Path ? 'Remote' : 'Virtual';
    byName.set(definition.name, item); byId.set(idKey(item.Id), item); definitions.set(item.Id, definition);
    children.set(item.Id, (definition.children ?? []).map(child => create(child, item)));
    return item;
  };
  const root = create(scenario.root);
  for (const definition of scenario.external ?? []) create(definition);
  for (const [Id, definition] of definitions) {
    for (const [index, name] of (definition.links ?? []).entries()) links.push({ ParentId: Id, ChildId: itemNamed(name).Id, SortOrder: index });
    if (definition.byName === false) requireFixture(byId.get(idKey(Id)), Id).ParentId = root.Id;
  }
  const state = { items: [...byId.values()], byId, links, children: (item: ScanItem) => [...requireFixture(children.get(item.Id), item.Id)] };
  const calls: Array<{ refreshPaths?: {} | undefined; name: unknown; type: unknown; metadataMode: unknown; imageMode: unknown; automated: unknown; replaceAllMetadata: unknown; forceSave: unknown; }> = [], artistLookups: unknown[] = [], errors: Array<{ error: unknown; log: string }> = [] as { error: unknown; log: string; }[], sourceFailures: Array<{ itemId: unknown; reason: Error & { code: string; } }> = [] as { itemId: unknown; reason: Error & { code: string; }; }[], controller = new AbortController();
  const metadata = { loadContext: { linkedChildren: testDouble<NonNullable<import('../../src/library/postgres-linked-children.js').PostgresLinkedChildrenStore>>({ async flushReleases() {} }) }, validateRefresh() {}, async refreshLiveItem(item: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity, options: import('../../src/metadata/refresh-host.js').InternalRefreshOptions) {
    options.signal?.throwIfAborted();
    calls.push({ name: item.Name, type: item.Type, metadataMode: options.MetadataRefreshMode, imageMode: options.ImageRefreshMode,
      automated: options.IsAutomated, replaceAllMetadata: options.ReplaceAllMetadata, forceSave: options.ForceSave,
      ...(options.RefreshPaths == null ? {} : { refreshPaths: options.RefreshPaths }) });
    if (item.Name === scenario.fail) {
      const reason = Object.assign(new Error('Injected refresh failure'), { code: 'io' });
      sourceFailures.push({ itemId: item.Id, reason }); throw reason;
    }
    if (item.Name === scenario.cancelAfter) controller.abort(Object.assign(new Error('The operation was canceled.'), { code: 'cancelled' }));
    return testDouble<NonNullable<import('../../src/metadata/refresh-host.js').MetadataRefreshResult>>({ UpdateType: definitions.get(item.Id)?.updateType ?? ItemUpdateType.None });
  } };
  const library = { store: testDouble<NonNullable<import('../../src/metadata/persistence.js').MetadataStore>>({ async run() { throw new Error('The controlled state loader owns scan reads.'); } }), load: async () => state,
    itemCreation: { retainItem: () => ({ release() {} }) },
    getArtist: async (name: string) => { artistLookups.push(name); return byName.get(name); } };
  const physical = (item: ScanItem) => item.Type === 'MusicArtist' && !item.ParentId ? [] : requireFixture(children.get(item.Id), item.Id);
  const recursive = (item: ScanItem ) => {
    const result = new Map<string, ScanItem>();
    const visit = (parent: ScanItem) => { for (const child of physical(parent)) { result.set(child.Id, child); if (child.IsFolder) visit(child); } };
    visit(item);
    for (const link of links.filter(link => link.ParentId === item.Id).sort((a,b)=>a.SortOrder-b.SortOrder)) {
      const child = byId.get(idKey(link.ChildId)); if (child) result.set(child.Id, child);
    }
    return [...result.values()];
  };
  const configuration = { LibraryScanFanoutConcurrency: 1 };
  const scanner = new LibraryMetadataScanService(testDouble<NonNullable<ConstructorParameters<typeof LibraryMetadataScanService>[0]>>({ library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof LibraryMetadataScanService>[0]>["library"]>>(library), metadata: testDouble<LibraryMetadataScanService['metadata']>(metadata), configuration,
    scheduler: new LibraryTaskScheduler({ configuration }),
    stateLoader: async (reference: string | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity) => ({ children: { physical: async item => ownedSequence(physical(item)),
      recursive: async item => ownedSequence(recursive(item)) },
      item: requireFixture(byId.get(idKey(typeof reference === 'string' ? reference : reference.Id)), 'scan root'), async close() {} }),
    logger: { error: (error, log) => errors.push({ error: errorDetails(error), log }) } }));
  const options = { MetadataRefreshMode: scenario.metadataMode ?? 'Default', ImageRefreshMode: scenario.imageMode ?? 'None',
    IsAutomated: scenario.automated ?? true, ReplaceAllMetadata: scenario.replaceAllMetadata ?? false,
    ForceSave: scenario.forceSave ?? false, RefreshPaths: scenario.refreshPaths ?? [], signal: controller.signal };
  return { scanner, library, metadata, configuration, root, children, itemNamed, controller, calls, artistLookups, errors, sourceFailures, options };
}

function ownedSequence(items: readonly ScanItem[]) {
  let closed = false;
  return { async *pages() { assert.equal(closed,false); for (let index=0;index<items.length;index+=128) yield items.slice(index,index+128); },
    async count() { assert.equal(closed,false); return BigInt(items.length); }, async close() { closed=true; } };
}

for (const scenario of input) test(`native metadata scan traversal: ${scenario.name}`, async t => {
  const { scanner, root, calls, artistLookups, errors, sourceFailures, options, itemNamed, controller } = fixture(scenario);
  const receipt = await scanner.refreshChildren(root, options, { recursive: scenario.recursive ?? true });
  const expected = requireFixture(native.results.find(entry => entry.name === scenario.name), scenario.name);
  observeComparison(t, scenario.name + ' raw errors', { errors, receiptErrors: receipt.errors, signalAborted: controller.signal.aborted },
    { errors: expected!.errors });
  const { errors: _diagnostics, ...expectedValue } = expected;
  assert.deepEqual({ name: scenario.name, calls, artistLookups, error: null }, { ...expectedValue, error: fixtureValue(expected, "error") ?? null });
  assert.equal(receipt.attemptedCount, calls.length);
  assert.equal(receipt.errors.length, scenario.fail || scenario.cancelAfter ? 1 : 0);
  if (scenario.fail) {
    const item = itemNamed(scenario.fail);
    assert.deepEqual(sourceFailures.map(entry => entry.itemId), [item.Id]);
    const { reason, ...details } = receipt.errors[0];
    assert.deepEqual(details, { itemId: item.Id, type: item.Type, name: item.Name, code: 'io', message: 'Injected refresh failure' });
    assert.equal(Object.hasOwn(receipt.errors[0], 'reason'), true);
    assert.deepEqual(failureValue(reason), failureValue(sourceFailures[0].reason));
  }
  if (scenario.cancelAfter) for (const error of receipt.errors) {
    assert.equal(error.code, 'cancelled'); assert.equal(error.message, controller.signal.reason.message);
    assert.equal(Object.hasOwn(error, 'reason'), true);
    assert.deepEqual(failureValue(error.reason), failureValue(controller.signal.reason));
  }
  assert.equal(controller.signal.aborted, Boolean(scenario.cancelAfter));
  assert.equal(receipt.cancelled, Boolean(scenario.cancelAfter));
});

test('ordinary folder children are reloaded after its metadata provider commits', async () => {
  const scenario = input[0];
  const { scanner, metadata, root, itemNamed, children, options, calls } = fixture(scenario);
  const refresh = metadata.refreshLiveItem;
  metadata.refreshLiveItem = async (item, options) => {
    const result = await refresh(item, options);
    if (item.Id === itemNamed('nested').Id) children.set(item.Id, [itemNamed('sibling')]);
    return result;
  };
  await scanner.refreshChildren(root, options);
  assert.deepEqual(calls.map(entry => entry.name), ['nested', 'sibling', 'sibling']);
});

test('bounded native fanout drains failures and nested folders without occupying another worker', async () => {
  const { scanner, metadata, configuration, root, options, calls, itemNamed } = fixture(input[0]);
  configuration.LibraryScanFanoutConcurrency = 2;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let active = 0, maximum = 0;
  const refresh = metadata.refreshLiveItem;
  metadata.refreshLiveItem = async (item, options) => {
    maximum = Math.max(maximum, ++active);
    try {
      if (item.Id === itemNamed('nested').Id) { entered.resolve(); await release.promise; }
      if (item.Id === itemNamed('sibling').Id) { await entered.promise; release.resolve(); }
      return await refresh(item, options);
    } finally { active--; }
  };
  const result = await scanner.refreshChildren(root, options);
  assert.equal(maximum, 2); assert.equal(active, 0);
  assert.equal(result.attemptedCount, 3); assert.deepEqual(result.errors, []);
  assert.deepEqual(calls.map(entry => entry.name).sort(), ['movie', 'nested', 'sibling']);
});

test('accessible child traversal preserves the supplied snapshot order and excludes retained siblings', async () => {
  const { scanner, root, itemNamed, calls, options } = fixture(input[0]);
  assert.equal(root.Name, 'root');
  const result = await scanner.refreshAccessibleChildren(ownedSequence([itemNamed('sibling'), itemNamed('nested')]), options,
    { recursive: false });
  assert.deepEqual(calls.map(entry => entry.name), ['sibling', 'nested']);
  assert.equal(result.attemptedCount, 2);
  assert.deepEqual(result.errors, []);
});

test('container entry refreshes a Series itself before and after its native child order', async () => {
  const scenario = input.find(value => value.name === 'series refreshes seasons before episodes and skips old virtual episodes');
  const { scanner, itemNamed, calls, options } = fixture(scenario!);
  const result = await scanner.refreshContainer(itemNamed('series'), options);
  const expected = native.results.find(value => value.name === scenario!.name);
  assert.deepEqual(calls, expected!.calls);
  assert.equal(calls[0].name, 'series');
  assert.equal(calls.at(-1)!.name, 'series');
  assert.equal(result.attemptedCount, calls.length);
});

test('an empty Series container refreshes itself twice without reporting invalid progress', async () => {
  const scenario = { root: { type: 'Series', name: 'empty' } };
  const { scanner, root, calls, options } = fixture(scenario), progress: number[] = [];
  await scanner.refreshContainer(root, options, { reportProgress: value => progress.push(value) });
  assert.deepEqual(calls.map(entry => entry.name), ['empty', 'empty']);
  assert.deepEqual(progress, []);
});

test('a pre-cancelled accessible workset is skipped and completes scheduler progress', async () => {
  const { scanner, itemNamed, controller, calls, options } = fixture(input[0]), progress: number[] = [];
  controller.abort(new DOMException('The operation was aborted.', 'AbortError'));
  const result = await scanner.refreshAccessibleChildren(ownedSequence([itemNamed('nested'), itemNamed('sibling')]), options,
    { recursive: true, reportProgress: value => progress.push(value) });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.cancelled, true);
  assert.deepEqual(progress, [100]);
});

test('provider failures remain receipt failures rather than scheduler errors', async () => {
  const { scanner, metadata, itemNamed, options } = fixture(input[0]);
  metadata.refreshLiveItem = async () => testDouble<NonNullable<import('../../src/metadata/refresh-host.js').MetadataRefreshResult>>(({ UpdateType: ItemUpdateType.None, Failures: 2 }));
  const result = await scanner.refreshAccessibleChildren(ownedSequence([itemNamed('sibling')]), options, { recursive: false });
  assert.equal(result.attemptedCount, 1);
  assert.equal(result.providerFailures, 2);
  assert.deepEqual(result.errors, []);
});

test('ordinary recursive child cache is released after an isolated descendant failure', async () => {
  const scenario = input.find(value => value.name === 'leaf failure is logged while sibling work continues');
  const { scanner, itemNamed, options } = fixture(scenario!);
  const nested = itemNamed('nested'), stale = { Id: 'stale' }, fresh = { Id: 'fresh' };
  setFolderChildren(nested, [testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>(stale)]);
  const result = await scanner.refreshAccessibleChildren(ownedSequence([nested]), options, { recursive: true });
  assert.equal(result.errors.length, 1);
  let queried = 0;
  assert.deepEqual(readCachedFolderChildren(nested, {}, () => { queried++; return [testDouble<NonNullable<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>>(fresh)]; }), [fresh]);
  assert.equal(queried, 1);
});
