import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { guid } from '../../src/library/records.js';
import { ItemUpdateType } from '../../src/metadata/save-manager.js';
import { persistMetadata } from '../../src/metadata/persistence.js';
import { typeName, discoveryFixture, projectItem, projectDiscovery } from './video-discovery-fixture.ts';

const ids = { owner: '98C00000-0000-0000-0000-000000000001' };
export const discoveryCancelled = (error: unknown, signal: AbortSignal) => signal.aborted
  && (failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'ABORT_ERR' || failureProperty(error, 'code') === 'cancelled');
export const discoveryFailureDetails = (error: unknown) => ({
  name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'),
  status: failureProperty(error, 'status'), nativeException: failureProperty(error, 'nativeException'), stack: failureProperty(error, 'stack')
});

export async function runVideoDiscoveryScenario(t: import('node:test').TestContext, dialect: string,
  sample: import('./video-discovery-fixture.ts').DiscoverySample & { cancelled?: boolean; operation: string; name: string }) {
  const value = await discoveryFixture(t, dialect, sample), { fixture, loaded, calls, target } = value;
  const cancellation = new AbortController();
  if (sample.cancelled) cancellation.abort();
  let resolved = null, failure, failed = false;
  try {
    if (sample.operation === 'resolve') resolved = await loaded.videoVersionDiscovery!.resolveAlternateVersion(loaded, target, typeName(sample.expectedType),
      await loaded.getVideoVersionCollectionType(), { reportRemoved: (item , parent) => fixture.host.updates.reportItemRemoved(item, parent) });
    else await fixture.host.updates.updateRepository(loaded, { Item: loaded.item, Images: null }, ItemUpdateType.MetadataImport, {
      signal: cancellation.signal,
      saverOperation: async () => { value.activate(); calls.push({ action: 'saver', id: guid(ids.owner), reason: 2 }); return []; },
      persist: async (updated, result, options) => {
        calls.push({ action: 'save', items: [updated.item, ...options.newVersions].map((item) => projectItem(item, fixture.stateRoot)), cancellable: true });
        return persistMetadata(fixture.store, loaded, result, options);
      }
    });
  } catch (error) {
    failure = error; failed = true;
  }
  assert.equal(cancellation.signal.aborted, sample.cancelled === true);
  if (sample.cancelled) assert.equal(discoveryCancelled(failure, cancellation.signal), true, (failureProperty(failure, 'stack') as string | Error | undefined));
  if (sample.failure) assert.equal(failureProperty(failure, 'code'), 'P0001', (failureProperty(failure, 'stack') as string | Error | undefined));
  const exception = failed ? discoveryFailureDetails(failure!) : null;
  t.diagnostic(JSON.stringify({ name: sample.name, signalAborted: cancellation.signal.aborted, exception }));
  return projectDiscovery(fixture, loaded, sample, { ...value, resolved, exception });
}
