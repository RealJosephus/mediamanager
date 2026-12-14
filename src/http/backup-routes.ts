import { BindingError, HttpResult, httpError, member, noContent, queryValue, requireMember } from './binding.js';
import { BackupRejection } from '../system/backup-rejection.js';
import { lifecycleResponse } from './system-lifecycle-routes.js';
import type { LifecycleControl } from '../system/lifecycle.js';
import type { SystemBackups } from '../system/backups.js';
import type { RouteRegistrar } from './route-contracts.js';

interface BackupRouteServices {
  backups?: Pick<SystemBackups, 'list' | 'manifest' | 'create' | 'stageRestore'>;
  libraryScanLifecycle?: { isScanRunning: boolean };
  systemLifecycle?: LifecycleControl;
}

function rejectBackup(error: unknown): never {
  if (!(error instanceof BackupRejection)) throw error;
  throw new HttpResult(error.status, { status: error.status, title: 'Backup validation failed', code: error.reason });
}

export function registerBackupRoutes(add: RouteRegistrar, services: BackupRouteServices) {
  const policy = 'RequiresElevation';
  const backups = () => {
    if (!services.backups) throw httpError(503, 'The application has no backup directory.');
    return services.backups;
  };
  add('GET', '/Backup', () => backups().list(), { policy });
  add('GET', '/Backup/Manifest', async ({ query }) => {
    const name = requireMember({ path: queryValue(query, 'path') }, 'path');
    return await backups().manifest(name) ?? noContent();
  }, { policy });
  add('POST', '/Backup/Create', ({ body }) => {
    const options = { Database: true, Metadata: false, Subtitles: false, Trickplay: false };
    for (const key of ['Database', 'Metadata', 'Subtitles', 'Trickplay'] as const) {
      const value = member(body, key);
      if (value !== undefined && typeof value !== 'boolean') throw new BindingError(key, 'A boolean is required.');
      options[key] = value ?? options[key];
    }
    if (services.libraryScanLifecycle?.isScanRunning) throw httpError(409, 'A library scan is in progress.');
    return backups().create(options).catch(rejectBackup);
  }, { policy, body: true, optionalBody: true });
  add('POST', '/Backup/Restore', async ({ body }) => {
    const reservation = await backups().stageRestore(requireMember(body, 'ArchiveFileName'), services.systemLifecycle).catch(rejectBackup);
    return lifecycleResponse(reservation, { durable: true });
  }, { policy, body: true });
}
