import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import syncplayImpact from './fixtures/syncplay/date-impact-native.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import {
  assertDateRecording, assertRuntimeDateObservations, type DateObservation,
  assertSyncPlayRuntimeDateEvidence,
  runtimeDateFixture,
} from './runtime-date-fixture.ts';
import { repositoryRoot } from '../../tools/validation/paths.ts';

for (const timezone of ['Asia/Taipei', 'Asia/Shanghai']) test(`UserData and SyncPlay select their verified ${timezone} date fixtures in an independent process`, () => {
  const initialEnvironment = { ...process.env, TZ: timezone };
  const environment: NodeJS.ProcessEnv = initialEnvironment;
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'tests/sessions/user-data-binding.test.ts', 'tests/sessions/syncplay-binding.test.ts'], {
    cwd: repositoryRoot, env: environment, encoding: 'utf8' as const, windowsHide: true, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^# tests 115$/mu);
  assert.match(result.stdout, /^# pass 115$/mu);
  assert.match(result.stdout, /^# fail 0$/mu);
  assert.match(result.stdout, /^# skipped 0$/mu);
});

test('unknown local timezone cannot silently reuse the Shanghai or Taipei date evidence', () => {
  assert.throws(() => runtimeDateFixture('UTC'), /no verified local environment for UTC/u);
  assert.throws(() => runtimeDateFixture('Asia/Tokyo'), /no verified local environment for Asia\/Tokyo/u);
});

test('SyncPlay runtime-date metadata rejects unbounded persistence and local phase-acceptance claims', () => {
  const corruptions: Array<(impact: typeof syncplayImpact) => void> = [
    impact => { impact.persistence.nativeStableWindow.push('afterShutdown'); },
    impact => { impact.persistence.nativeAfterShutdownActivityLogDelta = 0; },
    impact => { impact.phaseAcceptance = true; },
    impact => { impact.persistence.requestWhenPersisted = true; },
  ];
  for (const mutate of corruptions) {
    const impact = structuredClone(syncplayImpact);
    mutate(impact);
    assert.throws(() => assertSyncPlayRuntimeDateEvidence(impact), assert.AssertionError);
  }
});

test('runtime-date recordings reject changes to the native inputs, outcomes and provenance', () => {
  const root = new URL('./fixtures/syncplay/', import.meta.url);
  const bytes = readFileSync(new URL('syncplay-date-taipei.json', root));
  const provenance = readFileSync(new URL('syncplay-date-taipei-provenance.json', root));
  assertDateRecording(bytes, provenance);
  assert.throws(() => assertDateRecording(bytes.subarray(1), provenance), assert.AssertionError);
  assert.throws(() => assertDateRecording(bytes, provenance.subarray(1)), assert.AssertionError);
  for (const change of ['source', 'ticks', 'kind'] as const) {
    const data: typeof import('./fixtures/syncplay/syncplay-date-taipei.json') = JSON.parse(bytes.toString('utf8'));
    const first = data.cases[0];
    if (change === 'source') first.input.source = '"changed date"';
    else first.result[change] = 'changed native result';
    assert.throws(() => assertDateRecording(Buffer.from(JSON.stringify(data, null, 2) + '\n'), provenance), assert.AssertionError);
  }
});

test('runtime-date candidate comparison preserves all values and rejections while retaining raw diagnostics', t => {
  const actual = assertRuntimeDateObservations();
  assert.equal(actual.length, 53);
  assert.equal(actual.filter(entry => entry.result.rejected).length, 25);
  t.diagnostic('runtime-date-candidate ' + JSON.stringify(actual));
  const diagnostics = structuredClone(actual);
  for (const entry of diagnostics) {
    if (entry.result.rejected) {
      assert.ok(entry.result.error);
      entry.result.error = { name: 'Changed diagnostic name', message: 'Changed diagnostic message', stack: 'Changed diagnostic stack' };
    }
  }
  assertRuntimeDateObservations(diagnostics);
  const accepted = actual.findIndex(entry => !entry.result.rejected);
  const rejected = actual.findIndex(entry => entry.result.rejected);
  assert.notEqual(accepted, -1);
  assert.notEqual(rejected, -1);
  const mutations: Array<(values: DateObservation[]) => void> = [
    values => { const result = values[accepted].result; assert.ok(!result.rejected); result.ticks = '1'; },
    values => { const result = values[accepted].result; assert.ok(!result.rejected); result.kind = 'Utc'; },
    values => { values[rejected].result = { ticks: '0', kind: 'Utc' }; },
    values => { values[accepted].result = { rejected: true }; },
    values => { values[0].source = 'changed input'; },
    values => { [values[0], values[1]] = [values[1], values[0]]; },
    values => { values.pop(); },
  ];
  for (const mutate of mutations) {
    const corrupted = structuredClone(actual);
    mutate(corrupted);
    assert.throws(() => assertRuntimeDateObservations(corrupted), assert.AssertionError);
  }
});
