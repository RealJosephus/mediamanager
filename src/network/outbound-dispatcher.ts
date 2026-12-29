import { AsyncLocalStorage } from 'node:async_hooks';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, Socket, type LookupFunction } from 'node:net';
import { Agent, buildConnector, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';
import { outboundSelector, type OutboundSettings, type ProxyEndpoint, type ProxyEnvironment } from './outbound-settings.js';
import { outboundTransport, type OutboundTransport } from './outbound-transport.js';

const active = new AsyncLocalStorage<OutboundRouting>();
let installed: ScopedDispatcher | undefined;

/** Re-enter only the originating network context for asynchronous work.
 * In particular, do not capture a request's database transaction or identity. */
export function captureOutboundScope() {
  const routing = active.getStore();
  return <T>(operation: () => T) => routing ? routing.run(operation) : operation();
}

/** Leave unrelated application clients and other server instances alone.
 * The static indirection also covers fetch captured at plugin activation. */
class ScopedDispatcher extends Agent {
  readonly previous = getGlobalDispatcher();
  owners = 0;
  override dispatch(options: Agent.DispatchOptions, handler: Dispatcher.DispatchHandler) {
    return (active.getStore()?.agent ?? this.previous).dispatch(options, handler);
  }
  [outboundTransport]() { return active.getStore()?.transport; }
}

function addresses(hostname: string, lookup?: LookupFunction | null) {
  if (!lookup) return Promise.resolve([hostname]);
  // An approved name must never be resolved a second time at the proxy.
  return new Promise<string[]>((resolve, reject) => {
    lookup(hostname, { all: true }, (error, records) => {
      if (error) return reject(error);
      const values = typeof records === 'string' ? [records] : records.map(record => record.address);
      if (!values.length || values.some(address => !isIP(address))) return reject(new Error('Invalid approved address.'));
      resolve(values);
    });
  });
}

class ProxyRejected extends Error {}

function tunnel(endpoint: ProxyEndpoint, address: string, port: number, signal: AbortSignal) {
  return new Promise<Socket>((resolve, reject) => {
    const authority = (isIP(address) === 6 ? '[' + address + ']' : address) + ':' + port;
    const send = endpoint.origin.startsWith('https:') ? httpsRequest : httpRequest;
    const req = send(endpoint.origin, {
      method: 'CONNECT', path: authority, agent: false, signal,
      headers: { Host: authority, ...(endpoint.authorization && { 'Proxy-Authorization': endpoint.authorization }) }
    });
    const failed = () => reject(new Error('Outbound proxy connection failed.'));
    const refused = (status?: number) => {
      if (status === 407) reject(new ProxyRejected('Outbound proxy authentication failed.'));
      else failed();
    };
    req.once('error', failed);
    req.once('connect', (response, socket, extra) => {
      if (response.statusCode !== 200 || extra.length || signal.aborted || !(socket instanceof Socket)) {
        socket.destroy();
        refused(response.statusCode);
        return;
      }
      resolve(socket);
    });
    req.once('response', response => { response.destroy(); refused(response.statusCode); });
    req.end();
  });
}

function connector(select: ReturnType<typeof outboundSelector>, lifetime: AbortSignal, lookup?: LookupFunction | null,
  signal?: AbortSignal | null): buildConnector.connector {
  const direct = buildConnector(lookup ? { lookup } : {});
  const tls = buildConnector({});
  return (options, callback) => {
    const hostname = options.hostname.replace(/^\[|\]$/gu, '');
    const port = Number(options.port) || (options.protocol === 'https:' ? 443 : 80);
    let proxy: ProxyEndpoint | undefined;
    try { proxy = select(options.protocol, hostname, port); }
    catch { callback(new Error('Invalid outbound proxy environment.'), null); return; }
    if (!proxy) return direct(options, callback);
    const endpoint = proxy;
    const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
    // CONNECT detaches the socket from ClientRequest. Keep cancellation
    // active until the destination handshake has handed the socket over.
    let handshake: Socket | undefined;
    let settled = false;
    const finish: buildConnector.Callback = (...result) => {
      if (settled) {
        result[1]?.destroy();
        return;
      }
      settled = true;
      deadline.removeEventListener('abort', cancel);
      if (result[0]) handshake?.destroy();
      callback(...result);
    };
    const cancel = () => finish(new Error('Outbound proxy connection cancelled.'), null);
    if (deadline.aborted) return cancel();
    deadline.addEventListener('abort', cancel, { once: true });
    const open = async () => {
      const candidates = await addresses(hostname, lookup);
      for (const address of candidates) {
        deadline.throwIfAborted();
        try { return await tunnel(endpoint, address, port, deadline); }
        catch (error) {
          // A different address can fix reachability, never proxy credentials.
          if (error instanceof ProxyRejected) throw error;
        }
      }
      throw new Error('Outbound proxy connection failed.');
    };
    void open().then(socket => {
      if (settled) {
        socket.destroy();
      } else if (options.protocol === 'https:') {
        // The tunnel goes to the approved address. SNI and certificate
        // verification still identify the original destination.
        handshake = socket;
        try { tls({ ...options, hostname, httpSocket: socket }, finish); }
        catch { finish(new Error('Outbound TLS connection failed.'), null); }
      } else {
        finish(null, socket);
      }
    }, () => finish(new Error('Outbound proxy connection failed.'), null));
  };
}

interface OutboundPolicy {
  selector: ReturnType<typeof outboundSelector>;
  agent: Agent;
  requests: number;
}

export class OutboundRouting {
  #owner: ScopedDispatcher;
  #lifetime = new AbortController();
  #retiring = new Set<Agent>();
  #policy: OutboundPolicy;
  // Plugin scopes re-enter the owner routing context. Keep the individual
  // request's generation separate so a nested SDK call sees the same policy.
  #request = new AsyncLocalStorage<{ policy?: OutboundPolicy }>();
  get #current() { return this.#request.getStore()?.policy ?? this.#policy; }
  readonly transport: OutboundTransport = Object.freeze({
    pinned: (lookup: LookupFunction, signal?: AbortSignal | null) =>
      new Agent({ connect: connector(this.#current.selector, this.#lifetime.signal, lookup, signal) }),
    connection: (url: URL, lookup?: LookupFunction | null, signal?: AbortSignal) => {
      const { protocol, host, port } = url;
      const hostname = url.hostname.replace(/^\[|\]$/gu, '');
      const { selector } = this.#current;
      if (!selector(protocol, hostname, Number(port) || (protocol === 'https:' ? 443 : 80))) return;
      const connect = connector(selector, this.#lifetime.signal, lookup, signal);
      const create: NonNullable<ReturnType<OutboundTransport['connection']>> = (_options, done) => {
        connect({ protocol, host, hostname, port }, (error, socket) => {
          // Node ignores the stream on a failed asynchronous connection.
          if (error) done(error, new Socket().destroy());
          else done(null, socket);
        });
        return undefined;
      };
      return create;
    }
  });

  constructor(settings: OutboundSettings, environment: ProxyEnvironment) {
    this.#policy = this.#createPolicy(settings, environment);
    if (!installed) {
      installed = new ScopedDispatcher();
      setGlobalDispatcher(installed);
    }
    this.#owner = installed;
    this.#owner.owners++;
  }

  #createPolicy(settings: OutboundSettings, environment: ProxyEnvironment): OutboundPolicy {
    const selector = outboundSelector(settings, environment);
    return { selector, agent: new Agent({ connect: connector(selector, this.#lifetime.signal) }), requests: 0 };
  }

  get agent() { return this.#current.agent; }
  run<T>(operation: () => T) { return active.run(this, operation); }

  async runRequest<T>(operation: () => Promise<T>) {
    const policy = this.#policy;
    const scope: { policy?: OutboundPolicy } = { policy };
    policy.requests++;
    try { return await this.run(() => this.#request.run(scope, operation)); }
    finally {
      // Detached tasks that outlive the response must follow later edits.
      scope.policy = undefined;
      if (--policy.requests === 0 && policy !== this.#policy) this.#drain(policy.agent);
    }
  }

  #drain(agent: Agent) {
    if (this.#lifetime.signal.aborted) return;
    void agent.close().catch(() => {}).finally(() => this.#retiring.delete(agent));
  }

  replace(settings: OutboundSettings, environment: ProxyEnvironment) {
    const previous = this.#policy;
    this.#policy = this.#createPolicy(settings, environment);
    this.#retiring.add(previous.agent);
    // A redirect or freshly issued storage URL can still need another
    // connection from the same IP after the administrator switches routes.
    if (!previous.requests) this.#drain(previous.agent);
  }

  async close() {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort();
    this.#request.disable();
    if (--this.#owner.owners === 0) {
      if (getGlobalDispatcher() === this.#owner) setGlobalDispatcher(this.#owner.previous);
      installed = undefined;
      await this.#owner.close();
    }
    await Promise.all([this.#policy.agent, ...this.#retiring].map(agent => agent.destroy()));
  }
}
