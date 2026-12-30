import type { TestContext } from 'node:test';
import type { ConsoleMessage, Page } from 'playwright';

const internalException = 'HLS Error: Type: otherError Details: internalException Fatal: false';
const recovered = new WeakSet<ConsoleMessage>();
export const recoveredWorkerError = (message: ConsoleMessage) => recovered.has(message);

// Jellyfin Web logs only the broad HLS error category. Inspect the original
// callback's event before it logs, without injecting a player or changing
// worker configuration. A missing probe or a different exception fails closed.
export async function observeHlsPlayback(t: TestContext, page: Page, origin: string) {
  const session = await page.context().newCDPSession(page);
  const client = new URL(page.url()).origin;
  const scripts = new Map<string, string>();
  const workers = new Set<string>();
  const errors: ConsoleMessage[] = [];
  const transfers: { file: string; start: number; headers: number; end: number }[] = [];
  const observingSince = Date.now();
  page.on('requestfinished', request => {
    const url = new URL(request.url());
    if (url.origin !== origin || !/\/(?:master\.m3u8|main\.m3u8|hls1\/main\/-?\d+\.(?:mp4|ts))$/iu.test(url.pathname)) return;
    const times = request.timing();
    transfers.push({ file: url.pathname.slice(url.pathname.lastIndexOf('/') + 1), start: Math.round(times.startTime - observingSince),
      headers: Math.round(times.responseStart), end: Math.round(times.responseEnd) });
    if (transfers.length > 16) transfers.shift();
  });
  let breakpoint: string | undefined, segment = false, verified = 0;
  session.on('Debugger.scriptParsed', ({ scriptId, url }) => {
    if (url.startsWith(client + '/')) scripts.set(scriptId, url);
  });
  page.on('worker', worker => {
    if (worker.url().startsWith('blob:' + client + '/')) workers.add(worker.url());
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin && response.status() === 200 && response.request().method() === 'GET'
      && /\/(?:hls1\/main\/\d+|hls\/[\w-]+\/[\w-]*\d)\.(?:mp4|ts)$/iu.test(url.pathname)
      && !url.pathname.endsWith('-1.mp4')) segment = true;
  });
  page.on('console', message => {
    if (message.type() === 'error' && message.text() === internalException) errors.push(message);
  });
  session.on('Debugger.paused', async ({ callFrames, hitBreakpoints }) => {
    try {
      if (!breakpoint || !hitBreakpoints?.includes(breakpoint)) return;
      const frame = callFrames.find(({ location }) => {
        const url = scripts.get(location.scriptId);
        return url && location.lineNumber === 0
          && /\/node_modules\.hls\.js\.[a-f0-9]+\.chunk\.js$/u.test(new URL(url).pathname);
      });
      if (!frame) {
        t.diagnostic('The console event did not originate in the HLS chunk');
        return;
      }
      const { result, exceptionDetails } = await session.send('Debugger.evaluateOnCallFrame', {
        callFrameId: callFrames[0].callFrameId, returnByValue: true, throwOnSideEffect: true,
        expression: '[arguments[1].event, arguments[1].type, arguments[1].details, arguments[1].fatal, arguments[1].error?.message]',
      });
      const [event, type, details, fatal, message] = result.value ?? [];
      if (details === 'bufferStalledError') {
        const { result: buffer } = await session.send('Debugger.evaluateOnCallFrame', {
          callFrameId: callFrames[0].callFrameId, returnByValue: true, throwOnSideEffect: true,
          expression: '[arguments[1].buffer, arguments[1].bufferInfo?.start, arguments[1].bufferInfo?.end, arguments[1].bufferInfo?.nextStart]',
        });
        t.diagnostic(JSON.stringify({ details, elapsed: Date.now() - observingSince, buffer: buffer.value, transfers }));
        return;
      }
      if (event !== 'demuxerWorker' || type !== 'otherError' || details !== 'internalException' || fatal !== false) {
        t.diagnostic(JSON.stringify({ readError: exceptionDetails?.exception?.className, worker: event === 'demuxerWorker' }));
        return;
      }
      const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: frame.location.scriptId });
      // The webpack module exports through its enclosing parameter. The
      // serialized worker function has only the local "module" binding.
      const wrapper = /:function\((\w+)\)\{!function (\w+)\(\w+\)\{\1\.exports=function\(\)/u.exec(scriptSource);
      const unbound = wrapper?.[1];
      const bootstrap = wrapper && scriptSource.includes('var exports={};var module={exports:exports};function define(f){f()};define.amd=true;("+' + wrapper[2] + '.toString()+")(true);');
      const reference = [...workers].some(url => message === 'Uncaught ReferenceError: ' + unbound + ' is not defined  (' + url + ':1)');
      const missing = /^Uncaught ReferenceError: (\w{1,8}) is not defined/u.exec(message)?.[1];
      t.diagnostic(JSON.stringify({ event, type, details, fatal, unbound, missing, bootstrap, reference, workers: workers.size }));
      if (unbound && bootstrap && reference) verified++;
    } catch {
      t.diagnostic('Could not inspect the original HLS worker event');
    } finally {
      await session.send('Debugger.resume').catch(() => {});
    }
  });
  await session.send('Debugger.enable');
  // The distributed index appends the build hash as a query. Keep the
  // entire URL for matching the actual console entry after verification.
  const main = [...scripts].find(([, url]) => new URL(url).pathname.endsWith('/main.jellyfin.bundle.js'));
  if (main) {
    const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: main[0] });
    const offset = scriptSource.indexOf('console.error("HLS Error: Type: "');
    if (offset >= 0) {
      const prefix = scriptSource.slice(0, offset);
      const { breakpointId } = await session.send('Debugger.setBreakpoint', { location: {
        scriptId: main[0], lineNumber: prefix.split('\n').length - 1, columnNumber: offset - prefix.lastIndexOf('\n') - 1,
      } });
      breakpoint = breakpointId;
    }
  }
  // Called only after real decoding, position progress and session teardown.
  return async () => {
    await session.detach();
    if (!errors.length) return;
    t.diagnostic(JSON.stringify({ errors: errors.length, verified, segment, main: !!main, probe: !!breakpoint,
      sourceMatches: errors[0].location().url === main?.[1] }));
    if (verified === 1 && errors.length === 1 && segment && errors[0].location().url === main?.[1]) {
      recovered.add(errors[0]);
      t.diagnostic('Jellyfin Web recovered from its isolated HLS worker bootstrap error using inline demuxing');
    }
  };
}
