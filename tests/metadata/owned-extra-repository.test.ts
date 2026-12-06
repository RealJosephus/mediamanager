import { requireFixture } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { designatedJellyfinHead, designatedJellyfinContentDigest } from '../../tools/validation/designated-jellyfin-source.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { guid } from '../../src/library/records.js';
import { OwnedItemMetadataLifecycleHost } from '../../src/metadata/owned-item-lifecycle.js';
import { prepareOwnedItemRefresh } from '../../src/metadata/owned-item-refresh.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { setup, project, assertOwnedParentConsumers } from './owned-extra-fixture.ts';
import { fixturePathStyle } from '../library/fixture-state-path.ts';

const root = new URL('./fixtures/owned-extra-repository/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8')))) as [typeof import('./fixtures/owned-extra-repository/input.json'), typeof import('./fixtures/owned-extra-repository/native.json'), typeof import('./fixtures/owned-extra-repository/provenance.json')];

test('owned extra repository recording seals independent files, real first inserts and controlled provider scope', async () => {
  for (const file of provenance.fixtureFiles) {
    const source = file.path === 'tests/Directory.Build.props' ? new URL('../../../Directory.Build.props', root)
      : new URL(file.path.split('/').at(-1)!, root);
    assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), file.sha256, file.path);
  }
  assert.equal(native.actualOwnedExtraRepository, true);
  assert.equal(provenance.reference.head, designatedJellyfinHead);
  assert.equal(provenance.reference.contentSha256, designatedJellyfinContentDigest);
  assert.equal(native.inputSha256, provenance.fixtureFiles[0].sha256);
  assert.equal(native.scope, provenance.scope); assert.deepEqual(native.assemblies, provenance.assemblies);
  assert.deepEqual(native.results.map(sample => sample.name), input.map(sample => sample.name));
  assert.deepEqual(native.results.map(sample => sample.exception != null), input.map(sample => sample.cancelled === true || sample.cancelDuringSaver === true));
  assert.equal(native.results.length, 15);
  for (const name of ['existing-update-failure', 'existing-saver-cancellation']) {
    const fault = requireFixture(native.results.find(sample => sample.name === name), name);
    assert.ok(fault.calls.some(call => call.action === 'saver'));
    assert.ok(fault.calls.some(call => call.action === 'save'));
    assert.ok(fault.calls.every(call => call.action !== 'event'));
  }
});

for (const dialect of ['postgres']) for (const sample of input) test(`${dialect}: native extra repository ${sample.name}`, async t => {
  const value = await setup(t, dialect, sample, { recordInserts: false }), { fixture, loaded, calls } = value;
  const cancellation = new AbortController();
  const cancellationReason = Object.assign(new Error('Controlled cancellation'), { code: 'controlled-owned-cancellation' });
  const abort = () => cancellation.abort(cancellationReason);
  if (sample.cancelled) abort();
  const options = { ForceSave: false, MetadataRefreshMode: sample.fullRefresh ? 'FullRefresh' : 'None', ImageRefreshMode: 'None',
    SearchResult: { Name: 'Owner search' }, signal: cancellation.signal };
  const recordRefresh = (item: import('../../src/library/native-item-entity-contracts.js').NativeItemEntity, options: { ForceSave: boolean; MetadataRefreshMode: string; ImageRefreshMode: string; SearchResult: { Name: string; }; signal: AbortSignal; } | ReturnType<typeof import('../../src/metadata/owned-item-refresh.js').prepareOwnedItemRefresh>) => {
    calls.push({ action: 'refresh', item: value.projectItem(item), forceSave: options.ForceSave === true,
      hasSearchResult: options.SearchResult != null, cancellationRequested: options.signal!.aborted });
    options.signal!.throwIfAborted();
  };
  fixture.host.updates.on('ItemUpdated', event => calls.push({ action: 'event', kind: 'updated', id: guid(event.Item.Id), reason: event.UpdateReason }));
  let providerQueue = Promise.resolve();
  const lifecycle = new OwnedItemMetadataLifecycleHost({ store: fixture.store, updates: fixture.host.updates, registry: fixture.registry,
    loadContext: fixture.loadContext,
    refreshOwnedItem(_, child, options, inheritance) {
      // This recording's provider and EF calls complete synchronously. Model
      // that controlled scheduling here; the production wrapper stays parallel.
      const task = providerQueue.then(async () => {
        const item = typeof child === 'string'
          ? requireFixture(await loaded.videoVersionDiscovery?.lookup(loaded, child), child) : child;
        recordRefresh(item, prepareOwnedItemRefresh(loaded.item, item, options, inheritance));
        const context = await loaded.loadDraftContext(item);
        try {
          if (!context.snapshot) context.creationIntent = 'owned-extra';
          await fixture.host.updates.updateRepository(context, { Item: context.item, Images: null }, ItemUpdateType.MetadataImport, {
            signal: options.signal,
            async saverOperation(saverItem, reason) {
              assert.equal(saverItem, context.item);
              calls.push({ action: 'saver', id: guid(context.item.Id), reason });
              if (sample.saverFile) await fixture.vfs.write(fixture.identityMap.resolve({
                identityPath: requireFixture(context.item.Path, 'extra saver path') + '.saved', style: fixturePathStyle
              }), Buffer.from('saver control'));
              if (sample.cancelDuringSaver) abort();
              return [];
            },
            async persist(_, result, saveOptions) {
              calls.push({ action: 'save', items: [value.projectItem(result.Item)], cancellable: true });
              return persistMetadata(fixture.store, context, result, saveOptions);
            }
          });
        } finally {
          await context.dispose();
        }
      });
      providerQueue = task.catch(() => {});
      return task;
    } });
  let requiresSave = false, failed = false, ownedError = null, ownerError = null;
  try { requiresSave = await lifecycle.beforeRefresh(loaded, options); }
  catch (error) {
    ownedError = failureProperty(error, 'stack') ?? String(error);
    if (!cancellation.signal.aborted && !sample.newFailure && !sample.failure) throw error;
  }
  try { recordRefresh(loaded.item, { ...options, ForceSave: requiresSave }); }
  catch (error) {
    failed = true; ownerError = failureProperty(error, 'stack') ?? String(error);
    assert.equal(cancellation.signal.aborted, true); assert.equal(failureProperty(error, 'code'), cancellationReason.code);
    assert.equal(failureProperty(error, 'message'), cancellationReason.message);
  }
  const { exception: nativeFailureDiagnostic, cancellationRequested, parentChildrenCleared, parentUserDataCleared,
    ...expectedState } = requireFixture(native.results.find(result => result.name === sample.name), sample.name);
  assert.equal(cancellation.signal.aborted, cancellationRequested);
  t.diagnostic(JSON.stringify({ nativeFailureDiagnostic, nativeParentCacheDiagnostic: { parentChildrenCleared, parentUserDataCleared }, ownedError, ownerError,
    cancellation: { aborted: cancellation.signal.aborted, reason: cancellation.signal.reason?.stack ?? null,
      code: cancellation.signal.reason?.code ?? null } }));
  await assertOwnedParentConsumers(t, value, expectedState);
  assert.deepEqual(await project(value, sample, failed, { repository: true }),
    { ...expectedState, failed: nativeFailureDiagnostic != null });
});
