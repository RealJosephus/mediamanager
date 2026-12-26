import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import model from '../core/resources/live-tv-configuration-model.json' with { type: 'json' };
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { libraryError } from './records.js';
import { failureProperty } from '../core/operation-failure.js';
import { nativeGuideImage, nativeTunerChannelId, withoutQueryCredential } from './live-tv-identities.js';
import type { ArtworkDownload } from '../metadata/images.js';
import type { LiveTvChannelMapping, LiveTvCheck, LiveTvConfigurationStore, LiveTvListingsConfiguration } from '../core/live-tv-configuration-store.js';
import type { PluginHost } from '../plugins/host.js';
import type { ListingsDate, ListingsRequest, LiveTvListingsProvider } from '../plugins/listings-provider-types.js';
import type { LiveTvTunerChannel, LiveTvTunerProvider, TunerHostInfo, TunerRequest } from '../plugins/tuner-provider-types.js';
import type { GuideChannelInfo } from './live-tv-guide-channel.js';
import type { GuideProgramInfo } from './live-tv-guide-program.js';

export type Work<Result> = Result | PromiseLike<Result>;
type Text = string | null | undefined;
type MappingList = readonly (LiveTvChannelMapping | null)[] | null | undefined;
type MappingIndex = Map<string | null, LiveTvChannelMapping>;
type EpgChannels = { ids: Map<string, GuideChannelInfo>; numbers: Map<string, GuideChannelInfo>; names: Map<string, GuideChannelInfo> };
type SourceRead = ReturnType<LiveTvConfigurationStore['admitRead']>;
type SourceMutation = ReturnType<LiveTvConfigurationStore['admitMutation']>;
type SourceCall<Result> = [mutation: true, operation: (access: SourceMutation) => Work<Result>]
  | [mutation: false, operation: (access: SourceRead) => Work<Result>];
type ListingsSelection = { info: LiveTvListingsConfiguration; provider: LiveTvListingsProvider };
export interface ChannelGuideSelection {
  tunerName: string;
  providers: string[];
  excluded: boolean;
  selected?: { providerId: string; listingsId: string; channel: GuideChannelInfo; manual: boolean };
}
interface SourceOptions {
  liveTv: Pick<LiveTvConfigurationStore, 'admitRead' | 'admitMutation'>;
  guidePreferences?: {
    excluded(ids: string[], signal?: AbortSignal): Promise<Set<string>>;
    setExcluded(id: string, excluded: boolean, signal?: AbortSignal): Promise<boolean>;
  };
  plugins: Pick<PluginHost, 'entries'>;
  refreshGuide(): Work<unknown>;
  getCulture?(): string;
  newId?(): string;
  onError?(error: unknown): unknown;
}
type LineupOptions = { type?: Text; id?: Text; country?: string | null; location?: string | null };

const blank = (value: Text) => value == null || clrTrim(value) === '';
const equals = (left: Text, right: Text) => left == null || right == null ? left == null && right == null : ordinalIgnoreCaseEquals(left, right);
const guidFileId = (value: unknown) => typeof value === 'string' && /^[a-f\d]{32}$/iu.test(clrTrim(value)) ? clrTrim(value).toLowerCase() : null;
const missing = (type: Text) => libraryError(404, `Couldn't find provider of type ${type ?? ''}`);
const sequence = <Value,>(values: readonly Value[] | null | undefined) => {
  if (values == null) throw libraryError(400, "Value cannot be null. (Parameter 'source')");
  return values;
};
const ioCodes = new Set<unknown>(['EIO', 'ENOSPC', 'EDQUOT', 'EBUSY', 'EROFS', 'ENOTEMPTY', 'ENOTDIR', 'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'ELOOP']);
const deniedCodes = new Set<unknown>(['EACCES', 'EPERM', 'EISDIR', 'permission-denied', 'authentication-required']);
const isIo = (error: unknown) => ioCodes.has(failureProperty(error, 'code'));
const isUnauthorized = (error: unknown) => deniedCodes.has(failureProperty(error, 'code'));
const first = <Value,>(values: readonly Value[] | null | undefined, predicate: (value: Value) => boolean) => {
  const value = sequence(values).find(predicate);
  if (value === undefined) throw libraryError(500, 'Sequence contains no matching element.');
  return value;
};

export function defaultListingsProviderInfo() { return structuredClone(model.definitions.ListingsProviderInfo.defaults); }

function cloneTuner(info: Partial<TunerHostInfo> | null | undefined) {
  if (info == null) throw libraryError(500, 'The tuner host is null.');
  const clone: TunerHostInfo & Record<string, unknown> = structuredClone(model.definitions.TunerHostInfo.defaults);
  for (const name of Object.keys(clone)) if (Object.hasOwn(info, name)) clone[name] = failureProperty(info, name);
  return clone;
}

function epgChannels(channels: readonly GuideChannelInfo[]): EpgChannels {
  const ids = new Map<string, GuideChannelInfo>(), numbers = new Map<string, GuideChannelInfo>(), names = new Map<string, GuideChannelInfo>();
  for (const channel of channels) {
    if (channel.Id == null) throw libraryError(400, 'Value cannot be null.');
    ids.set(ordinalIgnoreCaseKey(channel.Id), channel);
    if (channel.Number != null && channel.Number !== '') numbers.set(ordinalIgnoreCaseKey(channel.Number), channel);
    const name = (channel.Name ?? '').replaceAll(' ', '').replaceAll('-', '');
    if (!blank(name)) names.set(ordinalIgnoreCaseKey(name), channel);
  }
  return { ids, numbers, names };
}

function mappingIndex(mappings: MappingList): MappingIndex {
  const index: MappingIndex = new Map();
  for (const mapping of sequence(mappings)) {
    const key = mapping!.Name == null ? null : ordinalIgnoreCaseKey(mapping!.Name);
    if (!index.has(key)) index.set(key, mapping!);
  }
  return index;
}

function mappedChannel(channel: LiveTvTunerChannel, mappings: MappingList, epg: EpgChannels | null, indexedMappings: MappingIndex | null = null) {
  let lookup = indexedMappings;
  const mapped = (value: string) => {
    lookup ??= mappingIndex(mappings);
    const mapping = lookup.get(value == null ? null : ordinalIgnoreCaseKey(value));
    const selected = mapping?.Value;
    return !blank(selected) ? selected! : value;
  };
  if (!blank(channel.Id)) {
    const found = epg!.ids.get(ordinalIgnoreCaseKey(mapped(channel.Id!)));
    if (found) return found;
  }
  if (!blank(channel.TunerChannelId)) {
    const id = nativeTunerChannelId(channel.TunerChannelId!);
    const found = epg!.ids.get(ordinalIgnoreCaseKey(mapped(id)));
    if (found) return found;
  }
  if (!blank(channel.Number)) {
    const found = epg!.numbers.get(ordinalIgnoreCaseKey(mapped(channel.Number!)));
    if (found) return found;
  }
  if (!blank(channel.Name)) return epg!.names.get(ordinalIgnoreCaseKey(channel.Name!.replaceAll(' ', '').replaceAll('-', ''))) ?? null;
  return null;
}

function tunerMapping(channel: LiveTvTunerChannel, mappings: MappingList, epg: EpgChannels | null, indexedMappings: MappingIndex | null = null) {
  const provider = mappedChannel(channel, mappings, epg, indexedMappings);
  return { Id: channel.Id, Name: !blank(channel.Number) ? channel.Number + ' ' + (channel.Name ?? '') : channel.Name,
    ProviderChannelId: provider?.Id ?? null, ProviderChannelName: provider?.Name ?? null };
}

/** Source management preserves configuration and provider failure prefixes. */
export class LiveTvSourcesService {
  #closed = false;
  readonly #discovery = new AbortController();
  #closing: Promise<void> | undefined;
  #operations = new Set<Promise<unknown>>();
  #epgChannels = new Map<string, { provider: WeakRef<LiveTvListingsProvider>; channels: EpgChannels }>();
  #programOwners = new WeakMap<object, WeakRef<LiveTvListingsProvider>>();
  #guideSelection = new WeakMap<LiveTvTunerChannel, boolean>();

  declare readonly liveTv: SourceOptions['liveTv'];
  declare readonly plugins: SourceOptions['plugins'];
  declare readonly guidePreferences: SourceOptions['guidePreferences'];
  declare readonly refreshGuide: SourceOptions['refreshGuide'];
  declare readonly getCulture: NonNullable<SourceOptions['getCulture']>;
  declare readonly newId: NonNullable<SourceOptions['newId']>;
  declare readonly onError: NonNullable<SourceOptions['onError']>;

  constructor(options: Partial<SourceOptions> = {}) {
    const { liveTv, plugins, refreshGuide, guidePreferences,
      getCulture = () => 'en-US', newId = () => randomUUID().replaceAll('-', ''), onError = () => {} } = options;
    if (typeof liveTv?.admitMutation !== 'function' || typeof liveTv?.admitRead !== 'function'
      || typeof plugins?.entries !== 'function' || typeof refreshGuide !== 'function' || typeof getCulture !== 'function') {
      throw new TypeError('Live TV sources require configuration admission, plugins and guide refresh.');
    }
    Object.assign(this, { liveTv, plugins, refreshGuide, guidePreferences, getCulture, newId, onError });
  }

  #report(error: unknown) { try { void Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* Provider errors are diagnostic. */ } }
  #tuners() { return this.plugins.entries('tuner').filter(tuner => tuner.isSupported !== false); }
  #provider(type: Text) { return this.plugins.entries('listings').find(provider => equals(provider.type, type)) ?? (() => { throw missing(type); })(); }

  #run<Result>(...[mutation, operation]: SourceCall<Result>): Promise<Result> {
    if (this.#closed) return Promise.reject(libraryError(503, 'Live TV source management is closing.'));
    return mutation ? this.#owned(this.liveTv.admitMutation(), operation) : this.#owned(this.liveTv.admitRead(), operation);
  }

  #edit<Result>(check: LiveTvCheck | undefined, edit: (access: SourceMutation) => Work<Result>) {
    if (!check) return this.#run(true, edit);
    return this.#run(true, async (access: SourceMutation) => {
      // Check before invoking a provider. Work on an isolated copy until the
      // same precondition succeeds inside the serialized configuration save.
      const current = await access.getConfiguration();
      check(current);
      const draft = structuredClone(current);
      return edit({
        ...access,
        getConfiguration: async () => draft,
        saveConfiguration: configuration => access.saveConfiguration(configuration, 'livetv', check),
      });
    });
  }

  #owned<Result, Access extends SourceRead>(access: Access, operation: (access: Access) => Work<Result>): Promise<Result> {
    const task = Promise.resolve().then(() => operation(access)).finally(() => access.release());
    this.#operations.add(task);
    void task.finally(() => this.#operations.delete(task)).catch(() => {});
    return task;
  }

  getTunerHosts() {
    return this.#run(false, async (access: SourceRead) => {
      const tuners = (await access.getConfiguration())?.TunerHosts ?? [];
      return tuners.filter(tuner => tuner != null).map(tuner => ({
        Id: tuner.Id, Type: tuner.Type, FriendlyName: tuner.FriendlyName, Url: tuner.Url,
      }));
    });
  }

  getListingProviders() {
    return this.#run(false, async (access: SourceRead) => {
      const providers = (await access.getConfiguration())?.ListingProviders ?? [];
      // The Web setup list uses references to tuners, never provider credentials.
      return providers.filter(provider => provider != null).map(provider => ({
        Id: provider.Id, Type: provider.Type, Path: provider.Path, ListingsId: provider.ListingsId,
        EnableAllTuners: provider.EnableAllTuners, EnabledTuners: [...provider.EnabledTuners ?? []],
      }));
    });
  }

  getTunerHostTypes() {
    return this.#run(false, () => {
      const compare = new Intl.Collator(this.getCulture(), { numeric: false }).compare;
      return this.#tuners().map((provider, ordinal) => ({ provider, ordinal }))
        .sort((left, right) => compare(left.provider.name, right.provider.name) || left.ordinal - right.ordinal)
        .map(({ provider }) => ({ Name: provider.name, Id: provider.type }));
    });
  }

  getDefaultTunerHost(type: string) {
    return this.#run(false, () => {
      const provider = this.#tuners().find(tuner => equals(tuner.type, type));
      if (!provider) throw missing(type);
      return cloneTuner({ Type: provider.type });
    });
  }

  saveTunerHost(input: Partial<TunerHostInfo> | null | undefined, { dataSourceChanged = true, check }: { dataSourceChanged?: boolean; check?: LiveTvCheck } = {}) {
    return this.#edit(check, async (access: SourceMutation) => {
      const info = cloneTuner(input);
      const provider = this.#tuners().find(provider => equals(provider.type, info.Type));
      if (!provider) throw missing(info.Type);
      if (provider.validate) await provider.validate(info);
      const configuration = (await access.getConfiguration())!;
      const index = sequence(configuration.TunerHosts).findIndex(tuner => equals(tuner!.Id, info.Id));
      if (index === -1 || blank(info.Id)) {
        info.Id = this.newId(); configuration.TunerHosts = [...configuration.TunerHosts!, info];
      } else configuration.TunerHosts![index] = info;
      await access.saveConfiguration(configuration);
      if (dataSourceChanged) await this.refreshGuide();
      return info;
    });
  }

  deleteTunerHost(id: Text = null, check?: LiveTvCheck) {
    return this.#edit(check, async (access: SourceMutation) => {
      const configuration = (await access.getConfiguration())!;
      const removed = sequence(configuration.TunerHosts).filter(tuner => equals(tuner!.Id, id));
      configuration.TunerHosts = sequence(configuration.TunerHosts).filter(tuner => !equals(tuner!.Id, id));
      await access.saveConfiguration(configuration);
      const safeId = guidFileId(id);
      if (safeId) {
        const targets = removed.length
          ? removed.map(tuner => this.#tuners().find(provider => equals(provider.type, tuner?.Type))).filter((provider): provider is NonNullable<typeof provider> => Boolean(provider))
          : this.#tuners();
        for (const provider of new Set(targets)) {
          if (!provider.deleteHostCache) continue;
          try { await provider.deleteHostCache(safeId); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (code !== 'ENOENT' && code !== 'not-found') {
              if (!isIo(error) || isUnauthorized(error)) throw error;
              this.#report(error);
            }
          }
        }
      }
      await this.refreshGuide();
    });
  }

  async #discover(provider: LiveTvTunerProvider, options?: TunerRequest): Promise<readonly TunerHostInfo[]> {
    try { return await provider.discoverDevices(3000, options); }
    catch (error) { this.#report(error); return []; }
  }

  discoverTuners(newDevicesOnly = false) {
    return this.#run(false, async (access: SourceRead) => {
      const configured = new Set(sequence((await access.getConfiguration())!.TunerHosts)
        .filter(tuner => !blank(tuner!.DeviceId)).map(tuner => ordinalIgnoreCaseKey(tuner!.DeviceId!)));
      const result = [];
      for (const provider of this.#tuners()) for (const tuner of await this.#discover(provider)) {
        if (!newDevicesOnly || tuner.DeviceId == null || !configured.has(ordinalIgnoreCaseKey(tuner.DeviceId))) result.push(tuner);
      }
      return result;
    });
  }

  scanForTunerDeviceChanges({ signal }: TunerRequest = {}) {
    return this.#run(true, async (access: SourceMutation) => {
      for (const provider of this.#tuners()) {
        const discovered = await this.#discover(provider, { signal });
        const configured = sequence((await access.getConfiguration())!.TunerHosts).filter(tuner => equals(tuner!.Type, provider.type));
        for (const device of discovered) {
          const existing = configured.find(tuner => equals(tuner!.DeviceId, device.DeviceId));
          if (existing && !equals(device.Url, existing.Url)) {
            existing.Url = device.Url;
            const info = cloneTuner(existing);
            if (provider.validate) await provider.validate(info);
            const configuration = (await access.getConfiguration())!;
            const index = sequence(configuration.TunerHosts).findIndex(tuner => equals(tuner!.Id, info.Id));
            if (index === -1 || blank(info.Id)) { info.Id = this.newId(); configuration.TunerHosts = [...configuration.TunerHosts!, info]; }
            else configuration.TunerHosts![index] = info;
            await access.saveConfiguration(configuration); await this.refreshGuide();
          }
        }
      }
    });
  }

  saveListingProvider(info: LiveTvListingsConfiguration | null | undefined,
    { validateLogin = false, validateListings = false, check }: { validateLogin?: boolean; validateListings?: boolean; check?: LiveTvCheck } = {}) {
    return this.#edit(check, async (access: SourceMutation) => {
      if (info == null) throw libraryError(400, "Value cannot be null. (Parameter 'info')");
      await this.#provider(info.Type).validate(info, validateLogin, validateListings);
      const configuration = (await access.getConfiguration())!;
      const index = sequence(configuration.ListingProviders).findIndex(provider => equals(provider!.Id, info.Id));
      const previous = blank(info.Id) ? null : configuration.ListingProviders![index];
      if (index === -1 || blank(info.Id)) { info.Id = this.newId(); configuration.ListingProviders = [...configuration.ListingProviders!, info]; }
      else configuration.ListingProviders![index] = info;
      await access.saveConfiguration(configuration);
      if (previous && (previous.Id !== info.Id || !equals(previous.Type, info.Type))) await this.#invalidate(previous.Id, previous.Type);
      await this.#invalidate(info.Id, info.Type);
      await this.refreshGuide();
      return info;
    });
  }

  async #invalidate(id: Text, type?: Text) {
    if (id == null) throw libraryError(400, 'Value cannot be null.');
    this.#epgChannels.delete(ordinalIgnoreCaseKey(id));
    const providers = type
      ? this.plugins.entries('listings').filter(entry => equals(entry.type, type))
      : this.plugins.entries('listings');
    for (const provider of providers) {
      if (!provider.invalidateCache) continue;
      try { await provider.invalidateCache(id); }
      catch (error) { if (isIo(error) || isUnauthorized(error)) this.#report(error); else throw error; }
    }
  }

  clearListingsCache(type: Text, remove: (id: Text) => unknown) {
    return this.#run(true, async (access: SourceMutation) => {
      for (const info of sequence((await access.getConfiguration())!.ListingProviders)) {
        if (equals(info!.Type, type)) {
          await remove(info!.Id);
          if (info!.Id != null) this.#epgChannels.delete(ordinalIgnoreCaseKey(info!.Id));
        }
      }
    });
  }

  deleteListingsProvider(id: Text = null, check?: LiveTvCheck) {
    return this.#edit(check, async (access: SourceMutation) => {
      const configuration = (await access.getConfiguration())!;
      const removed = sequence(configuration.ListingProviders).filter(provider => equals(provider!.Id, id));
      configuration.ListingProviders = sequence(configuration.ListingProviders).filter(provider => !equals(provider!.Id, id));
      await access.saveConfiguration(configuration);
      if (id != null && id !== '') {
        if (removed.length) for (const info of removed) await this.#invalidate(info!.Id, info!.Type);
        else await this.#invalidate(id);
      }
      await this.refreshGuide();
    });
  }

  getLineups({ type = null, id = null, country = null, location = null }: LineupOptions = {}) {
    return this.#run(false, async (access: SourceRead) => {
      if (blank(id)) return this.#provider(type).getLineups(null, country, location);
      const info = sequence((await access.getConfiguration())!.ListingProviders).find(provider => equals(provider!.Id, id));
      if (!info) throw missing(type);
      return this.#provider(info.Type).getLineups(info, country, location);
    });
  }

  async #providers(access: SourceRead): Promise<ListingsSelection[]> {
    return sequence((await access.getConfiguration())!.ListingProviders).flatMap(info => {
      const provider = this.plugins.entries('listings').find(candidate => equals(candidate.type, info!.Type));
      return provider ? [{ info: info!, provider }] : [];
    });
  }

  artworkProvider(address: string) {
    let host: string;
    try { host = new URL(address.split('|', 1)[0]).hostname.toLowerCase().replace(/\.+$/u, ''); }
    catch { return undefined; }
    const seen = new Set<string>();
    for (const provider of this.plugins.entries('listings')) {
      const key = ordinalIgnoreCaseKey(provider.type);
      if (seen.has(key)) continue;
      seen.add(key);
      if (provider.artworkHosts?.some(name => host === name.toLowerCase() || host.endsWith('.' + name.toLowerCase()))) return provider;
    }
    return undefined;
  }

  artworkAddress(address: string) {
    const credential = this.artworkProvider(address)?.artworkCredential;
    return credential ? withoutQueryCredential(new URL(address), credential) : nativeGuideImage(address);
  }

  resolveArtwork(address: string): ArtworkDownload | undefined {
    const provider = this.artworkProvider(address);
    if (!provider?.downloadArtwork) {
      const url = nativeGuideImage(address);
      return url === address ? undefined : { url };
    }
    const credential = provider.artworkCredential;
    const url = credential ? withoutQueryCredential(new URL(address), credential) : nativeGuideImage(address);
    return { url, owner: provider, credential, read: options => this.#run(false, async (access: SourceRead) => {
      const accounts = (await this.#providers(access)).filter(entry => entry.provider === provider)
        .map(({ info }) => structuredClone(info));
      return provider.downloadArtwork!(url, accounts, options);
    }) };
  }

  async #epg(provider: LiveTvListingsProvider, info: LiveTvListingsConfiguration, enableCache: boolean, options: ListingsRequest): Promise<EpgChannels> {
    if (enableCache && info.Id == null) throw libraryError(400, 'Value cannot be null.');
    const key = info.Id == null ? null : ordinalIgnoreCaseKey(info.Id);
    const cached = enableCache ? this.#epgChannels.get(key!) : undefined;
    if (cached?.provider.deref() === provider) return cached.channels;
    const channels = epgChannels(await provider.getChannels(info, options));
    if (key === null) throw libraryError(400, 'Value cannot be null.');
    this.#epgChannels.set(key, { provider: new WeakRef(provider), channels });
    return channels;
  }

  // Only the activation that supplied this batch can opt into hash-based
  // comparison. Keep ownership outside the imported program DTOs.
  programEtagPrefix(programs: Iterable<GuideProgramInfo>) {
    const owner = this.#programOwners.get(programs)?.deref();
    if (owner && !this.#closed && this.plugins.entries('listings').some(entry => entry === owner)) return owner.programEtagPrefix;
  }

  getPrograms(channel: LiveTvTunerChannel | null | undefined, startDateUtc: ListingsDate, endDateUtc: ListingsDate,
    { signal }: ListingsRequest = {}) {
    return this.#run(false, async (access: SourceRead) => {
      if (channel == null) throw libraryError(400, "Value cannot be null. (Parameter 'channel')");
      if (this.guidePreferences && channel.Id &&
        (this.#guideSelection.get(channel) ?? (await this.guidePreferences.excluded([channel.Id], signal)).has(channel.Id))) return [];
      const providers = await this.#providers(access);
      // An explicit choice for this station takes precedence over a number or
      // name match in another lineup. Keep configured order within each group.
      if (providers.length > 1 && channel.Id) {
        const explicit = ({ info }: ListingsSelection) => Number(info.ChannelMappings?.some(
          mapping => mapping && equals(mapping.Name, channel.Id) && !blank(mapping.Value)) ?? false);
        providers.sort((left, right) => explicit(right) - explicit(left));
      }
      for (const { provider, info } of providers) {
        if (!this.#enabled(info, channel.TunerHostId)) continue;
        const selected = mappedChannel(channel, info.ChannelMappings, await this.#epg(provider, info, true, { signal }));
        if (!selected) continue;
        const programs = await provider.getPrograms(info, selected.Id!, startDateUtc, endDateUtc, { signal });
        if (!programs.length) continue;
        const batch = structuredClone(programs);
        for (const program of batch) {
          program.ChannelId = channel.Id;
          program.Id = (program.Id ?? '') + '_' + (channel.Id ?? '');
        }
        if (provider.programEtagPrefix) this.#programOwners.set(batch, new WeakRef(provider));
        return batch;
      }
      return [];
    });
  }

  addProviderMetadata(channels: readonly LiveTvTunerChannel[] | null | undefined,
    { enableCache = true, signal }: ListingsRequest & { enableCache?: boolean } = {}) {
    return this.#run(false, async (access: SourceRead) => {
      if (channels == null) throw libraryError(400, "Value cannot be null. (Parameter 'channels')");
      if (this.guidePreferences) {
        const excluded = await this.guidePreferences.excluded(channels.flatMap(row => row.Id ? [row.Id] : []), signal);
        for (const row of channels) this.#guideSelection.set(row, !!row.Id && excluded.has(row.Id));
      }
      for (const { provider, info } of await this.#providers(access)) {
        const enabledTuners = this.#enabledSet(info);
        const enabled = channels.filter(channel => !this.#guideSelection.get(channel) && this.#enabled(info, channel.TunerHostId, enabledTuners));
        if (!enabled.length) continue;
        try {
          const epg = await this.#epg(provider, info, enableCache, { signal });
          const mappings = info.ChannelMappings != null ? mappingIndex(info.ChannelMappings) : null;
          for (const channel of enabled) {
            const selected = mappedChannel(channel, info.ChannelMappings, epg, mappings);
            if (selected && !blank(selected.ImageUrl)) channel.ImageUrl = selected.ImageUrl;
          }
        } catch (error) { if (failureProperty(error, 'code') !== 'not-supported') this.#report(error); }
      }
    });
  }

  channelGuides(channels: readonly LiveTvTunerChannel[], signal?: AbortSignal) {
    return this.#run(false, async (access: SourceRead) => {
      const configuration = await access.getConfiguration();
      const names = new Map<string, string>();
      for (const host of configuration?.TunerHosts ?? []) {
        if (host?.Id) names.set(ordinalIgnoreCaseKey(host.Id), host.FriendlyName || host.Type || '');
      }
      const result = new Map<LiveTvTunerChannel, ChannelGuideSelection>();
      for (const channel of channels) result.set(channel, {
        tunerName: names.get(ordinalIgnoreCaseKey(channel.TunerHostId ?? '')) ?? '', providers: [],
        excluded: this.#guideSelection.get(channel) ?? false,
      });
      for (const { provider, info } of await this.#providers(access)) {
        if (!info.Id) continue;
        const tuners = this.#enabledSet(info);
        const enabled = channels.filter(channel => this.#enabled(info, channel.TunerHostId, tuners));
        if (!enabled.length) continue;
        for (const channel of enabled) result.get(channel)!.providers.push(info.Id);
        const mappings = mappingIndex(info.ChannelMappings ?? []);
        try {
          const epg = await this.#epg(provider, info, true, { signal });
          for (const channel of enabled) {
            const row = result.get(channel)!;
            if (row.excluded) continue;
            const selected = mappedChannel(channel, info.ChannelMappings, epg, mappings);
            if (!selected?.Id) continue;
            const value = mappings.get(ordinalIgnoreCaseKey(channel.Id ?? ''))?.Value;
            const manual = !!value && equals(value, selected.Id);
            if (!row.selected || manual && !row.selected.manual) {
              row.selected = { providerId: info.Id, listingsId: info.ListingsId || provider.name, channel: selected, manual };
            }
          }
        } catch (error) {
          signal?.throwIfAborted();
          if (failureProperty(error, 'code') !== 'not-supported') this.#report(error);
        }
      }
      return result;
    });
  }

  /** Emby's editor selects one guide for a station. Jellyfin's separate
   * provider-scoped toggle deliberately retains its native save semantics. */
  setManagedMapping(channel: LiveTvTunerChannel, providerId: string | null, stationId: string | null,
    check?: LiveTvCheck, signal?: AbortSignal) {
    return this.#run(true, async (access: SourceMutation) => {
      const baseline = structuredClone(await access.getConfiguration());
      const verify: LiveTvCheck = current => {
        signal?.throwIfAborted();
        check?.(current);
        if (!isDeepStrictEqual(current, baseline)) throw libraryError(409, 'Live TV sources have changed.');
      };
      verify(baseline);
      if (!channel.Id || !baseline?.TunerHosts?.some(host => host && equals(host.Id, channel.TunerHostId))) {
        throw libraryError(404, 'The tuner is no longer available.');
      }
      const draft = structuredClone(baseline);
      const guides = sequence(draft.ListingProviders).filter(info => info && this.#enabled(info, channel.TunerHostId));
      const target = providerId && guides.find(info => info && equals(info.Id, providerId));
      let chosen: string | undefined;
      const exclude = providerId === 'none';
      if (exclude && !this.guidePreferences) throw libraryError(503, 'Guide selection is unavailable.');
      if (!exclude && (providerId || stationId)) {
        if (!target || !stationId) throw libraryError(400, 'A guide and channel must be selected together.');
        const provider = this.#provider(target.Type);
        const epg = await this.#epg(provider, target, false, { signal });
        if (!this.plugins.entries('listings').includes(provider)) throw libraryError(409, 'The guide provider has changed.');
        chosen = epg.ids.get(ordinalIgnoreCaseKey(stationId))?.Id ?? undefined;
        if (!chosen) throw libraryError(404, 'The guide channel is no longer available.');
      }
      let changed = false;
      for (const info of guides) {
        if (!info) continue;
        const list = info.ChannelMappings ?? [];
        const current = list.filter(entry => entry && equals(entry.Name, channel.Id));
        const selected = info === target ? chosen : undefined;
        if (selected ? current.length === 1 && current[0]?.Value === selected : !current.length) continue;
        info.ChannelMappings = list.filter(entry => !entry || !equals(entry.Name, channel.Id));
        if (selected) info.ChannelMappings.push({ Name: channel.Id, Value: selected });
        changed = true;
      }
      if (changed) await access.saveConfiguration(draft, 'livetv', verify);
      else verify(await access.getConfiguration());
      const preference = await this.guidePreferences?.setExcluded(channel.Id, exclude, signal);
      if (preference) this.#guideSelection = new WeakMap();
      if (changed || preference) await this.refreshGuide();
    });
  }

  #enabledSet(info: LiveTvListingsConfiguration) {
    if (info.EnableAllTuners || info.EnabledTuners == null) return null;
    return new Set(info.EnabledTuners.map(value => value == null ? null : ordinalIgnoreCaseKey(value)));
  }

  #enabled(info: LiveTvListingsConfiguration, id: Text, enabledSet: ReadonlySet<string | null> | null = null) {
    if (info.EnableAllTuners) return true;
    if (blank(id)) throw libraryError(400, 'The tuner host identifier is required.');
    if (enabledSet) return enabledSet.has(ordinalIgnoreCaseKey(id!));
    return sequence(info.EnabledTuners).some(value => equals(value, id));
  }

  async #tunerChannels(info: LiveTvListingsConfiguration) {
    const channels: LiveTvTunerChannel[] = [];
    const enabledTuners = this.#enabledSet(info);
    for (const tuner of this.#tuners()) {
      try { channels.push(...(await tuner.getChannels(false)).filter(channel => this.#enabled(info, channel.TunerHostId, enabledTuners))); }
      catch (error) { this.#report(error); }
    }
    return channels;
  }

  getChannelMappingOptions(id: Text = null) {
    return this.#run(false, async (access: SourceRead) => {
      const info = first((await access.getConfiguration())!.ListingProviders, provider => equals(provider!.Id, id))!;
      const provider = this.#provider(info.Type);
      const tunerChannels = await this.#tunerChannels(info);
      const providerChannels = await provider.getChannels(info);
      const epg = tunerChannels.length ? epgChannels(providerChannels) : null;
      const mappings = tunerChannels.length && info.ChannelMappings != null ? mappingIndex(info.ChannelMappings) : null;
      return { TunerChannels: tunerChannels.map(channel => tunerMapping(channel, info.ChannelMappings, epg, mappings)),
        ProviderChannels: providerChannels.map(channel => ({ Name: channel.Name, Id: channel.Id })),
        Mappings: info.ChannelMappings, ProviderName: provider.name };
    });
  }

  setChannelMapping(providerId: Text, tunerChannelId: Text, providerChannelId: Text, check?: LiveTvCheck) {
    return this.#edit(check, async (access: SourceMutation) => {
      const configuration = (await access.getConfiguration())!;
      const info = first(configuration.ListingProviders, provider => equals(provider!.Id, providerId))!;
      const exists = sequence(info.ChannelMappings).some(mapping => equals(mapping!.Name, tunerChannelId) && equals(mapping!.Value, providerChannelId));
      info.ChannelMappings = sequence(info.ChannelMappings).filter(mapping => !equals(mapping!.Name, tunerChannelId));
      if (!equals(tunerChannelId, providerChannelId) && !exists) {
        info.ChannelMappings = [...info.ChannelMappings, { Name: tunerChannelId, Value: providerChannelId }];
      }
      await access.saveConfiguration(configuration);
      if (tunerChannelId && await this.guidePreferences?.setExcluded(tunerChannelId, false)) this.#guideSelection = new WeakMap();
      const channels = await this.#tunerChannels(info);
      const providerChannels = await this.#provider(info.Type).getChannels(info);
      const epg = channels.length ? epgChannels(providerChannels) : null;
      const indexed = channels.length && info.ChannelMappings != null ? mappingIndex(info.ChannelMappings) : null;
      const mappings = channels.map(channel => tunerMapping(channel, info.ChannelMappings, epg, indexed));
      await this.refreshGuide();
      return first(mappings, mapping => equals(mapping.Id, tunerChannelId));
    });
  }

  getCountries(type: string) {
    return this.#run(false, () => {
      const provider = this.plugins.entries('listings').find(entry => equals(entry.type, type));
      if (provider?.getCountries) return provider.getCountries({ signal: this.#discovery.signal });
      throw libraryError(503, 'Country discovery requires an active listings provider.');
    });
  }

  close() {
    this.#closed = true;
    this.#discovery.abort(libraryError(503, 'Live TV source management is closing.'));
    return this.#closing ??= (async () => { while (this.#operations.size) await Promise.allSettled([...this.#operations]); this.#epgChannels.clear(); })();
  }
}
