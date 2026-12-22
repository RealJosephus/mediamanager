import assert from 'node:assert/strict';

interface ObservedRequest {
  origin?: string; path?: string; method?: string; status?: number; failure?: string; at?: string;
}
type BrowserError = string | { text?: string; message?: string; at?: string };
interface WebObservations<PageError = unknown> {
  fixture?: { origin?: string; errors?: readonly string[] }; client?: { origin?: string; errors?: readonly unknown[] };
  pageErrors?: readonly PageError[]; consoleErrors?: readonly BrowserError[]; browserErrors?: readonly BrowserError[];
  requests?: readonly ObservedRequest[]; transitions?: readonly { kind: string; startedAt: string; finishedAt?: string }[];
  allowedRuntimeError?: (error: string) => boolean; allowedPageError?: (error: NoInfer<PageError>) => boolean;
  allowedConsolePatterns?: readonly RegExp[];
  allowedHttpError?: (request: ObservedRequest) => boolean; allowedRequestFailure?: (request: ObservedRequest) => boolean;
  allowOfflineRestart?: boolean;
}

/**
 * Assert that a Web E2E session recorded no unexpected server runtime errors,
 * static-client errors, uncaught page errors, unexpected console errors,
 * HTTP 5xx responses, or unexpected 4xx / network failures outside explicit allowlists.
 */
export function assertWebObservationsClean<PageError = unknown>({
  fixture,
  client,
  pageErrors = [],
  consoleErrors = [],
  browserErrors = [],
  requests = [],
  transitions = [],
  allowedRuntimeError = () => false,
  allowedPageError = () => false,
  allowedConsolePatterns = [],
  allowedHttpError = () => false,
  allowedRequestFailure = () => false,
  allowOfflineRestart = false,
}: WebObservations<PageError> = {}) {
  const unexpectedRuntimeErrors = (fixture?.errors ?? []).filter(entry => {
    if (allowedRuntimeError(entry)) return false;
    if (allowOfflineRestart && entry === 'This operation was aborted') return false;
    return true;
  });
  assert.deepEqual(unexpectedRuntimeErrors, [], 'Unexpected MediaManager server runtime errors.');
  assert.deepEqual(client?.errors ?? [], [], 'Unexpected Web client static server errors.');
  const unexpectedPageErrors = pageErrors.filter(entry => !allowedPageError(entry));
  assert.deepEqual(unexpectedPageErrors, [], 'Unexpected uncaught browser page errors.');

  const restartWindows = allowOfflineRestart
    ? transitions.filter(entry => entry?.kind === 'production-restart')
      .map(entry => ({
        start: Date.parse(entry.startedAt) - 1000,
        end: (entry.finishedAt ? Date.parse(entry.finishedAt) : Date.now()) + 5000,
      }))
    : [];
  const withinRestart = (at?: string) => {
    if (!restartWindows.length || !at) return false;
    const timestamp = Date.parse(at);
    return Number.isFinite(timestamp) && restartWindows.some(window => timestamp >= window.start && timestamp <= window.end);
  };

  const consoleText = (entry: BrowserError) => typeof entry === 'string' ? entry : (entry?.text ?? entry?.message ?? String(entry));
  const offlineConsolePattern = /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE|ERR_ABORTED|Failed to fetch|NetworkError|WebSocket connection/iu;
  const unexpectedConsole = [...consoleErrors, ...browserErrors].filter(entry => {
    const text = consoleText(entry);
    if (allowedConsolePatterns.some(pattern => pattern.test(text))) return false;
    if (withinRestart(typeof entry === 'string' ? undefined : entry?.at) && offlineConsolePattern.test(text)) return false;
    return true;
  });
  assert.deepEqual(unexpectedConsole, [], 'Unexpected browser console errors.');

  const serverErrors = requests.filter(entry => typeof entry?.status === 'number' && entry.status >= 500);
  assert.deepEqual(serverErrors, [], 'Unexpected HTTP 5xx responses.');

  const unexpectedHttpErrors = requests.filter(entry => {
    if (typeof entry?.status !== 'number' || entry.status < 400) return false;
    if (client && entry.origin === client.origin && entry.path === '/favicon.ico' && entry.status === 404) return false;
    if (allowedHttpError(entry)) return false;
    return true;
  });
  assert.deepEqual(unexpectedHttpErrors, [], 'Unexpected HTTP 4xx responses.');

  const unexpectedFailures = requests.filter(entry => {
    if (!entry?.failure) return false;
    if (/ERR_ABORTED/iu.test(entry.failure)) return false;
    if (withinRestart(entry.at) && (!fixture?.origin || entry.origin === fixture.origin)
      && /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_FAILED/iu.test(entry.failure)) return false;
    if (allowedRequestFailure(entry)) return false;
    return true;
  });
  assert.deepEqual(unexpectedFailures, [], 'Unexpected browser request failures.');
}

/**
 * Benign cross-origin startup probes issued by unmodified Jellyfin Web when
 * served from an isolated static origin (without an API proxy) prior to login.
 */
export function jellyfinWebObservationPolicy(client: { origin: string }, fixture: { origin: string }, {
  allowedHttpError,
  allowedConsolePatterns = [],
}: Pick<WebObservations, 'allowedHttpError' | 'allowedConsolePatterns'> = {}) {
  const wsOrigin = fixture?.origin ? fixture.origin.replace(/^http/u, 'ws') : null;
  const wsPreAuth = wsOrigin
    ? new RegExp(`^WebSocket connection to '${wsOrigin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/socket' failed: Error during WebSocket handshake: Unexpected response code: 403$`, 'u')
    : null;
  return {
    allowedHttpError: (entry: ObservedRequest) => (
      (client && entry.origin === client.origin && entry.path === '/System/Info/Public' && entry.status === 404)
      || Boolean(allowedHttpError?.(entry))
    ),
    allowedConsolePatterns: [
      /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/u,
      ...(wsPreAuth ? [wsPreAuth] : []),
      ...allowedConsolePatterns,
    ],
  };
}
