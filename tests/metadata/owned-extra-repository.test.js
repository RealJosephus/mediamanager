import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseLosslessJson } from '../../src/core/json.js';
import { guid } from '../../src/library/records.js';
import { OwnedItemMetadataLifecycleHost } from '../../src/metadata/owned-item-lifecycle.js';
import { prepareOwnedItemRefresh } from '../../src/metadata/owned-item-refresh.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { setup, project, assertOwnedParentConsumers } from './owned-extra-fixture.js';
import { fixturePathStyle } from '../library/fixture-state-path.js';

const root = new URL('./fixtures/owned-extra-repository/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8'))));

test('owned extra repository recording seals independent files, real first inserts and controlled provider scope', async () => {
  for (const file of provenance.fixtureFiles) {
    const source = file.path === 'tests/Directory.Build.props' ? new URL('../../../Directory.Build.props', root)
      : new URL(file.path.split('/').at(-1), root);
    assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), file.sha256, file.path);
  }
  assert.equal(native.actualFrozenOwnedExtraRepository, true);
  assert.equal(native.inputSha256, provenance.fixtureFiles[0].sha256);
  assert.equal(native.scope, provenance.scope); assert.deepEqual(native.assemblies, provenance.assemblies);
  assert.deepEqual(native.results.map(sample => sample.name), input.map(sample => sample.name));
  assert.deepEqual(native.results.map(sample => sample.exception != null), input.map(sample => sample.cancelled === true || sample.cancelDuringSaver === true));
  assert.equal(native.results.length, 15);
});

const customPreservedCases = new Set(['rename-existing-trailer', 'existing-update-failure', 'existing-saver-cancellation']);

function projectCustomExtraRepositoryExpectation(sample, state) {
  if (!customPreservedCases.has(sample.name)) return { expectedState: state, expectedFailed: null };
  // Current Jellyfin FindExtras (IsGeneratedExtraName) preserves custom
  // provider/NFO titles on existing extras, so no extra rename/save/saver
  // runs for these pre-IsGeneratedExtraName sealed snapshots.
  const ownerCall = state.calls.find(call => call.action === 'refresh' && call.item.id === state.liveOwner.id);
  const rows = state.rows.map(row => row.type === 'MediaBrowser.Controller.Entities.Trailer'
    ? { ...row, name: sample.oldName, dateLastSavedSet: false, data: { ...row.data, DateLastSaved: '0001-01-01T00:00:00.0000000Z' } }
    : row);
  const files = state.files.filter(file => !file.path.endsWith('.saved'));
  return {
    expectedState: {
      ...state,
      calls: [{ ...ownerCall, forceSave: false, cancellationRequested: false }],
      rows,
      files,
      oldLookupName: sample.oldName,
    },
    expectedFailed: false,
  };
}

for (const dialect of ['postgres']) for (const sample of input) test(`${dialect}: native extra repository ${sample.name}`, async t => {
  const value = await setup(t, dialect, sample, { recordInserts: false }), { fixture, loaded, calls } = value;
  const cancellation = new AbortController();
  const cancellationReason = Object.assign(new Error('Controlled cancellation'), { code: 'controlled-owned-cancellation' });
  const abort = () => cancellation.abort(cancellationReason);
  if (sample.cancelled) abort();
  const options = { ForceSave: false, MetadataRefreshMode: sample.fullRefresh ? 'FullRefresh' : 'None', ImageRefreshMode: 'None',
    SearchResult: { Name: 'Owner search' }, signal: cancellation.signal };
  const recordRefresh = (item, options) => {
    calls.push({ action: 'refresh', item: value.projectItem(item), forceSave: options.ForceSave === true,
      hasSearchResult: options.SearchResult != null, cancellationRequested: options.signal.aborted });
    options.signal.throwIfAborted();
  };
  fixture.host.updates.on('ItemUpdated', event => calls.push({ action: 'event', kind: 'updated', id: guid(event.Item.Id), reason: event.UpdateReason }));
  let providerQueue = Promise.resolve();
  const lifecycle = new OwnedItemMetadataLifecycleHost({ store: fixture.store, updates: fixture.host.updates, registry: fixture.registry,
    loadContext: fixture.loadContext,
    refreshOwnedItem(_, child, options, inheritance) {
      // This recording's provider and EF calls complete synchronously. Model
      // that controlled scheduling here; the production wrapper stays parallel.
      const task = providerQueue.then(async () => {
      recordRefresh(child, prepareOwnedItemRefresh(loaded.item, child, options, inheritance));
      // The native controlled single-item provider calls only the actual
      // repository lifecycle. BeforeSave/probe/provider selection is separate.
      const context = await loaded.loadDraftContext(child);
      if (!context.snapshot) context.creationIntent = 'owned-extra';
      await fixture.host.updates.updateRepository(context, { Item: child, Images: null }, ItemUpdateType.MetadataImport, {
        signal: options.signal,
        async saverOperation(item, reason) {
          calls.push({ action: 'saver', id: guid(item.Id), reason });
          if (sample.saverFile) await fixture.vfs.write(fixture.identityMap.resolve({ identityPath: item.Path + '.saved', style: fixturePathStyle }), Buffer.from('saver control'));
          if (sample.cancelDuringSaver) abort();
          return [];
        },
        async persist(_, result, saveOptions) {
          calls.push({ action: 'save', items: [value.projectItem(result.Item)], cancellable: true });
          return persistMetadata(fixture.store, context, result, saveOptions);
        }
      });
      });
      providerQueue = task.catch(() => {});
      return task;
    } });
  let requiresSave = false, failed = false, ownedError = null, ownerError = null;
  try { requiresSave = await lifecycle.beforeRefresh(loaded, options); }
  catch (error) {
    ownedError = error.stack ?? String(error);
    if (!cancellation.signal.aborted && !sample.newFailure && !sample.failure) throw error;
  }
  try { recordRefresh(loaded.item, { ...options, ForceSave: requiresSave }); }
  catch (error) {
    failed = true; ownerError = error.stack ?? String(error);
    assert.equal(cancellation.signal.aborted, true); assert.equal(error.code, cancellationReason.code);
    assert.equal(error.message, cancellationReason.message);
  }
  assert.equal(cancellation.signal.aborted,
    sample.cancelled === true || (sample.cancelDuringSaver === true && !customPreservedCases.has(sample.name)));
  const { exception: nativeFailureDiagnostic, parentChildrenCleared, parentUserDataCleared,
    ...rawExpectedState } = native.results.find(result => result.name === sample.name);
  const { expectedState, expectedFailed } = projectCustomExtraRepositoryExpectation(sample, rawExpectedState);
  t.diagnostic(JSON.stringify({ nativeFailureDiagnostic, nativeParentCacheDiagnostic: { parentChildrenCleared, parentUserDataCleared }, ownedError, ownerError,
    cancellation: { aborted: cancellation.signal.aborted, reason: cancellation.signal.reason?.stack ?? null,
      code: cancellation.signal.reason?.code ?? null } }));
  await assertOwnedParentConsumers(t, value, expectedState);
  assert.deepEqual(await project(value, sample, failed, { repository: true }),
    { ...expectedState, failed: expectedFailed ?? (nativeFailureDiagnostic != null) });
});
