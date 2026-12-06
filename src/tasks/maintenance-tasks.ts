import * as fs from 'node:fs/promises';
import path from 'node:path';
import { md5Guid } from '../core/identity.js';
import { nativeTextSql } from '../database/native-text-sql.js';
import { quoteIdentifier } from '../database/model.js';
import { retainedUserDataItemId } from '../library/item-persistence.js';
import { ScheduledTaskWorker } from './refresh-library-task.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ActivityLogManager } from '../activity/manager.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { EncodingPaths } from '../core/encoding-paths.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { IdentityAccessMap } from '../storage/identity-mapping.js';
import type { StorageFileSystem } from '../storage/files.js';
import type { ScheduledTaskOperation, ScheduledTaskWorkerOptions } from './refresh-library-task.js';

const dayMilliseconds = 86_400_000;
const maintenance = { categoryKey: 'TasksMaintenanceCategory', category: 'Maintenance', configurable: true };
const directoryMarkers = new Set(['.jellyfin-cache', '.jellyfin-transcode', 'cachedir.tag']);

type MaintenanceOptions = ScheduledTaskWorkerOptions;
interface RetentionConfiguration { getConfiguration(): ConfigurationValues }
type CleanupDatabase = Pick<PostgresDatabase, 'schemaName' | 'client'>;
type CleanupStore = Pick<PostgresStore<CleanupDatabase>, 'run'> & Partial<Pick<PostgresStore<CleanupDatabase>, 'transaction'>>;
interface CleanupFileStat { isDirectory(): boolean; isFile(): boolean; mtimeMs: number | bigint }
interface CleanupDirectoryEntry { name: string; isDirectory(): boolean; isFile(): boolean }
interface CleanupFileSystem {
  lstat(filename: string): PromiseLike<CleanupFileStat>;
  readdir(directory: string, options: { withFileTypes: true; regularEntriesOnly: true; signal: AbortSignal }): PromiseLike<readonly CleanupDirectoryEntry[]>;
  unlink(filename: string): unknown;
  rmdir(directory: string): unknown;
}
type MappedCleanupFileSystem = CleanupFileSystem & Pick<StorageFileSystem, 'vfs' | 'accessPath'>;
interface DirectoryCleanupOptions extends ScheduledTaskOperation {
  exclude?: readonly string[];
  includeFile?(filename: string): boolean;
  removeEmpty?: boolean;
  onError?(error: unknown): unknown;
}
interface CacheCleanupOptions extends MaintenanceOptions {
  applicationPaths: { cachePath?: string | null; tempPath?: string | null };
  fileSystem: MappedCleanupFileSystem & { identityMap: Pick<IdentityAccessMap, 'exportState'> };
  withStorageGeneration<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>>;
}

export class CleanActivityLogTaskWorker extends ScheduledTaskWorker {
  constructor({ activities, getConfiguration, clock = () => new Date(), ...options }:
    MaintenanceOptions & RetentionConfiguration & { activities: Pick<ActivityLogManager, 'cleanThrough'> }) {
    super({ ...options, clock,
      definition: { ...maintenance,
        id: md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.CleanActivityLogTask'), key: 'CleanActivityLog',
        nameKey: 'TaskCleanActivityLog', name: 'Clean Activity Log',
        descriptionKey: 'TaskCleanActivityLogDescription', description: 'Deletes activity log entries older than the configured age.',
        defaultTriggers: [],
      },
      run: () => {
        const { ActivityLogRetentionDays: days } = getConfiguration();
        if (days == null || Number(days) < 0) throw new Error(`Activity Log Retention days must be at least 0. Currently: ${days ?? ''}`);
        return activities.cleanThrough(new Date(Number(clock().valueOf()) - Number(days) * dayMilliseconds));
      },
    });
  }
}

export class CleanupUserDataTaskWorker extends ScheduledTaskWorker {
  constructor({ databaseStore, clock = () => new Date(), ...options }: MaintenanceOptions & { databaseStore: CleanupStore }) {
    super({ ...options, clock,
      definition: { id: md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.CleanupUserDataTask'),
        key: 'CleanupUserDataTask', nameKey: 'CleanupUserDataTask', name: 'User data cleanup task',
        descriptionKey: 'CleanupUserDataTaskDescription',
        description: 'Cleans all user data (Watch state, favorite status etc) from media that is no longer present for at least 90 days.',
        categoryKey: 'TasksMaintenanceCategory', category: 'Maintenance', defaultTriggers: [] },
      run: async ({ signal, reportProgress }) => {
        const cutoff = new Date(Number(clock().valueOf()) - 90 * dayMilliseconds).toISOString().replace('T', ' ').replace('Z', '0000');
        const execute = typeof databaseStore.transaction === 'function' ? databaseStore.transaction : databaseStore.run;
        await execute.call(databaseStore, (db: CleanupDatabase) => {
          const sql = nativeTextSql(db.schemaName);
          return db.client.query('DELETE FROM ' + quoteIdentifier(db.schemaName) + '."UserData" WHERE '
            + sql.guidKey('"ItemId"') + ' = $1 AND ' + sql.utcDateTimeKey('"RetentionDate"') + ' < $2',
          [retainedUserDataItemId.replaceAll('-', ''), cutoff]);
        }, { signal });
        reportProgress(100);
      },
    });
  }
}

async function missingAsUndefined<Result>(operation: () => Result) {
  try { return await operation(); }
  catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') throw error; }
}

async function cleanDirectory(fileSystem: CleanupFileSystem | MappedCleanupFileSystem, root: string | null | undefined, cutoff: number,
  { exclude = [], includeFile = () => true, removeEmpty = true, signal, reportProgress, onError }: DirectoryCleanupOptions) {
  if (!root || !(await missingAsUndefined(() => fileSystem.lstat(root)))?.isDirectory()) return;
  const files: string[] = [], subdirectories: string[] = [];
  const expired = async (filename: string) => {
    if ('vfs' in fileSystem && fileSystem.vfs) {
      const info = await fileSystem.vfs.stat(fileSystem.accessPath(filename), { signal }).catch((error: unknown) => {
        if (failureProperty(error, 'code') !== 'not-found') throw error;
      });
      return info?.kind === 'file' && Date.parse(String(info.modified)) < cutoff;
    }
    const info = await missingAsUndefined(() => fileSystem.lstat(filename));
    return info?.isFile() === true && info.mtimeMs < cutoff;
  };
  const collect = async (directory: string) => {
    const entries = await missingAsUndefined(() => fileSystem.readdir(directory, { withFileTypes: true, regularEntriesOnly: true, signal }));
    for (const entry of entries ?? []) {
      signal.throwIfAborted();
      const filename = path.join(directory, entry.name);
      if (exclude.some(root => path.relative(filename, root) === '')) continue;
      if (entry.isDirectory()) {
        if (!(await missingAsUndefined(() => fileSystem.lstat(filename)))?.isDirectory()) continue;
        await collect(filename);
        if (removeEmpty) subdirectories.push(filename);
      } else if (entry.isFile() && includeFile(entry.name) && await expired(filename)) files.push(filename);
    }
  };
  await collect(root);
  for (const [index, filename] of files.entries()) {
    reportProgress(100 * index / files.length);
    signal.throwIfAborted();
    try {
      if (await expired(filename)) await fileSystem.unlink(filename);
    } catch (error) { if (failureProperty(error, 'code') !== 'ENOENT') { if (!onError) throw error; await onError(error); } }
  }
  for (const directory of subdirectories) {
    signal.throwIfAborted();
    try { await fileSystem.rmdir(directory); }
    catch (error) {
      const code = failureProperty(error, 'code');
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') await onError?.(error);
    }
  }
  reportProgress(100);
}

function withinDirectory(root: string, filename: string) {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export class CleanLogFilesTaskWorker extends ScheduledTaskWorker {
  constructor({ applicationPaths, getConfiguration, clock = () => new Date(), ...options }:
    MaintenanceOptions & RetentionConfiguration & { applicationPaths: { logDirectoryPath?: string | null } }) {
    const retention = () => getConfiguration().LogFileRetentionDays ?? 3;
    super({ ...options, clock,
      definition: { ...maintenance,
        id: md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.DeleteLogFileTask'), key: 'CleanLogFiles',
        nameKey: 'TaskCleanLogs', name: 'Clean Log Directory',
        descriptionKey: 'TaskCleanLogsDescription', description: 'Deletes log files that are more than {0} days old.',
        descriptionArguments: () => [retention()],
        defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 864_000_000_000n }],
      },
      run: operation => {
        const days = retention();
        if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
          throw new Error(`Log File Retention days must be at least 0. Currently: ${days ?? ''}`);
        }
        return cleanDirectory(fs, applicationPaths.logDirectoryPath, Number(clock().valueOf()) - days * dayMilliseconds,
          { ...operation, includeFile: name => !name.startsWith('log_'), removeEmpty: false });
      },
    });
  }
}

export const deleteTranscodeFilesTaskId = md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.DeleteTranscodeFileTask');

export class DeleteTranscodeFilesTaskWorker extends ScheduledTaskWorker {
  constructor({ encodingPaths, clock = () => new Date(), ...options }: MaintenanceOptions & { encodingPaths: Pick<EncodingPaths, 'getTranscodePath'> }) {
    super({ ...options, clock,
      definition: { ...maintenance,
        id: deleteTranscodeFilesTaskId, key: 'DeleteTranscodeFiles',
        nameKey: 'TaskCleanTranscode', name: 'Clean Transcode Directory',
        descriptionKey: 'TaskCleanTranscodeDescription', description: 'Deletes transcode files more than one day old.',
        defaultTriggers: [{ Type: 'StartupTrigger' }, { Type: 'IntervalTrigger', IntervalTicks: 864_000_000_000n }],
      },
      run: async operation => {
        operation.reportProgress(50);
        await cleanDirectory(fs, await encodingPaths.getTranscodePath(), Number(clock().valueOf()) - dayMilliseconds,
          { ...operation, includeFile: name => !directoryMarkers.has(name.toLowerCase()), onError: options.onError ?? (() => {}) });
      },
    });
  }
}

export class DeleteCacheFilesTaskWorker extends ScheduledTaskWorker {
  constructor({ applicationPaths, fileSystem, withStorageGeneration, clock = () => new Date(), ...options }: CacheCleanupOptions) {
    super({ ...options, clock,
      definition: { ...maintenance,
        id: md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.DeleteCacheFileTask'), key: 'DeleteCacheFiles',
        nameKey: 'TaskCleanCache', name: 'Clean Cache Directory',
        descriptionKey: 'TaskCleanCacheDescription', description: 'Deletes cache files no longer needed by the system.',
        defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 864_000_000_000n }],
      },
      run: async operation => {
        const { cachePath, tempPath } = applicationPaths;
        const now = Number(clock().valueOf()), cleanup: DirectoryCleanupOptions = { ...operation, includeFile: name => !directoryMarkers.has(name.toLowerCase()),
          onError: options.onError ?? (() => {}) };
        if (cachePath && !(tempPath && withinDirectory(tempPath, cachePath))) await withStorageGeneration(async () => {
          // A metadata prefix can have no directory entry on its parent's backend.
          const roots = new Set([cachePath]);
          for (const { identityRoot, style } of fileSystem.identityMap.exportState().prefixes) {
            if (style === (process.platform === 'win32' ? 'windows' : 'posix') && withinDirectory(cachePath, identityRoot)
              && !(tempPath && withinDirectory(tempPath, identityRoot))) roots.add(identityRoot);
          }
          const exclude = [...roots, tempPath].filter((file): file is string => Boolean(file));
          for (const root of roots) await cleanDirectory(fileSystem, root, now - 30 * dayMilliseconds, { ...cleanup, exclude });
        });
        operation.reportProgress(90);
        await cleanDirectory(fs, tempPath, now - dayMilliseconds, cleanup);
      },
    });
  }
}
