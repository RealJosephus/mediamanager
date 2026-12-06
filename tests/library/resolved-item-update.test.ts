import type { LosslessFixture } from '../helpers/lossless-fixture.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import type { ResolvedUpdateItem } from '../../src/library/resolved-item-update.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseLosslessJson } from '../../src/core/json.js';
import { updateFromResolvedItem } from '../../src/library/resolved-item-update.js';
import { VIDEO_TYPES } from '../../src/library/records.js';
import { assertProjectedEqual } from '../comparison-observations.ts';
type UpdateOutcome = { exception: unknown; parameter: unknown };
const outcome = <Row extends UpdateOutcome>({ exception, parameter, ...value }: Row) => ({ ...value, failed: exception != null });
const functional = <Row extends { assignment: unknown; first: UpdateOutcome; repeat: UpdateOutcome }>(
  { assignment, first, repeat, ...value }: Row,
) => ({ ...value, first: outcome(first), repeat: outcome(repeat) });

const root = new URL('./fixtures/resolved-item-update/', import.meta.url);
const [input, native, provenance] = await Promise.all(['input.json', 'native.json', 'provenance.json']
  .map(async name => parseLosslessJson(await readFile(new URL(name, root), 'utf8')))) as [LosslessFixture<typeof import('./fixtures/resolved-item-update/input.json'), 'RunTimeTicks'>, LosslessFixture<typeof import('./fixtures/resolved-item-update/native.json'), 'RunTimeTicks'>, typeof import('./fixtures/resolved-item-update/provenance.json')];
const hydrate = <Value>(value: Value) => structuredClone(value);
const videoType = (value: number | string) => typeof value === 'number' ? ['VideoFile', 'Iso', 'Dvd', 'BluRay'][value] ?? String(value) : value ?? 'VideoFile';
const capture = (item: { Type: string; VideoType?: string | number; AdditionalParts?: unknown; LocalAlternateVersions?: unknown; [key: string]: unknown }) => ({
  ...Object.fromEntries(['Type', 'Name', 'Path', 'IsInMixedFolder', 'ProductionYear', 'RunTimeTicks', 'IndexNumber', 'Overview', 'ProviderIds']
    .map(field => [field, item[field]] as const)),
  VideoType: VIDEO_TYPES.has(item.Type) ? videoType(item.VideoType!) : null,
  AdditionalParts: VIDEO_TYPES.has(item.Type) ? item.AdditionalParts : null,
  LocalAlternateVersions: VIDEO_TYPES.has(item.Type) ? item.LocalAlternateVersions : null
});
const invoke = (current: ResolvedUpdateItem, resolved: ResolvedUpdateItem) => {
  try { return { updateType: updateFromResolvedItem(current, resolved), exception: null, parameter: null }; }
  catch (error) { return { updateType: null, exception: { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code'),
    nativeException: failureProperty(error, 'nativeException'), parameterName: failureProperty(error, 'parameterName'), stack: failureProperty(error, 'stack') }, parameter: failureProperty(error, 'parameterName') ?? null }; }
};

test('resolved-item controls bind actual native methods, precise Int64 inputs and source files', async () => {
  for (const file of Object.values(provenance!.files)) {
    assert.equal(createHash('sha256').update(await readFile(new URL('../../' + file.path, import.meta.url))).digest('hex'), file.sha256, file.path);
  }
  assert.equal(native!.actualNativeUpdateFromResolvedItem, true);
  assert.equal(native!.candidateVerified, false);
  assert.equal(provenance!.candidateVerified, false);
  assert.ok(Object.values(provenance!.sources).every(value => /^[a-f0-9]{64}$/u.test(value)));
  assert.equal(native!.results.length, 86);
  assert.deepEqual(native!.results.map((value) => value.name), input!.map((value) => value.name));
  assert.equal(input![0].current.RunTimeTicks, 9223372036854775807n);
  assert.equal(native!.results[0].after.RunTimeTicks, 9223372036854775807n);
});

for (const sample of input) test(`resolved item update matches native ${sample.name}`, t => {
  const expected = native!.results.find((value) => value.name === sample.name);
  const current = hydrate(sample.current), resolved = hydrate(sample.resolved);
  const first = invoke(current, resolved), after = capture(current);
  const assignment = VIDEO_TYPES.has(current.Type) && VIDEO_TYPES.has(resolved.Type) ? {
    additionalParts: current.AdditionalParts === resolved.AdditionalParts,
    alternateVersions: current.LocalAlternateVersions === resolved.LocalAlternateVersions
  } : null;
  const repeat = invoke(current, resolved);
  assertProjectedEqual(t, sample.name, { name: sample.name, first, after, assignment, repeat }, expected!, functional);
});

test('the resolved-item comparison rejects metadata overwrite, lost precision, case folding and changed flags', () => {
  const expected = native.results.find(value => value.name === 'Movie-combined');
  assert.ok(expected);
  for (const field of ['name', 'ticks', 'first', 'alternates', 'repeat'] as const) {
    const changed = structuredClone(expected);
    if (field === 'name') changed.after.Name = 'Resolved name';
    if (field === 'ticks') changed.after.RunTimeTicks = 9223372036854775806n;
    if (field === 'first') changed.first.updateType = 2;
    if (field === 'alternates') changed.after.LocalAlternateVersions = ['v'];
    if (field === 'repeat') changed.repeat.updateType = 3;
    assert.throws(() => assert.deepEqual(changed, expected), assert.AssertionError);
  }
});
