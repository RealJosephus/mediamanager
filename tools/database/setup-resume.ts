import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ProductionEnvironment } from '../../src/production-target.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { checkImportTarget, planActivation, type Destination } from './migration-switch.ts';
import { reopenStorage, ReviewError, type Job, type MigrationOptions, type StorageCheck } from './migration-plan.ts';

type Switch = NonNullable<Awaited<ReturnType<typeof planActivation>>>;
type MountCheck = Pick<Switch['resume'], 'loginAccountIds' | 'administratorIds' | 'owner'> & { storage: StorageCheck };
type RecordOnDisk = { code: string; id: string; direction: string; expires: number; source: string; startupFailed?: true;
  receipt: NonNullable<Job['receipt']>; switchCheck?: Switch['resume']; mountCheck?: MountCheck };
export type MigrationResult = { id: string; direction: string; expires: number; result: Job; activation?: Switch;
  recheck?: { (): Promise<boolean>; check: MountCheck; verify(): Promise<void> } };

// Only the operator can grant another client access to the completed job.
// No credentials, original request, client ticket or database URL are saved.
export function setupResume(env: ProductionEnvironment, selector: string | undefined, workspace: string) {
  const instance = env.MEDIAMANAGER_INSTANCE!;
  const file = path.join(instance, 'setup-resume.json');
  const source = env.MEDIAMANAGER_POSTGRES_SCHEMA!;
  async function load(): Promise<RecordOnDisk | undefined> {
    const info = await lstat(file).catch(error => {
      if (failureProperty(error, 'code') !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (!info.isFile() || await realpath(file) !== file || process.platform !== 'win32' && (info.mode & 0o077) ||
      info.size > 4 * 1024 * 1024) throw new ReviewError('changed');
    const record = JSON.parse(await readFile(file, 'utf8')) as RecordOnDisk;
    if (!Number.isSafeInteger(record.expires) || record.source !== source || !record.id ||
      typeof record.code !== 'string' || !/^[0-9a-f-]{36}$/u.test(record.code)) throw new ReviewError('changed');
    if (Date.now() < record.expires) return record;
    await rm(file);
  }
  async function save(task: MigrationResult) {
    const retry = task.result.state === 'failed' && task.result.problem === 'startup' && task.activation;
    if (task.result.state !== 'done' && !retry || !task.result.receipt || !task.activation && !task.recheck) return;
    const record: RecordOnDisk = { code: randomUUID(), id: task.id, direction: task.direction, expires: task.expires,
      source, receipt: task.result.receipt, switchCheck: task.activation?.resume, mountCheck: task.recheck?.check,
      ...retry && { startupFailed: true } };
    const temp = path.join(instance, '.' + randomUUID() + '.tmp');
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(record, null, 2) + '\n');
        await handle.sync();
      } finally { await handle.close(); }
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return true;
  }
  function bindRetry(task: MigrationResult, retry: Awaited<ReturnType<typeof reopenStorage>>, result: Destination,
    owner: string | undefined, startup: boolean) {
    const visible = task.result.receipt as { mediaReview?: string[]; mediaIssues?: { index: number; status: string }[] };
    const check = { storage: retry.check, owner, administratorIds: result.administratorIds, loginAccountIds: result.loginAccountIds };
    task.recheck = Object.assign(async () => {
      const storage = await retry();
      if (!storage.storage) {
        visible.mediaIssues = storage.issues;
        return false;
      }
      delete visible.mediaReview;
      delete visible.mediaIssues;
      Object.assign(visible, { ready: true, storage: storage.storage });
      if (selector) task.activation = await planActivation(selector, env, { ...result, ready: true, storage: storage.storage },
        workspace, owner, storage.folders, startup).catch(() => undefined);
      task.recheck = undefined;
      return true;
    }, { check, async verify() {
      visible.mediaIssues = (await retry(true)).issues;
    } });
  }
  async function reopen(record: RecordOnDisk, args: MigrationOptions, task: MigrationResult) {
    if (record.mountCheck) {
      const { storage, owner, loginAccountIds, administratorIds } = record.mountCheck;
      const result = { ...record.receipt as Destination, loginAccountIds, administratorIds };
      if (record.switchCheck || result.ready !== false || result.storage) throw new ReviewError('changed');
      const retry = await reopenStorage(args, result.output, result.schema, record.direction, env, storage,
        () => checkImportTarget(selector, env, result));
      bindRetry(task, retry, result, owner, true);
      return;
    }
    if (!selector || !record.switchCheck) throw new ReviewError('resume-manual');
    const { media, loginAccountIds, generationId, owner, administratorIds } = record.switchCheck;
    const result = { ...record.receipt as Destination, loginAccountIds, administratorIds };
    const activation = await planActivation(selector, env, result, workspace, owner, media, true);
    if (!activation || activation.resume.generationId !== generationId) throw new ReviewError('changed');
    if (record.startupFailed) task.result = { state: 'failed', problem: 'startup', receipt: record.receipt };
    task.activation = activation;
  }
  async function clear(id: string) {
    if ((await load())?.id === id) await rm(file);
  }
  return { load, save, bindRetry, reopen, clear };
}
