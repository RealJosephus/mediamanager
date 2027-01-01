import { createServer as createHttpServer, validateHeaderValue } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingMessage, RequestListener, Server as HttpServer, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Server as HttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs/promises';
import { clrTrim } from '../metadata/whitespace.js';
import { loadServerCertificate } from './certificate.js';
import type { CertificateDiagnostic, CertificateFileSystem } from './certificate.js';
import type { NetworkConfiguration, NetworkService } from './network-service.js';
import type { NetworkRequest, RequestNetworkInfo } from './http-request.js';
import { failureProperty } from '../core/operation-failure.js';

type Scheme = 'http' | 'https';
type ListenerServer = HttpServer | HttpsServer;
type ConfigurationListener = () => Promise<void>;

interface ConfigurationEvents {
  on(name: 'updated', listener: ConfigurationListener): unknown;
  off(name: 'updated', listener: ConfigurationListener): unknown;
}

interface ListenerSpecification {
  scheme: Scheme;
  address: string;
  port?: number;
  ipv6Only?: boolean;
  optional?: boolean;
}

interface Listener extends ListenerSpecification {
  family?: string;
  server: ListenerServer;
  bound: boolean;
  closed: Promise<void>;
  starting: RequestListener;
  releaseUpgrades(): void;
}

export type BoundListener = Pick<Listener, 'scheme' | 'address' | 'port' | 'family' | 'server' | 'bound'>;
type ListenerDiagnostic = { phase: 'listener'; scheme: Scheme; address: string; port?: number };

interface NetworkHostOptions {
  network: Pick<NetworkService, 'getBindAddress' | 'getAllBindInterfaces' | 'getLocalApiUrl'>;
  getNetworkConfiguration: () => NetworkConfiguration;
  getSystemConfiguration: () => { IsPortAuthorized?: boolean };
  configurationStore?: ConfigurationEvents & { saveConfiguration(): unknown };
  namedConfiguration?: ConfigurationEvents;
  fileSystem?: CertificateFileSystem;
  onError?: (error: unknown, diagnostic: CertificateDiagnostic | ListenerDiagnostic) => unknown;
  fallbackUrl?: string;
}

interface NetworkApplication {
  handler: RequestListener;
  webSockets?: {
    attach(server: ListenerServer): unknown;
    detach(server: ListenerServer): unknown;
  };
}

const closed = () => Object.assign(new Error('The network host is closing.'), { code: 'closed', status: 503 });
function unavailable(response: ServerResponse) {
  response.writeHead(503, { Connection: 'close', 'Cache-Control': 'no-store', 'Retry-After': '1' });
  response.end();
}
const nonempty = (value: string | null | undefined): value is string => value != null && clrTrim(value) !== '';
const absent = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG', 'ELOOP', 'EIO', 'ENODEV', 'ENXIO', 'ERR_INVALID_ARG_VALUE']);
const combined = (errors: readonly unknown[], message: string) => errors.length === 1
  ? errors[0] : new AggregateError(errors, message, { cause: errors[0] });

// Until the application attaches, sockets belong only to the reservation.
// A committed restore rereads configuration and rebuilds all services. The
// transport can survive that reload without retaining any session or handler.
function reservation() {
  return {
    controller: new AbortController(),
    listeners: [] as Listener[],
    sockets: new Set<Socket>(),
    upgrades: new Set<Duplex>(),
    preflights: new Map<ServerResponse, (handler: RequestListener) => void>(),
    errors: [] as unknown[],
  };
}

// AppHost captures ports and certificate material once. Current configuration
// continues to control advertised URLs and restart checks, never live rebinds.
export class NetworkHost {
  declare readonly network: NetworkHostOptions['network'];
  declare readonly getNetworkConfiguration: NetworkHostOptions['getNetworkConfiguration'];
  declare readonly getSystemConfiguration: NetworkHostOptions['getSystemConfiguration'];
  #configurationStore: NetworkHostOptions['configurationStore'];
  declare readonly namedConfiguration: NetworkHostOptions['namedConfiguration'];
  declare readonly fileSystem: CertificateFileSystem;
  declare readonly onError: NonNullable<NetworkHostOptions['onError']>;
  declare readonly fallbackUrl: string;
  #controller = new AbortController();
  #initializing?: Promise<void>;
  #binding?: Promise<BoundListener[]>;
  #starting?: Promise<BoundListener[]>;
  #closing?: Promise<void>;
  #closed = false;
  #httpPort?: number;
  #httpsPort?: number;
  #certificatePath?: string | null;
  #certificate?: Awaited<ReturnType<typeof loadServerCertificate>>;
  #baseUrl?: string;
  #redirectHttps = false;
  #pendingRestart = false;
  #startupComplete = false;
  #ports = reservation();
  #specifications?: ListenerSpecification[];
  get #listeners() { return this.#ports.listeners; }
  #updated: ConfigurationListener;
  #observing = false;

  constructor({ network, getNetworkConfiguration, getSystemConfiguration, configurationStore, namedConfiguration,
    fileSystem = fs, onError = () => {}, fallbackUrl = 'http://localhost:5000' }: NetworkHostOptions) {
    if (!network || typeof getNetworkConfiguration !== 'function' || typeof getSystemConfiguration !== 'function') {
      throw new TypeError('A network host requires the network and current configuration owners.');
    }
    this.#configurationStore = configurationStore;
    Object.assign(this, { network, getNetworkConfiguration, getSystemConfiguration, namedConfiguration, fileSystem, onError, fallbackUrl });
    this.#updated = () => this.#configurationUpdated();
  }

  get signal(): AbortSignal { return this.#controller.signal; }
  get httpPort() { return this.#httpPort; }
  get httpsPort() { return this.#httpsPort; }
  get baseUrl() { return this.#baseUrl; }
  get listenWithHttps() { return this.#certificate != null && this.getNetworkConfiguration().EnableHttps; }
  get hasPendingRestart() { return this.#pendingRestart; }
  get coreStartupHasCompleted() { return this.#startupComplete; }
  get listeners(): BoundListener[] {
    return this.#listeners.map(({ scheme, address, port, family, server, bound }) => ({ scheme, address, port, family, server, bound }));
  }

  getListeningApiUrl(address = this.network.getBindAddress(null, { skipOverrides: true }).address) {
    const preferredScheme = this.#redirectHttps || this.listenWithHttps ? 'https' : 'http';
    const listening = this.#listeners.filter(entry => entry.server.listening);
    const preferred = listening.filter(entry => entry.scheme === preferredScheme);
    const candidates = preferred.length ? preferred : listening;
    const host = address.replace(/^\[|\]$/gu, '');
    const ipv6 = host.includes(':');
    const listener = candidates.find(entry => entry.address === host)
      ?? candidates.find(entry => entry.address === '::' && (ipv6 || !entry.ipv6Only) || entry.address === '0.0.0.0' && !ipv6)
      ?? candidates[0];
    let target = host;
    if (listener?.address === '::') {
      if (listener.ipv6Only && !ipv6) target = '::1';
    } else if (listener?.address === '0.0.0.0') {
      if (ipv6) target = '127.0.0.1';
    } else if (listener) target = listener.address;
    return this.network.getLocalApiUrl(target, { scheme: listener?.scheme ?? preferredScheme, port: listener?.port });
  }

  initialize() {
    if (this.#closed) return Promise.reject(closed());
    return this.#initializing ??= (async () => {
      const current = this.getNetworkConfiguration();
      this.#httpPort = current.InternalHttpPort;
      this.#httpsPort = current.InternalHttpsPort;
      if (this.#httpPort === this.#httpsPort) { this.#httpPort = 8096; this.#httpsPort = 8920; }
      this.#certificatePath = current.CertificatePath;
      this.#certificate = await loadServerCertificate({ filename: this.#certificatePath, password: current.CertificatePassword,
        fileSystem: this.fileSystem, signal: this.signal, onError: this.onError });
      this.signal.throwIfAborted();
      this.#baseUrl = current.BaseUrl;
      this.#redirectHttps = Boolean(current.RequireHttps && this.listenWithHttps);
    })();
  }

  httpsRedirect(request: Pick<NetworkRequest, 'url'>, info: Pick<RequestNetworkInfo, 'scheme' | 'host'>) {
    if (!this.#redirectHttps || info.scheme.toLowerCase() === 'https') return null;
    let target, destination;
    try {
      target = new URL('https://' + info.host);
      target.port = this.#httpsPort === 443 ? '' : String(this.#httpsPort);
      // Redirect preserves the encoded origin-form path and query, including a
      // captured Map prefix. Forwarded scheme/host were processed by the caller.
      if (request.url?.startsWith('/')) destination = target.origin + request.url;
      else {
        const source = new URL(String(request.url), target);
        destination = target.origin + source.pathname + source.search;
      }
      validateHeaderValue('Location', destination);
    } catch (error) {
      throw Object.assign(new TypeError('Invalid redirect target.', { cause: error }), { status: 400, statusCode: 400 });
    }
    return destination;
  }

  // Hold the real sockets across initialization. A probe that closes and
  // rebinds would still let another process claim the port during startup.
  reserve(previous?: NetworkHost) {
    if (this.#closed) return Promise.reject(closed());
    return this.#binding ??= this.#bind(previous);
  }

  start(application: NetworkApplication, configurationStore = this.#configurationStore) {
    if (this.#closed) return Promise.reject(closed());
    if (typeof application?.handler !== 'function') return Promise.reject(new TypeError('An application request handler is required.'));
    return this.#starting ??= this.#start(application, configurationStore);
  }

  async #start(application: NetworkApplication, configurationStore: NetworkHostOptions['configurationStore']) {
    await this.reserve();
    this.signal.throwIfAborted();
    const attached: ListenerServer[] = [];
    try {
      for (const { server, starting } of this.#listeners) {
        application.webSockets?.attach(server);
        attached.push(server);
        server.off('request', starting);
        server.on('request', application.handler);
      }
      this.#configurationStore = configurationStore;
      this.#observing = true;
      this.#configurationStore?.on('updated', this.#updated);
      this.namedConfiguration?.on('updated', this.#updated);
      for (const accept of this.#ports.preflights.values()) accept(application.handler);
      for (const listener of this.#listeners) listener.releaseUpgrades();
      return this.listeners;
    } catch (error) {
      this.detachConfiguration();
      for (const server of attached) application.webSockets?.detach(server);
      return this.#rollback(error);
    }
  }

  async #bind(previous?: NetworkHost) {
    try {
      await this.initialize();
      this.signal.throwIfAborted();
      if (this.#baseUrl && this.#baseUrl.endsWith('/')) throw Object.assign(new TypeError('The application path prefix must not end with a slash.'), { code: 'invalid-application-path' });
      const current = this.getNetworkConfiguration();
      const ipv6Only = current.EnableIPv6 && !current.EnableIPv4;
      const addresses = ipv6Only && !nonempty(current.LocalNetworkAddresses?.[0]) ? ['::'] : this.network.getAllBindInterfaces();
      const specifications = addresses.flatMap<ListenerSpecification>(address => [
        { scheme: 'http', address, port: this.#httpPort, ipv6Only },
        ...(this.listenWithHttps ? [{ scheme: 'https' as const, address, port: this.#httpsPort, ipv6Only }] : []),
      ]);
      if (!specifications.length) {
        const fallback = new URL(this.fallbackUrl);
        if (fallback.protocol !== 'http:' || fallback.pathname !== '/' || fallback.search || fallback.hash) throw new TypeError('An HTTP listener fallback origin is required.');
        const port = fallback.port ? Number(fallback.port) : 80;
        if (fallback.hostname === 'localhost') {
          if (port === 0) throw Object.assign(new Error('A dynamic localhost listener must select an explicit loopback address.'), { code: 'invalid-listener-address' });
          specifications.push({ scheme: 'http', address: '127.0.0.1', port, optional: true }, { scheme: 'http', address: '::1', port, optional: true });
        } else specifications.push({ scheme: 'http', address: fallback.hostname.replace(/^\[|\]$/gu, ''), port });
      }
      this.#specifications = specifications;
      if (previous) {
        if (previous === this || previous.#starting || previous.#closed || !previous.#binding)
          throw new Error('Only a reserved listener can be transferred during restore.');
        await previous.#binding;
        this.signal.throwIfAborted();
        if (previous.#starting || previous.#closed) throw new Error('The previous listener is no longer reserved.');
        const same = previous.#baseUrl === this.#baseUrl && previous.#redirectHttps === this.#redirectHttps &&
          isDeepStrictEqual(previous.#certificate, this.#certificate) && isDeepStrictEqual(previous.#specifications, specifications) &&
          !previous.#ports.errors.length && previous.#listeners.every(listener => listener.server.listening);
        if (same) {
          this.#ports = previous.#ports;
          previous.#ports = reservation();
        }
        await previous.close();
        this.signal.throwIfAborted();
        if (same) return this.listeners;
      }
      const unavailable: unknown[] = [];
      for (const specification of specifications) {
        this.signal.throwIfAborted();
        try { await this.#listen(specification); }
        catch (error) {
          if (!specification.optional || failureProperty(error, 'code') === 'EADDRINUSE' || this.signal.aborted) throw error;
          unavailable.push(error);
        }
      }
      if (!this.#listeners.some(entry => entry.server.listening)) throw combined(unavailable, 'No localhost listener could start.');
      this.signal.throwIfAborted();
      return this.listeners;
    } catch (error) {
      return this.#rollback(error);
    }
  }

  async #rollback(error: unknown): Promise<never> {
    this.#closed = true;
    this.#controller.abort(error);
    this.#ports.controller.abort(error);
    for (const socket of this.#ports.upgrades) socket.destroy();
    try { await this.#closeListeners(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Network startup and listener rollback failed.', { cause: error }); }
    throw error;
  }

  async #listen(specification: ListenerSpecification) {
    const ports = this.#ports, onError = this.onError;
    // A restore can replace CorsHosts. A browser cannot read even a startup
    // response if its preflight is answered by the bare port reservation.
    // Only keep bodyless preflights, and let the new application decide.
    const starting: RequestListener = (request, response) => {
      const { headers } = request;
      if (request.method !== 'OPTIONS' || !headers.origin || !headers['access-control-request-method'] ||
          headers['transfer-encoding'] !== undefined || (headers['content-length'] ?? '0') !== '0' ||
          ports.controller.signal.aborted || ports.preflights.size >= 32) return unavailable(response);
      const remove = () => {
        clearTimeout(timeout);
        ports.preflights.delete(response);
        response.off('close', remove);
      };
      const timeout = setTimeout(() => {
        remove();
        if (!response.destroyed) unavailable(response);
      }, 15000).unref();
      response.once('close', remove);
      ports.preflights.set(response, handler => {
        remove();
        if (response.destroyed || request.socket.destroyed) return;
        if (ports.controller.signal.aborted) { response.destroy(); return; }
        handler(request, response);
      });
    };
    const server = specification.scheme === 'https'
      ? createHttpsServer(this.#certificate ?? {}, starting) : createHttpServer(starting);
    // A reconnect can arrive after a production restart reserves its port
    // but before auth and session services exist. Preserve a bounded number
    // of handshakes and submit each to the normal upgrade handler exactly once.
    const pending = new Set<() => void>();
    const defer = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (ports.controller.signal.aborted || request.headers.upgrade?.toLowerCase() !== 'websocket' ||
          ports.upgrades.size >= 32 || head.length > 65536) { socket.destroy(); return; }
      ports.upgrades.add(socket);
      const timeout = setTimeout(() => socket.destroy(), 15000).unref();
      const remove = () => {
        clearTimeout(timeout);
        pending.delete(release);
        ports.upgrades.delete(socket);
        socket.off('close', remove);
        socket.off('error', abort);
      };
      const abort = () => { socket.destroy(); };
      const release = () => {
        remove();
        if (socket.destroyed) return;
        if (ports.controller.signal.aborted || !server.emit('upgrade', request, socket, head)) socket.destroy();
      };
      socket.once('close', remove);
      socket.on('error', abort);
      pending.add(release);
    };
    server.on('upgrade', defer);
    const entry: Listener = { ...specification, server, starting, bound: false, closed: new Promise<void>(resolve => server.once('close', resolve)),
      releaseUpgrades() {
        server.off('upgrade', defer);
        for (const release of pending) release();
      } };
    this.#listeners.push(entry);
    server.on('connection', socket => { ports.sockets.add(socket); socket.once('close', () => ports.sockets.delete(socket)); });
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: unknown) => { server.off('listening', listening); this.signal.removeEventListener('abort', aborted); reject(error); };
        const listening = () => { entry.bound = true; Object.assign(entry, server.address()); server.off('error', failed); this.signal.removeEventListener('abort', aborted); resolve(); };
        const aborted = () => failed(this.signal.reason);
        server.once('error', failed).once('listening', listening);
        this.signal.addEventListener('abort', aborted, { once: true });
        try { this.signal.throwIfAborted(); server.listen({ host: specification.address, port: specification.port,
          ipv6Only: specification.ipv6Only === true || specification.address !== '::', signal: ports.controller.signal }); }
        catch (error) { server.off('error', failed); failed(error); }
      });
      server.on('error', error => {
        ports.errors.push(error);
        try { void Promise.resolve(onError(error, { phase: 'listener', scheme: entry.scheme, address: entry.address, port: entry.port })).catch(failure => ports.errors.push(failure)); }
        catch (failure) { ports.errors.push(failure); }
      });
    } catch (error) {
      if (specification.optional) {
        const index = this.#listeners.indexOf(entry);
        if (index >= 0) this.#listeners.splice(index, 1);
      }
      throw error;
    }
  }

  completeStartup() { this.signal.throwIfAborted(); this.#startupComplete = true; }

  async #configurationUpdated() {
    const network = this.getNetworkConfiguration(), system = this.getSystemConfiguration();
    let restart = false;
    if (this.#httpPort !== 0 && this.#httpsPort !== 0
      && (network.InternalHttpPort !== this.#httpPort || network.InternalHttpsPort !== this.#httpsPort) && system.IsPortAuthorized) {
      system.IsPortAuthorized = false;
      await this.#configurationStore?.saveConfiguration();
      // ApplicationHost persists the port change first, but publishes the
      // restart notification only after the certificate check succeeds.
      restart = true;
    }
    if (nonempty(network.CertificatePath) && network.CertificatePath !== this.#certificatePath) {
      let exists = false, cause: unknown;
      try { exists = (await this.fileSystem.stat(network.CertificatePath)).isFile(); }
      catch (error) {
        const code = failureProperty(error, 'code');
        if (typeof code !== 'string' || !absent.has(code)) throw error;
        cause = error;
      }
      if (!exists) throw Object.assign(new Error(`Certificate file '${network.CertificatePath}' does not exist.`, cause ? { cause } : undefined), { code: 'ENOENT', status: 404 });
      restart = true;
    }
    if (restart) this.#pendingRestart = true;
  }

  beginClose() {
    this.#closed = true;
    this.#controller.abort(closed());
    this.#ports.controller.abort(closed());
    for (const socket of this.#ports.upgrades) socket.destroy();
    for (const response of this.#ports.preflights.keys()) response.destroy();
  }

  detachConfiguration() {
    if (!this.#observing) return;
    this.#configurationStore?.off('updated', this.#updated);
    this.namedConfiguration?.off('updated', this.#updated);
    this.#observing = false;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.beginClose();
    return this.#closing = (async () => {
      await Promise.allSettled([this.#initializing, this.#binding, this.#starting]);
      this.detachConfiguration();
      await this.#closeListeners();
      if (this.#ports.errors.length) throw combined(this.#ports.errors, 'The network listener failed.');
    })();
  }

  async #closeListeners() {
    const errors: unknown[] = [];
    const socketsClosed = [...this.#ports.sockets].map(socket => new Promise<void>(resolve => {
      if (socket.closed) resolve(); else socket.once('close', resolve);
      socket.destroy();
    }));
    for (const entry of this.#listeners) {
      try {
        entry.server.closeAllConnections();
        if (entry.server.listening) await new Promise<void>((resolve, reject) => entry.server.close(error => error ? reject(error) : resolve()));
        if (entry.bound) await entry.closed;
      } catch (error) { errors.push(error); }
    }
    await Promise.all(socketsClosed);
    if (errors.length) throw combined(errors, 'Network listeners could not close.');
  }
}
