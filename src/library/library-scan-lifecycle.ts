import { failureProperty } from '../core/operation-failure.js';
import { checkAbort } from '../storage/errors.js';

type ScanProgress = (value: number, detail?: unknown) => void;
interface ScanRefreshOptions {
  MetadataRefreshMode: 'Default';
  ImageRefreshMode: 'Default';
  IsAutomated: boolean;
  ReplaceAllMetadata: boolean;
  ReplaceAllImages: boolean;
  ForceSave: boolean;
  RemoveOldMetadata: boolean;
  RefreshPaths: string[];
  signal?: AbortSignal;
}
interface ScanValidationOptions extends ScanRefreshOptions {
  recursive: boolean;
  allowRemoveRoot: boolean;
  refreshChildMetadata: boolean;
  reportProgress: ScanProgress;
}
interface ScanFolder {
  Id: string;
  Type: string;
  IsFolder?: boolean;
}
interface ScanFolderChildren<Folder extends ScanFolder> {
  pages(): AsyncIterable<readonly Folder[]>;
  markForDeletion(id: string): unknown;
  deleteMarked(): unknown;
}
interface ScanHost<Folder extends ScanFolder> {
  capabilities?: Readonly<Record<string, unknown>> & { reconcilesTopLevelConfiguration?: boolean };
  getAggregateFolder(): Folder | PromiseLike<Folder>;
  getUserRootFolder(): Folder | PromiseLike<Folder>;
  clearIgnoreRuleCache(): unknown;
  invalidateChildren(folder: Folder): unknown;
  refreshMetadata(folder: Folder, options: ScanRefreshOptions): unknown;
  validateChildren(folder: Folder, options: ScanValidationOptions): unknown;
  withChildren(folder: Folder, operation: (children: ScanFolderChildren<Folder>) => Promise<void>): unknown;
  collectionDirectoryExists(folder: Folder): unknown;
  updateInheritedValues(): unknown;
}
interface PostScanTask {
  name?: string;
  run(options: { signal?: AbortSignal; reportProgress: ScanProgress }): unknown;
}
interface LibraryScanLifecycleOptions<Folder extends ScanFolder> {
  host: ScanHost<Folder>;
  monitor: {
    capabilities?: { watchesLibraryDirectories?: boolean };
    start(): unknown;
    stop(): unknown;
  };
  postScanTasks?: (PostScanTask | undefined)[];
  logger?: { error(error: unknown, message: string): unknown };
}
interface ScanOperation {
  signal?: AbortSignal;
  shutdownSignal?: AbortSignal;
  reportProgress?: ScanProgress;
}

const metadataOptions = (): ScanRefreshOptions => ({ MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', IsAutomated: true,
  ReplaceAllMetadata: false, ReplaceAllImages: false, ForceSave: false, RemoveOldMetadata: false, RefreshPaths: [] });
const itemType = (item: ScanFolder) => String(item.Type).split('.').at(-1);
const cancellation = (error: unknown) => failureProperty(error, 'name') === 'AbortError' || failureProperty(error, 'code') === 'cancelled';

export class LibraryScanLifecycle<Folder extends ScanFolder = ScanFolder> {
  declare readonly host: ScanHost<Folder>;
  declare readonly monitor: LibraryScanLifecycleOptions<Folder>['monitor'];
  declare readonly postScanTasks: (PostScanTask | undefined)[];
  declare readonly logger: NonNullable<LibraryScanLifecycleOptions<Folder>['logger']>;
  readonly capabilities;
  isScanRunning: boolean;

  constructor({ host, monitor, postScanTasks = [], logger = { error() {} } }: LibraryScanLifecycleOptions<Folder>) {
    const required = ['getAggregateFolder', 'getUserRootFolder', 'clearIgnoreRuleCache', 'invalidateChildren',
      'refreshMetadata', 'validateChildren', 'withChildren', 'collectionDirectoryExists', 'updateInheritedValues'] as const;
    if (!host || required.some(method => typeof host[method] !== 'function')) throw new TypeError('Library scanning requires an authoritative top-level host.');
    if (!monitor || typeof monitor.stop !== 'function' || typeof monitor.start !== 'function') throw new TypeError('Library scanning requires a directory monitor.');
    Object.assign(this, { host, monitor, postScanTasks, logger });
    this.capabilities = Object.freeze({
      ...host.capabilities,
      watchesLibraryDirectories: monitor.capabilities?.watchesLibraryDirectories === true,
      reconcilesTopLevelConfiguration: host.capabilities?.reconcilesTopLevelConfiguration === true,
      // This lifecycle owns task execution, including empty registrations and
      // tasks registered after the host is constructed.
      runsPostScanTasks: true
    });
    this.isScanRunning = false;
  }

  async validateTopLibraryFolders({ signal, removeRoot = false }: { signal?: AbortSignal; removeRoot?: boolean } = {}) {
    const host = this.host;
    await host.clearIgnoreRuleCache();
    const aggregate = await host.getAggregateFolder();
    await host.invalidateChildren(aggregate);
    await host.refreshMetadata(aggregate, { ...metadataOptions(), signal });
    await host.invalidateChildren(aggregate);
    await host.validateChildren(aggregate, { ...metadataOptions(), signal, recursive: false, allowRemoveRoot: removeRoot,
      refreshChildMetadata: true, reportProgress() {} });
    const userRoot = await host.getUserRootFolder();
    await host.invalidateChildren(userRoot);
    await host.refreshMetadata(userRoot, { ...metadataOptions(), signal });
    await host.invalidateChildren(userRoot);
    await host.validateChildren(userRoot, { ...metadataOptions(), signal, recursive: false, allowRemoveRoot: removeRoot,
      refreshChildMetadata: true, reportProgress() {} });
    await host.withChildren(userRoot, async children => {
      for await (const page of children.pages()) for (const child of page) {
        if (child.IsFolder !== true) continue;
        if (itemType(child) === 'CollectionFolder') {
          const exists = await host.collectionDirectoryExists(child);
          if (exists == null) continue;
          if (!exists) { await children.markForDeletion(child.Id); continue; }
        }
        await host.refreshMetadata(child, { ...metadataOptions(), signal });
      }
      await children.deleteMarked();
    });
    await host.clearIgnoreRuleCache();
  }

  async runPostScanTasks({ signal, shutdownSignal, reportProgress = () => {} }: ScanOperation = {}) {
    // The native manager snapshots registrations before invoking any task.
    const tasks = [...this.postScanTasks];
    let completed = 0;
    for (const task of tasks) {
      // Some native tasks deliberately ignore caller cancellation. During
      // shutdown their dependencies have already stopped accepting new work.
      checkAbort(shutdownSignal);
      const index = completed;
      try {
        if (task == null) throw new TypeError(`Cannot read properties of ${task} (reading 'run')`);
        await task.run({ signal, reportProgress: value => reportProgress((value / 100 + index) / tasks.length * 100) });
      }
      catch (error) {
        if (signal?.aborted || cancellation(error)) throw error;
        if (task == null) throw new TypeError(`Cannot read properties of ${task} (reading 'name')`);
        this.logger.error(error, `Post-scan task ${task.name ?? 'unnamed'} failed`);
      }
      reportProgress(++completed / tasks.length * 100);
    }
    checkAbort(shutdownSignal);
    await this.host.updateInheritedValues();
    reportProgress(100);
  }

  async run({ signal, shutdownSignal, reportProgress = () => {} }: ScanOperation = {}) {
    this.isScanRunning = true;
    try {
      await this.host.clearIgnoreRuleCache();
      await this.monitor.stop();
    } catch (error) {
      this.isScanRunning = false;
      throw error;
    }
    try {
      await this.validateTopLibraryFolders({ signal });
      const aggregate = await this.host.getAggregateFolder();
      await this.host.invalidateChildren(aggregate);
      const scanOptions: ScanValidationOptions = { ...metadataOptions(), signal, recursive: true,
        refreshChildMetadata: true, allowRemoveRoot: false,
        reportProgress: (value, detail) => reportProgress(value * 0.96, detail) };
      await this.host.validateChildren(aggregate, scanOptions);
      reportProgress(96);
      await this.runPostScanTasks({ signal, shutdownSignal, reportProgress: value => reportProgress(96 + value * 0.04) });
      reportProgress(100);
    } finally {
      await this.host.clearIgnoreRuleCache();
      await this.monitor.start();
      // Backup and maintenance tasks observe the native busy state until the restart succeeds.
      this.isScanRunning = false;
    }
  }
}
