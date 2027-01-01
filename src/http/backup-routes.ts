import { BindingError, HttpResult, httpError, member, noContent, queryValue, requireMember, singleQueryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { checkResourceRevision, configurationCheck, configurationSnapshot, entityTag, resourceSnapshot } from './configuration-revision.js';
import type { createBackupExport } from '../system/backup-export.js';
import { BackupRejection } from '../system/backup-rejection.js';
import { lifecycleResponse } from './system-lifecycle-routes.js';
import type { LifecycleControl } from '../system/lifecycle.js';
import type { SystemBackups } from '../system/backups.js';
import type { RouteContext, RouteRegistrar } from './route-contracts.js';

interface BackupRouteServices {
  backupExport?: Awaited<ReturnType<typeof createBackupExport>>;
  backups?: Pick<SystemBackups, 'list' | 'manifest' | 'create' | 'stageRestore' | 'restoreStatus'>;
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
  add('GET', '/Backup', async context => {
    const archives = await backups().list();
    const result = configurationSnapshot(context, 'backup', archives.map(row => row.manifest), archives);
    if (services.backupExport && result instanceof HttpResult && result.status === 200) {
      result.headers = { ...result.headers, 'X-MediaManager-Backup-Storage': '1' };
    }
    return result;
  }, { policy, corsExposeHeaders: ['ETag', 'X-MediaManager-Backup-Storage'] });
  async function exportArchive({ request, signal }: Pick<RouteContext, 'request' | 'signal'>, mode: 'copy' | 'verify', name: unknown) {
    if (!services.backupExport) throw httpError(503);
    if (typeof name !== 'string' || !/^[^:/\\\0\r\n]+\.zip$/iu.test(name)) throw new BindingError('ArchiveFileName', 'A ZIP name is required.');
    const expected = request.headers['if-match'];
    if (expected === undefined) throw new HttpResult(428);
    if (!/^"[0-9a-f]{64}"$/u.test(expected)) throw new HttpResult(412);
    const receipt = await services.backupExport.archive(mode, name, current => checkResourceRevision(request, 'backup-export', current, true), signal);
    if (mode === 'copy') return receipt;
    return new HttpResult(200, receipt, { headers: { ETag: expected, 'Cache-Control': 'private, no-store' } });
  }
  add('GET', '/Backup/Export', async context => {
    if (!services.backupExport) throw httpError(503);
    const { request, query } = context;
    const name = singleQueryValue(query, 'ArchiveFileName');
    if (name !== undefined) return exportArchive(context, 'verify', name);
    const { archives, details, revision } = await services.backupExport.review();
    return resourceSnapshot(request, 'backup-export', { ...details, ArchiveTag: entityTag(request, 'backup', archives) }, revision);
  }, { policy, corsExposeHeaders: ['ETag'] });
  add('POST', '/Backup/Export', async context => {
    if (!services.backupExport) throw httpError(503);
    return exportArchive(context, 'copy', requireMember(context.body, 'ArchiveFileName'));
  }, { policy, body: true });
  add('GET', '/Backup/Manifest', async ({ query }) => {
    const name = requireMember({ path: queryValue(query, 'path') }, 'path');
    return (await backups().manifest(name))?.manifest ?? noContent();
  }, { policy });
  add('POST', '/Backup/Create', ({ body }) => {
    const options = { Database: true, Metadata: false, Subtitles: false, Trickplay: false };
    for (const key of ['Database', 'Metadata', 'Subtitles', 'Trickplay'] as const) {
      const value = member(body, key);
      if (value !== undefined && typeof value !== 'boolean') throw new BindingError(key, 'A boolean is required.');
      options[key] = value ?? options[key];
    }
    // Jellyfin's backup service refuses an active scan before optimizing
    // the database. Its production exception middleware always sends plain
    // text, including when the client explicitly requested JSON.
    if (services.libraryScanLifecycle?.isScanRunning) return new BinaryResult((_request, response) => {
      response.writeHead(500, { 'Content-Type': 'text/plain', 'X-MediaManager-Backup': 'library-scan' });
      response.end('Error processing request.');
    });
    return backups().create(options).catch(rejectBackup);
  }, { policy, body: true, optionalBody: true, corsExposeHeaders: ['X-MediaManager-Backup'] });
  add('POST', '/Backup/Restore', async ({ body, request }) => {
    const reservation = await backups().stageRestore(requireMember(body, 'ArchiveFileName'), services.systemLifecycle,
      configurationCheck(request, 'backup', archives => archives), member(body, 'MediaManagerRequestId')).catch(rejectBackup);
    return lifecycleResponse(reservation, { durable: true, operationId: reservation.operationId });
  }, { policy, body: true, corsExposeHeaders: ['X-MediaManager-Restore'] });
  add('GET', '/Backup/Restore/Status', async () => new HttpResult(200, await backups().restoreStatus(),
    { headers: { 'Cache-Control': 'private, no-store' } }), { policy });
}
