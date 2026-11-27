
import { fixtureValue } from '../helpers/required-fixture.ts';
import { fixtureField } from '../helpers/required-fixture.ts';
import { observationVariants } from '../helpers/observation-variants.ts';
import { testDouble } from '../helpers/test-double.ts';

import type { BinaryLike } from 'node:crypto';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fstatSync } from 'node:fs';
import { request } from 'node:http';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ImageProcessor } from '../../src/images/processor.js';
import { ImageService } from '../../src/images/service.js';
import { MetadataImageAssets } from '../../src/metadata/image-assets.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { createTestApplication } from '../helpers/application.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const source = new URL('./fixtures/processor/grid.png', import.meta.url);
const sourceSha = 'dae6cccb9c43213b28013b3877bc48ae64c8613d8dfbde6efabdb4529ba7cd1e';
const itemId = '79c70af2-ff3f-4d37-a987-1201253e518f';
const errorBody = Buffer.from('Error processing request.');
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const outcome = <Value>(pending: Value | PromiseLike<Value>) => Promise.resolve(pending).then(
  value => ({ failed: false as const, value }), reason => ({ failed: true as const, reason }));
const fdStat = (descriptor: number) => {
  try { return Promise.resolve(fstatSync(descriptor)); }
  catch (error) { return Promise.reject(error); }
};
const reasons = () => [['false', false], ['zero', 0], ['empty-string', ''], ['null', null], ['undefined', undefined],
  ['error', Object.assign(new Error('The actual image resource failed.', { cause: { name: 'business-cause', stack: 'business-stack' } }),
    { code: 'IMAGE_SOURCE', status: 500, statusCode: 509, errors: [false, 0, '', null, undefined], details: { source: 'owned-local' } })],
  ['business', { name: 'business-name', stack: 'business-stack', message: 'The image resource refused the operation.',
    code: 'IMAGE_SOURCE', status: 500, statusCode: 507, cause: undefined, errors: [false, null], details: { source: 'owned-local' } }]] as const;
const functional = (value: unknown): unknown => value === null || typeof value !== 'object' ? value : Array.isArray(value) ? value.map(functional)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(value), ...(value instanceof Error
    ? ['message', 'code', 'status', 'statusCode', 'cause', 'errors'].filter(key => key in value) : [])])]
    .filter(key => !(value instanceof Error && ['name', 'stack'].includes(key))).map(key => [key, functional((value as Record<string, unknown>)[key])]));
function observed(value: readonly unknown[]): unknown[];
function observed(value: object): Record<string, unknown>;
function observed(value: unknown): unknown;
function observed(value: unknown): unknown {
  return value === null || typeof value !== 'object' ? value : Array.isArray(value) ? value.map(observed)
  : Object.fromEntries([...new Set([...Object.getOwnPropertyNames(value), ...(value instanceof Error
    ? ['name', 'message', 'code', 'status', 'statusCode', 'cause', 'errors'].filter(key => key in value) : [])])]
    .map(key => [key, observed((value as Record<string, unknown>)[key])]));
}
const sameReason = (actual: unknown, expected: unknown) => assert.deepEqual(functional(actual), functional(expected));
const bytesValue = (bytes: Buffer) => ({ bytes: bytes.length, sha256: hash(bytes), base64: bytes.toString('base64') });
const capture = (url: string | URL, signal: AbortSignal) => new Promise<{ status: undefined | number; headers: unknown; bytes: Buffer<ArrayBuffer>; ended: boolean; transportErrors: Array<unknown> } | { requestFailed: boolean; bytes: Buffer<ArrayBuffer>; ended: boolean; transportError: ReturnType<typeof observed> }>(resolve => {
  const pending = request(url, { signal }, response => {
    const chunks: Uint8Array<ArrayBufferLike>[] = [], errors: unknown[] = [];
    const finish = (ended: boolean) => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks), ended, transportErrors: errors });
    response.on('data', chunk => chunks.push(chunk)); response.once('end', () => finish(true));
    response.once('error', error => { errors.push(observed(error)); finish(false); }); response.once('close', () => finish(false));
  });
  pending.once('error', error => resolve({ requestFailed: true, bytes: Buffer.alloc(0), ended: false, transportError: observed(error) })); pending.end();
});

interface ProcessorFault {
  stage: string;
  reason: unknown;
  entered: boolean;
  cleanupFailure?: boolean;
}

async function fixture(t: import('node:test').TestContext) {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'image-processor-failures-')), files = path.join(root, 'files');
  await fs.mkdir(files); const bytes = await fs.readFile(source); assert.equal(hash(bytes), sourceSha);
  await fs.writeFile(path.join(root, 'source.png'), bytes); await fs.writeFile(path.join(files, 'grid.png'), bytes);
  const initialReport = { input: { filename: fileURLToPath(source), ...bytesValue(bytes) }, cases: [] as Array<unknown>, reads: [] as Array<{ case: typeof activeCase; path: string; descriptor: number; closed: boolean; bytes: number; stage: string } | { case: typeof activeCase; path: string; closed: boolean }>, faults: [] as Array<unknown>, diagnostics: [] as Array<{ case: typeof activeCase; reasonType: "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; reason: ReturnType<typeof observed>; message: unknown } | { case: typeof activeCase; reasonType: "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"; reason: ReturnType<typeof observed>; phase: string | undefined; request: string | undefined }>, sends: [] as Array<unknown>, http: [] as Array<unknown>,
    cleanup: {} as Record<string, unknown>, fixtureDisposal: {}, scope: 'Real Local adapter, VFS, image assets and processor; actual HTTP image route with controlled item/image input, no PostgreSQL or Native execution claim.',
    serialization: 'Primitive and own-property comparisons execute before JSON, including undefined. Only actual Error name/stack are projected for functional comparisons.',
    phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & { baseline?: unknown } = initialReport;
  const registry = new StorageRegistry(), operations: unknown[] = [], readers: Array<{ close: (() => Promise<void>); observation: unknown }> = [], actualSends: unknown[] = [], diagnostics: Array<{ case: unknown; reason: unknown; message: unknown }> = [];
  let processor: InstanceType<typeof ImageProcessor>, service: InstanceType<typeof ImageService>, application: Awaited<ReturnType<typeof createTestApplication>>, selected: ProcessorFault | undefined, activeCase: string | undefined, baseline: Awaited<ReturnType<ImageProcessor['process']>>, assets: InstanceType<typeof MetadataImageAssets>;
  const track = <Value>(pending: Promise<Value>) => { const result = outcome(pending); operations.push(result); return result; };
  t.after(async () => {
    const errors = [];
    await Promise.allSettled(operations);
    try { for (const { observation } of readers) assert.equal((observation as Record<string, unknown>).closed, true); } catch (error) { errors.push(error); }
    for (const reader of readers) if (!fixtureValue(reader, "observation", "closed")) try { await reader.close(); } catch (error) { errors.push(error); }
    for (const [name, close] of [['images', () => service?.close()], ['processor', () => processor?.close()],
      ['application', async () => { application?.beginClose(); await application?.drainRequests(); }],
      ['http', () => application && new Promise<void>((resolve, reject) => {
        application.server.close((error) => error ? reject(error) : resolve()); application.server.closeIdleConnections();
      })], ['storage', () => registry.close()]] satisfies [unknown, unknown][]) {
      try { await close(); report.cleanup[name] = 'closed'; } catch (error) { errors.push(error); }
    }
    try {
      for (const { observation } of readers) assert.equal((observation as Record<string, unknown>).closed, true);
      if (processor && assets) {
        const late = await outcome(processor.process({ image: { Path: path.join(files, 'grid.png') }, assets }));
        assert.equal(late.failed, true); report.cleanup.processorAdmission = observed(late);
      }
      if (assets) { const late = await outcome(assets.stat(path.join(files, 'grid.png'))); assert.equal(late.failed, true); report.cleanup.storageAdmission = observed(late); }
      if (application) assert.equal(application.server.listening, false);
    } catch (error) { errors.push(error); }
    report.cleanup.errors = observed(errors);
    try {
      assert.equal(path.dirname(root), output); assert.equal(path.dirname(files), root);
      await fs.rm(files, { recursive: true }); report.fixtureDisposal = { directory: files, removed: true };
    } catch (error) { errors.push(error); report.fixtureDisposal = { failed: true, reason: observed((error as Error)), reasonType: typeof error }; }
    try { await fs.writeFile(path.join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n'); } catch (error) { errors.push(error); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Image processor fixture cleanup failed.', { cause: errors[0] });
  });
  registry.registerType('processor-local', config => LocalAdapter.open(config));
  const adapter = await registry.createInstance('processor', 'processor-local', { root: files, writable: true });
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/processor', instanceId: 'processor', capabilities: {
    create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true } });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: files, accessRoot: '/processor',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32', returnAccess: 'Owned image processor fixture files.' });
  const fileSystem = new StorageFileSystem({ vfs, identityMap }), filename = path.join(files, 'grid.png');
  assets = new MetadataImageAssets({ fileSystem, vfs, identityMap });
  const stat = adapter.stat.bind(adapter), openRead = adapter.openRead.bind(adapter), readFile = fileSystem.readFile.bind(fileSystem);
  const mark = (fault: ProcessorFault, stage: string, value: { size?: string; kind?: string; source?: ReturnType<typeof bytesValue> }) => { fault.entered = true; report.faults.push({ case: activeCase, stage, reasonType: typeof fault.reason, reason: observed(fault.reason), ...value }); };
  adapter.stat = async (value, options) => {
    const actual = await stat(value, options), fault = selected;
    if (value === '/grid.png' && fault?.stage === 'stat') { mark(fault, 'stat', { size: String(actual.size), kind: actual.kind }); throw fault.reason; }
    return actual;
  };
  adapter.openRead = async (value, options) => {
    const fault = selected;
    if (value === '/grid.png' && ['read', 'http-open'].includes(fault?.stage!)) {
      const file = await adapter.openFile!(value, 'r', options), descriptor = file.fd, info = await file.stat({ bigint: true });
      const initialObservation = { case: activeCase, path: value, descriptor, closed: false, bytes: 0, stage: fault!.stage };
      const observation: typeof initialObservation & { fdRelease?: ReturnType<typeof observed>; cleanupReason?: number; source?: ReturnType<typeof bytesValue> } = initialObservation;
      report.reads.push(observation); let closing;
      const close = () => closing ??= (async () => {
        await file.close(); observation.closed = true;
        const released = await outcome(fdStat(descriptor)); assert.equal(released.failed, true); assert.equal(released.reason?.code, 'EBADF');
        observation.fdRelease = observed(released);
        if (fault!.cleanupFailure) { observation.cleanupReason = 0; throw 0; }
      })();
      readers.push({ close, observation });
      if (fault!.stage === 'http-open') { await close(); mark(fault!, 'http-open', { size: String(info.size) }); throw fault!.reason; }
      return { size: info.size, modified: new Date(Number(info.mtimeNs / 1000000n)).toISOString(), close,
        stream: (async function* () {
          const buffer = Buffer.alloc(Number(info.size)), result = await file.read(buffer, 0, buffer.length, 0);
          const actual = buffer.subarray(0, result.bytesRead); assert.deepEqual(actual, bytes);
          observation.bytes = actual.length; observation.source = bytesValue(actual); yield actual;
          mark(fault!, 'read', { source: bytesValue(actual) }); throw fault!.reason;
        })() };
    }
    const handle = await openRead(value, options), observation = { case: activeCase, path: value, closed: false };
    report.reads.push(observation);
    const close = async () => { await handle.close(); observation.closed = true; };
    readers.push({ close, observation }); return { ...handle, close };
  };
  type ReadOptions = Exclude<Parameters<StorageFileSystem['readFile']>[1], string>;
  function cacheRead(name: string, options?: ReadOptions & { encoding?: null }): Promise<Buffer>;
  function cacheRead(name: string, options: BufferEncoding | (ReadOptions & { encoding: BufferEncoding })): Promise<string>;
  function cacheRead(name: string, options: BufferEncoding | ReadOptions): Promise<Buffer | string>;
  async function cacheRead(name: string, options: BufferEncoding | ReadOptions = {}) {
    const actual = await readFile(name, options), fault = selected;
    if (fault?.stage === 'cache' && name === baseline?.path) {
      assert.deepEqual(actual, baseline.bytes);
      assert.ok(Buffer.isBuffer(actual));
      mark(fault, 'cache', { source: bytesValue(actual) });
      throw fault.reason;
    }
    return actual;
  }
  fileSystem.readFile = cacheRead;
  const logger = { error: (reason: unknown, message: unknown) => {
    diagnostics.push({ case: activeCase, reason, message });
    report.diagnostics.push({ case: activeCase, reasonType: typeof reason, reason: observed(reason), message });
  } };
  processor = new ImageProcessor({ fileSystem, cachePath: path.join(files, 'cache'), logger });
  const image = { Path: filename, Type: 'Primary', Width: 20, Height: 12, DateModified: '2024-01-01T00:00:00Z' };
  const processImage = () => processor.process({ image, assets, Width: 8, Quality: 80, SupportedOutputFormats: ['Png'] });
  const recovery = async (name: string) => {
    selected = undefined; const result = await processImage(); assert.equal(result.original, false); assert.equal(result.mimeType, 'image/png');
    assert.deepEqual(await processor.getImageSize(result.bytes, result.path!), { Width: 8, Height: 5 });
    if (baseline) assert.deepEqual(result.bytes, baseline.bytes);
    assert.deepEqual(await fs.readFile(result.path!), result.bytes); assert.deepEqual(await assets.read(filename), bytes);
    assert.deepEqual(await fs.readFile(source), bytes); await fs.writeFile(path.join(root, name + '.png'), result.bytes);
    return result;
  };
  baseline = await recovery('baseline'); report.baseline = { path: baseline.path, ...bytesValue(baseline.bytes) };
  const record = (name: string, result: { failed?: boolean; reason?: unknown; result?: unknown; response?: { status: unknown; headers: unknown; body: ReturnType<typeof bytesValue> }; recovered?: { status: unknown; headers: unknown; body: ReturnType<typeof bytesValue> }; sourceFailure?: unknown }, extra: { reasonType?: string; recovered?: ReturnType<typeof bytesValue> } = {}) => report.cases.push({ name, ...observed(result), ...observed(extra) });
  const fault = (name: string, stage: string, reason: unknown, extra: { cleanupFailure?: boolean } = {}) => { activeCase = name; selected = { stage, reason, entered: false, ...extra }; return selected; };
  const http = async () => {
    service = new ImageService(testDouble<NonNullable<ConstructorParameters<typeof ImageService>[0]>>({ fileSystem, vfs, identityMap, processor, logger }));
    service.load = async id => { assert.equal(id!.replaceAll('-', '').toLowerCase(), itemId.replaceAll('-', '').toLowerCase());
      return testDouble<Awaited<ReturnType<ImageService['load']>>>({ item: { Id: itemId, Name: 'Controlled image input', Type: 'Movie' }, imageAssets: assets, images: [image] }); };
    const result = service.result.bind(service);
    service.result = input => {
      const value = result(input), send = value.send;
      value.send = async (...args) => {
        const requestCase = activeCase;
        const actual = observationVariants(await outcome(send(...args))); actualSends.push({ case: requestCase, ...actual });
        report.sends.push({ case: requestCase, reasonType: typeof actual.reason, ...observed(actual) });
        if (actual.failed) throw actual.reason;
        return actual.value;
      };
      return value;
    };
    application = await createTestApplication({ configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true },
      authentication: { async authenticate() { return { IsAuthenticated: true, IsAdministrator: true }; }, authorize() {} }, images: service,
      onError: (reason: Error, context) => report.diagnostics.push({ case: activeCase, reasonType: typeof reason, reason: observed(reason), phase: context?.phase, request: context?.request.url }) });
    await new Promise<void>((resolve, reject) => { application.server.once('error', reject); application.server.listen(0, '127.0.0.1', resolve); });
    return 'http://127.0.0.1:' + listeningPort(application.server) + '/Items/' + itemId + '/Images/Primary';
  };
  return { root, bytes, filename, assets, processor, process: processImage, recovery, fault, record, track, http,
    sendResults: () => actualSends, diagnosticsFor: (name: string) => diagnostics.filter(value => value.case === name),
    capture: async (url: string | URL) => { const value = await capture(url, t.signal); report.http.push({ case: activeCase, ...value, bytes: bytesValue(value.bytes) }); return value; },
    readersClosed: () => { for (const { observation } of readers) if (fixtureValue(observation, "case") === activeCase) assert.equal((observation as Record<string, unknown>).closed, true); },
    read: () => assets.read(filename), clearFault() { selected = undefined; } };
}

test('image processor retains actual stat reasons and recovers the same real PNG conversion', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const [label, reason] of reasons()) await t.test(label, async () => {
    const fault = current.fault('stat-' + label, 'stat', reason), original = structuredClone(functional(reason));
    const result = await current.track(current.process()); assert.equal(result.failed, true); assert.equal(fault!.entered, true);
    sameReason(result.reason, reason); assert.deepEqual(functional(reason), original);
    const recovered = await current.recovery('stat-' + label); current.record('stat-' + label, result, { reasonType: typeof reason, recovered: bytesValue(recovered.bytes) });
  });
});

test('real cache read failures keep original-image fallback and recover existing converted bytes', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const [label, reason] of reasons()) await t.test(label, async () => {
    const name = 'cache-' + label, fault = current.fault(name, 'cache', reason), result = await current.process(); assert.equal(fault!.entered, true);
    assert.equal(result.original, true); assert.equal(result.path, current.filename); assert.equal(result.mimeType, 'image/png');
    for (const entry of current.diagnosticsFor(name)) sameReason(entry.reason, reason);
    assert.deepEqual(await current.read(), current.bytes);
    const recovered = await current.recovery('cache-' + label); current.record('cache-' + label, { result }, { reasonType: typeof reason, recovered: bytesValue(recovered.bytes) });
  });
});

test('image asset reads retain real chunk failures and ordered cleanup after actual descriptor release', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const cleanupFailure of [false, true]) for (const [label, reason] of reasons()) await t.test((cleanupFailure ? 'read-and-close/' : 'read/') + label, async () => {
    const name = (cleanupFailure ? 'read-close-' : 'read-') + label, fault = current.fault(name, 'read', reason, { cleanupFailure });
    const result = await current.track(current.read()); assert.equal(result.failed, true); assert.equal(fault!.entered, true);
    current.readersClosed();
    if (!cleanupFailure) sameReason(result.reason, reason);
    else {
      assert.equal(Object.hasOwn(result.reason, 'cause'), true); sameReason(result.reason.cause, reason);
      sameReason(result.reason.errors, [reason, 0]);
      for (const key of ['code', 'status', 'statusCode']) if (fixtureField(reason, key) !== undefined) assert.equal(result.reason[key], fixtureValue(reason, key));
    }
    current.clearFault(); assert.deepEqual(await current.read(), current.bytes);
    const recovered = await current.recovery(name); current.record(name, result, { reasonType: typeof reason, recovered: bytesValue(recovered.bytes) });
  });
});

test('actual image HTTP failures preserve source causes, complete error bodies and subsequent original PNGs', { timeout: 60000 }, async t => {
  const current = await fixture(t), url = await current.http();
  for (const stage of ['stat', 'http-open']) for (const [label, reason] of reasons()) await t.test(stage + '/' + label, async () => {
    const name = 'http-' + stage + '-' + label, fault = current.fault(name, stage, reason);
    const response = observationVariants(await current.capture(url)); assert.equal(fault!.entered, true); assert.equal(response.ended, true);
    assert.equal(response.status, 500); assert.deepEqual(response.bytes, errorBody); assert.equal((fixtureValue(response.headers, 'content-type') as string)?.split(';')[0], 'text/plain');
    if (fixtureValue(response, "headers", 'content-length') !== undefined) assert.equal(Number((response.headers as Record<string, unknown>)['content-length']), response.bytes.length);
    const send = (current.sendResults() as ReadonlyArray<{ case: string; }>).find((value: { case: string; }) => value.case === name); assert.equal(fixtureField(send, 'failed'), true);
    sameReason(fixtureValue(send, "reason"), reason); current.readersClosed();
    current.clearFault(); const recovered = observationVariants(await current.capture(url)); assert.equal(recovered.status, 200); assert.equal(recovered.ended, true);
    assert.deepEqual(recovered.bytes, current.bytes); assert.equal((fixtureValue(recovered.headers, 'content-type') as string)?.split(';')[0], 'image/png');
    if (fixtureValue(recovered, "headers", 'content-length') !== undefined) assert.equal(Number((recovered.headers as Record<string, unknown>)['content-length']), recovered.bytes.length);
    await fs.writeFile(path.join(current.root, name + '.png'), recovered.bytes);
    current.record(name, { response: { status: response.status, headers: response.headers, body: bytesValue(response.bytes) },
      recovered: { status: recovered.status, headers: recovered.headers, body: bytesValue(recovered.bytes) }, sourceFailure: send });
  });
});
