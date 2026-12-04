import type { LosslessFixture } from '../helpers/lossless-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import nativeDates from './fixtures/runtime-date-native.json' with { type: 'json' };
import taipei from './fixtures/user-data-binding/runtime-date-taipei.json' with { type: 'json' };
import provenance from './fixtures/user-data-binding/runtime-date-taipei-provenance.json' with { type: 'json' };
import syncplayProvenance from './fixtures/syncplay/syncplay-date-taipei-provenance.json' with { type: 'json' };
import syncplayImpact from './fixtures/syncplay/date-impact-native.json' with { type: 'json' };
import { parseLosslessJson } from '../../src/core/json.js';
import { parseJsonDateTime } from '../../src/http/json-date-time.js';

const syncplayTaipei = parseLosslessJson(readFileSync(new URL('./fixtures/syncplay/syncplay-date-taipei.json', import.meta.url), 'utf8')) as LosslessFixture<typeof import('./fixtures/syncplay/syncplay-date-taipei.json'), 'PositionTicks' | 'StartPositionTicks'>;

const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const bytes = (relative: string | URL) => readFileSync(new URL(relative, import.meta.url));
const hash = (relative: string | URL) => sha256(bytes(relative));
const runtimeDateSeals = Object.freeze({
  referenceFixture: '96919167f4d75563645b9224344210ee4492da5f40a9467132d4f611d1c9cb7b',
  referenceProvenance: '422231d4bb5f0f741ae37fa452ae42f26ef103ea6b149deebf3304f4e290ec67',
  impactProjection: 'a8398f06056da5081bd9d76a30831dff5e256037a2f6d3476f67f87d480740c2',
  recorder: 'b04381cc4487a7881cc56af6ee502d342a3e32b13e1793656ee243338f70cb32',
  scenario: 'a3bce89f039a3aac5556a40efe51bda653798df0a80b1e8387c43582d3a6b74a',
  nativeContract: '81d53056f6a8be7d30ad99570c84c6edd6468488f83ee427152a7288a71e5cd9',
  nativeRaw: 'f821c4df12f88f252f540b51ef1b21361b0a296abeab81491de1201cacba98ab',
});
const syncplayPersistence = Object.freeze({
  nativeStableWindow: ['afterAuthentication', 'afterCases'],
  nativeCompleteDigestStableInWindow: true,
  nativeAfterShutdownActivityLogDelta: 2,
  candidateStableWindow: ['afterAuthentication', 'afterCases'],
  candidateCompleteDigestStableInWindow: true,
  requestWhenPersisted: false,
});

interface BoundDate { ticks: string; kind: string }
type DateResult = (BoundDate & { rejected?: false }) | {
  rejected: true; error?: { name: unknown; message: unknown; stack: unknown };
};
export type DateObservation = { source: string; result: DateResult };

function observeDate(source: string): DateObservation {
  try {
    const { ticks, kind } = parseJsonDateTime(parseLosslessJson(source));
    return { source, result: { ticks: String(ticks), kind } };
  } catch (error) {
    return { source, result: { rejected: true, error: {
      name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), stack: failureProperty(error, 'stack'),
    } } };
  }
}

export function assertDateRecording(reference = bytes('./fixtures/syncplay/syncplay-date-taipei.json'),
  provenanceBytes = bytes('./fixtures/syncplay/syncplay-date-taipei-provenance.json')) {
  assert.equal(sha256(reference), runtimeDateSeals.referenceFixture);
  assert.equal(sha256(provenanceBytes), runtimeDateSeals.referenceProvenance);
  assert.equal(syncplayProvenance.fixtureSha256, sha256(reference));
}

export function assertRuntimeDateObservations(observations?: DateObservation[]) {
  const cases = syncplayBindingFixture().filter(entry => entry.input.kind === 'date');
  const dates = runtimeDateFixture();
  const actual = observations ?? cases.map(({ input }) => observeDate(input.source));
  assert.equal(cases.length, 53);
  assert.equal(cases.filter(({ result }) => result.error).length, 25);
  assert.equal(actual.length, cases.length);
  for (const [index, { input, result }] of cases.entries()) {
    const observed = actual[index];
    assert.equal(observed.source, input.source);
    if (result.error) {
      assert.equal(observed.result.rejected, true, input.source);
      continue;
    }
    const native = dates(parseLosslessJson(input.source));
    assert.equal(native.kind, result.kind);
    assert.deepEqual(observed.result, { ticks: native.ticks, kind: native.kind }, input.source);
  }
  return actual;
}

export function assertSyncPlayRuntimeDateEvidence(impact = syncplayImpact) {
  assert.equal(impact.schemaVersion, 1);
  assert.equal(impact.phaseAcceptance, false, 'A local SyncPlay fixture cannot claim phase acceptance.');
  assert.deepEqual(impact.persistence, syncplayPersistence,
    'The persistence evidence must preserve the observation window and shutdown writes.');
}

assert.equal(hash('./fixtures/user-data-binding/runtime-date-taipei.json'), provenance.fixtureSha256);
assert.equal(hash('./user-data-binding-cases.js'), provenance.bindingCasesSha256);
assert.equal(hash('../../tools/compat/user-data-date-oracle/Program.cs'), provenance.oracleSourceSha256);
assert.equal(hash('../../tools/compat/user-data-date-oracle/UserDataDateOracle.csproj'), provenance.oracleProjectSha256);
assert.equal(hash('../../tools/compat/record-user-data-date-environment.mjs'), provenance.recorderSha256);
assert.equal(taipei.environment.nodeTimezone, 'Asia/Taipei');
assert.equal(taipei.environment.native.timezoneId, 'Taipei Standard Time');
assert.equal(provenance.phaseAcceptance, false);
assertDateRecording();
assert.equal(hash('./fixtures/syncplay/binding-reference.json'), syncplayProvenance.syncplayInputSha256);
assert.equal(hash('../../tools/compat/user-data-date-oracle/Program.cs'), syncplayProvenance.oracleSourceSha256);
assert.equal(hash('../../tools/compat/record-user-data-date-environment.mjs'), syncplayProvenance.recorderSha256);
assert.equal(hash('./fixtures/syncplay/date-impact-native.json'), runtimeDateSeals.impactProjection);
assert.equal(syncplayImpact.sourceEvidenceSha256, runtimeDateSeals.nativeContract);
assert.equal(syncplayImpact.sourceRawEvidenceSha256, runtimeDateSeals.nativeRaw);
// Bind the native timing observations to the recorder and scenario that produced them.
assert.equal(hash('./fixtures/syncplay/recording-source/record-native.mjs.txt'), runtimeDateSeals.recorder);
assert.equal(hash('./fixtures/syncplay/recording-source/scenario.js.txt'), runtimeDateSeals.scenario);
assert.equal(syncplayImpact.recorderSha256, runtimeDateSeals.recorder);
assert.equal(syncplayImpact.scenarioSha256, runtimeDateSeals.scenario);
assertSyncPlayRuntimeDateEvidence();
assert.deepEqual(syncplayImpact.guardDiagnostics.map(entry => entry.guardWarningCount), [1, 1, 1, 1, 0, 1]);
assert.deepEqual(syncplayImpact.contract.cases.map(entry => [entry.result.positionTicks, entry.result.state, entry.result.command,
  entry.result.requestWhenEchoed]), [
  ['6000000000', 'Playing', 'Unpause', false],
  ['6000000000', 'Playing', 'Unpause', false],
  ['6000000000', 'Playing', 'Unpause', false],
  ['6000000000', 'Playing', 'Unpause', false],
  ['6000000000', 'Waiting', 'Seek', false],
  ['6000000000', 'Playing', 'Unpause', false],
]);
assert.equal(syncplayTaipei!.cases.filter((entry) => entry.input.kind === 'date').length, 53);
assert.equal(syncplayTaipei!.cases.filter((entry) => entry.input.kind === 'dto').length, 61);

export function runtimeDateFixture(timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  if (timezone !== 'Asia/Taipei' && timezone !== 'Asia/Shanghai') {
    throw new Error(`UserData date fixtures have no verified local environment for ${timezone}.`);
  }
  const platform = process.platform;
  assert.ok(platform === 'win32' || platform === 'linux' || platform === 'darwin');
  const source = nativeDates.platforms[platform][timezone];
  assert.equal(source.rows.length, 37);
  const rows = new Map(source.rows.map(row => [row.input, row]));
  assert.equal(rows.size, source.rows.length);
  return (input: unknown) => {
    assert.ok(typeof input === 'string');
    const row = rows.get(input);
    assert.ok(row, `Missing native date observation for ${platform} ${timezone} ${input}`);
    return row;
  };
}

export const platformUserDataDates = () => {
  const native = runtimeDateFixture();
  return taipei.cases.map(entry => ({
    name: entry.name, recorded: entry.expected, local: native(JSON.parse(entry.source).LastPlayedDate),
  }));
};

export function syncplayBindingFixture(timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  runtimeDateFixture(timezone); // Unknown environments must fail before any date comparison.
  return timezone === 'Asia/Taipei' ? structuredClone(syncplayTaipei!.cases)
    : parseLosslessJson(readFileSync(new URL('./fixtures/syncplay/binding-reference.json', import.meta.url), 'utf8')) as LosslessFixture<typeof import('./fixtures/syncplay/binding-reference.json'), 'PositionTicks' | 'StartPositionTicks'>;
}
