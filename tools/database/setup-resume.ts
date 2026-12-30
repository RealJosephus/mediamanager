import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ProductionEnvironment } from '../../src/production-target.js';
import { failureProperty } from '../../src/core/operation-failure.js';
import { planActivation } from './migration-switch.ts';
import { ReviewError, type Job } from './migration-plan.ts';

type Switch = NonNullable<Awaited<ReturnType<typeof planActivation>>>;
type RecordOnDisk = { code: string; id: string; direction: string; expires: number; source: string;
  receipt: NonNullable<Job['receipt']>; switchCheck?: Switch['resume'] };
type Result = { id: string; direction: string; expires: number; result: Job; activation?: Switch; recheck?: () => Promise<boolean> };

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
  async function save(task: Result) {
    if (task.result.state !== 'done' || !task.result.receipt || !task.activation && !task.recheck) return;
    const record: RecordOnDisk = { code: randomUUID(), id: task.id, direction: task.direction, expires: task.expires,
      source, receipt: task.result.receipt, switchCheck: task.activation?.resume };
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
  async function reopen(record: RecordOnDisk) {
    if (!selector || !record.switchCheck) throw new ReviewError('resume-manual');
    const { media, loginAccountIds, generationId } = record.switchCheck;
    const result = { ...record.receipt as Parameters<typeof planActivation>[2], loginAccountIds };
    const activation = await planActivation(selector, env, result, workspace, undefined, media, true);
    if (!activation || activation.resume.generationId !== generationId) throw new ReviewError('changed');
    await activation.verify();
    return activation;
  }
  async function clear(id: string) {
    if ((await load())?.id === id) await rm(file);
  }
  return { load, save, reopen, clear };
}
