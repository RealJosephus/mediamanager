import path from 'node:path';
import type { LiveTvFixtureContext } from '../../../../helpers/live-tv-plugin-package.ts';

export interface ControlledCache {
  root(): string;
  stat(filename: string): Promise<{ isFile(): boolean }>;
  unlink(filename: string): Promise<void>;
}

export async function activate(context: LiveTvFixtureContext & { options: { cache?: ControlledCache } }) {
  const { tuners, listings, invoke, cache } = context.options;
  for (const definition of tuners) await context.register('tuner', {
    type: definition.type, name: definition.name, isSupported: definition.isSupported !== false,
    validate: (...args) => invoke('tuner', 'validate', definition, args),
    getChannels: (...args) => invoke('tuner', 'channels', definition, args),
    discoverDevices: (...args) => invoke('tuner', 'discover', definition, args),
    async deleteHostCache(id, request) {
      request?.signal?.throwIfAborted();
      if (cache && /^[a-f0-9]{32}$/u.test(id)) await cache.unlink(path.join(cache.root(), id + '_channels'));
    },
    getChannelStream() { throw new Error('No stream executor belongs to this control.'); },
    getChannelStreamMediaSources: async () => [],
  });
  for (const definition of listings) await context.register('listings', {
    type: definition.type, name: definition.name,
    validate: (...args) => invoke('listings', 'validate', definition, args),
    getChannels: (...args) => invoke('listings', 'channels', definition, args),
    getLineups: (...args) => invoke('listings', 'lineups', definition, args),
    getPrograms: (...args) => invoke('listings', 'programs', definition, args),
    async invalidateCache(id, request) {
      request?.signal?.throwIfAborted();
      if (!cache || !id || !/^[a-f0-9]{32}$/iu.test(id)) return;
      const filename = path.join(cache.root(), 'xmltv', id.toLowerCase() + '.xml');
      try {
        if (!(await cache.stat(filename)).isFile()) return;
        request?.signal?.throwIfAborted();
        await cache.unlink(filename);
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    },
  });
}
