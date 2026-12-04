import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyReleaseQualification } from '../../tools/ci/release-qualification.ts';

const fixture = () => {
  const expectedHead = 'a'.repeat(40), runId = '44', repository = 'controlled/project';
  return { expectedHead, runId, repository,
    run: { id: 44, head_sha: expectedHead, repository: { full_name: repository }, path: '.github/workflows/ci.yml',
      event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_attempt: 1 },
    jobs: ['ubuntu-24.04', 'windows-2025', 'macos-15'].map(os => ({ name: `${os} / shard 1 / Node 24 / PostgreSQL 17`,
      run_id: 44, head_sha: expectedHead, run_attempt: 1, runner_id: 10, status: 'completed', conclusion: 'success' })) };
};

test('full scheduling requires successful three-platform qualification on the same candidate', () => {
  assert.equal(verifyReleaseQualification(fixture()).qualified, true);
  const changes: ((options: ReturnType<typeof fixture>) => void)[] = [
    (options: ReturnType<typeof fixture>) => { options.run.head_sha = 'b'.repeat(40); },
    (options: { run: { repository: { full_name: string } } }) => { options.run.repository.full_name = 'other/project'; },
    (options: { run: { path: string } }) => { options.run.path = '.github/workflows/release-package.yml'; },
    (options: { run: { event: string } }) => { options.run.event = 'push'; },
    (options: { run: { status: string } }) => { options.run.status = 'in_progress'; },
    (options: { run: { conclusion: string } }) => { options.run.conclusion = 'failure'; },
    (options: { jobs: unknown[] }) => { options.jobs.pop(); },
    (options: { jobs: unknown[] }) => { options.jobs.push(options.jobs[0]); },
    (options: { jobs: Array<{ conclusion: string }> }) => { options.jobs[0].conclusion = 'skipped'; },
    (options: { jobs: Array<{ runner_id: number }> }) => { options.jobs[0].runner_id = 0; },
    (options: { jobs: Array<{ run_attempt: number }> }) => { options.jobs[0].run_attempt = 2; },
    options => { Reflect.deleteProperty(options.run, 'run_attempt'); for (const job of options.jobs) Reflect.deleteProperty(job, 'run_attempt'); },
    options => { Reflect.deleteProperty(options, 'repository'); Reflect.deleteProperty(options.run, 'repository'); },
    options => { Reflect.set(options.jobs[0], 'runner_id', '10'); },
    options => { Reflect.set(options, 'jobs', [...options.jobs, null]); },
    (options: { jobs: unknown[] }) => { options.jobs.push({ ...(options.jobs[0] as object), name: 'ubuntu-24.04 / shard 10 / Node 24 / PostgreSQL 17' }); },
    (options: { jobs: Array<{ head_sha: string }> }) => { options.jobs[0].head_sha = 'b'.repeat(40); },
    (options: { jobs: unknown[] }) => { options.jobs.push({ ...(options.jobs[0] as object), name: 'ubuntu-24.04 / shard 2 / Node 24 / PostgreSQL 17' }); },
  ];
  for (const change of changes) {
    const options = fixture(); change(options);
    assert.equal(verifyReleaseQualification(options).qualified, false);
  }
});
