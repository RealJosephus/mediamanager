import { requireFixture } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { ObservationVariants } from '../helpers/observation-variants.ts';
import { testDouble, type WritableTestDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { onMetadataChanged } from '../../src/metadata/metadata-changed.js';
import { itemParentalRating } from '../../src/library/parental-rating.js';
import { idKey, dateText } from '../../src/library/records.js';
import { MetadataEditService } from '../../src/metadata/edit-service.js';
import { setupChildrenFixture } from './children-fixture.ts';
import { observeComparison } from '../comparison-observations.ts';

const root = new URL('./fixtures/metadata-changed/', import.meta.url);
const input: typeof import('./fixtures/metadata-changed/input.json') = JSON.parse(await readFile(new URL('input.json', root), 'utf8'));
const native: typeof import('./fixtures/metadata-changed/native.json') = JSON.parse(await readFile(new URL('native.json', root), 'utf8'));
const fields = ['Name', 'OfficialRating', 'CustomRating', 'PreferredMetadataCountryCode', 'IsLocked', 'InheritedParentalRatingValue', 'InheritedParentalRatingSubValue'];
const capture = (item: Record<string, unknown>, updateType: number | null = null) => ({ ...Object.fromEntries(fields.map(field => [field, item[field] ?? null] as const)), updateType });
const expectedFor = (scenario: { name: string }) => native.results.find(entry => entry.name === scenario.name);
const scenarioFor = (name: string) => input.find(entry => entry.name === name);

test('metadata change recording seals native inheritance, controller order and explicit callbacks', async () => {
  const provenance: typeof import('./fixtures/metadata-changed/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', root), 'utf8'));
  for (const [key, filename] of Object.entries({ input: 'input.json', native: 'native.json', oracle: 'Program.cs', project: 'Oracle.csproj' })) {
    assert.equal(createHash('sha256').update(await readFile(new URL(filename, root))).digest('hex'), fixtureValue(provenance, "files", key, "sha256"));
  }
  assert.equal(createHash('sha256').update(await readFile(new URL('../Directory.Build.props', import.meta.url))).digest('hex'), provenance.files.buildProperties.sha256);
  assert.equal(native.inputSha256, provenance.files.input.sha256);
  assert.equal(native.candidateVerified, false); assert.equal(provenance.candidateVerified, false);
  assert.equal(input.length, 40); assert.equal(native.results.length, input.length);
});

for (const scenario of input.filter(entry => entry.mode === 'change')) test(`native OnMetadataChanged: ${scenario.name}`, t => {
  const items = structuredClone(scenario.items).map(item => ({ ...item, Type: item.type,
    ParentId: scenario.items.find(parent => parent.key === (item as ObservationVariants<typeof item>).parent)?.Id }));
  const state = testDouble<Parameters<typeof itemParentalRating>[1]>({ items,
    byId: new Map(items.map(item => [idKey(item.Id), item] as const)), parents: [], links: [] });
  const item = items.find(item => item.key === scenario.target), steps: Array<{ updateType: null | null | number; }> = [] as Array<{ updateType: number | null; }>;
  const configuration = { MetadataCountryCode: Object.hasOwn(scenario, 'globalCountry') ? scenario.globalCountry : 'US' };
  let exception: { name: unknown; message: unknown; code: unknown; status: unknown; stack: unknown; } | null = null;
  try {
    steps.push(capture(item!, onMetadataChanged(item!, itemParentalRating(item!, state, { configuration }))));
    for (const change of scenario.changes ?? []) Object.assign(items.find(item => item.key === change.key)!, change.fields);
    steps.push(capture(item!, onMetadataChanged(item!, itemParentalRating(item!, state, { configuration }))));
  } catch (error) {
    if (!scenario.expectException) throw error;
    exception = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') };
  }
  const expected = expectedFor(scenario);
  assert.equal(exception != null, Boolean(scenario.expectException), 'expected failure must occur');
  observeComparison(t, scenario.name + ' metadata failure', exception, expected!.exception);
  assert.deepEqual(steps, expected!.steps); assert.equal(exception != null, expected!.exception != null);
  assert.deepEqual(items.map(item => ({ key: item.key, result: capture(item) })), expected!.items);
});

for (const dialect of ['postgres']) {
  const options = {};
  test(`${dialect}: None refresh commits native rating changes and preserves lone stale subscores`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    for (const name of ['empty rating retains a stale subscore when the main score is null',
      'empty rating clears both scores when the main score exists', 'changed PG subscore alone produces Import', 'US PG initializes both scores']) {
      await t.test(name, async () => {
        const scenario = scenarioFor(name), expected = expectedFor(scenario!)!.steps[0];
        const Id = await fixture.seed(scenario!);
        const original = (await fixture.database.rows('BaseItems', { where: { Id } }))[0];
        const result = await fixture.host.refresh(Id!, { MetadataRefreshMode: 'None', ImageRefreshMode: 'None' });
        assert.equal(result.UpdateType, expected.updateType);
        assert.equal(result.changed, expected.updateType > 1);
        assert.deepEqual(capture((await fixture.loadContext(Id!)).item), { ...expected, updateType: null });
        if (expected.updateType === 1) assert.deepEqual((await fixture.database.rows('BaseItems', { where: { Id } }))[0], original);
      });
    }
  });
  test(`${dialect}: field edits match native child rating and lock propagation save order`, options, async t => {
    const fixture = await setupChildrenFixture(t);
    const serializeWrites = fixture.store.serializeWrites.bind(fixture.store);
    let writerBoundaries = 0;
    fixture.store.serializeWrites = (operation, writerOptions) => serializeWrites(async database => {
      writerBoundaries += 1;
      return operation(database);
    }, writerOptions);
    const edits = new MetadataEditService({ library: fixture.library, loadContext: fixture.loadContext, updates: fixture.host.updates });
    t.after(() => edits.close());
    for (const scenario of input.filter(entry => entry.mode === 'edit')) await t.test(scenario.name, async () => {
      const Id = await fixture.seed(scenario), calls: Array<{ updateReason: unknown; Id: string; }> = [] as { updateReason: unknown; Id: string; }[];
      const report = ({ Item, UpdateReason }: { Item?: { Id: unknown }; UpdateReason?: unknown }) => {
        const { updateType, ...result } = capture(requireFixture(Item, 'updated item event'));
        calls.push({ Id: idKey(requireFixture(Item, "Item").Id), ...result, updateReason: UpdateReason });
      };
      fixture.host.updates.on('ItemUpdated', report);
      const previousBoundaries = writerBoundaries;
      try { await edits.update(Id, scenario.request!); } finally { fixture.host.updates.off('ItemUpdated', report); }
      assert.equal(writerBoundaries, previousBoundaries + 1, 'the complete multi-save edit shares one writer boundary');
      const expected = expectedFor(scenario);
      assert.deepEqual(calls, expected!.calls.map(call => ({ ...call, Id: idKey(call.Id) })));
      for (const definition of scenario.items) {
        const loaded = await fixture.loadContext(definition.Id);
        assert.deepEqual(capture(loaded.item), expected!.items.find(entry => entry.key === definition.key)!.result);
      }
    });
  });
  test(`${dialect}: full stamp save retains a native lone subscore`, options, async t => {
    const fixture = await setupChildrenFixture(t), scenario = scenarioFor('empty rating retains a stale subscore when the main score is null');
    const Id = await fixture.seed(scenario!);
    const result = await fixture.host.refresh(Id!, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
    assert.equal(result.changed, true); assert.equal(result.UpdateType, 1);
    assert.equal((await fixture.loadContext(Id!)).item.InheritedParentalRatingSubValue, 9);
  });
  test(`${dialect}: first save includes inherited ratings before provider cancellation`, options, async t => {
    const fixture = await setupChildrenFixture(t), scenario = structuredClone(scenarioFor('US PG initializes both scores'));
    observationVariants(scenario!.items[0]).DateLastRefreshed = '0001-01-01T00:00:00.0000000Z';
    const Id = await fixture.seed(scenario!);
    let saved: ReturnType<typeof capture> | undefined;
    fixture.registry.register({ id: 'cancel-rating', name: 'Cancel rating', providers: [{ id: 'remote', name: 'Cancel rating', kind: 'remote', itemTypes: ['Movie'],
      async getMetadata() { saved = capture((await fixture.loadContext(Id!)).item); throw new DOMException('Injected cancellation after rating first save', 'AbortError'); }
    }] });
    await assert.rejects(fixture.host.refresh(Id!, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'None' }), error => failureProperty(error, 'name') === 'AbortError');
    assert.deepEqual(saved, { ...expectedFor(scenario!)!.steps[0], updateType: null });
    const after = await fixture.loadContext(Id!);
    assert.deepEqual(capture(after.item), saved); assert.equal(after.snapshot!.DateLastRefreshed, null);
    assert.ok(after.item.DateLastSaved);
    const expected = expectedFor(scenarioFor('first save includes inherited ratings before provider cancellation')!);
    assert.ok(expected!.exception); assert.equal(expected!.refresh!.saved, true);
    assert.equal(expected!.refresh!.stampChanged, false); assert.deepEqual(saved, expected!.items[0].result);
  });
  test(`${dialect}: invalid country fails before the first item save`, options, async t => {
    const fixture = await setupChildrenFixture(t), scenario = structuredClone(scenarioFor('null global country fails before mutating scores'));
    Reflect.set(fixture.configuration, 'MetadataCountryCode', null);
    observationVariants(scenario!.items[0]).DateLastRefreshed = '0001-01-01T00:00:00.0000000Z';
    const Id = await fixture.seed(scenario!), original = await fixture.database.rows('BaseItems');
    await assert.rejects(fixture.host.refresh(Id!, { MetadataRefreshMode: 'Default', ImageRefreshMode: 'None' }), error => {
      observeComparison(t, 'invalid country failure before save', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }, scenario!.expectException);
      return true;
    });
    assert.deepEqual(await fixture.database.rows('BaseItems'), original);
  });
  for (const control of [
    { name: 'successful Default runs the second rating call and saves an unreported provider rating', mode: 'Default', force: false, expectedScore: 17, expectedSubScore: 0, expectedUpdate: 3, expectedFailures: 0, stamp: true },
    { name: 'ValidationOnly force save retains scores from the first rating call', mode: 'ValidationOnly', force: true, expectedScore: 10, expectedSubScore: 0, expectedUpdate: 9, expectedFailures: 0, stamp: false },
    { name: 'provider failure suppresses the second rating call even with force save', mode: 'FullRefresh', force: true, fail: true, expectedScore: 10, expectedSubScore: 0, expectedUpdate: 9, expectedFailures: 1, stamp: false },
    { name: 'local image failure suppresses the second rating call', mode: 'FullRefresh', force: false, imageFail: true, update: 2, expectedScore: 10, expectedSubScore: 0, expectedUpdate: 3, expectedFailures: 0, stamp: false }
  ]) test(`${dialect}: ${control.name}`, options, async t => {
    const fixture = await setupChildrenFixture(t), scenario = scenarioFor(control.name), expected = expectedFor(scenario!);
    const Id = await fixture.seed(scenario!);
    const calls = [] as Array<{ updateReason: number | undefined; Id: string; }>;
    fixture.host.updates.on('ItemUpdated', ({ Item, UpdateReason }) => {
      const { updateType, ...result } = capture(Item); calls.push({ Id: idKey(Item.Id), ...result, updateReason: UpdateReason });
    });
    fixture.registry.register({ id: 'rating-change', name: 'Rating change', providers: [{ id: 'custom', name: 'Rating change', kind: 'custom', itemTypes: ['Movie'],
      hasChanged: async () => true, async fetch(item: import('../../src/metadata/refresh-host.js').RefreshItem) { item.OfficialRating = 'R'; if (control.fail) throw new Error('Injected provider failure after rating mutation'); return control.update ?? 1; }
    }] });
    if (control.imageFail) fixture.host.images.merge = async () => { throw new Error('Injected local image validation failure'); };
    const result = await fixture.host.refresh(Id!, { MetadataRefreshMode: control.mode, ImageRefreshMode: 'None', ForceSave: control.force });
    assert.equal(result.changed, true); assert.equal(result.UpdateType, control.expectedUpdate); assert.equal(result.Failures, control.expectedFailures);
    assert.equal(result.changed, expected!.refresh!.saved); assert.equal(result.UpdateType, expected!.refresh!.updateType);
    assert.deepEqual(calls, expected!.calls.map(call => ({ ...call, Id: idKey(call.Id) })));
    const loaded = await fixture.loadContext(Id!);
    assert.deepEqual(capture(loaded.item), expected!.items[0].result);
    assert.equal(loaded.item.OfficialRating, 'R'); assert.equal(loaded.item.InheritedParentalRatingValue, control.expectedScore);
    assert.equal(loaded.item.InheritedParentalRatingSubValue, control.expectedSubScore);
    assert.equal(dateText(loaded.item.DateLastRefreshed), control.stamp ? fixture.now : observationVariants(scenario!.items[0]).DateLastRefreshed);
    assert.equal(control.stamp, expected!.refresh!.stampChanged);
  });
  test(`${dialect}: probe reload retains the first rating result before a ValidationOnly final save`, options, async t => {
    const fixture = await setupChildrenFixture(t), scenario = scenarioFor('US PG initializes both scores');
    const Id = await fixture.seed(scenario!);
    (fixture.host as WritableTestDouble<typeof fixture.host>).probe = testDouble<NonNullable<typeof fixture.host.probe>>({
      supportsMetadata: () => true, hasChanged: async () => true,
      refreshMetadata: async () => { await fixture.database.update('BaseItems', { Id }, { Size: 42n }); return { changed: true, UpdateType: 2 }; },
    });
    const result = await fixture.host.refresh(Id!, { MetadataRefreshMode: 'ValidationOnly', ImageRefreshMode: 'None' });
    assert.equal(result.UpdateType, 3); assert.equal(result.changed, true);
    const loaded = await fixture.loadContext(Id!);
    assert.deepEqual(capture(loaded.item), { ...expectedFor(scenario!)!.steps[0], updateType: null });
    assert.equal(loaded.item.Size, 42n);
  });
}
