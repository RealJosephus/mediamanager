import type { TestContext } from 'node:test';
import type { ConsoleMessage, Page } from 'playwright';
import { gapController, resolvedInitialWait, type MediaSample, type StartupReport } from './hls-startup.mts';

const internalException = 'HLS Error: Type: otherError Details: internalException Fatal: false';
const bufferStalled = 'HLS Error: Type: mediaError Details: bufferStalledError Fatal: false';
const recovered = new WeakSet<ConsoleMessage>();
export const recoveredPlaybackError = (message: ConsoleMessage) => recovered.has(message);

// Record native media events on the same clock as the playlist and segment
// requests. Do not retain elements, source URLs, session IDs or error text.
async function observeMediaEvents(page: Page, start: number) {
  return page.evaluateHandle(since => {
    const listeners = new AbortController();
    const elements = new WeakMap<HTMLMediaElement, { id: number; progressed: boolean }>();
    const events: MediaSample[] = [];
    let id = 0;
    function record({ type, target, timeStamp }: Event) {
      if (!(target instanceof HTMLMediaElement) || events.length >= 48) return;
      let state = elements.get(target);
      if (!state) elements.set(target, state = { id: ++id, progressed: false });
      if (type === 'loadstart') state.progressed = false;
      if (type === 'timeupdate') {
        if (state.progressed || !target.currentTime || target.seeking || target.paused) return;
        state.progressed = true;
      }
      const ranges = target.buffered;
      const quality = target instanceof HTMLVideoElement ? target.getVideoPlaybackQuality() : undefined;
      events.push({ ms: Math.round(performance.timeOrigin + performance.now() - since),
        created: Math.round(performance.timeOrigin + timeStamp - since),
        id: state.id, kind: target.localName, event: type, time: target.currentTime,
        ready: target.readyState, paused: target.paused, seeking: target.seeking, error: target.error?.code,
        buffer: Array.from({ length: Math.min(ranges.length, 3) }, (_, index) => [ranges.start(index), ranges.end(index)]),
        frames: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames });
    }
    for (const type of ['loadstart', 'play', 'waiting', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'timeupdate',
      'seeking', 'seeked', 'stalled', 'pause', 'error', 'ended']) {
      document.addEventListener(type, record, { capture: true, passive: true, signal: listeners.signal });
    }
    return () => {
      listeners.abort();
      return events;
    };
  }, start);
}

// Jellyfin Web logs only the broad HLS error category. Inspect the original
// callback's event before it logs, without injecting a player or changing
// worker configuration. A missing probe or a different exception fails closed.
export async function observeHlsPlayback(t: TestContext, page: Page, origin: string) {
  const session = await page.context().newCDPSession(page);
  const client = new URL(page.url()).origin;
  const scripts = new Map<string, string>();
  const workers = new Set<string>();
  const errors: ConsoleMessage[] = [];
  const stalls: ConsoleMessage[] = [];
  const gap = await gapController();
  let resolution: string | undefined, controller: string | undefined, initial: StartupReport | undefined;
  let reports = 0, resolutions = 0;
  const exceptions: { scriptId: string; message: string; workers: string[]; pauseMs: number }[] = [];
  const transfers: { file: string; start: number; sent: number; headers: number; end: number }[] = [];
  const observingSince = Date.now();
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  const mediaEvents = await observeMediaEvents(page, observingSince);
  page.on('requestfinished', request => {
    const url = new URL(request.url());
    if (url.origin !== origin || !/\/(?:(?:master|main|live)\.m3u8|hls1\/main\/-?\d+\.(?:mp4|ts)|hls\/[\w-]+\/[\w-]*\d\.(?:mp4|ts))$/iu.test(url.pathname)) return;
    const times = request.timing();
    const file = /\/hls\//iu.test(url.pathname) ? 'live-segment' : url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    transfers.push({ file, start: Math.round(times.startTime - observingSince),
      sent: Math.round(times.requestStart), headers: Math.round(times.responseStart), end: Math.round(times.responseEnd) });
    if (transfers.length > 16) transfers.shift();
  });
  let breakpoint: string | undefined, segment = false;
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
    if (message.type() === 'error' && message.text() === bufferStalled) stalls.push(message);
  });
  session.on('Debugger.paused', async ({ callFrames, hitBreakpoints }) => {
    const paused = Date.now();
    try {
      if (resolution && hitBreakpoints?.includes(resolution)) {
        resolutions++;
        const receiver = callFrames[0].this.objectId;
        if (!receiver || !controller || !initial) return;
        // A different player, a pause and a seek can also dispatch
        // STALL_RESOLVED. Inspect the very object that reported the wait.
        const { result } = await session.send('Runtime.callFunctionOn', {
          objectId: controller, arguments: [{ objectId: receiver }], returnByValue: true,
          functionDeclaration: 'function (other) { return this === other && this.stalled === null && !this.stallReported'
            + ' && !this.waiting && this.moved && !this.nudgeRetry && !this.seeking && !this.media.seeking'
            + ' && !this.media.paused && !this.media.error && this.media.currentTime > 0; }',
        });
        if (result.value === true) initial.resolved = paused - observingSince;
        return;
      }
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
        expression: '[arguments[1].event, arguments[1].type, arguments[1].details, arguments[1].fatal, arguments[1].error?.message,'
          + 'arguments[1].stalled?.start, arguments[1].buffer, arguments[1].bufferInfo?.start, arguments[1].bufferInfo?.end, arguments[1].bufferInfo?.nextStart]',
      });
      const [event, type, details, fatal, message, waiting, ...buffer] = result.value ?? [];
      if (details === 'bufferStalledError') {
        // Compare the controller's clock to native waiting and playing events.
        // Never discard an HLS error based on the amount of buffered data.
        const stallStartMs = Number.isFinite(waiting) ? Math.round(timeOrigin + waiting - observingSince) : null;
        t.diagnostic(JSON.stringify({ details, type, fatal, elapsed: paused - observingSince, stallStartMs, buffer, transfers }));
        reports++;
        const reporter = gap && callFrames.find(({ location }) => location.lineNumber === 0 && location.columnNumber !== undefined &&
          location.columnNumber >= gap.report && location.columnNumber < gap.end &&
          scripts.get(location.scriptId)?.split('?')[0] === client + gap.file);
        const [length, start, end, next] = buffer;
        if (reports !== 1 || !reporter || !resolution || type !== 'mediaError' || fatal !== false ||
            typeof message !== 'string' || !message.startsWith('Playback stalling at @0 due to low buffer (') ||
            stallStartMs === null || start !== 0 || length !== end || next != null || !segment ||
            !transfers.some(transfer => transfer.file === '0.mp4' && transfer.end >= 0)) return;
        const snapshot = await session.send('Debugger.evaluateOnCallFrame', {
          callFrameId: reporter.callFrameId, objectGroup: 'initial-wait', throwOnSideEffect: true,
          expression: 'this.stalled === this.waiting && this.stallReported && !this.moved && !this.seeking && !this.nudgeRetry && this',
        });
        controller = snapshot.result.objectId;
        if (controller) initial = { start: stallStartMs, raised: paused - observingSince, length };
        return;
      }
      if (event !== 'demuxerWorker' || type !== 'otherError' || details !== 'internalException' || fatal !== false
        || typeof message !== 'string') {
        t.diagnostic(JSON.stringify({ readError: exceptionDetails?.exception?.className, worker: event === 'demuxerWorker' }));
        return;
      }
      // Only the call frame requires a pause. Transferring the whole HLS chunk
      // here would keep playback suspended during the first segment.
      exceptions.push({ scriptId: frame.location.scriptId, message, workers: [...workers], pauseMs: Date.now() - paused });
    } catch {
      t.diagnostic('Could not inspect the original HLS worker event');
    } finally {
      await session.send('Debugger.resume').catch(() => {});
    }
  });
  await session.send('Debugger.enable');
  if (gap) {
    const { breakpointId } = await session.send('Debugger.setBreakpointByUrl', {
      urlRegex: '^' + (client + gap.file).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '(?:\\?.*)?$',
      lineNumber: 0, columnNumber: gap.resolved,
    });
    resolution = breakpointId;
  }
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
    t.diagnostic(JSON.stringify({ event: 'hlsTransfers', transfers }));
    let verified = 0;
    try {
      const events = await mediaEvents.evaluate(finish => finish());
      t.diagnostic(JSON.stringify({ event: 'mediaTimeline', events }));
      if (stalls.length) {
        const resolved = reports === 1 && resolutions === 1 && stalls.length === 1 && !!main &&
          stalls[0].location().url === main[1] && !!initial && resolvedInitialWait(events, initial);
        t.diagnostic(JSON.stringify({ event: 'initialWait', reports, resolutions, initial, resolved }));
        if (resolved) recovered.add(stalls[0]);
      }
      for (const { scriptId, message, workers: observed, pauseMs } of exceptions) {
        const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId });
        // The webpack module exports through its enclosing parameter. The
        // serialized worker function has only the local "module" binding.
        const wrapper = /:function\((\w+)\)\{!function (\w+)\(\w+\)\{\1\.exports=function\(\)/u.exec(scriptSource);
        const unbound = wrapper?.[1];
        const bootstrap = wrapper && scriptSource.includes('var exports={};var module={exports:exports};function define(f){f()};define.amd=true;("+' + wrapper[2] + '.toString()+")(true);');
        const reference = observed.some(url => message === 'Uncaught ReferenceError: ' + unbound + ' is not defined  (' + url + ':1)');
        const missing = /^Uncaught ReferenceError: (\w{1,8}) is not defined/u.exec(message)?.[1];
        t.diagnostic(JSON.stringify({ event: 'demuxerWorker', unbound, missing, bootstrap, reference, workers: observed.length, pauseMs }));
        if (unbound && bootstrap && reference) verified++;
      }
    } finally { await Promise.all([mediaEvents.dispose(), session.detach()]); }
    if (!errors.length) return;
    t.diagnostic(JSON.stringify({ errors: errors.length, verified, segment, main: !!main, probe: !!breakpoint,
      sourceMatches: errors[0].location().url === main?.[1] }));
    if (exceptions.length === 1 && verified === 1 && errors.length === 1 && segment && errors[0].location().url === main?.[1]) {
      recovered.add(errors[0]);
      t.diagnostic('Jellyfin Web recovered from its isolated HLS worker bootstrap error using inline demuxing');
    }
  };
}
