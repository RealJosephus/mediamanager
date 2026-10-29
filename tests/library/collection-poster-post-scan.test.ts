import type { NativeItemEntity } from '../../src/library/native-item-entity-contracts.js';
import { fixtureString } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CollectionPosterVerifyPostScanTask } from '../../src/library/collection-poster-post-scan-task.js';
import { LibraryScanLifecycle } from '../../src/library/library-scan-lifecycle.js';
import { metadataScanOptions } from '../../src/library/metadata-scan-service.js';
import { newNativeItemEntity, isNativeItemEntity } from '../../src/library/native-item-entity.js';
import { StorageError } from '../../src/storage/errors.js';
import { guid } from '../../src/library/records.js';
import { observeComparison } from '../comparison-observations.ts';

const fixture = new URL('./fixtures/collection-poster/', import.meta.url);
const [nativeBytes, inputBytes, provenanceBytes] = await Promise.all(['native.json', 'input.json', 'provenance.json']
  .map(name => readFile(new URL(name, fixture))));
const native: typeof import('./fixtures/collection-poster/native.json') = JSON.parse(nativeBytes.toString('utf8')), input: typeof import('./fixtures/collection-poster/input.json') = JSON.parse(inputBytes.toString('utf8')), provenance: typeof import('./fixtures/collection-poster/provenance.json') = JSON.parse(provenanceBytes.toString('utf8'));
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const nativeType = (kind: string) => `MediaBrowser.Controller.Entities.${kind === 'Movie' ? 'Movies.' : ''}${kind}`;
const makeItem = (row: { type: string; Id: string; Name: string; path: unknown; images: Array<{ type: unknown; Path: unknown }> }) => Object.assign(newNativeItemEntity(nativeType(row.type)), { Id: row.Id, Name: row.Name, Path: row.path,
  ImageInfos: row.images.map((image) => ({ Type: image.type, Path: image.Path })) });
const snapshot = (children: readonly NativeItemEntity[]) => children.map(item => {
  assert.ok(Array.isArray(item.ImageInfos));
  return { Id: guid(item.Id), Name: item.Name, type: item.Type, path: item.Path,
    images: item.ImageInfos.map(image => ({ type: image.Type, Path: image.Path })) };
});
const withChildSnapshot = (children: Array<{ NativeType: unknown }>) => async <Result>(_root: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity, operation: (arg: { count: () => Promise<bigint>; withItemAtOrdinal: <Result>(ordinal: bigint, callback: (arg: unknown) => Result) => Promise<Result>; }) => Result, { includeItemTypes }: { includeItemTypes: readonly string[]; }) => {
  const captured = children.filter((item) => includeItemTypes.includes(fixtureString(item.NativeType)));
  return operation({ count: async () => BigInt(captured.length),
    withItemAtOrdinal: async <Result>(ordinal: bigint, callback: (arg: unknown) => Result) => callback(captured[Number(ordinal - 1n)]) });
};

test('Library poster fixtures preserve actual task and BaseItem refresh observations', async () => {
  assert.equal(hash(nativeBytes), provenance.nativeSha256); assert.equal(hash(inputBytes), provenance.inputSha256);
  assert.equal(native.inputSha256, provenance.inputSha256); assert.equal(native.results.length, 26); assert.equal(input.length, 26);
  for (const flag of (['actualPostScanTask', 'actualBaseItemRefresh', 'rootChildrenControlled', 'metadataProviderControlled'] as const)) assert.equal(native[flag], true);
  assert.equal(native.mediaOpened, false); assert.equal(native.portOpened, false);
  assert.equal(provenance.build.status, 0); assert.equal(provenance.process.status, 0);
  for (const entry of provenance.oracleSources) assert.equal(hash(await readFile(entry.name === 'Directory.Build.props'
    ? new URL('../Directory.Build.props', import.meta.url) : new URL(entry.name, fixture))), entry.sha256);
  assert.equal(provenance.completeBuildInputClosure, false);
  for (const [index, sample] of input.entries()) for (const [key, value] of Object.entries(sample)) {
    if (key === 'Items') for (const [position, item] of value.entries()) for (const [field, entry] of Object.entries(item)) {
      assert.deepEqual(fixtureValue(native, "results", index, "sample", "Items", position, field), entry);
    }
    else assert.deepEqual(fixtureValue(native, "results", index, "sample", key), value);
  }
});

for (const recording of native.results) test(`native library poster maintenance: ${recording.sample.Name}`, async t => {
  const { sample } = recording, children: NativeItemEntity[] = (recording.before as ReadonlyArray<{ type: string; Id: string; Name: string; path: unknown; images: Array<{ type: unknown; Path: unknown }> }>).map(makeItem), calls: Array<{ action: string; Id: string; Name: undefined | null | string; path: null | string; metadataMode: number; imageMode: number; IsAutomated: boolean; ForceSave: boolean; ReplaceAllMetadata: boolean; ReplaceAllImages: boolean; RemoveOldMetadata: boolean; images: Array<{ type: string | number | null | undefined; Path: string | null | undefined; }> }> = [], logs: Array<{ level: string; message: string }> = [] as { level: string; message: string; }[], progress: number[] = [];
  const controller = new AbortController();
  const cancel = () => controller.abort(new StorageError('cancelled', 'Controlled cancellation'));
  if (sample.CancelInitial) cancel();
  let failure;
  const task = new CollectionPosterVerifyPostScanTask(testDouble<NonNullable<ConstructorParameters<typeof CollectionPosterVerifyPostScanTask>[0]>>({
    host: { async getUserRootFolder() {
      if (sample.FailRoot) throw new Error('Controlled root failure');
      return testDouble<NonNullable<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>>({ Id: 'ba400000-0000-0000-0000-000000000999' });
    }, withChildSnapshot: withChildSnapshot(children) },
    logger: { debug: message => logs.push({ level: 'Debug', message }) },
    metadataScanner: { async refreshLiveItem(item: import('../../src/library/metadata-scan-service.js').ScanItem, options: import('../../src/metadata/refresh-contracts.js').MetadataRefreshOptions) {
      assert.equal(isNativeItemEntity(item), true);
      const bound = metadataScanOptions(options), modes = ['None', 'ValidationOnly', 'Default', 'FullRefresh'];
      calls.push({ action: 'refresh', Id: guid(item.Id), Name: item.Name, path: item.Path,
        metadataMode: modes.indexOf(bound.MetadataRefreshMode!), imageMode: modes.indexOf(bound.ImageRefreshMode!),
        IsAutomated: bound.IsAutomated, ForceSave: bound.ForceSave, ReplaceAllMetadata: bound.ReplaceAllMetadata,
        ReplaceAllImages: bound.ReplaceAllImages, RemoveOldMetadata: bound.RemoveOldMetadata,
        images: item.ImageInfos!.map(image => ({ type: image.Type, Path: image.Path })) });
      if (sample.CancelRefresh !== null && sample.CancelRefresh === item.Name) cancel();
      bound.signal!.throwIfAborted();
      if (sample.FailRefresh !== null && sample.FailRefresh === item.Name) throw new Error('Controlled refresh failure');
      if (sample.AddChild) children.push(Object.assign(newNativeItemEntity(nativeType('CollectionFolder')), {
        Id: 'ba400000-0000-0000-0000-000000000888', Name: 'New after snapshot', Path: null }));
      if (sample.RemoveSibling && children.length > 1) children.splice(1, 1);
      if (sample.AddSiblingImage && children.length > 1) children[1].ImageInfos = [{ Type: 'Primary', Path: 'created after snapshot' }];
      if (sample.RenameSibling && children.length > 1) children[1].Name = 'Renamed after snapshot';
    } }
  }));
  try { await task.run({ signal: controller.signal, reportProgress: value => {
    progress.push(value); if (sample.FailProgress) throw new Error('Controlled progress failure');
  } }); } catch (error) { failure = error; }
  assert.equal(Boolean(failure), Boolean(recording.failure), (failureProperty(failure, 'stack') as string | Error | undefined));
  if (controller.signal.aborted && failure) assert.equal(failureProperty(failure, 'code'), 'cancelled');
  else if (recording.failure) assert.equal(failureProperty(failure, 'message'), recording.failure.Message);
  assert.deepEqual(calls, recording.calls);
  observeComparison(t, sample.Name + ' diagnostics', { logs, failure: failure && {
    name: failureProperty(failure, 'name'), code: failureProperty(failure, 'code'), message: failureProperty(failure, 'message'), stack: failureProperty(failure, 'stack'),
  } }, { logs: recording.logs, failure: recording.failure });
  assert.deepEqual(progress, recording.progress); assert.deepEqual(snapshot(children), recording.after);
  if (process.env.MEDIAMANAGER_COLLECTION_POSTER_EVIDENCE) {
    const directory = process.env.MEDIAMANAGER_COLLECTION_POSTER_EVIDENCE; await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, String(native.results.indexOf(recording)).padStart(2, '0') + '.json'), JSON.stringify({
      name: sample.Name, calls, logs, progress, after: snapshot(children),
      failure: failure && { name: failureProperty(failure, 'name'), code: failureProperty(failure, 'code'), message: failureProperty(failure, 'message') },
      rootChildrenControlled: true, metadataProviderControlled: true, phaseAcceptance: false
    }, null, 2) + '\n', { flag: 'wx' });
  }
});

test('Library scan continues later tasks after poster failure and propagates cancellation', async t => {
  const calls: string[] = [], diagnostics: Array<{ error: unknown; message: string }> = [] as { error: unknown; message: string; }[], required = ['getAggregateFolder', 'getUserRootFolder', 'clearIgnoreRuleCache', 'invalidateChildren',
    'refreshMetadata', 'validateChildren', 'withChildren', 'collectionDirectoryExists'];
  const host = Object.fromEntries(required.map(name => [name, async () => {}] as const));
  host.updateInheritedValues = async () => { calls.push('inherit'); };
  let providerFailed = false;
  const providerFailure = Object.assign(new Error('Controlled provider failure'), { code: 'controlled-poster-provider-failure' });
  const poster = new CollectionPosterVerifyPostScanTask(testDouble<NonNullable<ConstructorParameters<typeof CollectionPosterVerifyPostScanTask>[0]>>({ host: { getUserRootFolder: async () => testDouble<NonNullable<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>>(({})),
    withChildSnapshot: withChildSnapshot([makeItem({ type: 'CollectionFolder', Id: 'ba400000-0000-0000-0000-000000000001',
      Name: 'Library', path: null, images: [] })]) },
    metadataScanner: { refreshLiveItem: async () => { providerFailed = true; throw providerFailure; } } }));
  const lifecycle = new LibraryScanLifecycle(testDouble<NonNullable<ConstructorParameters<typeof LibraryScanLifecycle>[0]>>({ host, monitor: { start() {}, stop() {} }, postScanTasks: [poster,
    { name: 'Following task', run: async () => calls.push('following') }], logger: { error: (error, message) => diagnostics.push({ error, message }) } }));
  await lifecycle.runPostScanTasks();
  assert.equal(providerFailed, true); assert.deepEqual(calls, ['following', 'inherit']);
  t.diagnostic(inspect({ diagnostics }, { depth: null, maxArrayLength: null, maxStringLength: null }));
  calls.length = 0; diagnostics.length = 0; providerFailed = false;
  const controller = new AbortController(); controller.abort(new StorageError('cancelled', 'Controlled cancellation'));
  await assert.rejects(lifecycle.runPostScanTasks({ signal: controller.signal }), { code: 'cancelled' });
  assert.equal(providerFailed, false); assert.deepEqual(calls, []);
  t.diagnostic(inspect({ cancelledDiagnostics: diagnostics }, { depth: null, maxArrayLength: null, maxStringLength: null }));
});
