import type { TestContext } from 'node:test';
import type { Page } from 'playwright';

// The original player logs only the HLS error category. Keep the call sites
// of caught exceptions without patching the player or recording URLs, tokens
// or exception messages from the media server.
export async function observeHlsPlayback(t: TestContext, page: Page, origin: string) {
  const session = await page.context().newCDPSession(page);
  const scripts = new Map<string, string>();
  const exceptions: Array<{ name: string; frames: string[] }> = [];
  const responses: string[] = [];
  session.on('Debugger.scriptParsed', ({ scriptId, url }) => {
    const file = /\/([\w.-]+\.js)(?:[?#]|$)/u.exec(url)?.[1];
    if (file) scripts.set(scriptId, file);
  });
  session.on('Debugger.paused', ({ callFrames, data, reason }) => {
    void session.send('Debugger.resume').catch(() => {});
    if (reason !== 'exception' && reason !== 'promiseRejection') return;
    const frames = callFrames.slice(0, 6).map(({ functionName, location }) => {
      const { scriptId, lineNumber, columnNumber } = location;
      return [scripts.get(scriptId) ?? 'inline', functionName.slice(0, 64), lineNumber + 1, (columnNumber ?? 0) + 1].join(':');
    });
    exceptions.push({ name: String(data?.className ?? reason), frames });
    if (exceptions.length > 5) exceptions.shift();
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin !== origin || !/\/(?:PlaybackInfo|master\.m3u8|main\.m3u8|live\.m3u8|hls1\/|Sessions\/Playing)/iu.test(url.pathname)) return;
    responses.push([response.status(), response.request().method(), url.pathname].join(' '));
    if (responses.length > 20) responses.shift();
  });
  page.on('console', message => {
    if (message.type() === 'error' && message.text().startsWith('HLS Error:')) {
      t.diagnostic(JSON.stringify({ exceptions, responses }));
    }
  });
  await session.send('Debugger.enable');
  await session.send('Debugger.setPauseOnExceptions', { state: 'all' });
}
