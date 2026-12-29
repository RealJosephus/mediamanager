import { randomBytes } from 'node:crypto';
import type { BinaryRequest, BinaryResult } from '../http/binary-result.js';
import { httpError } from '../http/binding.js';
import type { StorageStreamSource } from '../storage/contracts.js';
import { validStreamUrl, type MatroskaProxy, type ProxyCredentials } from './stream-proxy.js';

export const matroskaRelayPath = '/Playback/Matroska/Window';
export const windowLifetimeSeconds = 30;
const header = 'x-mediamanager-window';

interface Grant {
  method: 'GET' | 'HEAD';
  range: string;
  ifRange?: string;
  read: BinaryResult<Promise<void>>;
}

interface PendingGrant extends Grant {
  proxy: ProxyCredentials;
  url: string;
  expiresAt: number;
  timeout: NodeJS.Timeout;
}

// The reverse read has no user token, file identifier, public file URL or
// caller-selected path. Its sealed header grants one read already authorized
// by PlaybackService. Dropping the entry also drops the storage reference.
export class MatroskaRelay {
  #pending = new Map<string, PendingGrant>();
  #published?: () => string | null;
  #selection?: () => MatroskaProxy;
  #closed = false;

  constructor(published?: () => string | null, selection?: () => MatroskaProxy) {
    this.#published = published;
    this.#selection = selection;
  }

  #url() {
    const base = this.#published?.();
    if (!base || /[?#\\\s]/u.test(base)) return;
    const url = URL.parse(base);
    if (!url || !validStreamUrl(url)) return;
    url.pathname = url.pathname.replace(/\/+$/u, '') + matroskaRelayPath;
    return url.href;
  }

  #active(proxy: ProxyCredentials) {
    const current = this.#selection?.();
    return current?.mode === 'external' && current.proxy.url === proxy.url
      && current.proxy.signingSecret === proxy.signingSecret && current.proxy.sealingSecret === proxy.sealingSecret;
  }

  issue(proxy: ProxyCredentials, grant: Grant): StorageStreamSource | undefined {
    if (this.#closed || this.#pending.size >= 2048 || !this.#active(proxy)) return;
    const url = this.#url();
    if (!url) return;
    const token = randomBytes(32).toString('base64url');
    const lifetime = windowLifetimeSeconds * 1000;
    const expiresAt = Date.now() + lifetime;
    const timeout = setTimeout(() => this.#pending.delete(token), lifetime).unref();
    this.#pending.set(token, { ...grant, proxy, url, expiresAt, timeout });
    return { url, headers: { [header]: token }, expiresAt, redirectAllowed: false };
  }

  redeem(request: BinaryRequest) {
    const token = request.headers[header];
    const grant = typeof token === 'string' ? this.#pending.get(token) : undefined;
    if (!grant || typeof token !== 'string' || request.method !== grant.method || request.headers.range !== grant.range
      || [header, 'range', 'if-range'].some(name => (request.headersDistinct?.[name]?.length ?? 0) > 1)
      || request.headers['if-range'] !== grant.ifRange || grant.expiresAt <= Date.now()) {
      throw httpError(404, 'Window unavailable.');
    }
    this.#pending.delete(token);
    clearTimeout(grant.timeout);
    if (!this.#active(grant.proxy) || this.#url() !== grant.url) throw httpError(404, 'Window unavailable.');
    return grant.read;
  }

  close() {
    this.#closed = true;
    for (const grant of this.#pending.values()) clearTimeout(grant.timeout);
    this.#pending.clear();
  }
}
