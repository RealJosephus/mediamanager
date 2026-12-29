import path from 'node:path';
import { fullPartitionScopeValid } from '../validation/full-partitions.ts';
import { isJsonObject } from '../validation/json-object.ts';
import { isTestFile } from '../validation/test-selection.ts';
import { releasePairEnabled } from './release-pair.ts';

export const provisionedServices = ['postgres', 'dotnet'];
export const provisionedToolsFor = (platform: NodeJS.Platform) => ['dotnet', 'ffmpeg', 'ffprobe', 'git', 'tar', 'openssl', 'ssh',
  ...(platform === 'win32' ? ['taskkill'] : [])];
export const provisionedTools = provisionedToolsFor(process.platform);

export function ciTestConcurrency(environment: { MEDIAMANAGER_CI_TEST_CONCURRENCY?: unknown }) {
  const value = environment.MEDIAMANAGER_CI_TEST_CONCURRENCY ?? '1';
  if (!/^[1-4]$/u.test(String(value))) throw new Error('CI test concurrency must be an integer from 1 to 4.');
  return Number(value);
}

export function ciProfile(environment: NodeJS.ProcessEnv) {
  const configured = environment.MEDIAMANAGER_CI_PROFILE || 'available';
  if (configured !== 'available' && configured !== 'full') throw new Error('CI profile must be available or full.');
  const profile = releasePairEnabled(environment) ? 'full' : configured;
  if (profile === 'full' && (environment.MEDIAMANAGER_CI_TEST_FILES ?? '').split(/[\r\n,]+/u).some(value => value.trim())) {
    throw new Error('The full profile cannot be combined with an explicit test subset.');
  }
  return profile;
}

export function ciExecutionArguments(scope: unknown, output: string): string[] {
  if (!isJsonObject(scope) || scope.schemaVersion !== 1 || !Array.isArray(scope.selected) || !scope.selected.length
    || !scope.selected.every(file => typeof file === 'string' && isTestFile(file))) throw new Error('Invalid CI scope.');
  const hasRequests = scope.requested !== undefined && (!Array.isArray(scope.requested) || scope.requested.length > 0);
  const concurrency = String(ciTestConcurrency({ MEDIAMANAGER_CI_TEST_CONCURRENCY: scope.testConcurrency ?? 1 }));
  if (scope.releasePair) {
    if (scope.profile !== 'full' || hasRequests || !isJsonObject(scope.sharding) || !fullPartitionScopeValid(scope)) {
      throw new Error('Release pairs require an exact partition of the complete full profile.');
    }
    return ['--output', output, '--concurrency', concurrency, '--profile', 'full', '--full-shard', String(scope.sharding.index)];
  }
  if (scope.profile === 'full') {
    if (hasRequests || (scope.excluded !== undefined && (!Array.isArray(scope.excluded) || scope.excluded.length > 0)) || !Array.isArray(scope.discovered)
      || new Set(scope.selected).size !== scope.selected.length
      || JSON.stringify(scope.selected) !== JSON.stringify(scope.discovered)) {
      throw new Error('The full CI profile must retain every discovered test without an explicit subset.');
    }
    return ['--output', output, '--concurrency', concurrency, '--profile', 'full'];
  }
  if (scope.profile !== 'ci-available') throw new Error('Invalid CI profile.');
  return ['--output', output, '--concurrency', concurrency, '--', ...scope.selected];
}

export const provisionedServicesFor = (environment: NodeJS.ProcessEnv) => {
  if ((environment.MEDIAMANAGER_CI_WEB_CLIENTS === 'true' || environment.MEDIAMANAGER_CI_EMBY_WEB === 'true')
    && environment.MEDIAMANAGER_CI_NATIVE_SQLITE !== 'true') {
    throw new Error('Web client validation requires current native SQLite provisioning.');
  }
  if (environment.MEDIAMANAGER_CI_NATIVE_SQLITE === 'true' && environment.MEDIAMANAGER_CI_NATIVE_INSTANCE !== 'true') {
    throw new Error('Current native SQLite provisioning requires native instance provisioning.');
  }
  if (environment.MEDIAMANAGER_CI_DVD_REFERENCE === 'true' && environment.MEDIAMANAGER_CI_NATIVE_INSTANCE !== 'true') {
    throw new Error('Original DVD provisioning requires native instance provisioning.');
  }
  if (environment.MEDIAMANAGER_CI_BLURAY_REFERENCE === 'true' && environment.MEDIAMANAGER_CI_NATIVE_INSTANCE !== 'true') {
    throw new Error('Original Blu-ray provisioning requires native instance provisioning.');
  }
  if (environment.MEDIAMANAGER_CI_NATIVE_INSTANCE === 'true' && environment.MEDIAMANAGER_CI_NATIVE_REFERENCE !== 'true') {
    throw new Error('Native instance provisioning requires native reference provisioning.');
  }
  return [...provisionedServices,
    ...(environment.MEDIAMANAGER_CI_NATIVE_REFERENCE === 'true' ? ['jellyfinDll'] : []),
    ...(environment.MEDIAMANAGER_CI_NATIVE_INSTANCE === 'true' ? ['nativeInstance'] : []),
    ...(environment.MEDIAMANAGER_CI_NATIVE_SQLITE === 'true' ? ['currentNativeSqlite'] : []),
    ...(environment.MEDIAMANAGER_CI_DVD_REFERENCE === 'true' ? ['dvdReference'] : []),
    ...(environment.MEDIAMANAGER_CI_BLURAY_REFERENCE === 'true' ? ['blurayReference'] : []),
    ...(environment.MEDIAMANAGER_CI_WEB_CLIENTS === 'true' ? ['jellyfinWeb'] : []),
    ...(environment.MEDIAMANAGER_CI_EMBY_WEB === 'true' ? ['embyWeb'] : []),
    ...(environment.MEDIAMANAGER_CI_WEB_CLIENTS === 'true' || environment.MEDIAMANAGER_CI_EMBY_WEB === 'true' ? ['browser'] : []),
    ...(environment.MEDIAMANAGER_CI_ALIST_REFERENCE === 'true' ? ['alist'] : []),
    ...(typeof environment.MEDIAMANAGER_WEBDAV_EXECUTABLE === 'string'
      && path.isAbsolute(environment.MEDIAMANAGER_WEBDAV_EXECUTABLE) ? ['webdav'] : [])];
};
