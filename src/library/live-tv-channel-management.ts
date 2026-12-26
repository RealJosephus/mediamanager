import { md5Guid } from '../core/identity.js';
import type { LiveTvCheck } from '../core/live-tv-configuration-store.js';
import { changeManagedChannel, managedChannels, excludedGuides, setGuideExcluded } from '../database/live-tv-channel-preferences.js';
import type { ManagedChannelPage, ManagedChannelRow } from '../database/live-tv-channel-preferences.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { LiveTvTunerChannel } from '../plugins/tuner-provider-types.js';
import { guideChannelId } from './live-tv-guide-channel.js';
import type { LiveTvSourcesService, ChannelGuideSelection } from './live-tv-sources-service.js';
import { defaultTunerName, type LiveTvTunerService } from './live-tv-tuner-service.js';
import { idKey, libraryError } from './records.js';

interface Station {
  channel: LiveTvTunerChannel;
  managementId: string;
  guide: ChannelGuideSelection;
  status: string;
}
interface Options {
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  serverId: string;
  tuners: Pick<LiveTvTunerService, 'name' | 'getChannelListing'>;
  sources: Pick<LiveTvSourcesService, 'channelGuides' | 'setManagedMapping'>;
}
const missing = () => libraryError(404, 'The channel is no longer available.');
const conflict = () => libraryError(409, 'Reload the channel list before editing this station.');
function mapping({ managementId, guide: { selected, excluded } }: Station) {
  return { ManagementId: managementId, ListingsProviderId: excluded ? 'none' : selected?.providerId ?? null,
    ListingsChannelId: selected?.channel.Id ?? null };
}

export function guidePreferences(store: Options['store']) {
  const key = (external: string) => idKey(guideChannelId(defaultTunerName, external));
  return {
    async excluded(ids: string[], signal?: AbortSignal) {
      if (!ids.length) return new Set<string>();
      const keys = ids.map(key);
      const skipped = await store.run(db => excludedGuides(db, keys, signal), { signal });
      return new Set(ids.filter((_id, index) => skipped.has(keys[index]!)));
    },
    setExcluded(id: string, excluded: boolean, signal?: AbortSignal) {
      return store.run(db => setGuideExcluded(db, key(id), excluded, signal), { signal });
    },
  };
}

/** The library ID resolves the published channel. A management ID additionally
 * identifies the tuner assignment that the administrator actually reviewed. */
export class LiveTvChannelManagement {
  readonly #options: Options;
  constructor(options: Options) { this.#options = options; }

  async #inventory(signal: AbortSignal) {
    const { tuners, sources } = this.#options;
    const { channels, complete } = await tuners.getChannelListing({ enableCache: true, signal });
    const guides = await sources.channelGuides(channels, signal);
    const stations = new Map<string, Station>();
    const assignments = new Map<string, string>();
    let writable = complete;
    for (const channel of channels) {
      signal.throwIfAborted();
      if (!channel.Id) continue;
      const id = idKey(guideChannelId(tuners.name, channel.Id));
      const managementId = idKey(md5Guid('LiveTvChannelManagement:' + JSON.stringify([id, channel.TunerHostId, channel.TunerChannelId])));
      if (stations.has(id) || assignments.has(managementId)) { writable = false; continue; }
      const guide = guides.get(channel)!;
      const status = guide.selected ? guide.selected.manual ? 'ManuallyMapped' : 'AutoMapped' : 'Unmapped';
      stations.set(id, { channel, guide, managementId, status });
      assignments.set(managementId, id);
    }
    const keys = Array.from(stations, ([id, { status }]) => ({ id, status }));
    return { stations, assignments, writable, keys };
  }

  #dto(row: ManagedChannelRow, station: Station, writable: boolean) {
    const { channel, guide: { selected, tunerName } } = station;
    return {
      Type: 'ChannelManagementInfo', Id: row.id, ServerId: this.#options.serverId, ...mapping(station),
      Name: row.name ?? channel.Name ?? '', ChannelNumber: channel.Number ?? null, TunerName: tunerName,
      Disabled: row.disabled, SortIndexNumber: row.position, CanReorder: writable,
      CanMoveUp: writable && row.position > 0, CanMoveDown: writable && row.position + 1 < row.inventory,
      ChannelMappingStatus: station.status, ListingsId: selected?.listingsId ?? null,
      ListingsChannelName: selected?.channel.Name ?? null, ListingsChannelNumber: selected?.channel.Number ?? null,
    };
  }

  async list(page: ManagedChannelPage, signal: AbortSignal) {
    const { stations, keys, writable } = await this.#inventory(signal);
    const result = await this.#options.store.run(db => managedChannels(db, keys, page, signal), { signal });
    return { Items: result.rows.map(row => this.#dto(row, stations.get(row.id)!, writable)), TotalRecordCount: result.total };
  }

  async #entry(key: string, signal: AbortSignal, forMapping = false) {
    const inventory = await this.#inventory(signal);
    const id = forMapping ? inventory.assignments.get(key) : idKey(key);
    if (!id) throw missing();
    const station = inventory.stations.get(id);
    if (!station) throw missing();
    const selection = await this.#options.store.run(db => managedChannels(db, inventory.keys, { id, start: 0 }, signal), { signal });
    if (!selection.rows.length) throw missing();
    return { station, row: selection.rows[0]!, writable: inventory.writable };
  }

  async detail(id: string, signal: AbortSignal) {
    const { station } = await this.#entry(id, signal);
    return { ...mapping(station), providerIds: station.guide.providers };
  }

  async update(id: string, managementId: string, change: { disabled: boolean } | { position: number }, signal: AbortSignal) {
    const inventory = await this.#inventory(signal);
    const key = idKey(id), station = inventory.stations.get(key);
    if (!station) throw missing();
    if (!inventory.writable || station.managementId !== managementId) throw conflict();
    const result = await this.#options.store.run(db => changeManagedChannel(db, inventory.keys, key, change, signal), { signal });
    if (result === 'missing') throw missing();
    if (result === 'invalid') throw libraryError(400, 'Invalid channel position.');
    const saved = await this.#options.store.run(db => managedChannels(db, inventory.keys, { id: key, start: 0 }, signal), { signal });
    if (!saved.rows.length) throw missing();
    return this.#dto(saved.rows[0]!, station, true);
  }

  async map(managementId: string, providerId: string | null, stationId: string | null, check: LiveTvCheck | undefined, signal: AbortSignal) {
    const { station, row, writable } = await this.#entry(managementId, signal, true);
    if (!writable || row.disabled) throw conflict();
    await this.#options.sources.setManagedMapping(station.channel, providerId, stationId, check, signal);
    return (await this.list({ start: 0, id: row.id }, signal)).Items[0] ?? (() => { throw missing(); })();
  }
}
