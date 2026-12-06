import { requireFixture, fixtureValue } from '../helpers/required-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { designatedJellyfinHead, designatedJellyfinContentDigest } from '../../tools/validation/designated-jellyfin-source.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { OwnedItemMetadataLifecycleHost } from '../../src/metadata/owned-item-lifecycle.js';
import { prepareOwnedItemRefresh } from '../../src/metadata/owned-item-refresh.js';
import { setup, project, assertOwnedParentConsumers } from './owned-extra-fixture.ts';

const root = new URL('./fixtures/owned-extra-discovery/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8')))) as [typeof import('./fixtures/owned-extra-discovery/input.json'), typeof import('./fixtures/owned-extra-discovery/native.json'), typeof import('./fixtures/owned-extra-discovery/provenance.json')];

test('owned extra recording binds actual discovery/delete and controlled provider scope', async () => {
  for (const file of provenance.fixtureFiles) {
    const source = file.path === 'tests/Directory.Build.props' ? new URL('../../../Directory.Build.props', root)
      : new URL(file.path.split('/').at(-1)!, root);
    assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), file.sha256, file.path);
  }
  assert.equal(native.actualOwnedExtraDiscovery, true);
  assert.equal(provenance.reference.head, designatedJellyfinHead);
  assert.equal(provenance.reference.contentSha256, designatedJellyfinContentDigest);
  assert.equal(native.inputSha256, provenance.fixtureFiles[0].sha256);
  assert.equal(native.scope, provenance.scope); assert.deepEqual(native.assemblies, provenance.assemblies);
  assert.deepEqual(native.results.map(sample => sample.name), input.map(sample => sample.name));
  assert.deepEqual(native.results.map(sample => sample.exception != null), input.map(sample => sample.cancelled === true));
  assert.equal(native.results.length, 18);
  const title = requireFixture(native.results.find(sample => sample.name === 'preserve-out-of-range-trailer-name'), 'numbered custom title');
  assert.equal(title.oldLookupName, 'Trailer 42');
  assert.equal(title.calls.filter(call => call.action === 'refresh').length, 1);
});

for (const dialect of ['postgres']) for (const sample of input) test(`${dialect}: native owned extra ${sample.name}`, async t => {
  const value = await setup(t, dialect, sample), { fixture, loaded, calls } = value;
  const cancellationReason = Object.assign(new Error('Controlled cancellation'), { code: 'controlled-owned-cancellation' });
  const signal = sample.cancelled ? AbortSignal.abort(cancellationReason) : new AbortController().signal;
  const options = { ForceSave: false, MetadataRefreshMode: sample.fullRefresh ? 'FullRefresh' : 'None', ImageRefreshMode: 'None', SearchResult: { Name: 'Owner search' }, signal };
  const recordRefresh = (item: undefined | null | import('../../src/library/native-item-entity-contracts.js').NativeItemEntity, options: { ForceSave: boolean; MetadataRefreshMode: string; ImageRefreshMode: string; SearchResult: { Name: string; }; signal: AbortSignal; } | ReturnType<typeof import('../../src/metadata/owned-item-refresh.js').prepareOwnedItemRefresh>) => {
    calls.push({ action: 'refresh', item: value.projectItem(item!), forceSave: options.ForceSave === true,
      hasSearchResult: options.SearchResult != null, cancellationRequested: options.signal!.aborted });
    options.signal!.throwIfAborted();
  };
  const lifecycle = new OwnedItemMetadataLifecycleHost({ store: fixture.store, updates: fixture.host.updates, registry: fixture.registry, loadContext: fixture.loadContext,
    async refreshOwnedItem(_, child, options, inheritance) {
      // The controlled native provider receives the same cached entity. Its
      // inherited fields survive a repeated dispatch without a provider save.
      const item = typeof child === 'string' ? await loaded.videoVersionDiscovery!.lookup(loaded, child) : child;
      recordRefresh(item, prepareOwnedItemRefresh(loaded.item, item!, options, inheritance));
    } });
  let requiresSave = false, failed = false, ownedError = null, ownerError = null;
  try {
    requiresSave = await lifecycle.beforeRefresh(loaded, options);
  }
  catch (error) {
    ownedError = failureProperty(error, 'stack') ?? String(error);
    if (!signal.aborted && !fixtureValue(sample, "newFailure")) assert.ok(failureProperty(error, 'code') === 'metadata-conflict', (failureProperty(error, 'stack') as string | Error | undefined));
  }
  // The native wrapper logs owned failure and still dispatches its owner.
  // The single-item provider in this oracle intentionally performs no save.
  try { recordRefresh(loaded.item, { ...options, ForceSave: requiresSave }); }
  catch (error) {
    failed = true; ownerError = failureProperty(error, 'stack') ?? String(error);
    assert.equal(signal.aborted, true); assert.equal(failureProperty(error, 'code'), cancellationReason.code);
    assert.equal(failureProperty(error, 'message'), cancellationReason.message);
  }
  assert.equal(signal.aborted, sample.cancelled === true);
  const { exception: nativeFailureDiagnostic, parentChildrenCleared, parentUserDataCleared,
    ...expectedState } = requireFixture(native.results.find(result => result.name === sample.name), sample.name);
  t.diagnostic(JSON.stringify({ nativeFailureDiagnostic, nativeParentCacheDiagnostic: { parentChildrenCleared, parentUserDataCleared }, ownedError, ownerError,
    cancellation: { aborted: signal.aborted, reason: signal.reason?.stack ?? null, code: signal.reason?.code ?? null } }));
  await assertOwnedParentConsumers(t, value, expectedState);
  assert.deepEqual(await project(value, sample, failed), { ...expectedState, failed: nativeFailureDiagnostic != null });
});
