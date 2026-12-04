import { isJsonObject } from '../validation/json-object.ts';

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// Qualification only authorizes scheduling the expensive full matrix. It is
// never evidence of full-suite, product or release acceptance.
export function verifyReleaseQualification({ run, jobs, expectedHead, repository, runId }: {
  run: unknown; jobs: unknown; expectedHead: string | undefined; repository: string | undefined; runId: string | number;
}) {
  const record = isJsonObject(run) ? run : {};
  const records = Array.isArray(jobs) ? jobs.filter(isJsonObject) : [];
  const errors = [];
  if (!/^[1-9]\d*$/u.test(String(runId)) || !/^[a-f0-9]{40}$/u.test(expectedHead ?? '')
    || !repository || !positiveInteger(record.run_attempt) || !Array.isArray(jobs) || records.length !== jobs.length
    || String(record.id) !== String(runId) || record.head_sha !== expectedHead
    || (!isJsonObject(record.repository) || record.repository.full_name !== repository) || record.path !== '.github/workflows/ci.yml'
    || record.event !== 'workflow_dispatch' || record.status !== 'completed' || record.conclusion !== 'success') {
    errors.push('Qualification must be a successful manual validation run of this exact candidate and repository.');
  }
  const platforms = ['ubuntu-24.04', 'windows-2025', 'macos-15'];
  for (const os of platforms) {
    const matches = records.filter(job => job.name === `${os} / shard 1 / Node 24 / PostgreSQL 17`);
    const job = matches[0];
    if (matches.length !== 1 || job?.status !== 'completed' || job.conclusion !== 'success'
      || String(job.run_id) !== String(runId) || job.head_sha !== expectedHead
      || job.run_attempt !== record.run_attempt || !positiveInteger(job.runner_id)) {
      errors.push(`${os}: qualification requires a successful validation job from the current attempt.`);
    }
  }
  if (records.some(job => typeof job.name !== 'string' || /\/ shard (?!1 \/)\d+ \//u.test(job.name) || job.conclusion === 'failure')) {
    errors.push('Use a focused three-platform qualification, not an automatic or full-pair matrix.');
  }
  return { schemaVersion: 1, qualified: errors.length === 0, headSha: expectedHead,
    runId: String(runId), attempt: positiveInteger(record.run_attempt) ? record.run_attempt : null,
    url: typeof record.html_url === 'string' ? record.html_url : null, errors };
}
