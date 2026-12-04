import { fullShardCount } from '../validation/full-partitions.ts';

interface WorkflowStep {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface WorkflowJob {
  name: string;
  id: number;
  runner_id: number | null;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  steps?: WorkflowStep[];
}

export interface WorkflowArtifact {
  name: string;
  id: number;
  digest: string;
  created_at: string;
  expired: boolean;
  workflow_run?: { id: number; head_sha: string };
}

interface SelectionInputs {
  jobs?: readonly WorkflowJob[];
  available?: readonly WorkflowArtifact[];
  expectedHead?: string;
  runId?: string | number;
  attempt?: string | number;
}

interface UploadedArtifact {
  name: string;
  id: number;
  digest: string;
  producerAttempt: string;
  uploadedAt: string;
  uploadStartedAt: string;
  uploadCompletedAt: string | null;
}

interface SelectedArtifact extends UploadedArtifact {
  os: string;
  platform: string;
  shard: number;
  effectiveJobId: number;
  diagnostics: UploadedArtifact;
}

const positiveId = (value: unknown) => /^[1-9]\d*$/u.test(String(value)) && Number.isSafeInteger(Number(value));
export const pairPlatforms = { 'ubuntu-24.04': 'linux', 'windows-2025': 'win32', 'macos-15': 'darwin' };

export function selectReleasePairArtifacts({ jobs = [], available = [], expectedHead, runId, attempt }: SelectionInputs) {
  const errors: string[] = [], selected: SelectedArtifact[] = [];
  if (!/^[a-f0-9]{40}$/u.test(expectedHead ?? '') || !positiveId(runId) || !positiveId(attempt)) {
    return { selected, errors: ['The exact workflow candidate, run and attempt are required.'] };
  }
  const fromUpload = (job: WorkflowJob, os: string, step: string, prefix: string) => {
    const uploads = job.steps?.filter(entry => entry.name === step) ?? [];
    const upload = uploads[0], started = Date.parse(upload?.started_at ?? ''), ended = Date.parse(upload?.completed_at ?? '');
    if (uploads.length !== 1 || upload.status !== 'completed' || upload.conclusion !== 'success' || !(started <= ended)) {
      errors.push(`${os}: the effective job has no successful ${step} upload.`);
      return null;
    }
    // GitHub copies completed jobs into a retry attempt. The upload window
    // belongs to the execution that actually ran, including on carried jobs.
    // Artifact registration can appear one API timestamp tick after the step.
    const latestRegistration = ended + 1000;
    const matches = available.filter(artifact => {
      if (!artifact.name?.startsWith(prefix)) return false;
      const producerAttempt = artifact.name.slice(prefix.length), created = Date.parse(artifact.created_at);
      return positiveId(producerAttempt) && Number(producerAttempt) <= Number(attempt) && positiveId(artifact.id)
        && artifact.expired === false && String(artifact.workflow_run?.id) === String(runId)
        && artifact.workflow_run?.head_sha === expectedHead && /^sha256:[a-f0-9]{64}$/u.test(artifact.digest ?? '')
        && created >= started && created <= latestRegistration;
    });
    if (matches.length !== 1) {
      errors.push(`${os}: expected one ${step} artifact from the effective job's upload.`);
      return null;
    }
    const artifact = matches[0];
    return { name: artifact.name, id: artifact.id, digest: artifact.digest,
      producerAttempt: artifact.name.slice(prefix.length), uploadedAt: artifact.created_at,
      uploadStartedAt: upload.started_at, uploadCompletedAt: upload.completed_at };
  };
  for (const [os, platform] of Object.entries(pairPlatforms)) for (let shard = 1; shard <= fullShardCount; shard++) {
    const candidates = jobs.filter(job => job.name?.startsWith(`${os} / shard ${shard} / `));
    const job = candidates[0];
    if (candidates.length !== 1 || String(job.run_id) !== String(runId) || job.head_sha !== expectedHead
      || String(job.run_attempt) !== String(attempt) || job.status !== 'completed' || !positiveId(job.id) || !positiveId(job.runner_id)) {
      errors.push(`${os} shard ${shard}: the effective job did not complete on a runner.`);
      continue;
    }
    if (job.conclusion !== 'success') errors.push(`${os}: the effective platform job did not succeed.`);
    const core = fromUpload(job, os, 'Preserve full-pair verification evidence', `strict-pair-core-${os}-shard-${shard}-`);
    const diagnostics = fromUpload(job, os, 'Preserve validation evidence', `validation-${os}-shard-${shard}-`);
    if (!core || !diagnostics) continue;
    if (core.producerAttempt !== diagnostics.producerAttempt || String(core.id) === String(diagnostics.id)) {
      errors.push(`${os}: verification and diagnostic artifacts do not share their original execution.`);
      continue;
    }
    selected.push({ os, platform, shard, ...core, effectiveJobId: job.id, diagnostics });
  }
  return { selected, errors };
}
