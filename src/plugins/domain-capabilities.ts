import { failureProperty, withCleanup } from '../core/operation-failure.js';
import type { UserDataValues } from '../sessions/user-data-contracts.js';
import type { PluginCapabilities, PluginLibraryRepositoryCapability, PluginMediaAnalysisCapability, PluginMediaSegmentsCapability, PluginUserDataCapability } from './plugin-context.js';
import type { SegmentProviderActivation } from './segment-providers.js';
import type { TunerConfigurationService } from './tuner-provider-types.js';

/** Project only declared operations, preserving the receiver for private fields.
 * A service may be a live mount proxy. Reading a method once and binding it
 * captures the generation that happened to be active at plugin startup. */
export function operations<Service extends object, Name extends keyof Service>(service: Service, names: readonly Name[]) {
  const methods: Partial<Record<Name, unknown>> = {};
  for (const name of names) {
    if (typeof service[name] !== 'function') continue;
    methods[name] = (...args: unknown[]) => {
      const operation = service[name];
      if (typeof operation !== 'function') throw new TypeError('The requested domain operation is unavailable.');
      return operation.call(service, ...args);
    };
  }
  return Object.freeze(methods) as Readonly<Pick<Service, Name>>;
}

type ImportState = Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>;
const importState = ({ LastPlayedDate, PlayCount, Played }: ImportState): ImportState =>
  ({ LastPlayedDate, PlayCount, Played });

interface Activation {
  controller: AbortController;
  track<T>(value: PromiseLike<T>): Promise<Awaited<T>>;
}

async function admitted<T>(owner: Activation | undefined, operation: () => Promise<T>) {
  owner?.controller.signal.throwIfAborted();
  const result = operation();
  return owner ? owner.track(result) : result;
}

// Only the host supplies the final transaction guard. It runs both before
// loading the row and after the write, immediately before commit.
interface ImportService extends PluginUserDataCapability {
  mutate(...args: [...Parameters<PluginUserDataCapability['mutate']>, current?: () => boolean]): Promise<unknown>;
}

// UserDataService attaches all persisted account rows to its own working item
// after committing. Never let it write those rows onto a plugin-owned object.
function importItem(source: object, includeSeries = true): object {
  const item: Record<string, unknown> = {};
  for (const key of ['Id', 'OwnerId', 'ParentId', 'Type', 'IsFolder', 'ExtraType', 'RunTimeTicks',
    'SupportsPlayedStatus', 'SupportsPositionTicksResume', 'SourceType', 'ExternalId', 'IsSeries',
    'EpisodeTitle', 'Name', 'ParentIndexNumber', 'IndexNumber', 'Album', 'AlbumArtists', 'ProviderIds',
    'SeriesId', 'PrimaryVersionId']) {
    if (key in source) item[key] = structuredClone(failureProperty(source, key));
  }
  if (includeSeries && Object.hasOwn(source, 'Series')) {
    const series = failureProperty(source, 'Series');
    item.Series = series && typeof series === 'object' ? importItem(series, false) : null;
  }
  return item;
}

export function userDataAccess(service: ImportService, owner?: Activation): PluginUserDataCapability {
  const check = () => { owner?.controller.signal.throwIfAborted(); return true; };
  const api: PluginUserDataCapability = {
    ...(typeof service.userExists === 'function' && {
      userExists: (id: string) => admitted(owner, async () => {
        const exists = await service.userExists!(id);
        check();
        return exists;
      }),
    }),
    readTransient(userId, item) {
      return admitted(owner, async () => {
        const current = await service.readTransient(userId, importItem(item));
        check();
        return importState(current);
      });
    },
    mutate(userId, item, change, reason) {
      return admitted(owner, async () => {
        if (reason !== 'Import' || typeof change !== 'function') throw new TypeError('Expected a user data import.');
        await service.mutate(userId, importItem(item), async current => {
          // The domain callback also receives its transaction. The plugin gets
          // one detached value and can only apply the three import fields.
          check();
          const draft = importState(current);
          await change(draft);
          check();
          const { Played, PlayCount, LastPlayedDate } = draft;
          if (typeof Played !== 'boolean' || !Number.isInteger(PlayCount) || PlayCount < -2147483648 || PlayCount > 2147483647 ||
            LastPlayedDate !== null && typeof LastPlayedDate !== 'string') throw new TypeError('Invalid imported playback state.');
          Object.assign(current, { Played, PlayCount, LastPlayedDate });
        }, 'Import', owner ? check : undefined);
      });
    },
  };
  return Object.freeze(api);
}

interface LibraryOwner extends Activation {
  resources: Set<() => unknown>;
  closeFailures: unknown[];
}

export function libraryAccess(service: PluginLibraryRepositoryCapability, owner?: LibraryOwner): PluginLibraryRepositoryCapability {
  const api: PluginLibraryRepositoryCapability = {};
  const signal = owner?.controller.signal;
  type Batch = ReturnType<NonNullable<PluginLibraryRepositoryCapability['queryProviderItemsBatch']>>;
  function page(load: () => Batch): Batch {
    return admitted(owner, async () => {
      const { state, candidateIds, total } = await load();
      let closing: Promise<void> | undefined;
      const dispose = () => closing ??= Promise.resolve().then(() => state.dispose()).finally(() => owner?.resources.delete(dispose));
      try {
        signal?.throwIfAborted();
        const result = { candidateIds: [...candidateIds], total, state: Object.freeze({ byId: new Map(state.byId), dispose }) };
        signal?.throwIfAborted();
        owner?.resources.add(dispose);
        return result;
      } catch (failure) {
        // A result arriving after retirement has no caller to release it.
        return withCleanup(() => { throw failure; }, [async () => {
          try { await dispose(); }
          catch (error) { if (signal?.aborted) owner?.closeFailures.push(error); throw error; }
        }]);
      }
    });
  }
  if (typeof service.queryProviderItemsBatch === 'function') api.queryProviderItemsBatch = selection => page(() => {
    const { types, virtual, providerId, afterId, limit } = selection;
    return service.queryProviderItemsBatch!({ types: [...types], virtual, providerId, afterId, limit });
  });
  if (typeof service.queryProviderSeriesMaintenanceBatch === 'function') api.queryProviderSeriesMaintenanceBatch = selection => page(() => {
    const { providerId, enabledLibraryKeys, afterId, limit } = selection;
    return service.queryProviderSeriesMaintenanceBatch!({ providerId, enabledLibraryKeys: [...enabledLibraryKeys], afterId, limit });
  });
  if (typeof service.countSeasonEpisodes === 'function') api.countSeasonEpisodes = (season, options) => admitted(owner, async () => {
    const count = await service.countSeasonEpisodes!(season, { physicalSeriesId: options?.physicalSeriesId });
    signal?.throwIfAborted();
    return count;
  });
  if (typeof service.validateChildren === 'function') api.validateChildren = (item, options) => admitted(owner, async () => {
    const { MetadataRefreshMode, ImageRefreshMode, IsAutomated, recursive, signal: caller, reportProgress } = options;
    if (MetadataRefreshMode !== 'Default' || ImageRefreshMode !== 'ValidationOnly' || IsAutomated !== true || recursive !== true
      || typeof reportProgress !== 'function') throw new TypeError('Expected an automated recursive provider validation.');
    const active = caller && signal ? AbortSignal.any([signal, caller]) : signal ?? caller;
    active?.throwIfAborted();
    await service.validateChildren!(item, { MetadataRefreshMode, ImageRefreshMode, IsAutomated, recursive, signal: active,
      reportProgress(value) { active?.throwIfAborted(); return reportProgress(value); } });
    active?.throwIfAborted();
  });
  return Object.freeze(api);
}

export function segmentAccess(service: PluginMediaSegmentsCapability) {
  return operations(service, ['providerEnabled', 'heldTypes', 'saveMissing', 'hasPublishedProvider', 'countAnalyzableItems',
    'listAnalyzableItems', 'listItemChapters', 'listSeasonPeerItems', 'existingItemIds']);
}

/** A provider may keep a destructured method past disable. Bind reads, analysis
 * and publication to the same activation, including calls made outside a task. */
export function activeSegmentServices({ mediaSegments: source, mediaAnalysis: analysis }: PluginCapabilities,
  providers: SegmentProviderActivation,
  run: <T>(caller: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>) => Promise<T>) {
  const mediaSegments: PluginMediaSegmentsCapability | undefined = source && {
    providerEnabled: (id, name) => run(undefined, () => source.providerEnabled(id, name)),
    hasPublishedProvider: name => run(undefined, async () =>
      providers.visible(name) && await source.hasPublishedProvider(name) && providers.visible(name)),
    heldTypes: (id, caller) => run(caller, signal => source.heldTypes(id, signal)),
    saveMissing(item, name, candidates, caller) {
      const { Id, Type, Path, RunTimeTicks, DateModified } = item;
      const rows = candidates.map(({ Id, Type, StartTicks, EndTicks }) => ({ Id, Type, StartTicks, EndTicks }));
      return run(caller, signal => {
        providers.assertWriter(name);
        return source.saveMissing({ Id, Type, Path, RunTimeTicks, DateModified }, name, rows, signal);
      });
    },
    countAnalyzableItems(types, { signal: caller } = {}) {
      const selection = [...types];
      return run(caller, signal => source.countAnalyzableItems(selection, { signal }));
    },
    listAnalyzableItems(types, { signal: caller, limit, afterId } = {}) {
      const selection = [...types];
      return run(caller, signal => source.listAnalyzableItems(selection, { signal, limit, afterId }));
    },
    listItemChapters: (id, { signal: caller } = {}) => run(caller, signal => source.listItemChapters(id, { signal })),
    listSeasonPeerItems({ SeasonId, Type, IndexNumber }, { signal: caller, limit } = {}) {
      return run(caller, signal => source.listSeasonPeerItems({ SeasonId, Type, IndexNumber }, { signal, limit }));
    },
    existingItemIds(ids, { signal: caller } = {}) {
      const selection = [...ids];
      return run(caller, signal => source.existingItemIds(selection, { signal }));
    },
  };
  const mediaAnalysis: PluginMediaAnalysisCapability | undefined = analysis && {};
  if (mediaAnalysis && analysis?.readFingerprint) mediaAnalysis.readFingerprint = ({ Id, Path }, start, duration, caller) =>
    run(caller, signal => analysis.readFingerprint!({ Id, Path }, start, duration, signal));
  if (mediaAnalysis && analysis?.readCreditFrames) mediaAnalysis.readCreditFrames = ({ Id, Path }, start, duration, caller) =>
    run(caller, signal => analysis.readCreditFrames!({ Id, Path }, start, duration, signal));
  return {
    ...(mediaSegments && { mediaSegments: Object.freeze(mediaSegments) }),
    ...(mediaAnalysis && { mediaAnalysis: Object.freeze(mediaAnalysis) }),
  };
}

export function tunerAccess(service: TunerConfigurationService): TunerConfigurationService {
  return Object.freeze({
    admitRead() {
      const read = service.admitRead();
      let active = true;
      return Object.freeze({
        async getConfiguration() {
          if (!active) throw new Error('The tuner configuration reader was released.');
          const value = await read.getConfiguration();
          return value == null ? null : { TunerHosts: structuredClone(value.TunerHosts) };
        },
        release() {
          if (!active) return;
          active = false;
          read.release();
        },
      });
    },
  });
}

interface TunerOwner extends Activation {
  closeFailures: unknown[];
}

/** Tuner reads reserve the configuration service until released. Reclaim
 * abandoned readers on retirement, even before the runtime can stop plugins. */
export function activeTunerAccess(service: TunerConfigurationService, owner: TunerOwner,
  shutdown?: AbortSignal): TunerConfigurationService {
  const signal = shutdown ? AbortSignal.any([owner.controller.signal, shutdown]) : owner.controller.signal;
  return Object.freeze({
    admitRead() {
      signal.throwIfAborted();
      const read = service.admitRead();
      let active = true;
      function release() {
        if (!active) return;
        active = false;
        signal.removeEventListener('abort', revoke);
        read.release();
      }
      function revoke() {
        try { release(); } catch (error) { owner.closeFailures.push(error); }
      }
      signal.addEventListener('abort', revoke, { once: true });
      if (signal.aborted) { revoke(); signal.throwIfAborted(); }
      const available = () => {
        signal.throwIfAborted();
        if (!active) throw new Error('The tuner configuration reader was released.');
      };
      return Object.freeze({
        release,
        async getConfiguration() {
          available();
          return owner.track(read.getConfiguration().then(value => {
            available();
            return value;
          }));
        },
      });
    },
  });
}
