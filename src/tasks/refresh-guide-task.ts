import { ScheduledTaskWorker } from './refresh-library-task.js';
import type { ConfigurationValues } from '../core/configuration-contract.js';
import type { ScheduledTaskOperation, ScheduledTaskWorkerOptions } from './refresh-library-task.js';

export const refreshGuideTaskId = 'bea9b218c97bbf98c5dc1303bdb9a0ca';
export const refreshGuideTaskKey = 'RefreshGuide';
export const defaultRefreshGuideTaskTriggers = Object.freeze([
  Object.freeze({ Type: 'IntervalTrigger', IntervalTicks: 864000000000n }),
]);

type GuideConfiguration = ConfigurationValues | null;
interface RefreshGuideTaskOptions extends ScheduledTaskWorkerOptions {
  getGuideServiceCount?(): number;
  getGuideConfiguration?(): GuideConfiguration | PromiseLike<GuideConfiguration>;
  refreshGuide?(operation: ScheduledTaskOperation): unknown;
}

/** The native Guide task delegates execution and observes live configuration. */
export class RefreshGuideTaskWorker extends ScheduledTaskWorker {
  declare getGuideServiceCount: NonNullable<RefreshGuideTaskOptions['getGuideServiceCount']>;
  declare getGuideConfiguration: NonNullable<RefreshGuideTaskOptions['getGuideConfiguration']>;

  constructor({ getGuideServiceCount, getGuideConfiguration, refreshGuide, ...options }: RefreshGuideTaskOptions = {}) {
    if (typeof getGuideServiceCount !== 'function' || typeof getGuideConfiguration !== 'function' || typeof refreshGuide !== 'function') {
      throw new TypeError('Refresh Guide requires service, configuration and refresh operations.');
    }
    super({ ...options, definition: {
      id: refreshGuideTaskId, key: refreshGuideTaskKey, name: 'Refresh Guide',
      description: 'Downloads channel information from live tv services.', category: 'Live TV',
      configurable: true, defaultTriggers: defaultRefreshGuideTaskTriggers,
    }, run: refreshGuide });
    Object.assign(this, { getGuideServiceCount, getGuideConfiguration });
  }

  override async isHidden() {
    if (this.getGuideServiceCount() !== 1) return false;
    const configuration = await this.getGuideConfiguration();
    if (configuration == null) throw new TypeError(`Cannot read properties of ${configuration} (reading 'TunerHosts')`);
    const value = configuration.TunerHosts;
    if (value == null) throw new TypeError(`Cannot read properties of ${value} (reading 'length')`);
    const hosts: { length?: unknown } = Object(value);
    return hosts.length === 0;
  }
}
