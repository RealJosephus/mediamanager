import { BindingError, httpError, member, noContent, queryValue, requireMember } from './binding.js';
import { lifecycleResponse } from './system-lifecycle-routes.js';
import type { LifecycleControl } from '../system/lifecycle.js';
import type { SystemBackups } from '../system/backups.js';
import type { BackupOptions } from '../system/backup-archive.js';
import type { RouteRegistrar } from './route-contracts.js';

interface BackupRouteServices {
  backups?: Pick<SystemBackups, 'list' | 'manifest' | 'create' | 'stageRestore' | 'preflightCreate' | 'preflightRestore'>;
  libraryScanLifecycle?: { isScanRunning: boolean };
  systemLifecycle?: LifecycleControl;
}

function bindBackupOptions(body: object): BackupOptions {
  const options = { Database: true, Metadata: false, Subtitles: false, Trickplay: false };
  for (const key of ['Database', 'Metadata', 'Subtitles', 'Trickplay'] as const) {
    const value = member(body, key);
    if (value !== undefined && typeof value !== 'boolean') throw new BindingError(key, 'A boolean is required.');
    options[key] = value ?? options[key];
  }
  return options;
}

export function registerBackupRoutes(add: RouteRegistrar, services: BackupRouteServices) {
  const policy = 'RequiresElevation';
  const backups = () => {
    if (!services.backups) throw httpError(503, 'The application has no backup directory.');
    return services.backups;
  };
  const checkScan = () => {
    if (services.libraryScanLifecycle?.isScanRunning) throw httpError(409, 'A library scan is in progress.');
  };
  add('GET', '/Backup', () => backups().list(), { policy });
  add('GET', '/Backup/Manifest', async ({ query }) => {
    const name = requireMember({ path: queryValue(query, 'path') }, 'path');
    return await backups().manifest(name) ?? noContent();
  }, { policy });
  add('POST', '/Backup/Create', ({ body }) => {
    const options = bindBackupOptions(body);
    checkScan();
    return backups().create(options);
  }, { policy, body: true, optionalBody: true });
  add('POST', '/Backup/Restore', async ({ body }) => {
    const reservation = await backups().stageRestore(requireMember(body, 'ArchiveFileName'), services.systemLifecycle);
    return lifecycleResponse(reservation, { durable: true });
  }, { policy, body: true });
  add('POST', '/MediaManager/Backup/Preflight', ({ body, signal }) => {
    const operation = requireMember(body, 'Operation');
    if (operation === 'Create') {
      const options = bindBackupOptions(body);
      checkScan();
      return backups().preflightCreate(options, signal);
    }
    if (operation === 'Restore') return backups().preflightRestore(requireMember(body, 'ArchiveFileName'), signal);
    throw new BindingError('Operation', 'Expected Create or Restore.');
  }, { policy, body: true, abortOnDisconnect: true });
}
