
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ChannelItemResult } from '../../src/library/channel-item-data.js';
import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, open, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { ChannelItemCache, channelDataCachePath } from '../../src/library/channel-item-cache.js';
import { ChannelService } from '../../src/library/channel-service.js';
import { getNewItemId } from '../../src/core/identity.js';
import { EMPTY_ID } from '../../src/library/records.js';
import { channelItemProviderResult } from '../../src/library/channel-item-data.js';
import { testFileSystem } from '../storage/plugin-files.ts';

type ChannelLibrary = ConstructorParameters<typeof ChannelService>[0]['library'];
type ChannelQuery = Parameters<ChannelLibrary['deleteStaleChannelItems']>[0];
type ChannelEntityProjection<Result> = (item: NativeItemEntity | null) => Result;

async function remove(root: string) {
  const parent = path.resolve(os.tmpdir()), target = path.resolve(root), relative = path.relative(parent, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Channel cache cleanup escaped its owner.');
  await rm(target, { recursive: true, force: true });
}
async function within(promise: Promise<unknown> | Promise<void> | Promise<ChannelItemResult | null>) {
  let timer: NodeJS.Timeout | undefined; try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Channel cache owner did not drain.')), 30000); })]); }
  finally { clearTimeout(timer); }
}

test('Channel cache serializes admitted fetches, cancels a waiter and drains its exact file owner', { timeout: 90000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'channel-cache-operation-')), entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const cachePath = path.join(root, 'cache'), id = 'ce100000000000000000000000000003'; let cache: InstanceType<typeof ChannelItemCache> | undefined, first: ReturnType<NonNullable<typeof cache>["get"]> | undefined, waiter: ReturnType<NonNullable<typeof cache>["get"]> | undefined, same: ReturnType<NonNullable<typeof cache>["get"]> | undefined, closing: Promise<void> | undefined, calls = 0;
  try {
    await mkdir(cachePath);
    cache = new ChannelItemCache({ cachePath, fileSystem: testFileSystem, getChannelId: () => id });
    const provider = { name: 'Controlled', dataVersion: 'one', async getChannelItems(query: unknown) {
      calls++; assert.deepEqual(query, { UserId: '0'.repeat(32), FolderId: null, StartIndex: null, Limit: null, SortBy: null, SortDescending: false });
      entered.resolve(); await proceed.promise; return { Items: [] };
    } };
    first = cache.get(provider, null, null); void first.catch(() => {}); await within(entered.promise);
    const cancelled = new AbortController(); waiter = cache.get(provider, null, 'different', { signal: cancelled.signal });
    const reason = new Error('Cancel only this waiting consumer.'); const rejected = assert.rejects(waiter, error => failureProperty(error, 'message') === reason.message);
    cancelled.abort(reason); await within(rejected);
    assert.equal(cancelled.signal.aborted, true);
    same = cache.get(provider, null, null); void same.catch(() => {});
    let closed = false; closing = cache.close().then(() => { closed = true; });
    await assert.rejects(cache.get(provider, null, null), { status: 503 }); assert.equal(closed, false); assert.equal(calls, 1);
    proceed.resolve(); assert.deepEqual(((await within(first)) as Record<string, unknown>).Items, []); assert.equal(await within(same), null);
    await within(closing); assert.equal(closed, true); assert.equal(calls, 1);
    const file = channelDataCachePath({ cachePath, channelId: id, dataVersion: 'one' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { Items: [] });
  } finally { proceed.resolve(); await Promise.allSettled([first, waiter, same, closing]); await cache?.close(); await remove(root); }
});

test('Channel cache waits for catalog publication and retries rejected work on the original key', { timeout: 90000 }, async () => {
  const cachePath = await mkdtemp(path.join(os.tmpdir(), 'channel-publish-'));
  const channelId = 'ce100000000000000000000000000003', dataVersion = 'one';
  const filename = channelDataCachePath({ cachePath, channelId, dataVersion });
  const cache = new ChannelItemCache({ cachePath, fileSystem: testFileSystem, getChannelId: () => channelId });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const failure = new Error('Rejected catalog write');
  let fetches = 0, keys = 0, commits = 0;
  const provider = { name: 'Controlled', dataVersion, getCacheKey() { keys++; return ''; },
    async getChannelItems() { fetches++; return { Items: [] }; } };
  try {
    const first = cache.get(provider, null, null, { async materialize() {
      entered.resolve(); await release.promise; throw failure;
    } });
    const rejected = assert.rejects(first, error => error === failure);
    await within(entered.promise);
    const next = cache.get(provider, null, null, { async materialize() {
      await assert.rejects(readFile(filename), { code: 'ENOENT' });
      commits++;
    } });
    void next.catch(() => {});
    await assert.rejects(readFile(filename), { code: 'ENOENT' });
    assert.equal(fetches, 1);
    release.resolve();
    await rejected;
    assert.deepEqual((await within(next))!.Items, []);
    assert.equal(await cache.get(provider, null, null, { async materialize() { assert.fail('Unexpected replay'); } }), null);
    assert.deepEqual({ keys, fetches, commits }, { keys: 3, fetches: 2, commits: 1 });
    assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), { Items: [] });
  } finally { release.resolve(); await cache.close(); await remove(cachePath); }
});

test('Channel provider binding preserves explicit null source collections until the native materializer consumes them', () => {
  assert.equal(channelItemProviderResult(null), null);
  assert.equal(channelItemProviderResult({ Items: null })!.Items, null);
  const result = channelItemProviderResult({ Items: [{ Id: 'explicit', MediaSources: null }, { Id: 'default' }, { Id: 'member', MediaSources: [null] }] });
  assert.equal(result!.Items![0]!.MediaSources, null); assert.deepEqual(result!.Items![1]!.MediaSources, []); assert.deepEqual(result!.Items![2]!.MediaSources, [null]);
});

test('a fresh malformed channel cache fails and an expired cache is replaced without modifying an open reader', async () => {
  const cachePath = await mkdtemp(path.join(os.tmpdir(), 'channel-cache-replace-'));
  const channelId = 'ce100000000000000000000000000003', dataVersion = 'one';
  const writeFailures: Array<{ code: unknown }> = [] as { code: unknown; }[];
  const cache = new ChannelItemCache({ cachePath, fileSystem: testFileSystem, getChannelId: () => channelId,
    onError: (error: { code: unknown; }) => writeFailures.push(error) });
  const filename = channelDataCachePath({ cachePath, channelId, dataVersion });
  let reader: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, '{');
    let fetches = 0;
    const provider = { name: 'Controlled', dataVersion, async getChannelItems() { fetches++; return { Items: [] }; } };
    await assert.rejects(cache.get(provider, null, null), { status: 500 });
    assert.equal(fetches, 0);
    assert.equal(await readFile(filename, 'utf8'), '{');
    await utimes(filename, new Date(0), new Date(0));
    reader = await open(filename, 'r');
    assert.deepEqual((await cache.get(provider, null, null))!.Items, []);
    assert.equal(await reader.readFile('utf8'), '{');
    if (writeFailures.length) {
      assert.equal(process.platform, 'win32');
      assert.deepEqual(writeFailures.map(error => error.code), ['permission-denied']);
      assert.equal(await readFile(filename, 'utf8'), '{');
      await reader.close();
      reader = undefined;
      assert.deepEqual((await cache.get(provider, null, null))!.Items, []);
      assert.equal(writeFailures.length, 1);
    }
    assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), { Items: [] });
    assert.equal(await cache.get(provider, null, null), null);
  } finally { await reader?.close(); await cache.close(); await remove(cachePath); }
});

test('ChannelService and its cache use the active root for later fetches while retaining the original JSON', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'channel-cache-path-'));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  let cachePath = first, total = 7, service: InstanceType<typeof ChannelService> | undefined;
  const provider = { name: 'Path source', dataVersion: 'one', async getChannelItems() { return { Items: [], TotalRecordCount: total }; } };
  const channelId = getNewItemId('Channel ' + provider.name, 'MediaBrowser.Controller.Channels.Channel', { programDataPath: root });
  const channel = testDouble<NativeItemEntity>({ Id: channelId, ChannelId: channelId, Type: 'Channel', Name: provider.name });
  const result = { Items: [], TotalRecordCount: 0, StartIndex: 0 };
  const library = {
    options: { programDataPath: root, configuration: {}, fileSystem: testFileSystem },
    withChannelItemOperation: async <Result>(_access: unknown, operation: () => Result) => operation(),
    withChannelEntity: async <Result>(_id: unknown, operation: ChannelEntityProjection<Result>) => operation(channel),
    orderChannelProviders: async <Value>(providers: Value) => providers,
    async deleteStaleChannelItems(_query: unknown, ids: unknown) { assert.deepEqual(ids, []); },
    async queryChannelItems() { return structuredClone(result); },
  };
  try {
    service = new ChannelService({ library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ChannelService>[0]>["library"]>>(library), users: { async getUser() { return null; } },
      plugins: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ChannelService>[0]>["plugins"]>>({ entries: () => [provider] }), get cachePath() { return cachePath; } });
    assert.deepEqual(await service.getChannelItems({ ChannelIds: [channelId] }), result);
    const filename = (root: string) => channelDataCachePath({ cachePath: root, channelId, dataVersion: provider.dataVersion });
    const original = await readFile(filename(first));
    assert.deepEqual(JSON.parse(original.toString('utf8')), { Items: [], TotalRecordCount: 7 });
    cachePath = second; total = 9;
    assert.deepEqual(await service.getChannelItems({ ChannelIds: [channelId] }), result);
    assert.deepEqual(JSON.parse(await readFile(filename(second), 'utf8')), { Items: [], TotalRecordCount: 9 });
    assert.deepEqual(await readFile(filename(first)), original);
    provider.getChannelItems = async () => { throw new Error('A fresh cache entry must bypass the provider.'); };
    assert.deepEqual(await service.getChannelItems({ ChannelIds: [channelId] }), result);
    await within(service.close());
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId] }), { status: 503 });
  } finally { await service?.close(); await remove(root); }
});

test('ChannelService rejects non-channel parents, cross-channel folders, and unauthorized users before refresh or stale deletion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'channel-isolation-'));
  let service: InstanceType<typeof ChannelService> | undefined;
  let providerCalls = 0, staleCalls = 0, queryCalls = 0;
  const provider = {
    name: 'Alpha', dataVersion: 'v1',
    isEnabledFor: (userId: unknown) => userId !== 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    async getChannelItems() { providerCalls++; return { Items: [] }; },
  };
  const channelId = getNewItemId('Channel ' + provider.name, 'MediaBrowser.Controller.Channels.Channel', { programDataPath: root });
  const otherChannelId = 'ce100000-0000-0000-0000-000000000099';
  const libraryFolderId = 'ce100000-0000-0000-0000-000000000077';
  const otherChannelFolderId = 'ce100000-0000-0000-0000-000000000088';
  const ownedFolderId = 'ce100000-0000-0000-0000-000000000055';
  const entityInputs = [
    [channelId.toLowerCase(), { Id: channelId, ChannelId: channelId, Type: 'Channel', Name: provider.name, SourceType: 'Channel' }],
    [libraryFolderId, { Id: libraryFolderId, ChannelId: EMPTY_ID, Type: 'Folder', Name: 'Movies', SourceType: 'Library' }],
    [otherChannelFolderId, { Id: otherChannelFolderId, ChannelId: otherChannelId, Type: 'Folder', Name: 'Other', SourceType: 'Channel' }],
    [ownedFolderId, { Id: ownedFolderId, ChannelId: channelId, Type: 'Folder', Name: 'Owned', ExternalId: 'ext-1', SourceType: 'Channel' }],
  ] as const;
  const entities = new Map<string, NativeItemEntity>(entityInputs.map(([id, input]) => [id, testDouble<NativeItemEntity>(input)] as const));
  const receivedStale: { query: ChannelQuery; ids: unknown; channelId: unknown }[] = [], receivedQuery: ChannelQuery[] = [];
  const library = {
    options: { programDataPath: root, configuration: {}, fileSystem: testFileSystem },
    withChannelItemOperation: async <Result>(_access: unknown, operation: () => Result) => operation(),
    withChannelEntity: async <Result>(id: string | null | undefined, operation: ChannelEntityProjection<Result>) => operation(id == null ? null : entities.get(id.toLowerCase()) ?? null),
    orderChannelProviders: async <Value>(providers: Value) => providers,
    isChannelParentVisible: async (_parent: unknown, user: { Id?: string }) => user?.Id !== 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    async deleteStaleChannelItems(query: ChannelQuery, ids: readonly string[], options: { channelId: string }) { staleCalls++; receivedStale.push({ query: { ...query }, ids, channelId: options.channelId }); },
    async queryChannelItems(query: ChannelQuery) { queryCalls++; receivedQuery.push({ ...query }); return { Items: [], TotalRecordCount: 0, StartIndex: 0 }; },
  };
  const allowedUser = { Id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', Policy: { EnableAllChannels: true, BlockedChannels: [] } };
  const blockedUser = { Id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', Policy: { EnableAllChannels: false, EnabledChannels: [], BlockedChannels: [] } };
  const providerDeniedUser = { Id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', Policy: { EnableAllChannels: true, BlockedChannels: [] } };
  const parentDeniedUser = { Id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', Policy: { EnableAllChannels: true, BlockedChannels: [] } };
  try {
    service = new ChannelService({
      library: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ChannelService>[0]>["library"]>>(library),
      users: { async getUser() { return null; } },
      plugins: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof ChannelService>[0]>["plugins"]>>({ entries: () => [provider] }),
      cachePath: path.join(root, 'cache'),
    });
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId], ParentId: libraryFolderId, User: allowedUser }), { status: 404 });
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId], ParentId: otherChannelFolderId, User: allowedUser }), { status: 404 });
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId], User: blockedUser }), { status: 403 });
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId], User: providerDeniedUser }), { status: 403 });
    await assert.rejects(service.getChannelItems({ ChannelIds: [channelId], ParentId: ownedFolderId, User: parentDeniedUser }), { status: 403 });
    assert.equal(providerCalls, 0);
    assert.equal(staleCalls, 0);
    assert.equal(queryCalls, 0);

    await service.getChannelItems({ ChannelIds: [channelId], ParentId: ownedFolderId, User: allowedUser });
    assert.equal(providerCalls, 1);
    assert.equal(staleCalls, 1);
    assert.equal(queryCalls, 1);
    assert.deepEqual(receivedStale[0].query.ChannelIds, [channelId]);
    assert.equal(receivedStale[0].channelId, channelId);
    assert.deepEqual(receivedQuery[0].ChannelIds, [channelId]);
  } finally { await service?.close(); await remove(root); }
});
