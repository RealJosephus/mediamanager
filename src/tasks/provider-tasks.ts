import { md5Guid } from '../core/identity.js';
import type { ChannelService } from '../library/channel-service.js';
import { ScheduledTaskWorker, type ScheduledTaskOperation, type ScheduledTaskWorkerOptions } from './refresh-library-task.js';

export const segmentExtractionTaskId = md5Guid('Emby.Server.Implementations.ScheduledTasks.Tasks.MediaSegmentExtractionTask');
export const refreshChannelsTaskId = md5Guid('Jellyfin.LiveTv.Channels.RefreshChannelsScheduledTask');

export interface SegmentProvider {
  readonly name: string;
  /** Expose previously published segments without permission to write or extract. */
  readonly readOnly?: true;
  extractMissing?(operation: ScheduledTaskOperation): unknown;
}

export class MediaSegmentExtractionTaskWorker extends ScheduledTaskWorker {
  constructor({ providers, ...options }: ScheduledTaskWorkerOptions & { providers(): readonly SegmentProvider[] }) {
    super({ ...options, definition: {
      id: segmentExtractionTaskId, key: 'TaskExtractMediaSegments', nameKey: 'TaskExtractMediaSegments', name: 'Media Segment Scan',
      descriptionKey: 'TaskExtractMediaSegmentsDescription', description: 'Extracts or obtains media segments from MediaSegment enabled plugins.',
      categoryKey: 'TasksLibraryCategory', category: 'Library',
      defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 432000000000n }],
    }, run: async ({ signal, reportProgress }) => {
      signal.throwIfAborted();
      reportProgress(0);
      // Reader-only providers expose existing segments but cannot create new ones.
      const active = providers().filter(provider => provider.extractMissing);
      for (const [index, provider] of active.entries()) {
        signal.throwIfAborted();
        await provider.extractMissing!({ signal, reportProgress: value => reportProgress((100 * index + value) / active.length) });
      }
      signal.throwIfAborted();
      reportProgress(100);
    } });
  }
}

type ChannelRefresh = Pick<ChannelService, 'refreshChannels' | 'hasProviders'>;
export class RefreshChannelsTaskWorker extends ScheduledTaskWorker {
  readonly #channels: ChannelRefresh;
  constructor({ channels, ...options }: ScheduledTaskWorkerOptions & { channels: ChannelRefresh }) {
    super({ ...options, definition: {
      id: refreshChannelsTaskId, key: 'RefreshInternetChannels', nameKey: 'TaskRefreshChannels', name: 'Refresh Channels',
      descriptionKey: 'TaskRefreshChannelsDescription', description: 'Refreshes internet channel information.',
      categoryKey: 'TasksChannelsCategory', category: 'Internet Channels', configurable: true,
      defaultTriggers: [{ Type: 'IntervalTrigger', IntervalTicks: 864000000000n }],
    }, run: operation => channels.refreshChannels(operation) });
    this.#channels = channels;
  }
  override isHidden() { return !this.#channels.hasProviders(); }
}
