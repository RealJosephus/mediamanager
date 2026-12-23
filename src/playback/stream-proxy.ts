import { randomUUID } from 'node:crypto';
import { buildSignedProxyUrl } from '@mediamanager/proxy';

import { openCredentials, sealCredentials, type Credentials } from '../storage/credentials.js';
import { connectionId, only } from '../storage/instance-settings.js';

export interface ProxyProfile {
  id: string;
  url: string;
  credentials: Credentials;
}

export interface ProxyCredentials {
  url: string;
  signingSecret: string;
  sealingSecret?: string;
}

export function validStreamUrl(url: URL) {
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
}

const keys = ['signingSecret', 'sealingSecret'];
const scope = (id: string, url: string) => ['proxy', id, url];

function proxyAddress(value: unknown) {
  const url = typeof value === 'string' && !/[?#\\\s]/u.test(value) && URL.parse(value);
  if (!url || !validStreamUrl(url)) throw new TypeError('Invalid stream proxy URL.');
  return url.href;
}

export async function saveProxy(filename: string, id: string, address: unknown, secrets: unknown, previous?: ProxyProfile) {
  connectionId(id);
  const url = proxyAddress(address);
  const credentials = await sealCredentials(filename, scope(id, url), keys, secrets, previous?.credentials, previous?.url === url);
  return { id, url, credentials };
}

export async function streamProxyProfiles(filename: string | undefined, definitions: readonly ProxyProfile[] = [], selection: unknown = 'disabled') {
  if (!Array.isArray(definitions)) throw new TypeError('Expected configured stream proxies.');
  const credentials = new Map<string, ProxyCredentials>();
  const profiles = [];
  for (const profile of definitions) {
    if (!only(profile, ['id', 'url', 'credentials'])) throw new TypeError('Invalid stream proxy.');
    const { id } = profile;
    connectionId(id);
    const url = proxyAddress(profile.url);
    if (credentials.has(id) || url !== profile.url || !only(profile.credentials, keys)) throw new TypeError('Invalid stream proxy.');
    const { signingSecret, sealingSecret } = await openCredentials(filename, scope(id, url), keys, profile.credentials as Credentials);
    if (!signingSecret || signingSecret.length < 16 || sealingSecret && sealingSecret.length < 16) {
      throw new TypeError('Invalid stream proxy key length.');
    }
    credentials.set(id, Object.freeze({ url, signingSecret, sealingSecret }));
    profiles.push({ id, url, separateKey: !!sealingSecret });
  }
  if (typeof selection !== 'string' || selection !== 'disabled' && !credentials.has(selection)) {
    throw new TypeError('Choose a configured stream proxy.');
  }
  return {
    status: { selected: selection, profiles },
    active: () => credentials.get(selection),
    async check(id: string, signal: AbortSignal) {
      const proxy = credentials.get(id);
      if (!proxy) throw new TypeError('Choose a configured stream proxy.');
      const deadline = AbortSignal.timeout(10_000);
      const combined = AbortSignal.any([signal, deadline]);
      try {
        const nonce = randomUUID();
        const url = new URL(await buildSignedProxyUrl({ proxyBaseUrl: proxy.url,
          upstreamUrl: 'https://check.mediamanager.invalid/' + nonce, mode: 'server-proxy',
          signingSecret: proxy.signingSecret, sealingSecret: proxy.sealingSecret, sealUpstreamUrl: true, ttlSeconds: 30 }));
        url.pathname = url.pathname.replace(/\/stream$/u, '/health');
        const result = await fetch(url, { signal: combined, redirect: 'manual', cache: 'no-store' });
        await result.body?.cancel();
        if (result.status === 401 || result.status === 403) return 'rejected';
        return result.status === 204 && result.headers.get('X-Stream-Check') === nonce ? 'verified' : 'invalid-response';
      } catch {
        signal.throwIfAborted();
        return deadline.aborted ? 'timeout' : 'unavailable';
      }
    },
  };
}
