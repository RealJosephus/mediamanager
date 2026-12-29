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

type LocalMatroskaMode = { mode: 'disabled' } | { mode: 'built-in' };
export type MatroskaProxySelection = LocalMatroskaMode | { mode: 'external'; profile: string };
export type MatroskaProxy = LocalMatroskaMode | { mode: 'external'; proxy: ProxyCredentials };
export type MatroskaProxyInfo = LocalMatroskaMode | { mode: 'external'; url: string };

export function matroskaProxySelection(value: unknown): MatroskaProxySelection {
  if (only(value, ['mode']) && (value.mode === 'disabled' || value.mode === 'built-in')) return { mode: value.mode };
  if (only(value, ['mode', 'profile']) && value.mode === 'external') {
    connectionId(value.profile);
    return { mode: 'external', profile: value.profile };
  }
  throw new TypeError('Choose a Matroska proxy mode and an existing profile for external delivery.');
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

export async function streamProxyProfiles(filename: string | undefined, definitions: readonly ProxyProfile[] = [], selection: unknown = 'disabled',
  matroska: MatroskaProxySelection = { mode: 'disabled' }) {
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
  const resolveMatroska = (): MatroskaProxy => {
    if (matroska.mode !== 'external') return { mode: matroska.mode };
    const proxy = credentials.get(matroska.profile);
    if (!proxy) throw new TypeError('Choose a configured Matroska proxy profile.');
    return { mode: 'external', proxy };
  };
  const selected = Object.freeze(resolveMatroska());
  return {
    status: { selected: selection, profiles },
    active: () => credentials.get(selection),
    matroska: () => selected,
    async check(id: string, signal: AbortSignal) {
      const proxy = credentials.get(id);
      if (!proxy) throw new TypeError('Choose a configured stream proxy.');
      const deadline = AbortSignal.timeout(10_000);
      const combined = AbortSignal.any([signal, deadline]);
      async function probe(target: ProxyCredentials, windows: boolean) {
        const nonce = randomUUID();
        const url = new URL(await buildSignedProxyUrl({ proxyBaseUrl: target.url,
          upstreamUrl: 'https://check.mediamanager.invalid/' + nonce, mode: 'server-proxy',
          signingSecret: target.signingSecret, sealingSecret: target.sealingSecret, sealUpstreamUrl: true, ttlSeconds: 30,
          ...windows && { keepTracks: [1, 3], mediaScope: { start: 0, end: 1023, layout: 'sparse', method: 'GET' } as const } }));
        url.pathname = url.pathname.replace(/\/stream$/u, '/health');
        const result = await fetch(url, { signal: combined, redirect: 'manual', cache: 'no-store' });
        await result.body?.cancel();
        if (result.status === 401 || result.status === 403) return 'rejected';
        return result.status === 204 && result.headers.get('X-Stream-Check') === nonce ? 'verified' : 'invalid-response';
      }
      try {
        const windows = selected.mode === 'external' && selected.proxy === proxy;
        const result = await probe(proxy, windows);
        // A legacy relay can recognize the shared keys while rejecting a
        // scoped ticket. The diagnostic retry never grants access to media.
        if (windows && result === 'rejected' && await probe(proxy, false) === 'verified') return 'incompatible';
        return result;
      } catch {
        signal.throwIfAborted();
        return deadline.aborted ? 'timeout' : 'unavailable';
      }
    },
  };
}
