import { md5Guid } from '../core/identity.js';
import { newerPluginReleases, updateRepository, type CatalogPackage, type PluginRepositories } from '../plugins/repository.js';
import type { PluginHost } from '../plugins/host.js';
import { ScheduledTaskWorker, type ScheduledTaskOperation, type ScheduledTaskWorkerOptions } from './refresh-library-task.js';

export const pluginUpdateTaskId = md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.PluginUpdateTask');
type UpdateOptions = ScheduledTaskWorkerOptions & {
  plugins: Pick<PluginHost, 'catalog' | 'updateCandidates'>;
  repositories(): PluginRepositories;
  serverVersion?: string;
};

// A repository is a trust boundary. Do not query unrelated repositories or
// choose a newer release with the same GUID from a different catalog.
export async function updatePlugins({ plugins, repositories, serverVersion, onError }: UpdateOptions,
  { signal, reportProgress }: ScheduledTaskOperation) {
  signal.throwIfAborted();
  reportProgress(0);
  const candidates = plugins.updateCandidates();
  const sources = [...new Set(candidates.map(plugin => plugin.source))];
  const pending: Array<{ current: typeof candidates[number]; pkg: CatalogPackage }> = [];
  let failures = 0;
  function failed(error: unknown) {
    signal.throwIfAborted();
    failures++;
    onError?.(error);
  }
  for (const [index, source] of sources.entries()) {
    signal.throwIfAborted();
    const configured = repositories();
    if (updateRepository(configured, source)) {
      try {
        const catalog = await plugins.catalog.list(configured, signal, serverVersion, source);
        const installed = candidates.filter(plugin => plugin.source === source);
        for (const pkg of newerPluginReleases(catalog, installed)) {
          const current = installed.find(plugin => plugin.Id === pkg.guid);
          if (current) pending.push({ current, pkg });
        }
      } catch (error) { failed(error); }
    }
    reportProgress(10 * (index + 1) / sources.length);
  }
  if (!sources.length) reportProgress(10);
  for (const [index, { current, pkg }] of pending.entries()) {
    signal.throwIfAborted();
    const release = pkg.versions[0];
    const admitted = () => updateRepository(repositories(), current.source) === release.repositoryUrl;
    if (admitted()) {
      try {
        await plugins.catalog.install(repositories(), {
          guid: current.Id, version: release.version, repositoryUrl: release.repositoryUrl, checksum: release.checksum, serverVersion,
          installed: { digest: current.digest, enabled: true, automatic: { source: current.source, admitted } },
        }, signal);
      } catch (error) { failed(error); }
    }
    reportProgress(10 + 90 * (index + 1) / pending.length);
  }
  signal.throwIfAborted();
  if (!pending.length) reportProgress(100);
  // Exceptions can contain signed addresses. The task history is public to
  // other administrators, so retain diagnostic details only in the error sink.
  if (failures) throw new Error('One or more plugin repositories or releases could not be updated.');
}

export class PluginUpdateTaskWorker extends ScheduledTaskWorker {
  constructor(options: UpdateOptions) {
    super({ ...options, definition: {
      id: pluginUpdateTaskId, key: 'PluginUpdates', nameKey: 'TaskUpdatePlugins', name: 'Update Plugins',
      descriptionKey: 'TaskUpdatePluginsDescription',
      description: 'Downloads and installs updates for plugins that are configured to update automatically.',
      categoryKey: 'TasksApplicationCategory', category: 'Application', configurable: true,
      defaultTriggers: [{ Type: 'StartupTrigger' }, { Type: 'IntervalTrigger', IntervalTicks: 864_000_000_000n }],
    }, run: operation => updatePlugins(options, operation) });
  }
}
