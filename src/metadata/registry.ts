import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import type { MetadataPerson, ProviderIdTarget } from './contracts.js';
import type { NativeItemEntity } from '../library/native-item-entity.js';

export interface ManagedFileContext {
  getPeople(): readonly MetadataPerson[] | PromiseLike<readonly MetadataPerson[]>;
  expandPath?(path: string): unknown;
  signal?: AbortSignal;
}
export interface ManagedFileSink { write(bytes: Uint8Array): Promise<void> }

export interface MetadataDiscoveryItem {
  Type?: string | null;
  SourceType?: string | number | null;
  EnableMediaSourceDisplay?: boolean | null;
  SupportsLocalMetadata?: boolean | null;
  IsLocked?: boolean | null;
  ExtraType?: string | number | null;
}
export interface MetadataProvider {
  id: string;
  name: string;
  kind: string;
  itemTypes: readonly string[];
  imageSource?: string | null;
  forced?: boolean;
  order?: number | null;
  defaultEnabledFor?(itemType: string, kind: 'metadata' | 'image'): boolean;
  supports?(item: MetadataDiscoveryItem): unknown;
  getExternalIdInfo?(): { Name: string; Key: string; Type: string | null };
  getExternalUrls?(item: MetadataDiscoveryItem & ProviderIdTarget, context?: Record<string, unknown>): readonly string[];
  /** A saver can format an instance-managed sidecar. The host owns the
   * destination, replacement and rollback alongside the repository write. */
  managedFileName?: string;
  writeManagedFile?(item: NativeItemEntity, sink: ManagedFileSink, context: ManagedFileContext): Promise<void>;
}
export interface MetadataExtension<Provider extends MetadataProvider = MetadataProvider> {
  id: string;
  name: string;
  enabled?: boolean;
  providers: readonly Provider[];
}
type ProviderNames = readonly (string | null)[] | null;
export interface MetadataProviderOrders {
  LocalMetadataReaderOrder?: ProviderNames;
  MetadataFetcherOrder?: ProviderNames;
  ImageFetcherOrder?: ProviderNames;
}
export interface MetadataTypeOptions extends MetadataProviderOrders {
  Type?: string | null;
  MetadataFetchers?: ProviderNames;
  ImageFetchers?: ProviderNames;
}
export interface GlobalProviderOptions extends MetadataProviderOrders {
  DisabledMetadataFetchers?: ProviderNames;
  DisabledImageFetchers?: ProviderNames;
}
export interface MetadataDiscoveryOptions<Provider extends MetadataProvider> {
  item?: MetadataDiscoveryItem;
  kind?: string | null;
  providerType?: string | null;
  libraryOptions?: MetadataProviderOrders & { TypeOptions?: readonly (MetadataTypeOptions | null)[] | null };
  globalOptions?: GlobalProviderOptions & { MetadataOptions?: readonly ((GlobalProviderOptions & { ItemType?: string | null }) | null)[] | null };
  includeDisabled?: boolean;
  forceEnableInternetMetadata?: boolean;
  imageRefreshMode?: string | null;
  isMetadataFetcherEnabled?(item: MetadataDiscoveryItem, options: MetadataTypeOptions | undefined, name: string): unknown;
  isImageFetcherEnabled?(item: MetadataDiscoveryItem, options: MetadataTypeOptions | undefined, name: string): unknown;
  onSupportError?(provider: Provider, error: unknown): unknown;
}
function nameMatches(value: string | null, name: string) {
  if (value === null) throw new TypeError("Cannot read properties of null (reading 'toLowerCase')");
  return value.toLowerCase() === name.toLowerCase();
}

export function validateMetadataExtension(plugin: MetadataExtension) {
  if (!plugin?.id || !plugin.name || !Array.isArray(plugin.providers)) throw new TypeError('A metadata plugin must declare its identity and providers.');
  const providers: readonly MetadataProvider[] = plugin.providers;
  const ids = new Set<string>();
  for (const provider of providers) {
    if (!provider.id || !provider.name || !provider.kind || !Array.isArray(provider.itemTypes)) throw new TypeError('Invalid metadata provider declaration.');
    if (provider.defaultEnabledFor !== undefined && typeof provider.defaultEnabledFor !== 'function') {
      throw new TypeError('A metadata provider default must be a function.');
    }
    if (provider.managedFileName !== undefined || provider.writeManagedFile !== undefined) {
      if (provider.kind !== 'saver' || !validManagedFileName(provider.managedFileName) || typeof provider.writeManagedFile !== 'function') {
        throw new TypeError('A managed metadata file requires a saver, a safe filename and a writer.');
      }
    }
    if (provider.kind === 'image' && provider.imageSource !== 'remote' && provider.imageSource !== 'dynamic') {
      throw new TypeError('An image provider must declare its remote or dynamic source.');
    }
    if (ids.has(provider.id)) throw new Error(`Duplicate metadata provider: ${provider.id}`);
    ids.add(provider.id);
  }
}

export function validManagedFileName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}\.[a-z0-9]{1,16}$/iu.test(name)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)\./iu.test(name);
}

export class MetadataRegistry<Provider extends MetadataProvider = MetadataProvider> {
  #plugins = new Map<string, { plugin: MetadataExtension<Provider>; isAdmitted?: () => boolean }>();
  extensions: () => readonly MetadataExtension<Provider>[];

  constructor({ extensions = () => [] }: { extensions?: () => readonly MetadataExtension<Provider>[] } = {}) { this.extensions = extensions; }

  register<Extension extends MetadataExtension<Provider>>(plugin: Extension, isAdmitted?: () => boolean) {
    validateMetadataExtension(plugin);
    if (this.#plugins.has(plugin.id)) throw new Error(`Metadata plugin already registered: ${plugin.id}`);
    this.#plugins.set(plugin.id, { plugin, isAdmitted });
    return plugin;
  }

  unregister(id: string) { this.#plugins.delete(id); }

  plugins() {
    const registered = [...this.#plugins.values()].filter(entry => entry.isAdmitted?.() !== false);
    return [...registered.map(entry => entry.plugin), ...this.extensions()];
  }

  discover({ item, kind, providerType = item?.Type, libraryOptions = {}, globalOptions = {}, includeDisabled = false, forceEnableInternetMetadata = false,
    imageRefreshMode = 'Default', isMetadataFetcherEnabled, isImageFetcherEnabled, onSupportError }: MetadataDiscoveryOptions<Provider> = {}) {
    if (!item) throw new TypeError(`Cannot read properties of ${item} (reading 'Type')`);
    const typeOptions = libraryOptions.TypeOptions?.find((options): options is MetadataTypeOptions => {
      if (options === null) throw new TypeError("Cannot read properties of null (reading 'Type')");
      return options.Type === item.Type;
    });
    const configured = globalOptions.MetadataOptions?.find(options => {
      if (options === null) throw new TypeError("Cannot read properties of null (reading 'ItemType')");
      return ordinalIgnoreCaseEquals(options.ItemType, item.Type);
    }) ?? globalOptions;
    const providers = this.plugins().flatMap((plugin) => plugin.enabled === false ? [] : plugin.providers)
      .filter(provider => (!kind || provider.kind === kind)
        && (providerType != null && provider.itemTypes.includes(providerType) || provider.itemTypes.includes('*')))
      .filter(provider => {
        if (!provider.supports) return true;
        try { return provider.supports(item); }
        catch (error) {
          if (!onSupportError) throw error;
          onSupportError(provider, error);
          return false;
        }
      });
    const orderFor = (provider: Provider) => provider.kind === 'local' ? libraryOptions.LocalMetadataReaderOrder ?? configured.LocalMetadataReaderOrder ?? []
      : provider.kind === 'image' ? typeOptions?.ImageFetcherOrder ?? configured.ImageFetcherOrder ?? []
        : provider.kind === 'remote' ? typeOptions?.MetadataFetcherOrder ?? configured.MetadataFetcherOrder ?? [] : [];
    const enabled = (capability: 'Image' | 'Metadata', name: string) => {
      if (item.Type === 'Channel') return true;
      if (item.SourceType === 'Channel') return !item.EnableMediaSourceDisplay;
      const names = typeOptions?.[`${capability}Fetchers`];
      if (typeOptions) return (names ?? []).some(entry => nameMatches(entry, name));
      return !(configured[`Disabled${capability}Fetchers`] ?? []).some(entry => ordinalIgnoreCaseEquals(entry, name));
    };
    return providers.filter((provider) => {
      if (provider.kind === 'local' && item.SupportsLocalMetadata === false) return false;
      if (includeDisabled) return true;
      if (provider.kind === 'externalId' || provider.kind === 'externalUrl' || provider.kind === 'saver') return true;
      if (provider.kind === 'image') {
        if (item.IsLocked && imageRefreshMode !== 'FullRefresh' || item.ExtraType != null && provider.imageSource === 'remote') return false;
        return isImageFetcherEnabled ? isImageFetcherEnabled(item, typeOptions, provider.name) : enabled('Image', provider.name);
      }
      if (item.IsLocked && provider.kind !== 'local' && !provider.forced) return false;
      if (forceEnableInternetMetadata || provider.kind !== 'remote') return true;
      if (item.ExtraType != null) return false;
      if (typeOptions?.MetadataFetchers?.length && !typeOptions.MetadataFetchers.some(name => nameMatches(name, provider.name))) return false;
      if (item.Type === 'MusicArtist' && !typeOptions) return true;
      return isMetadataFetcherEnabled ? isMetadataFetcherEnabled(item, typeOptions, provider.name) : enabled('Metadata', provider.name);
    }).sort((a, b) => {
      const ai = orderFor(a).indexOf(a.name); const bi = orderFor(b).indexOf(b.name);
      return (ai < 0 ? 2147483647 : ai) - (bi < 0 ? 2147483647 : bi) || (a.order ?? 50) - (b.order ?? 50);
    });
  }
}
