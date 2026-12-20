import assert from 'node:assert/strict';
import type { APIRequestContext, ConsoleMessage, Response } from 'playwright';

const loading = 'Jellyfin Server is loading. Please try again shortly.';
const unavailable = 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)';

// Only the requests issued by Jellyfin Web's utils/bitrateTest.ts. A redirect,
// an extra query parameter or a different method is not a startup probe.
export function isNetworkProbe(origin: string, method: string, url: URL) {
  if (method !== 'GET' || url.origin !== origin || url.username || url.password || url.hash) return false;
  return (url.pathname === '/System/Endpoint' && !url.search)
    || (url.pathname === '/Playback/BitrateTest' && ['?Size=500000', '?Size=1000000', '?Size=3000000'].includes(url.search));
}

// A listener can accept connections before CoreStartupHasCompleted. Keep the
// complete report and account for each expected startup response individually.
// Never add a status code or a console pattern to the general Web policy.
export function startupProbes(origin: string) {
  const probes: { observation: object; response: Response }[] = [];
  const messages: { observation: object; url: string }[] = [];
  const verified = new Set<object>();
  let restarting = false;
  return {
    async duringRestart(action: () => Promise<void>) {
      restarting = true;
      try { await action(); } finally { restarting = false; }
    },
    observe(observation: object, response: Response) {
      if (restarting && response.status() === 503 && isNetworkProbe(origin, response.request().method(), new URL(response.url()))) {
        probes.push({ observation, response });
      }
    },
    consoleError(message: ConsoleMessage) {
      const observation = { at: new Date().toISOString(), text: message.text() };
      if (restarting && observation.text === unavailable) messages.push({ observation, url: message.location().url });
      return observation;
    },
    async verifyRecovery(client: APIRequestContext) {
      for (const { observation, response } of probes) {
        assert.equal(response.headers()['content-type'], 'text/html');
        assert.equal(await response.text(), loading);
        const url = new URL(response.url());
        const replay = await client.fetch(response.request(), { maxRedirects: 0 });
        try {
          assert.equal(replay.status(), 200);
          if (url.pathname === '/System/Endpoint') {
            assert.deepEqual(await replay.json(), { IsLocal: true, IsInNetwork: true });
          } else {
            const size = Number(url.searchParams.get('Size'));
            const expected = 2 ** Math.ceil(Math.log2(size));
            assert.equal(replay.headers()['content-type'], 'application/octet-stream');
            assert.equal(replay.headers()['content-length'], String(expected));
            assert.equal((await replay.body()).length, expected);
          }
          Object.assign(observation, { startupMessage: loading, replay: { at: new Date().toISOString(), status: replay.status() } });
          verified.add(observation);
          const index = messages.findIndex(message => message.url === response.url());
          if (index >= 0) {
            const [message] = messages.splice(index, 1);
            Object.assign(message.observation, { startupProbe: url.pathname });
            verified.add(message.observation);
          }
        } finally { await replay.dispose(); }
      }
    },
    unverified: (entry: object) => !verified.has(entry),
  };
}
