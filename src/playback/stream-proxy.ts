import { randomUUID } from 'node:crypto';
import { buildSignedProxyUrl } from '@mediamanager/proxy';

type Environment = Readonly<Record<string, string | undefined>>;
const prefix = 'MEDIAMANAGER_STREAM_PROXY_';
export interface ProxyCredentials {
  url: string;
  signingSecret: string;
  sealingSecret?: string;
}

export function validStreamUrl(url: URL) {
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
}

export function readStreamProxy(environment: Environment, namespace = prefix): ProxyCredentials | undefined {
  const url = environment[namespace + 'URL'];
  if (!url) return;
  const address = URL.parse(url);
  const signingSecret = environment[namespace + 'SIGNING_SECRET'];
  const sealingSecret = environment[namespace + 'SEALING_SECRET'] || undefined;
  if (!address || !validStreamUrl(address) || /[?#]/u.test(address.href)
    || !signingSecret || signingSecret.length < 16 || sealingSecret && sealingSecret.length < 16) {
    throw new TypeError('Invalid stream proxy URL or signing/sealing secret.');
  }
  return { url: address.href, signingSecret, sealingSecret };
}

// Keep each approved endpoint paired with its own keys. Only the identifier
// is persisted, so a storage edit cannot direct credentials to a different host.
export function streamProxyProfiles(environment: Environment, selection: unknown) {
  const names = Object.keys(environment).flatMap(name => {
    const match = /^MEDIAMANAGER_STREAM_PROXY_([A-Z][A-Z0-9_]{0,47})_URL$/u.exec(name);
    return match ? [match[1]] : [];
  }).sort();
  const credentials = new Map<string, ProxyCredentials>();
  const profiles = [];
  for (const id of ['default', ...names]) {
    const namespace = id === 'default' ? prefix : prefix + id + '_';
    const proxy = readStreamProxy(environment, namespace);
    if (!proxy) continue;
    credentials.set(id, Object.freeze(proxy));
    const signingSecretRef = namespace + 'SIGNING_SECRET';
    profiles.push({ id, url: proxy.url, signingSecretRef,
      sealingSecretRef: proxy.sealingSecret ? namespace + 'SEALING_SECRET' : signingSecretRef });
  }
  const selected = selection === undefined ? 'default' : selection;
  if (typeof selected !== 'string' || (selected !== 'default' && selected !== 'disabled' && !credentials.has(selected))) {
    throw new TypeError('Choose a configured stream proxy.');
  }
  return {
    status: { selected, profiles },
    active: () => credentials.get(selected),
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
