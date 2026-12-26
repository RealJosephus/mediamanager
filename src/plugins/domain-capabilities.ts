import { failureProperty } from '../core/operation-failure.js';
import type { UserDataValues } from '../sessions/user-data-contracts.js';
import type { PluginLibraryRepositoryCapability, PluginMediaSegmentsCapability, PluginUserDataCapability } from './plugin-context.js';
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
      return Reflect.apply(operation, service, args);
    };
  }
  return Object.freeze(methods) as Readonly<Pick<Service, Name>>;
}

type ImportState = Pick<UserDataValues, 'LastPlayedDate' | 'PlayCount' | 'Played'>;
const importState = ({ LastPlayedDate, PlayCount, Played }: ImportState): ImportState =>
  ({ LastPlayedDate, PlayCount, Played });

// UserDataService attaches all persisted account rows to its own working item
// after committing. Never let it write those rows onto a plugin-owned object.
function importItem(source: object, includeSeries = true): object {
  const item: Record<string, unknown> = {};
  for (const key of ['Id', 'OwnerId', 'ParentId', 'Type', 'IsFolder', 'ExtraType', 'RunTimeTicks',
    'SupportsPlayedStatus', 'SupportsPositionTicksResume', 'SourceType', 'ExternalId', 'IsSeries',
    'EpisodeTitle', 'Name', 'ParentIndexNumber', 'IndexNumber', 'Album', 'AlbumArtists', 'ProviderIds',
    'SeriesId', 'PrimaryVersionId']) {
    if (key in source) item[key] = failureProperty(source, key);
  }
  if (includeSeries && Object.hasOwn(source, 'Series')) {
    const series = failureProperty(source, 'Series');
    item.Series = series && typeof series === 'object' ? importItem(series, false) : null;
  }
  return item;
}

export function userDataAccess(service: PluginUserDataCapability): PluginUserDataCapability {
  const api: PluginUserDataCapability = {
    ...operations(service, ['userExists']),
    async readTransient(userId, item) {
      return importState(await service.readTransient(userId, importItem(item)));
    },
    async mutate(userId, item, change, reason) {
      if (reason !== 'Import' || typeof change !== 'function') throw new TypeError('Expected a user data import.');
      await service.mutate(userId, importItem(item), async current => {
        // The domain callback also receives its transaction. The plugin gets
        // one detached value and can only apply the three import fields.
        const draft = importState(current);
        await change(draft);
        const { Played, PlayCount, LastPlayedDate } = draft;
        if (typeof Played !== 'boolean' || !Number.isInteger(PlayCount) || PlayCount < -2147483648 || PlayCount > 2147483647 ||
          LastPlayedDate !== null && typeof LastPlayedDate !== 'string') throw new TypeError('Invalid imported playback state.');
        Object.assign(current, { Played, PlayCount, LastPlayedDate });
      }, 'Import');
    },
  };
  return Object.freeze(api);
}

export function libraryAccess(service: PluginLibraryRepositoryCapability): PluginLibraryRepositoryCapability {
  const api: PluginLibraryRepositoryCapability = { ...operations(service, ['validateChildren', 'countSeasonEpisodes']) };
  function project(batch: Awaited<ReturnType<NonNullable<PluginLibraryRepositoryCapability['queryProviderItemsBatch']>>>) {
    const { state, candidateIds, total } = batch;
    let closing: Promise<void> | undefined;
    return {
      candidateIds: [...candidateIds], total,
      state: Object.freeze({ byId: new Map(state.byId), dispose: () => closing ??= Promise.resolve().then(() => state.dispose()) }),
    };
  }
  const items = service.queryProviderItemsBatch, series = service.queryProviderSeriesMaintenanceBatch;
  if (typeof items === 'function') api.queryProviderItemsBatch = async selection => project(await items.call(service, selection));
  if (typeof series === 'function') api.queryProviderSeriesMaintenanceBatch = async selection => project(await series.call(service, selection));
  return Object.freeze(api);
}

export function segmentAccess(service: PluginMediaSegmentsCapability) {
  return operations(service, ['providerEnabled', 'heldTypes', 'saveMissing', 'hasPublishedProvider', 'countAnalyzableItems',
    'listAnalyzableItems', 'listItemChapters', 'listSeasonPeerItems', 'existingItemIds']);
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
