import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { partitionSelection } from '../../tools/ci/shards.ts';
import { ciSummary } from '../../tools/ci/summary.ts';
import { formatShardCompletionMarkdown, verifyShardCompletion } from '../../tools/ci/verify-shard-completion.ts';
import { progressPrefix } from '../../tools/validation/tap-registration-reporter.ts';
import { analyzeJavaScriptDependencies } from '../../tools/validation/inventory.ts';
import { fullPartitionScopeValid, scaleTestFiles } from '../../tools/validation/full-partitions.ts';

test('release partitions cover every discovered file exactly once and isolate both scale consumers', () => {
  const discovered = [...Array.from({ length: 19 }, (_, index) => `tests/example/${index}.test.js`), ...scaleTestFiles].sort();
  const union = [];
  for (let index = 1; index <= 5; index++) {
    const classification = { records: discovered.map(path => ({ path, selected: true, reasons: [] })) };
    const sharding = partitionSelection(classification, { MEDIAMANAGER_CI_RELEASE_PAIR: 'true',
      MEDIAMANAGER_CI_SHARD: String(index), MEDIAMANAGER_CI_SHARDS: '5' }, 'full');
    const scope = { sharding, discovered, selected: sharding.assigned, excluded: classification.records.filter(record => !record.selected) };
    assert.equal(fullPartitionScopeValid(scope), true);
    assert.equal(fullPartitionScopeValid({ ...scope, selected: scope.selected.slice(1) }), false);
    assert.equal(fullPartitionScopeValid({ ...scope, discovered: [...discovered, 'tests/new.test.js'] }), false);
    if (index === 5) assert.deepEqual(sharding.assigned, scaleTestFiles);
    else assert.ok(sharding.assigned.every(file => !scaleTestFiles.includes(file)));
    union.push(...sharding.assigned);
  }
  assert.deepEqual(union.sort(), discovered);
  assert.equal(new Set(union).size, discovered.length);
});

test('CI shards partition the complete frozen available scope exactly once and preserve dependency exclusions', () => {
  const records = ['f', 'b', 'e', 'a', 'd', 'c'].map(path => ({ path, selected: path !== 'e', reasons: path === 'e' ? [{ code: 'input-not-shipped' }] : [] }));
  const assigned = [];
  for (let index = 1; index <= 4; index++) {
    const classification = { records: structuredClone(records) };
    const shard = partitionSelection(classification, { MEDIAMANAGER_CI_SHARD: String(index), MEDIAMANAGER_CI_SHARDS: '4' }, 'ci-available');
    assert.deepEqual(shard.available, ['a', 'b', 'c', 'd', 'f']);
    assert.deepEqual(classification.records.filter(record => record.selected).map(record => record.path).sort(), shard.assigned);
    assert.deepEqual(classification.records.find(record => record.path === 'e')?.reasons, [{ code: 'input-not-shipped' }]);
    assigned.push(...shard.assigned);
  }
  assert.equal(new Set(assigned).size, assigned.length);
  assert.deepEqual(assigned.sort(), ['a', 'b', 'c', 'd', 'f']);
});

test('full and exact requests remain one complete run and malformed shard settings fail', () => {
  const fresh = () => ({ records: [{ path: 'a', selected: true, reasons: [] }] });
  assert.deepEqual(partitionSelection(fresh(), {}, 'full').assigned, ['a']);
  for (const value of ['0', '-1', '1.5', 'x', '17', '9007199254740992']) {
    assert.throws(() => partitionSelection(fresh(), { MEDIAMANAGER_CI_SHARDS: value }, 'ci-available'));
  }
  const environment = { MEDIAMANAGER_CI_SHARDS: '2' };
  assert.throws(() => partitionSelection(fresh(), environment, 'full'), /cannot be sharded/u);
  assert.throws(() => partitionSelection(fresh(), environment, 'ci-available', ['a']), /cannot be sharded/u);
  assert.throws(() => partitionSelection(fresh(), { MEDIAMANAGER_CI_SHARD: '2' }, 'ci-available'), /range/u);
});

test('Actions summary stays below the upload limit while full diagnostics stay in scope.json', () => {
  const scope = { platform: 'win32', profile: 'ci-available', discovered: Array(600), selected: [],
    impact: { mode: 'allavailable', fallbackReasons: Array(5000).fill({ code: 'global-change', detail: 'x'.repeat(1000) }) },
    excluded: Array.from({ length: 600 }, (_, index) => ({ path: `tests/${index}.test.js`,
      reasons: Array(100).fill({ code: 'input-not-shipped', filename: 'x'.repeat(1000) }) })),
    infrastructureErrors: Array(5000).fill({ code: 'input-unavailable', filename: 'x'.repeat(1000) }),
    currentReleaseInputReady: true };
  const summary = ciSummary(scope, { outcome: 'incomplete' });
  assert.ok(Buffer.byteLength(summary) < 256 * 1024);
  assert.match(summary, /scope.json/u);
  assert.match(summary, /Current release inputs ready: \*\*true\*\*/u);
});

test('native oracle declares its DLL dependency even when the environment is passed as a parameter', () => {
  const analysis = analyzeJavaScriptDependencies("export const requiredValidationServices = ['dotnet', 'jellyfinDll'];");
  assert.deepEqual(analysis.declaredServices, ['dotnet', 'jellyfinDll']);
  assert.throws(() => analyzeJavaScriptDependencies('export const requiredValidationServices = discover();'), /static array/u);
});

async function writeSyntheticShard(
  artifactsDir: string,
  {
    osName,
    shard,
    total,
    available,
    selected,
    outcome,
    timedOut = false,
    progress = [],
    strictOutcome,
    attempt = 1,
    nestedRunDir,
    flatArtifact = false,
  }: {
    osName: string;
    shard: number;
    total: number;
    available: readonly string[];
    selected: readonly string[];
    outcome: string;
    timedOut?: boolean;
    progress?: Array<{ file: string; event: 'start' | 'passed' | 'failed' | 'skipped' }>;
    strictOutcome?: string;
    attempt?: number;
    nestedRunDir?: string;
    flatArtifact?: boolean;
  },
) {
  const artifactRoot = flatArtifact ? artifactsDir : path.join(artifactsDir, `validation-${osName}-shard-${shard}-${attempt}`);
  const shardDir = nestedRunDir ? path.join(artifactRoot, nestedRunDir) : artifactRoot;
  const strictDir = path.join(shardDir, 'strict');
  await mkdir(strictDir, { recursive: true });
  await writeFile(path.join(shardDir, 'scope.json'), JSON.stringify({
    schemaVersion: 1,
    platform: /win/iu.test(osName) ? 'win32' : /mac/iu.test(osName) ? 'darwin' : 'linux',
    discovered: available,
    selected,
    sharding: { index: shard, total, available, assigned: selected },
    infrastructureErrors: [],
  }));
  await writeFile(path.join(shardDir, 'result.json'), JSON.stringify({
    schemaVersion: 1,
    outcome,
    executed: strictOutcome !== undefined,
    timedOut,
    cancelled: false,
    elapsedMilliseconds: 12000,
  }));
  if (strictOutcome !== undefined) {
    await writeFile(path.join(strictDir, 'result.json'), JSON.stringify({
      outcome: strictOutcome,
      executed: true,
      selected,
      counts: { pass: selected.length, fail: strictOutcome === 'passed' ? 0 : 1, skipped: 0 },
    }));
  }
  const stderrLines = progress.map(item =>
    progressPrefix + JSON.stringify({ event: item.event, kind: 'file', file: item.file, line: 1, column: 1, durationMs: 50 }));
  await writeFile(path.join(strictDir, 'stderr.txt'), stderrLines.join('\n') + '\n');
}

test('CI-12: verifyShardCompletion validates pass, assertion failure, timeout incomplete, and unscheduled missing shard receipts', async t => {
  const available = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts'];

  // 1. All shards pass
  const passDir = await mkdtemp(path.join(os.tmpdir(), 'mm-ci12-pass-'));
  t.after(() => rm(passDir, { recursive: true, force: true }));
  await writeSyntheticShard(passDir, {
    osName: 'ubuntu-24.04', shard: 1, total: 2, available, selected: ['tests/a.test.ts', 'tests/c.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    progress: [{ file: 'tests/a.test.ts', event: 'passed' }, { file: 'tests/c.test.ts', event: 'passed' }],
  });
  await writeSyntheticShard(passDir, {
    osName: 'ubuntu-24.04', shard: 2, total: 2, available, selected: ['tests/b.test.ts', 'tests/d.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    nestedRunDir: 'ci-2026-12-08T21-52-42-635Z-27921',
    progress: [{ file: 'tests/b.test.ts', event: 'passed' }, { file: 'tests/d.test.ts', event: 'passed' }],
  });
  const passReport = await verifyShardCompletion({ artifactsDir: passDir, platforms: ['ubuntu-24.04'], expectedShards: 2 });
  assert.equal(passReport.ok, true);
  assert.deepEqual(passReport.platforms[0].shards.map(s => s.state), ['passed', 'passed']);
  assert.match(formatShardCompletionMarkdown(passReport), /Overall status: \*\*passed\*\*/u);

  // 2. Assertion failure in shard 2
  const failDir = await mkdtemp(path.join(os.tmpdir(), 'mm-ci12-fail-'));
  t.after(() => rm(failDir, { recursive: true, force: true }));
  await writeSyntheticShard(failDir, {
    osName: 'ubuntu-24.04', shard: 1, total: 2, available, selected: ['tests/a.test.ts', 'tests/c.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    progress: [{ file: 'tests/a.test.ts', event: 'passed' }, { file: 'tests/c.test.ts', event: 'passed' }],
  });
  await writeSyntheticShard(failDir, {
    osName: 'ubuntu-24.04', shard: 2, total: 2, available, selected: ['tests/b.test.ts', 'tests/d.test.ts'],
    outcome: 'failed', strictOutcome: 'failed',
    progress: [{ file: 'tests/b.test.ts', event: 'passed' }, { file: 'tests/d.test.ts', event: 'failed' }],
  });
  const failReport = await verifyShardCompletion({ artifactsDir: failDir, platforms: ['ubuntu-24.04'], expectedShards: 2 });
  assert.equal(failReport.ok, false);
  assert.equal(failReport.platforms[0].shards[1].state, 'failed');
  assert.deepEqual(failReport.platforms[0].shards[1].failedFiles, ['tests/d.test.ts']);

  // 3. Timeout truncation leaving incomplete files
  const timeoutDir = await mkdtemp(path.join(os.tmpdir(), 'mm-ci12-timeout-'));
  t.after(() => rm(timeoutDir, { recursive: true, force: true }));
  await writeSyntheticShard(timeoutDir, {
    osName: 'ubuntu-24.04', shard: 1, total: 2, available, selected: ['tests/a.test.ts', 'tests/c.test.ts'],
    outcome: 'failed', timedOut: true,
    progress: [{ file: 'tests/a.test.ts', event: 'passed' }, { file: 'tests/c.test.ts', event: 'start' }],
  });
  await writeSyntheticShard(timeoutDir, {
    osName: 'ubuntu-24.04', shard: 2, total: 2, available, selected: ['tests/b.test.ts', 'tests/d.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    progress: [{ file: 'tests/b.test.ts', event: 'passed' }, { file: 'tests/d.test.ts', event: 'passed' }],
  });
  const timeoutReport = await verifyShardCompletion({ artifactsDir: timeoutDir, platforms: ['ubuntu-24.04'], expectedShards: 2 });
  assert.equal(timeoutReport.ok, false);
  assert.equal(timeoutReport.platforms[0].shards[0].state, 'timed-out');
  assert.deepEqual(timeoutReport.platforms[0].shards[0].incompleteFiles, ['tests/c.test.ts']);

  // 4. Unscheduled / missing shard artifact
  const missingDir = await mkdtemp(path.join(os.tmpdir(), 'mm-ci12-missing-'));
  t.after(() => rm(missingDir, { recursive: true, force: true }));
  await writeSyntheticShard(missingDir, {
    osName: 'macos-15', shard: 1, total: 2, available, selected: ['tests/a.test.ts', 'tests/c.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    progress: [{ file: 'tests/a.test.ts', event: 'passed' }, { file: 'tests/c.test.ts', event: 'passed' }],
  });
  const missingReport = await verifyShardCompletion({ artifactsDir: missingDir, platforms: ['macos-15'], expectedShards: 2 });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.platforms[0].shards[1].state, 'unscheduled');
  assert.deepEqual(missingReport.platforms[0].missingFromUnion, ['tests/b.test.ts', 'tests/d.test.ts']);

  // 5. Single-shard pattern download extracted directly into artifactsDir
  const singleDir = await mkdtemp(path.join(os.tmpdir(), 'mm-ci12-single-'));
  t.after(() => rm(singleDir, { recursive: true, force: true }));
  await writeSyntheticShard(singleDir, {
    osName: 'ubuntu-24.04', shard: 1, total: 1, available: ['tests/a.test.ts'], selected: ['tests/a.test.ts'],
    outcome: 'passed', strictOutcome: 'passed',
    nestedRunDir: 'ci-2026-12-09T07-48-10-000Z-12345',
    flatArtifact: true,
    progress: [{ file: 'tests/a.test.ts', event: 'passed' }],
  });
  const singleReport = await verifyShardCompletion({ artifactsDir: singleDir, platforms: ['ubuntu-24.04'], expectedShards: 1 });
  assert.equal(singleReport.ok, true);
  assert.equal(singleReport.platforms[0].shards[0].state, 'passed');
  assert.deepEqual(singleReport.platforms[0].shards[0].passedFiles, ['tests/a.test.ts']);
});

test('CI-01, CI-02, and §8: migration & portability workflows declare path triggers and explicit retention-days', async () => {
  const migration = await readFile(path.resolve('.github/workflows/database-migration.yml'), 'utf8');
  for (const script of [
    'tools/compat/initialize-reference.mts',
    'tools/compat/prepare-media-reference.mts',
    'tools/compat/prepare-current-sqlite.mts',
    'tools/compat/reference-inputs.ts',
  ]) {
    const matches = migration.split(script).length - 1;
    assert.ok(matches >= 2, `${script} must appear in both push and pull_request path filters`);
  }

  const portability = await readFile(path.resolve('.github/workflows/state-package-portability.yml'), 'utf8');
  assert.match(portability, /\bpush:/u);
  assert.match(portability, /\bpull_request:/u);
  assert.match(portability, /src\/migration\/state-package\*/u);
  assert.match(portability, /src\/migration\/remote-assets\*/u);

  for (const workflow of ['database-migration.yml', 'state-package-portability.yml', 'ci.yml']) {
    const text = await readFile(path.resolve('.github/workflows', workflow), 'utf8');
    const uploads = [...text.matchAll(/uses:\s*actions\/upload-artifact@[a-f0-9]{40}[\s\S]*?(?=\n\s*-\s|\n\s{0,2}[a-z][a-z0-9_-]*:|$)/gu)];
    assert.ok(uploads.length > 0, `Expected upload-artifact steps in ${workflow}`);
    for (const [block] of uploads) {
      assert.match(block, /retention-days:\s*\d+/u, `Missing retention-days in ${workflow} upload-artifact step:\n${block}`);
    }
  }
});
