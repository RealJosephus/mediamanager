import type { ArmedFontFault } from './fixtures/fallback-fonts/node-failures.mts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { fixtureField } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import type { Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Browser, Request as BrowserRequest, Worker as BrowserWorker } from 'playwright';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { chromium } from 'playwright';
import { browserInputs } from '../../tools/validation/browser-inputs.ts';
import { jellyfinWebInputs } from '../../tools/validation/jellyfin-web-inputs.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { parseLosslessJson } from '../../src/core/json.js';
import { fallbackFontBrowserInput, fallbackFontFailureFiles } from './fixtures/fallback-fonts/input.mts';
import { libassAssets } from './fixtures/fallback-fonts/browser-assets.mts';
import { captureFontResponse, openMissingFontHost, seedFaultFiles, sourceError } from './fixtures/fallback-fonts/node-failures.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll', 'jellyfinWeb', 'browser'];
const enabled = process.env.MEDIAMANAGER_JELLYFIN_DLL && process.env.MEDIAMANAGER_JELLYFIN_WEB_ROOT && process.env.MEDIAMANAGER_BROWSER_EXECUTABLE;
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const combineFailures = (errors: unknown[], message: string) => errors.length === 1 ? errors[0] : Object.assign(new AggregateError(errors, message, { cause: errors[0] }),
  Object.fromEntries(['code', 'status', 'statusCode'].filter(key => failureProperty(errors[0], key) !== undefined).map(key => [key, failureProperty(errors[0], key)])));
const expectedBytes = (step: { path: string }) => {
  const fixture = fallbackFontFailureFiles.find(file => step.path.endsWith(path.basename(file.path)));
  return fixture!.length === undefined ? Buffer.from(fixture!.bytes, 'base64') : Buffer.alloc(fixture!.length);
};

declare global {
  interface Window {
    startFontCapture(options: { path: string; mode?: string }): void;
    fontCapture: { errorObserved: boolean; errors: unknown[]; messages: unknown[] };
  }
}
declare const Module: { FS?: { readFile(path: string): Uint8Array } };
async function fontFile(worker: BrowserWorker, filename: string | undefined) {
  return worker.evaluate(filename => {
    if (typeof Module === 'undefined' || !Module.FS) return { filesystemReady: false };
    let bytes: Uint8Array;
    try { bytes = Module.FS.readFile('/fonts/font0-' + filename); }
    catch (error) { const failure = error as Error & { errno?: number; code?: string }; return { filesystemReady: true, available: false, failure: { name: failure.name, message: failure.message, errno: failure.errno, code: failure.code } }; }
    // Serialization must not turn a successful file read into an unavailable
    // font, or depend on the worker's maximum function argument count.
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { filesystemReady: true, available: true, bodyBase64: btoa(binary) };
  }, filename);
}

/** Original client bytes and real browser networking; no response or XHR interception. */
async function observeBrowser(browser: Browser, origin: string, step: { path: string; browserMode?: string; executionFault?: string; }, signal: AbortSignal, output: string, label: string) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 800, height: 600 } });
  const raw = { origin, request: step, responses: [] as Array<{ url: unknown; status: unknown; headers: unknown; }>, requestFailures: [] as Array<{ url: unknown; failure: unknown; }>, pageErrors: [] as Array<ReturnType<typeof sourceError>>, console: [] as Array<{ type: unknown; text: unknown; }>, cleanup: {} as {
    contextClosed?: boolean;
    failed?: boolean;
    failureType?: string;
    failure?: ReturnType<typeof sourceError>;
  } }, pending: Array<Promise<void>> = [], errors: unknown[] = [];
  const target = origin + step.path;
  const completed = Promise.withResolvers<BrowserRequest>(), deadline = setTimeout(() => completed.reject(new Error('The actual font request did not settle.')), 30000);
  completed.promise.catch(() => {});
  context.on('request', (request) => { if (request.url() === target) (raw as typeof raw & { actualRequest: { url: string; method: string; } }).actualRequest = { url: request.url(), method: request.method() }; });
  context.on('requestfinished', (request) => { if (request.url() === target) completed.resolve(request); });
  context.on('requestfailed', (request) => { if (request.url() === target) completed.resolve(request); });
  context.on('response', (response) => {
    if (response.url() !== target) return;
    const initialValue = { url: response.url(), status: response.status(), headers: response.headers() };
    const value: typeof initialValue & {
      finishedFailure?: ReturnType<typeof sourceError>;
      finishedCallFailed?: boolean;
      finishedFailureType?: string;
      bodyBase64?: unknown;
      bodyReadFailed?: boolean;
      bodyReadFailureType?: string;
      bodyReadFailure?: ReturnType<typeof sourceError>;
    } = initialValue; raw.responses.push(value);
    pending.push((async () => {
      try { value.finishedFailure = sourceError(await response.finished()); }
      catch (error) { value.finishedCallFailed = true; value.finishedFailureType = typeof error; value.finishedFailure = sourceError(error); }
      try { value.bodyBase64 = (await response.body()).toString('base64'); }
      catch (error) { value.bodyReadFailed = true; value.bodyReadFailureType = typeof error; value.bodyReadFailure = sourceError(error); }
    })());
  });
  context.on('requestfailed', (request) => { if (request.url() === target) raw.requestFailures.push({ url: request.url(), failure: request.failure() }); });
  let page: Awaited<ReturnType<typeof context.newPage>>;
  try {
    signal.throwIfAborted();
    page = await context.newPage(); page.setDefaultTimeout(30000);
    page.on('pageerror', (error) => raw.pageErrors.push(sourceError(error)));
    page.on('console', (message) => raw.console.push({ type: message.type(), text: message.text() }));
    await page.goto(origin + '/font-consumer/index.html');
    const workerStarted = page.waitForEvent('worker');
    workerStarted.catch(() => {});
    await page.evaluate(options => window.startFontCapture(options), { path: step.path, mode: step.browserMode });
    const worker = await workerStarted;
    const filename = step.path.split('/').at(-1);
    const actualRequest = await completed.promise, actualResponse = await actualRequest.response();
    (raw as typeof raw & { targetOutcome: { status: {} | null; transportFailure: unknown; } }).targetOutcome = { status: actualResponse?.status() ?? null, transportFailure: actualRequest.failure() };
    assert.deepEqual(fixtureValue(raw, "actualRequest"), { url: target, method: 'GET' });
    if (step.executionFault) {
      assert.ok((fixtureValue(raw, "targetOutcome", "status") as number) >= 400 || fixtureValue(raw, "targetOutcome", "transportFailure") !== null, 'The actual requested font must fail at the HTTP or transport boundary.');
      await page.waitForFunction(() => window.fontCapture.errorObserved);
      (raw as typeof raw & { consumer: unknown }).consumer = await page.evaluate(() => ({ errorObserved: window.fontCapture.errorObserved, errors: window.fontCapture.errors, messages: window.fontCapture.messages,
        visible: document.querySelector('#result')!.textContent,
        rendererCanvasConnected: Boolean(document.querySelector('.libassjs-canvas-parent')?.isConnected) }));
      assert.equal(fixtureValue(raw, "consumer", "errorObserved"), true);
      assert.equal(fixtureValue(raw, "consumer", "visible"), step.browserMode === 'worker' ? 'font-worker-error' : 'libass-onError');
      if (step.browserMode === 'worker') {
        (raw as typeof raw & { fontFile: unknown }).fontFile = await fontFile(worker, filename);
        assert.equal(fixtureValue(raw, "fontFile", "filesystemReady"), true); assert.equal(fixtureValue(raw, "fontFile", "available"), false);
      }
    } else {
      assert.equal(step.browserMode, 'worker');
      assert.equal(fixtureValue(raw, "targetOutcome", "status"), 200); assert.equal(fixtureValue(raw, "targetOutcome", "transportFailure"), null);
      const expected = expectedBytes(step).toString('base64'), deadline = performance.now() + 30000;
      do {
        (raw as typeof raw & { fontFile: unknown }).fontFile = await fontFile(worker, filename);
        if (fixtureValue(raw, "fontFile", "available")) break;
        signal.throwIfAborted(); await delay(50, undefined, { signal });
      } while (performance.now() < deadline);
      assert.equal(fixtureValue(raw, "fontFile", "filesystemReady"), true); assert.equal(fixtureValue(raw, "fontFile", "available"), true);
      assert.equal(fixtureValue(raw, "fontFile", "bodyBase64"), expected, 'Restored source bytes must reach the original worker font filesystem.');
      (raw as typeof raw & { consumer: unknown }).consumer = await page.evaluate(() => ({ errors: window.fontCapture.errors, messages: window.fontCapture.messages,
        visible: document.querySelector('#result')!.textContent }));
    }
    await page.screenshot({ path: path.join(output, label + '.png') });
  } catch (error) { errors.push(error); (raw as typeof raw & { failed: boolean }).failed = true; (raw as typeof raw & { failureType: string }).failureType = typeof error; (raw as typeof raw & { failure: unknown }).failure = sourceError(error); }
  finally {
    clearTimeout(deadline);
    try { await context.close(); raw.cleanup.contextClosed = true; }
    catch (error) { raw.cleanup.failed = true; raw.cleanup.failureType = typeof error; raw.cleanup.failure = sourceError(error); errors.push(error); }
    await Promise.allSettled(pending);
    try { await writeFile(path.join(output, label + '.json'), JSON.stringify(raw, null, 2) + '\n', { flag: 'wx' }); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw combineFailures(errors, 'Browser font capture and context close failed.');
  return raw;
}

function nativeWorker<Options>(options: Options) {
  const worker = new Worker(new URL('./fixtures/fallback-fonts/browser-native-worker.mts', import.meta.url), { workerData: options });
  let received = false, result: { failed: boolean; failure: unknown; record: unknown };
  const errors: unknown[] = [];
  const done = new Promise((resolve, reject) => {
    worker.on('message', value => { received = true; result = value; }); worker.once('error', error => { errors.push(error); });
    worker.once('exit', code => {
      if (errors.length) reject(combineFailures(errors, 'The Native producer worker failed.'));
      else if (received && result?.failed === true) reject(result.failure);
      else if (code !== 0 || !received || result === null || typeof result !== 'object' || !Object.hasOwn(result, 'record')) reject(Object.assign(new Error('The owned browser Native producer did not return its record.'), { code, producerMessage: result }));
      else resolve(result.record);
    });
  });
  return { done, get message() { return result; } };
}

test('locked libass worker and renderer report missing fonts from both hosts and the worker reads restored bytes', {
  skip: !enabled, timeout: 360000,
}, async t => {
  const output = path.join(validationOutputRoot(), 'fallback-font-consumer-' + randomUUID()); await mkdir(output, { recursive: true });
  const initialReport = { scope: 'Pinned libass 4.2.4 modern worker and public onError, same execution phases and original files; other HTTP consumers remain unclassified.',
    compatibilityAcceptance: false, phaseAcceptance: false, releaseAcceptance: false, node: [] as Array<{ name: string; steps: unknown[]; }>, callbacks: [] as Array<Awaited<ReturnType<typeof observeBrowser>> | { failed: boolean; failureType: "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; failure: ReturnType<typeof sourceError> }>, cleanup: {} as Partial<Record<'fontHost' | 'browser' | 'control', 'closed'>> & {
      nativeProducerFinished?: boolean; errors?: { failureType: string; failure: unknown }[];
    } };
  const report: typeof initialReport & {
    web?: { sourceHead: unknown; runtime: unknown };
    browser?: { revision: string; version: string; };
    nativeBuild?: { identitySha256: string; runtimeEntriesSha256: unknown; };
    consumerSource?: { dependency: unknown; assets: unknown };
    inputSha256?: ReturnType<typeof hash>;
    oracle?: { outputs: Array<{ filename: string; }> };
    nativeRaw?: { filename: string; sha256: string; };
    failed?: boolean;
    failureType?: string;
    failure?: ReturnType<typeof sourceError>;
    nativeProducerMessage?: unknown;
    nodeFaults?: unknown[];
    nodeDiagnostics?: unknown;
  } = initialReport;
  let browser: Awaited<ReturnType<typeof chromium.launch>>, local: Awaited<ReturnType<typeof openMissingFontHost>> | undefined, control: Server <typeof IncomingMessage, typeof ServerResponse>, producer: ReturnType<typeof nativeWorker> | undefined, producerJoined = false;
  const errors: unknown[] = [];
  try {
    const web = (await jellyfinWebInputs() as (Awaited<ReturnType<typeof import('../../tools/validation/jellyfin-web-inputs.ts').jellyfinWebInputs>>) & { receipt: { sourceHead: unknown; runtimeManifest: { sha256: unknown } } }), supplied = await browserInputs(), build = await verifyNativeBuild();
    report.web = { sourceHead: web.receipt.sourceHead, runtime: web.receipt.runtimeManifest.sha256 };
    report.browser = { revision: supplied.revision, version: supplied.browserVersion };
    report.nativeBuild = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256 };
    const assetRoot = path.join(output, 'browser-assets'), assets = await libassAssets(web, assetRoot);
    report.consumerSource = { dependency: assets.dependency, assets: assets.descriptors };
    const input = fallbackFontBrowserInput(), inputBytes = Buffer.from(JSON.stringify(input)), inputFile = path.join(output, 'input.json');
    await writeFile(inputFile, inputBytes, { flag: 'wx' }); report.inputSha256 = hash(inputBytes);
    browser = await chromium.launch({ headless: true, executablePath: supplied.executable }); assert.equal(browser.version(), supplied.browserVersion);
    const nodeDirectory = path.join(output, 'node/files'); await seedFaultFiles(nodeDirectory);
    local = await openMissingFontHost({ directory: nodeDirectory, assets: assets.assets });
    for (const sample of input) {
      const steps: unknown[] = [];
      report.node.push({ name: sample.name, steps });
      for (const [index, step] of sample.steps.entries()) {
        const fault: ArmedFontFault | undefined = step.executionFault ? local.arm(step) : undefined;
        const observed: (Awaited<ReturnType<typeof observeBrowser>> | Awaited<ReturnType<typeof captureFontResponse>>)
          & Pick<ArmedFontFault, 'executionFault' | 'finalResponse'> = step.browserMode ? await observeBrowser(browser, local.origin, step, t.signal, output, 'node-' + sample.name + '-' + index)
          : await captureFontResponse(local.origin, step, t.signal);
        await local.drain();
        steps.push(observed);
        if (fault) {
          observed.executionFault = fault.executionFault; observed.finalResponse = fault.finalResponse;
          assert.ok(observed.executionFault, 'This browser request must execute its real missing-file boundary.');
          observed.executionFault.failure = sourceError(fault.sourceFailure);
          assert.equal(fixtureValue(observed, "executionFault", "restored"), true); assert.equal(observed.executionFault.cleanup, null);
          assert.ok(['ENOENT', 'not-found'].includes(String(failureProperty(fault.sourceFailure, 'code')))); assert.equal(observed.finalResponse!.status, 404);
        } else if (!step.browserMode) {
          assert.ok('bodyComplete' in observed);
          assert.equal(observed.status, 200); assert.equal(observed.bodyComplete, true);
          assert.deepEqual(Buffer.from(observed.bodyBase64, 'base64'), expectedBytes(step));
        }
      }
    }
    const callbackPath = '/observe-' + randomUUID();
    control = createServer(async (request, response) => {
      if (request.url !== callbackPath || request.method !== 'POST') { response.writeHead(404); response.end(); return; }
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const callback = JSON.parse(Buffer.concat(chunks).toString());
        if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(callback.origin)) throw new Error('The Native browser target must be its actual loopback host.');
        const label = 'native-' + report.callbacks.length;
        const observation = await observeBrowser(browser, callback.origin, callback.step, t.signal, output, label);
        report.callbacks.push(observation);
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(observation));
      } catch (error) {
        report.callbacks.push({ failed: true, failureType: typeof error, failure: sourceError(error) }); response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ failed: true, failureType: typeof error, failure: sourceError(error) }));
      }
    });
    await new Promise<void>((resolve, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', resolve); });
    const browserConfig = path.join(output, 'browser.json');
    await writeFile(browserConfig, JSON.stringify({ assetRoot, assets: assets.descriptors,
      control: 'http://127.0.0.1:' + listeningPort(control) + callbackPath }) + '\n', { flag: 'wx' });
    await seedFaultFiles(path.join(output, 'files'));
    producer = nativeWorker({ project: 'tests/http/fixtures/fallback-fonts/Oracle.csproj', output: path.join(output, 'native'),
      args: [inputFile, output, '{output}/native.json', browserConfig], processTimeoutMs: 240000 });
    try { report.oracle = (await producer.done as undefined | { outputs: Array<{ filename: string; }>; }); } finally { producerJoined = true; }
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; observations: Array<{ name: string; steps: [
      { executionFault: { phase: string; failure: unknown; restored: boolean; cleanup: unknown; bytes: number; sha256: string };
        finalResponse: { status: number }; diskBeforeBase64: string; diskAfterBase64: string },
      { status?: number; bodyComplete?: boolean; bodyBase64: string; diskBeforeBase64: string; diskAfterBase64: string }
    ] }>; [key: string]: unknown };
    assert.equal(native!.inputSha256, report.inputSha256);
    assert.equal(fixtureField(report.oracle!.outputs.find((value) => path.basename(value.filename) === 'native.json')!, "sha256"), hash(nativeBytes));
    for (const name of ['actualMvc', 'actualSubtitleController', 'actualPhysicalFileExecutor', 'actualExceptionMiddleware', 'hostStopped', 'hostDisposed']) assert.equal(native![name], true, name);
    report.nativeRaw = { filename: path.join(output, 'native/native.json'), sha256: hash(nativeBytes) };
    assert.equal(native!.observations.length, input.length);
    for (const [index, sample] of input.entries()) {
      const observation = native!.observations[index]; assert.equal(observation.name, sample.name);
      const [failed, recovered] = observation.steps;
      assert.equal(failed.executionFault.phase, fixtureValue(sample, "steps", 0, "executionFault"));
      assert.ok(failed.executionFault.failure); assert.equal(failed.executionFault.restored, true); assert.equal(failed.executionFault.cleanup, null);
      assert.equal(failed.finalResponse.status, 404);
      assert.equal(failed.diskBeforeBase64, failed.diskAfterBase64); assert.equal(recovered.diskBeforeBase64, recovered.diskAfterBase64);
      if (!sample.steps[1].browserMode) {
        assert.equal(recovered.status, 200); assert.equal(recovered.bodyComplete, true);
        assert.deepEqual(Buffer.from(recovered.bodyBase64, 'base64'), expectedBytes(sample.steps[1]));
      }
      const expected = expectedBytes(sample.steps[0]);
      assert.equal(failed.executionFault.bytes, expected.length); assert.equal(failed.executionFault.sha256, hash(expected));
    }
    for (const fixture of fallbackFontFailureFiles) {
      assert.deepEqual(await readFile(path.join(output, 'files', fixture.path)), await readFile(path.join(nodeDirectory, fixture.path)));
    }
  } catch (error) { errors.push(error); report.failed = true; report.failureType = typeof error; report.failure = sourceError(error); }
  finally {
    const cleanupErrors = [];
    if (producer && !producerJoined) try { await producer.done; } catch (error) { cleanupErrors.push(error); } finally { producerJoined = true; }
    if (producer) { report.nativeProducerMessage = producer.message?.failed ? producer.message : { failed: false }; report.cleanup.nativeProducerFinished = producerJoined; }
    report.nodeFaults = local?.faults ?? [];
    report.nodeDiagnostics = local?.diagnostics.map(value => ({ ...value, error: sourceError(value.error) })) ?? [];
    for (const [name, close] of [['fontHost', () => local?.close()], ['browser', () => browser?.close()],
      ['control', async () => { if (control?.listening) await new Promise<void>((resolve, reject) => control.close((error) => error ? reject(error) : resolve())); }]] as const) {
      try { await close(); report.cleanup[name] = 'closed'; } catch (error) { cleanupErrors.push(error); }
    }
    report.cleanup.errors = cleanupErrors.map(error => ({ failureType: typeof error, failure: sourceError(error) }));
    errors.push(...cleanupErrors);
    try { await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw combineFailures(errors, 'Font consumer and cleanup failed.');
});
