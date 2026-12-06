import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { readFile } from 'node:fs/promises';
import { MetadataUpdateHost } from '../../src/metadata/update-host.js';
import type { MetadataImages } from '../../src/metadata/images.js';
import { MetadataRegistry } from '../../src/metadata/registry.js';
const native: typeof import('./fixtures/update-order.json') = JSON.parse(await readFile(new URL('./fixtures/update-order.json', import.meta.url), 'utf8'));

for (const expected of native) test(`native metadata update ordering: ${expected.reason}/${expected.mode}`, async t => {
  const phases: string[] = [], stamps = {} as { saver?: unknown; event?: unknown; persist?: string }, errors: unknown[] = [];
  t.after(() => t.diagnostic(inspect({ diagnostics: errors }, { depth: null })));
  let tick = Date.UTC(2026, 8, 27), eventCalls = 0;
  const now = () => new Date(tick++).toISOString(), started = now();
  const item = { Id: 'ABCDEFAB-0000-0000-0000-000000000001', Type: 'Photo', IsFileProtocol: expected.mode !== 'http',
    SourceType: expected.mode === 'channel' ? 'Channel' : 'Library', DateLastSaved: '2000-01-01T00:00:00Z' };
  const registry = new MetadataRegistry();
  registry.register({ id: 'fixture', name: 'Isolated', providers: [{ id: 'fixture', name: 'Fixture', kind: 'saver', itemTypes: ['Photo'],
    isEnabledFor: () => true, validateSave: async () => {}, save: async (current: { DateLastSaved: unknown; }) => { phases.push('saver'); stamps.saver = current.DateLastSaved; } }] });
  const updates = new MetadataUpdateHost(testDouble<NonNullable<ConstructorParameters<typeof MetadataUpdateHost>[0]>>({ registry, now, logger: { error: error => errors.push(error) }, images: {
    updateImages: async (...[, , options]: Parameters<MetadataImages['updateImages']>) => {
      if (options?.forceUpdate) phases.push('images');
      return false;
    },
  } }));
  updates.on('ItemUpdated', (event) => { assert.equal(event.UpdateReason, expected.reason); phases.push('event'); eventCalls++; stamps.event = event.Item.DateLastSaved; if (expected.mode === 'event-throws') throw new Error('Isolated handler failure'); });
  await updates.update(testDouble<NonNullable<import('../../src/metadata/update-host.js').MetadataRepositoryContext>>({ item, context: {}, libraryOptions: { MetadataSavers: ['Fixture'] } }), { Item: item, Images: [] }, expected.reason,
    { persist: async () => { phases.push('persist'); stamps.persist = item.DateLastSaved; } });
  assert.deepEqual({ reason: expected.reason, mode: expected.mode, phases, error: null, eventCalls, savedAfterStart: item.DateLastSaved >= started,
    saverBeforePersist: !stamps.saver || stamps.persist! >= stamps.saver, eventMatchesPersist: !stamps.event || stamps.event === stamps.persist }, expected);
});

test('failed metadata persistence publishes no item update', async () => {
  const item = { Type: 'Photo', IsFileProtocol: false }, updates = new MetadataUpdateHost(testDouble<NonNullable<ConstructorParameters<typeof MetadataUpdateHost>[0]>>({ images: { updateImages: async () => false } }));
  let notified = false; updates.on('ItemUpdated', () => { notified = true; });
  await assert.rejects(updates.update(testDouble<NonNullable<import('../../src/metadata/update-host.js').MetadataRepositoryContext>>({ item }), { Item: testDouble<NonNullable<NonNullable<Parameters<typeof updates.update>[1]>["Item"]>>(item), Images: [] }, 4, { persist: async () => { throw new Error('Isolated persistence failure'); } }), /persistence failure/);
  assert.equal(notified, false);
});

test('metadata update persists only a successful saver closed-file clock floor', async () => {
  const floor = '2026-09-28T00:00:00.0000007Z';
  const item = { Id: 'ABCDEFAB-0000-0000-0000-000000000002', Type: 'Photo', IsFileProtocol: true,
    SourceType: 'Library', DateLastSaved: '2000-01-01T00:00:00Z' };
  const registry = new MetadataRegistry(), failure = Object.assign(new Error('controlled saver failure'), {
    dateLastSavedFloor: '2099-01-01T00:00:00Z'
  });
  registry.register({ id: 'clock-floor', name: 'Clock floor', providers: [{ id: 'successful', name: 'Successful',
    kind: 'saver', itemTypes: ['Photo'], isEnabledFor: () => true, validateSave: async () => {},
    save: async () => ({ changed: true, dateLastSavedFloor: floor }) }, { id: 'failed', name: 'Failed', kind: 'saver',
    itemTypes: ['Photo'], isEnabledFor: () => true, validateSave: async () => {}, save: async () => { throw failure; } },
    { id: 'trailing', name: 'Trailing', kind: 'saver', itemTypes: ['Photo'], isEnabledFor: () => true,
    validateSave: async () => {}, save: async () => ({ changed: true }) }] });
  let persisted;
  const updates = new MetadataUpdateHost(testDouble<NonNullable<ConstructorParameters<typeof MetadataUpdateHost>[0]>>({ registry, now: () => '2026-09-25T00:00:00Z',
    logger: { error() {} }, images: { updateImages: async () => false } }));
  const saves = await updates.update(testDouble<NonNullable<import('../../src/metadata/update-host.js').MetadataRepositoryContext>>({ item, context: {}, libraryOptions: { MetadataSavers: ['Successful', 'Failed', 'Trailing'] } }),
    { Item: item, Images: [] }, 16, { persist: async loaded => { persisted = loaded.item.DateLastSaved; } });

  assert.equal(saves.filter(outcome => outcome.error).length, 1);
  assert.equal(persisted, floor);
  assert.equal(item.DateLastSaved, floor);
});
