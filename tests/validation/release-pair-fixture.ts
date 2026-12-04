import type { BinaryLike } from 'node:crypto';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentInputDigest, currentInputSchemaVersion } from '../../tools/validation/input-receipt.ts';
import { stageReleasePairEvidence } from '../../tools/ci/release-pair.ts';
import { fullPartition, scaleTestFiles } from '../../tools/validation/full-partitions.ts';

// Synthetic runner receipts for orchestration failure tests only. These are
// never native observations or evidence of actual full/product acceptance.
export const fixtureHead = 'a'.repeat(40);
export const fixtureHash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
export const saveFixture = (filename: string, value: unknown) => writeFile(filename, JSON.stringify(value, null, 2) + '\n');
export const fixtureScope = (platform = 'linux', index = 1) => {
  const discovered = [...Array.from({ length: 8 }, (_, offset) => `tests/controlled/${offset + 1}.test.ts`), ...scaleTestFiles].sort();
  const sharding = fullPartition(discovered, index), selected = sharding.assigned;
  return { schemaVersion: 1, profile: 'full', releasePair: true, planOnly: false, platform, selected, discovered, testConcurrency: 1,
    requested: [], excluded: discovered.filter(file => !selected.includes(file)).map(path => ({ path, reasons: [{ code: 'other-shard' }] })),
    infrastructureErrors: [], sharding, selectionSha256: fixtureHash(JSON.stringify(selected)) };
};

export interface ControlledFiles {
  'result.json': {
    outcome: string; profile: string; selected: string[]; fullPartition: { index: number };
    testConcurrency: number; testResources?: { released: boolean; remaining: string[] };
    [field: string]: unknown;
  };
  'candidate.json': Record<string, unknown>;
  'inputs-before.json': { schemaVersion: number; currentReleaseInputReady: boolean; entries: Record<string, unknown>[]; [field: string]: unknown };
  'inputs-after.json'?: ControlledFiles['inputs-before.json'];
  'candidate-after.json'?: Record<string, unknown>;
  'test-registrations.json'?: { files: Array<{ registrations: number }> };
  'test.tap'?: string;
  'stderr.txt'?: string;
}

export async function writeRunnerFixture(output: string, scope: ReturnType<typeof fixtureScope>, { preflightOnly, candidateText = 'candidate', inputText = 'input', change }: { preflightOnly?: boolean; candidateText?: string; inputText?: string; change?: (files: ControlledFiles) => void } = {}) {
  await mkdir(output);
  const entries = ['src/controlled.ts', ...scope.discovered].map(path => ({ path,
    available: true, bytes: candidateText.length, sha256: fixtureHash(candidateText) }));
  const candidate = { head: fixtureHead, status: [], entries, entriesSha256: fixtureHash(JSON.stringify(entries)) };
  const initialInput = { schemaVersion: currentInputSchemaVersion, scope: 'Controlled current release fixture only.',
    entries: [{ kind: 'file', filename: '/controlled/native-input', available: true, required: true, requiredReasons: ['service:controlled'],
      bytes: inputText.length, sha256: fixtureHash(inputText) }],
    services: [], tools: [], preflightReady: true, currentReleaseInputReady: true };
  const input = { ...initialInput, entriesSha256: currentInputDigest(initialInput) };
  const counts = { tests: 2, suites: 0, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const registrations = { schemaVersion: 1, files: scope.selected.map((filename) => ({ path: filename, registrations: 1 })), missing: [] };
  const result = { schemaVersion: 1, profile: 'full', platform: scope.platform,
    outcome: preflightOnly ? 'incomplete' : 'passed', executed: !preflightOnly,
    selected: [...scope.selected], notSelected: scope.discovered.filter((file) => !scope.selected.includes(file)),
    fullPartition: structuredClone(scope.sharding), testConcurrency: scope.testConcurrency, allDiscoveredSelected: false, missingTests: [], scopeComplete: true,
    candidatePreparationStable: true, inventoryDifferences: [], preflight: { ready: true },
    candidateEntriesSha256: candidate.entriesSha256, currentInputEntriesSha256: input.entriesSha256,
    ...(!preflightOnly ? { exitCode: 0, counts, testRegistrations: registrations, registrationComplete: true,
      testResources: { root: path.join(output, 'test-resource-leases'), released: true, remaining: [] },
      candidateUnchanged: true, currentInputUnchanged: true,
      inventoryDifferencesAfter: [], preflightAfter: { ready: true }, currentInputEntriesSha256After: input.entriesSha256 } : {}) };
  const files: ControlledFiles = { 'result.json': result, 'candidate.json': candidate, 'inputs-before.json': input,
    ...(!preflightOnly ? { 'candidate-after.json': structuredClone(candidate), 'inputs-after.json': structuredClone(input),
      'test-registrations.json': registrations,
      'test.tap': 'TAP version 13\n# Subtest: one\nok 1 - one\n# Subtest: two\nok 2 - two\n1..2\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', 'stderr.txt': '' } : {}) };
  change?.(files);
  for (const [name, value] of Object.entries(files)) {
    await writeFile(path.join(output, name), name.endsWith('.json') ? JSON.stringify(value, null, 2) + '\n' : value as string, { flag: 'wx' });
  }
  return { exitCode: preflightOnly ? 2 : 0, timedOut: false, cancelled: false, elapsedMilliseconds: 1 };
}

export async function writePlatformFixture(artifacts: string, os: string, platform: string, runReleasePair: typeof import('../../tools/ci/release-pair.ts').runReleasePair, { produced = 1, effective = produced, shard = 1 }: { produced?: number; effective?: number; shard?: number } = {}) {
  const name = `strict-pair-core-${os}-shard-${shard}-${produced}`;
  const artifact = path.join(artifacts, name);
  const results = path.join(path.dirname(artifacts), `runner-${os}-${shard}`);
  const original = path.join(results, 'ci-controlled');
  await mkdir(original, { recursive: true });
  const scope = fixtureScope(platform, shard);
  await saveFixture(path.join(original, 'scope.json'), scope);
  await runReleasePair({ scope, output: original, expectedHead: fixtureHead,
    execute: (directory, options) => writeRunnerFixture(directory, scope, { ...options, candidateText: `candidate-${platform}`, inputText: `input-${platform}` }) });
  const database = { started_at: '2026-01-01T00:00:00Z' };
  const roles = [{ rolname: 'controlled' }], schemas = [{ nspname: 'controlled' }];
  const environment = { runner: { platform, commit: fixtureHead, runId: '44', attempt: String(produced) }, database, roles, schemas };
  const audit = { database, roles, schemas, clean: true, connections: [], leakedSchemas: [], leakedRoles: [] };
  await saveFixture(path.join(results, 'environment.json'), environment);
  await saveFixture(path.join(results, 'postgres-audit.json'), audit);
  await mkdir(path.join(original, 'strict-full-2/test-output'));
  await writeFile(path.join(original, 'strict-full-2/test-output/consumer.log'), 'diagnostics');
  await stageReleasePairEvidence(results, artifact);
  const id = 100 + ['linux', 'win32', 'darwin'].indexOf(platform) * 5 + shard;
  const date = `2026-10-0${produced}T12:00:`;
  const job = { id, run_id: 44, head_sha: fixtureHead, run_attempt: effective, runner_id: 2,
    name: `${os} / shard ${shard} / Node 24 / PostgreSQL 17`, status: 'completed', conclusion: 'success',
    steps: [{ name: 'Preserve full-pair verification evidence', status: 'completed', conclusion: 'success',
      started_at: date + '00Z', completed_at: date + '02Z' },
    { name: 'Preserve validation evidence', status: 'completed', conclusion: 'success',
      started_at: date + '03Z', completed_at: date + '05Z' }] };
  const published = { id: id + 1000, name, expired: false, digest: 'sha256:' + fixtureHash(name),
    workflow_run: { id: 44, head_sha: fixtureHead }, created_at: date + '01Z' };
  const diagnosticName = `validation-${os}-shard-${shard}-${produced}`;
  const diagnostics = { ...published, id: id + 2000, name: diagnosticName, digest: 'sha256:' + fixtureHash(diagnosticName),
    workflow_run: { ...published.workflow_run }, created_at: date + '04Z' };
  return { artifact, output: path.join(artifact, 'ci-controlled'), original, job, published, diagnostics };
}
