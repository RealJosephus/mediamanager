import { networkInterfaces } from 'node:os';
import { lookup as resolveHost } from 'node:dns/promises';
import { isIP } from 'node:net';
import { connectionAddress, createNetworkClassifier, networkAddress, networkSubnet } from '../users/network.js';
import type { NetworkSubnet } from '../users/network.js';
import { clrTrim } from '../metadata/whitespace.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import { requestNetworkInfo } from './http-request.js';
import type { NetworkRequest } from './http-request.js';
import { failureProperty } from '../core/operation-failure.js';
import type { NamedConfigurationEvent } from '../core/named-configuration-store.js';
import type { NativeNetworkConfiguration } from '../core/network-configuration.js';

export interface NetworkConfiguration {
  BaseUrl: string;
  EnableIPv4: boolean;
  EnableIPv6: boolean;
  EnableHttps: boolean;
  RequireHttps: boolean;
  InternalHttpPort: number;
  InternalHttpsPort: number;
  CertificatePath: string | null;
  CertificatePassword: string | null;
  LocalNetworkSubnets: readonly (string | null)[];
  LocalNetworkAddresses: readonly (string | null)[];
  KnownProxies: readonly (string | null)[];
  RemoteIPFilter: readonly (string | null)[];
  EnableRemoteAccess: boolean;
  IsRemoteIPFilterBlacklist: boolean;
  IgnoreVirtualInterfaces: boolean;
  VirtualInterfaceNames: readonly (string | null)[];
  PublishedServerUriBySubnet: readonly (string | null)[];
  EnablePublishedServerUriByRequest: boolean;
}

interface InterfaceAddress {
  address: string;
  prefixLength: number;
  name: string;
  index: number;
}

interface BoundInterface extends Omit<InterfaceAddress, 'prefixLength'> {
  prefixLength?: number;
  subnet: NetworkSubnet;
}

interface PublishedAddress {
  subnet: NetworkSubnet;
  replacement: string;
  internal: boolean;
  external: boolean;
}

interface NetworkServiceOptions {
  getNetworkConfiguration: () => NetworkConfiguration;
  namedConfiguration?: {
    on(name: 'updated', listener: (event: NamedConfigurationEvent) => void): unknown;
    off(name: 'updated', listener: (event: NamedConfigurationEvent) => void): unknown;
  };
  getInterfaces?: () => readonly InterfaceAddress[];
  lookup?: (host: string, options: { all: true }) => Promise<readonly { address: string }[]>;
  getApplicationHost?: () => { listenWithHttps: boolean; httpPort?: number; httpsPort?: number } | null | undefined;
  publishedUrl?: string | null;
  logger?: { error?: (error: Error) => unknown };
}

const nonempty = (value: string | null | undefined): value is string => value != null && clrTrim(value) !== '';
const familyEnabled = (address: string, configuration: NetworkConfiguration) => isIP(address) === 4 ? configuration.EnableIPv4 : configuration.EnableIPv6;
const loopback = (address: string) => networkSubnet('127.0.0.0/8')?.contains(address) || networkSubnet('::1')?.contains(address);
const linkLocal = (address: string) => networkSubnet('169.254.0.0/16')?.contains(address) || networkSubnet('fe80::/10')?.contains(address);
const formatAddress = (address: string) => isIP(address) === 6 ? '[' + address + ']' : address;
const byIndex = (a: Pick<InterfaceAddress, 'index'>, b: Pick<InterfaceAddress, 'index'>) => a.index - b.index;
const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/gu, '');
const splitHeader = (value: string | readonly string[] | undefined) => value == null ? [] : String(value).split(',').map(value => value.trim());
const hasPrefixLength = (value: string | null | undefined): value is string => typeof value === 'string' && value.includes('/');

function systemInterfaces() {
  return Object.entries(networkInterfaces()).flatMap(([name, values], index) => (values ?? []).map(value => ({
    address: value.address, prefixLength: Number(value.cidr?.split('/')[1] ?? (value.family === 'IPv4' ? 32 : 128)),
    name, index,
  })));
}

function endpointAddress(value: string) {
  const direct = connectionAddress(value);
  if (direct) return direct;
  const bracket = /^\[([^\]]+)\](?::\d+)?$/u.exec(value);
  if (bracket) return connectionAddress(bracket[1]);
  const ipv4 = /^([^:]+):\d+$/u.exec(value);
  return ipv4 ? connectionAddress(ipv4[1]) : null;
}

function hostAndPort(value: string) {
  if (value.includes('://')) return { address: value, port: null };
  try {
    const parsed = new URL('any://' + value);
    if (parsed.port) return { address: parsed.hostname.replace(/^\[|\]$/gu, ''), port: Number(parsed.port) };
  } catch { /* A host without an explicit port remains the original value. */ }
  return { address: value, port: null };
}

// NetworkManager's observable LAN, remote access and advertised-address rules.
// Listener binding remains owned by the HTTP server, rather than this service.
export class NetworkService {
  declare readonly getNetworkConfiguration: NetworkServiceOptions['getNetworkConfiguration'];
  declare readonly namedConfiguration: NetworkServiceOptions['namedConfiguration'];
  declare readonly getInterfaces: NonNullable<NetworkServiceOptions['getInterfaces']>;
  declare readonly lookup: NonNullable<NetworkServiceOptions['lookup']>;
  declare readonly getApplicationHost: NonNullable<NetworkServiceOptions['getApplicationHost']>;
  declare readonly publishedUrl: NetworkServiceOptions['publishedUrl'];
  declare readonly logger: NonNullable<NetworkServiceOptions['logger']>;
  #classifier: ReturnType<typeof createNetworkClassifier>;
  #remote: NetworkSubnet[] = [];
  #interfaces: BoundInterface[] = [];
  #published: PublishedAddress[] = [];
  #peerLookup?: { host: string; expires: number; addresses: Promise<readonly string[]> };
  #proxy: NetworkSubnet[] = [];
  #forwarded = false;
  #initialization?: Promise<void>;
  #closed = false;
  #updated: (event: NamedConfigurationEvent) => void;

  constructor({ getNetworkConfiguration, namedConfiguration, getInterfaces = systemInterfaces,
    lookup = resolveHost, getApplicationHost = () => null, publishedUrl, logger = {} }: Partial<NetworkServiceOptions> = {}) {
    if (typeof getNetworkConfiguration !== 'function' || typeof getInterfaces !== 'function'
      || typeof lookup !== 'function' || typeof getApplicationHost !== 'function') throw new TypeError('Network services require current configuration, interfaces, DNS and application host functions.');
    Object.assign(this, { getNetworkConfiguration, namedConfiguration, getInterfaces, lookup, getApplicationHost, publishedUrl, logger });
    try { this.#classifier = createNetworkClassifier(this.getNetworkConfiguration() ?? {}); }
    catch { this.#classifier = createNetworkClassifier(); }
    this.#updated = ({ key, configuration }) => {
      if (key === 'network') this.updateSettings(configuration as NativeNetworkConfiguration);
    };
  }

  initialize() {
    if (this.#closed) return Promise.reject(Object.assign(new Error('Network services are closing.'), { code: 'closed', status: 503 }));
    if (this.#initialization) return this.#initialization;
    const pending = (async () => {
      const configuration = this.getNetworkConfiguration();
      this.updateSettings(configuration);
      // ForwardedHeadersOptions is constructed from the startup configuration.
      // Replacing a named current does not rebuild this request middleware.
      if (configuration.KnownProxies.length) {
        this.#forwarded = true;
        const trusted = [networkSubnet('127.0.0.0/8'), networkSubnet('::1')];
        for (const proxy of configuration.KnownProxies) {
          const address = networkAddress(proxy);
          const subnet = address ? networkSubnet(address + '/' + (isIP(address) === 4 ? 32 : 128)) : networkSubnet(proxy);
          if (subnet) {
            if (familyEnabled(subnet.address, configuration)) trusted.push(subnet);
            continue;
          }
          if (!nonempty(proxy)) continue;
          let addresses;
          try { addresses = await this.lookup(hostAndPort(clrTrim(proxy)).address, { all: true }); }
          catch (error) {
            const code = failureProperty(error, 'code');
            if (typeof code === 'string' && ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA'].includes(code)) continue;
            throw error;
          }
          for (const { address: raw } of addresses) {
            const normalized = networkAddress(raw);
            if (!normalized || normalized === '0.0.0.0' || normalized === '::') continue;
            if (!familyEnabled(normalized, configuration)) continue;
            trusted.push(networkSubnet(normalized + '/' + (isIP(normalized) === 4 ? 32 : 128)));
          }
        }
        this.#proxy = trusted.filter(subnet => subnet !== null);
      }
      if (!this.#closed) this.namedConfiguration?.on('updated', this.#updated);
    })();
    this.#initialization = pending;
    void pending.catch(() => { if (this.#initialization === pending) this.#initialization = undefined; });
    return pending;
  }

  updateSettings(configuration: NetworkConfiguration) {
    this.#peerLookup = undefined;
    const current = this.getNetworkConfiguration();
    this.#classifier = createNetworkClassifier({ ...configuration, EnableIPv4: current.EnableIPv4, EnableIPv6: current.EnableIPv6 });
    const remote = configuration.RemoteIPFilter;
    // Native keeps the old filter when the new first entry is absent/blank.
    if (remote.length && nonempty(remote[0])) {
      const filtered = remote.filter(hasPrefixLength).map(networkSubnet).filter(subnet => subnet !== null);
      for (const value of remote.filter((entry): entry is string => typeof entry === 'string' && !hasPrefixLength(entry))) {
        const address = networkAddress(value);
        const subnet = address ? networkSubnet(address + '/' + (isIP(address) === 4 ? 32 : 128)) : null;
        if (subnet) filtered.push(subnet);
      }
      this.#remote = filtered;
    }
    let interfaces: BoundInterface[] = this.getInterfaces().flatMap(value => {
      const address = networkAddress(value.address), subnet = networkSubnet(value.address + '/' + value.prefixLength);
      return address && subnet && familyEnabled(address, current) ? [{ ...value, address, subnet }] : [];
    });
    if (!interfaces.length) {
      for (const address of [...(current.EnableIPv4 ? ['127.0.0.1'] : []), ...(current.EnableIPv6 ? ['::1'] : [])]) {
        const subnet = networkSubnet(address === '::1' ? address : '127.0.0.0/8');
        if (subnet) interfaces.push({ address, name: 'lo', index: 0, subnet });
      }
    }
    this.#interfaces = interfaces;
    const bind = configuration.LocalNetworkAddresses;
    if (bind.length && nonempty(bind[0])) {
      const addresses = new Set<string>();
      for (const value of bind) {
        if (typeof value !== 'string') continue;
        const address = networkSubnet(value)?.address;
        if (address) addresses.add(address);
        else for (const item of interfaces) if (ordinalIgnoreCaseEquals(item.name, value)) addresses.add(item.address);
      }
      interfaces = interfaces.filter(item => addresses.has(item.address));
      for (const address of ['127.0.0.1', '::1']) if (addresses.has(address) && !interfaces.some(value => value.address === address)) {
        const subnet = networkSubnet(address === '::1' ? address : '127.0.0.0/8');
        if (subnet) interfaces.push({ address, name: 'lo', index: 0, subnet });
      }
    }
    if (configuration.IgnoreVirtualInterfaces) {
      for (const raw of configuration.VirtualInterfaceNames) {
        if (typeof raw !== 'string') continue;
        const prefix = raw.replaceAll('*', '');
        if (!prefix) continue;
        for (let index = interfaces.length - 1; index >= 0; index -= 1) {
          if (ordinalIgnoreCaseEquals(interfaces[index].name.slice(0, prefix.length), prefix)) interfaces.splice(index, 1);
        }
      }
    }
    this.#interfaces = interfaces.filter((value, index, values) => familyEnabled(value.address, current)
      && values.findIndex(item => item.address === value.address) === index);
    this.#initializeOverrides(configuration);
  }

  #initializeOverrides(configuration: NetworkConfiguration) {
    const published: PublishedAddress[] = [];
    const add = (subnet: NetworkSubnet | null, replacement: string, internal = true, external = true) => {
      if (subnet) published.push({ subnet, replacement, internal, external });
    };
    if (this.publishedUrl != null && this.publishedUrl !== '') {
      add(networkSubnet('0.0.0.0/0'), this.publishedUrl); add(networkSubnet('::/0'), this.publishedUrl);
      this.#published = published; return;
    }
    for (const entry of configuration.PublishedServerUriBySubnet) {
      const separator = typeof entry === 'string' ? entry.indexOf('=') : -1;
      if (typeof entry !== 'string' || separator <= 0) { this.logger.error?.(new Error('Unable to parse bind override: ' + entry)); continue; }
      const identifier = entry.slice(0, separator), raw = entry.slice(separator + 1), replacement = clrTrim(raw);
      if (ordinalIgnoreCaseEquals(identifier, 'all')) {
        published.length = 0;
        add(networkSubnet('0.0.0.0/0'), replacement); add(networkSubnet('::/0'), replacement); break;
      }
      if (ordinalIgnoreCaseEquals(identifier, 'external')) {
        add(networkSubnet('0.0.0.0/0'), replacement, false); add(networkSubnet('::/0'), replacement, false); continue;
      }
      if (ordinalIgnoreCaseEquals(identifier, 'internal')) {
        const current = this.getNetworkConfiguration(), subnets = configuration.LocalNetworkSubnets ?? [];
        let networks = subnets.filter(value => !clrTrim(value ?? '').startsWith('!')).map(networkSubnet).filter(subnet => subnet !== null);
        if (!networks.length) networks = [...(current.EnableIPv4 ? ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] : []),
          ...(current.EnableIPv6 ? ['::1', 'fe80::/10', 'fc00::/7'] : [])].map(networkSubnet).filter(subnet => subnet !== null);
        for (const subnet of networks) add(subnet, replacement, true, false);
        continue;
      }
      const subnet = networkSubnet(identifier);
      if (subnet) add(subnet, replacement);
      else {
        const current = this.getNetworkConfiguration();
        const matches = this.#interfaces.filter(value => ordinalIgnoreCaseEquals(value.name, identifier) && familyEnabled(value.address, current)).sort(byIndex);
        if (!matches.length) this.logger.error?.(new Error('Unable to parse bind override: ' + entry));
        for (const value of matches) add(value.subnet, replacement);
      }
    }
    this.#published = published;
  }

  isInLocalNetwork(address: unknown) { return this.#classifier(address); }

  getAllBindInterfaces(individualInterfaces = false) {
    const current = this.getNetworkConfiguration(), explicit = current.LocalNetworkAddresses;
    if (individualInterfaces || explicit.length && nonempty(explicit[0]) && this.#interfaces.length) return this.#interfaces.map(value => value.address);
    if (current.EnableIPv4 && current.EnableIPv6) return ['::'];
    if (current.EnableIPv4) return ['0.0.0.0'];
    return current.EnableIPv6 ? this.#interfaces.filter(value => isIP(value.address) === 6).map(value => value.address) : [];
  }

  shouldAllowServerAccess(address: unknown) {
    if (!networkAddress(address)) throw new TypeError('A valid remote IP address is required.');
    const current = this.getNetworkConfiguration();
    if (this.isInLocalNetwork(address)) return true;
    if (!current.EnableRemoteAccess) return false;
    if (!this.#remote.length) return true;
    const matches = this.#remote.some(value => value.contains(address));
    return current.IsRemoteIPFilterBlacklist ? !matches : matches;
  }

  getBindAddress(input: unknown, { skipOverrides = false } = {}) {
    const source = input == null ? null : networkAddress(input), external = source != null && !this.isInLocalNetwork(source);
    if (source && !skipOverrides) {
      const published = this.#publishedAddress(source, external);
      if (published) return published;
    }
    const usable = this.#interfaces.length === 1 && ['0.0.0.0', '::'].includes(this.#interfaces[0].address) ? [] : this.#interfaces;
    if (source) {
      const matches = usable.filter(value => external ? !this.isInLocalNetwork(value.address) && !linkLocal(value.address) : this.isInLocalNetwork(value.address))
        .sort((a, b) => Number(b.subnet.contains(source)) - Number(a.subnet.contains(source)) || b.subnet.prefixLength - a.subnet.prefixLength || byIndex(a, b));
      if (matches.length) return { address: formatAddress(matches[0].address), port: null };
    }
    const available = this.#interfaces.filter(value => !loopback(value.address))
      .sort((a, b) => Number(this.isInLocalNetwork(b.address)) - Number(this.isInLocalNetwork(a.address)) || byIndex(a, b));
    if (!available.length) {
      const current = this.getNetworkConfiguration();
      return { address: source && isIP(source) === 6 && current.EnableIPv6 ? '::1' : current.EnableIPv4 ? '127.0.0.1' : '::1', port: null };
    }
    const match = source && (available.find(value => value.subnet.contains(source)) ?? available.find(value => isIP(value.address) === isIP(source)));
    return { address: formatAddress((match || available[0]).address), port: null };
  }

  #publishedAddress(source: string, external = !this.isInLocalNetwork(source)) {
    const matches = this.#published.filter(value => (external ? value.external : value.internal) && value.subnet.contains(source))
      .sort((a, b) => b.subnet.prefixLength - a.subnet.prefixLength);
    for (const value of matches) if (['0.0.0.0', '::'].includes(value.subnet.address)
      || this.#interfaces.some(item => value.subnet.contains(item.address))) return value.replacement ? hostAndPort(value.replacement) : null;
    return null;
  }

  getPublishedApiUrl(address: unknown) {
    if (this.publishedUrl != null && this.publishedUrl !== '') return trimSlashes(this.publishedUrl);
    const source = networkAddress(address), published = source && this.#publishedAddress(source);
    return published ? this.getLocalApiUrl(published.address, { port: published.port }) : null;
  }

  // Resolve a callback for an administrator-configured service. Only an
  // explicit override or a directly connected LAN can provide a destination.
  // Never reuse a playback client's Host or forwarded headers for this peer.
  async getPeerApiUrl(host: string, listening: (address: string) => string) {
    if (this.#closed) return null;
    const fixed = this.getPublishedApiUrl(null);
    if (fixed) return fixed;
    const literal = networkAddress(host);
    let peers: readonly string[];
    if (literal) peers = [literal];
    else {
      if (this.#peerLookup?.host !== host || this.#peerLookup.expires <= Date.now()) {
        const addresses = this.#resolvePeer(host);
        this.#peerLookup = { host, expires: Date.now() + 30000, addresses };
      }
      const lookup = this.#peerLookup;
      peers = await lookup.addresses;
      if (this.#closed || this.#peerLookup !== lookup) return null;
    }
    const targets = new Set<string>();
    for (const address of peers) {
      const published = this.getPublishedApiUrl(address);
      if (published) { targets.add(published); continue; }
      if (!this.isInLocalNetwork(address) || linkLocal(address)) return null;
      if (!familyEnabled(address, this.getNetworkConfiguration())) continue;
      const match = this.#interfaces.filter(item => item.subnet.contains(address) && this.isInLocalNetwork(item.address)
        && !linkLocal(item.address) && loopback(item.address) === loopback(address) && item.subnet.prefixLength > 0)
        .sort((a, b) => b.subnet.prefixLength - a.subnet.prefixLength || byIndex(a, b))[0];
      if (!match) return null;
      const url = URL.parse(listening(match.address));
      if (!url || networkAddress(url.hostname) !== match.address || url.port === '0') return null;
      targets.add(url.href);
    }
    return targets.size === 1 ? [...targets][0] : null;
  }

  async #resolvePeer(host: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.lookup(host, { all: true }),
        new Promise<never>((_, reject) => { timer = setTimeout(reject, 2000).unref(); }),
      ]);
      const peers = result.map(({ address }) => networkAddress(address));
      return peers.every(value => value !== null) ? peers : [];
    } catch { return []; }
    finally { clearTimeout(timer); }
  }

  getRequestInfo(request: NetworkRequest) {
    const info = requestNetworkInfo(request);
    if (!this.#forwarded) return info;
    const addresses = splitHeader(request.headers['x-forwarded-for']), schemes = splitHeader(request.headers['x-forwarded-proto']), hosts = splitHeader(request.headers['x-forwarded-host']);
    const length = Math.max(addresses.length, schemes.length, hosts.length);
    for (let index = 0; index < length; index += 1) {
      if (!this.#proxy.some(value => value.contains(info.remoteEndPoint))) break;
      const original = addresses.at(-1 - index), scheme = schemes.at(-1 - index), host = hosts.at(-1 - index);
      const address = original ? endpointAddress(original) : null;
      if (original && !address) break;
      if (address) {
        const normalized = networkAddress(address);
        info.remoteEndPoint = normalized;
        info.isLocal = info.localAddress != null && networkAddress(info.localAddress) === normalized;
      }
      // Source classification still uses the trusted address chain when a
      // proxy omits or emits invalid optional protocol or host metadata.
      if (scheme && /^https?$/iu.test(scheme)) info.scheme = scheme;
      if (host && !/[\s/\\?#@]/u.test(host) && URL.canParse(`http://${host}`)) info.host = host;
      if (!address) break;
    }
    return info;
  }

  getLocalApiUrl(host: string, { scheme, port }: { scheme?: string; port?: number | null } = {}) {
    if (/^https?:\/\//iu.test(host)) return host.replace(/\/+$/gu, '');
    const applicationHost = this.getApplicationHost();
    scheme ??= applicationHost?.listenWithHttps ? 'https' : 'http';
    const address = host.replace(/^\[|\]$/gu, ''), url = new URL(scheme + '://' + formatAddress(address));
    const value = port ?? (scheme === 'https' ? applicationHost?.httpsPort : applicationHost?.httpPort);
    if (value != null && value !== -1) url.port = String(value);
    url.pathname = this.getNetworkConfiguration().BaseUrl || '/';
    return url.href.replace(/\/+$/gu, '');
  }

  getSmartApiUrl(request: NetworkRequest, info = this.getRequestInfo(request)) {
    if (this.getNetworkConfiguration().EnablePublishedServerUriByRequest) {
      try {
        const host = new URL(info.scheme + '://' + info.host);
        return this.getLocalApiUrl(host.hostname, { scheme: info.scheme, port: host.port ? Number(host.port) : -1 });
      } catch { /* Fall back to address-based URL when the Host header is malformed. */ }
    }
    return this.getApiUrlForAddress(info.remoteEndPoint);
  }

  getApiUrlForAddress(address: unknown) {
    const published = this.getPublishedApiUrl(address);
    if (published) return published;
    const bind = this.getBindAddress(address);
    return this.getLocalApiUrl(trimSlashes(bind.address), { port: bind.port });
  }

  close() {
    this.#closed = true;
    this.namedConfiguration?.off('updated', this.#updated);
    return Promise.resolve(this.#initialization).then(() => {}, () => {});
  }
}
