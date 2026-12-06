import { fixtureValue, requireFixture } from '../helpers/required-fixture.ts';

import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';

import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { request } from 'node:http';
import { MIMEType } from 'node:util';
import { setImmediate as immediate } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { FallbackFonts } from '../../src/playback/fallback-fonts.js';
import { createTestApplication } from '../helpers/application.ts';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { Localization } from '../../src/core/i18n.js';
import { defaultConfiguration, parseConfigurationXml } from '../../src/core/configuration-xml.js';
import { writeConfigurationFile } from '../../src/core/configuration-file.js';
import { cloneNativeValue, parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { StorageRegistry, VirtualFileSystem, IdentityAccessMap, StorageError } from '../../src/storage/index.js';
import { StorageFileSystem } from '../../src/storage/files.js';
import { MemoryStorageAdapter } from '../../src/storage/testing/memory-adapter.js';
import { LocalAdapter } from '../../plugins/local/adapter.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { describeFile } from '../../tools/validation/inventory.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { fallbackFontFiles, fallbackFontInput, fallbackFontFailureFiles, fallbackFontFailureInput } from './fixtures/fallback-fonts/input.mts';
import { captureFontResponse, openMissingFontHost, seedFaultFiles, sourceError } from './fixtures/fallback-fonts/node-failures.mts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const nativeEnabled = Boolean(process.env.MEDIAMANAGER_JELLYFIN_DLL);
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const userId = 'f81b0000000000000000000000000001';
const cultures = ['en-US', 'sv-SE', 'tr-TR'];
const physicalHeaders = ['content-type', 'content-length', 'last-modified', 'etag', 'cache-control', 'pragma',
  'accept-ranges', 'content-range', 'content-disposition', 'vary', 'allow'];
const errorJson = (_key: string, value: unknown) => value instanceof Error
  ? { name: value.name, message: value.message, stack: value.stack, code: failureProperty(value, 'code'), status: failureProperty(value, 'status'), statusCode: failureProperty(value, 'statusCode'),
    ...Object.fromEntries(Object.getOwnPropertyNames(value).map(key => [key, failureProperty(value, key)] as const)) }
  : typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value;
const errorValue = (error: unknown) => error === undefined ? undefined : JSON.parse(JSON.stringify(error, errorJson));
const functionalFailure = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(functionalFailure);
  const keys = value instanceof Error ? Object.getOwnPropertyNames(value).filter(key => !['name', 'stack'].includes(key)) : Object.keys(value);
  return Object.fromEntries(keys.map(key => [key, functionalFailure((value as Record<string, unknown>)[key])] as const));
};
const resolveRoot = (directory: string, value: string) => value === null || value === '' ? value : path.join(directory, value);
const options = (root: string) => ({ ...defaultConfiguration('encoding'), FallbackFontPath: root,
  EnableFallbackFont: true, SubtitleExtractionTimeoutMinutes: 31 });

type ObservedFontFailure = {
  status: number | null;
  headers: Record<string, string>;
  bodyBase64: string;
  bodyComplete: boolean;
  clientFailure: unknown;
  diskBeforeBase64: string;
  diskAfterBase64: string;
  executionFault: { phase: string; before: unknown; after: unknown; failure: unknown; restored: boolean; cleanup: unknown };
};

async function seedFiles(directory: string, files = fallbackFontFiles) {
  await mkdir(directory, { recursive: true });
  for (const entry of files) {
    const filename = path.join(directory, entry.path); await mkdir(path.dirname(filename), { recursive: true });
    const file = await open(filename, 'wx');
    try { if (entry.length !== undefined) await file.truncate(entry.length); else await file.writeFile(Buffer.from(entry.bytes, 'base64')); }
    finally { await file.close(); }
    await utimes(filename, new Date('2024-06-02T12:34:56Z'), new Date('2024-06-02T12:34:56Z'));
  }
}

async function localFiles(directory: string) {
  const registry = new StorageRegistry(); registry.registerType('font-fixture', configuration => LocalAdapter.open(configuration));
  await registry.createInstance('fonts', 'font-fixture', { root: directory, writable: false });
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/fonts', instanceId: 'fonts', capabilities: {} });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: directory, accessRoot: '/fonts',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
    returnAccess: 'These isolated fallback-font bytes remain available in the CI artifact.' });
  return { registry, fileSystem: new StorageFileSystem({ vfs, identityMap }) };
}

async function host(fallbackFonts: FallbackFonts, localization?: Localization | undefined, diagnostics: unknown[] = [], observeFailure?: (error: unknown, context: { request: import('node:http').IncomingMessage; phase: string }) => void) {
  const user = { Id: userId, Policy: { IsAdministrator: false, EnableRemoteAccess: true }, AccessSchedules: [] };
  const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'fallback-fonts', isLocalNetwork: () => true });
  authentication.authenticate = async request => {
    const identity = failureProperty(request.headers, 'x-identity') ?? 'admin';
    return testDouble<Awaited<ReturnType<typeof authentication.authenticate>>>({ IsAuthenticated: identity !== 'anonymous', IsApiKey: identity === 'apiKey',
      IsAdministrator: identity !== 'anonymous' && identity !== 'regular', UserId: userId, User: testDouble<NonNullable<import('../../src/users/authentication-service.js').AuthenticatedUser>>(user) });
  };
  const application = await createTestApplication({ configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true },
    authentication, localization, fallbackFonts, onError: (error, context) => { diagnostics.push(error); if (context) observeFailure?.(error, context); } });
  await new Promise<void>((resolve, reject) => {
    application.server.once('error', reject); application.server.listen(0, '127.0.0.1', () => {
      application.server.off('error', reject); resolve();
    });
  });
  return { ...application, origin: 'http://127.0.0.1:' + listeningPort(application.server) };
}
async function closeHost(application: Awaited<ReturnType<typeof host>> | undefined) {
  application?.beginClose(); await application?.drainRequests();
  if (application?.server.listening) await new Promise<void>((resolve, reject) => application!.server.close((error) => error ? reject(error) : resolve()));
}

interface FontResponseObservation {
  name: string; status: number | undefined; headers: import('node:http').IncomingHttpHeaders;
  bodyBase64: string; json: import('../../src/core/json.js').LosslessJsonValue; partial?: boolean;
}
async function observe(origin: string, sample: { name: string; method: string; path: string; accept?: string; identity?: string; headers?: Record<string, string>; }): Promise<FontResponseObservation> {
  const response = await fetch(origin + sample.path, { method: sample.method,
    headers: { Accept: sample.accept ?? 'application/json', 'X-Identity': sample.identity ?? 'admin', ...sample.headers } });
  const bytes = Buffer.from(await response.arrayBuffer()), headers = Object.fromEntries(response.headers);
  let json = null;
  if (headers['content-type']?.startsWith('application/json')) json = parseLosslessJson(bytes.toString());
  if (headers['content-length'] !== undefined && sample.method !== 'HEAD' && response.status !== 304) {
    assert.equal(BigInt(bytes.length), BigInt(headers['content-length']), 'Declared response length matches the complete body.');
  }
  return { name: sample.name, status: response.status, headers, bodyBase64: bytes.toString('base64'), json };
}
async function observeCancellation(application: Awaited<ReturnType<typeof host>>, sample: { method: string; headers?: Record<string, string>; accept?: string; identity?: string; replaceRoot?: string; mutateHeldRoot?: string; mutateCurrentRoot?: string; cancelAfterFirstRead?: boolean; executionFault?: string; observeFailure?: boolean; name: string; path: string }): Promise<FontResponseObservation> {
  const value = await new Promise<{ name: string; status: number | undefined; headers: import('node:http').IncomingHttpHeaders; partial: boolean; bodyBase64: string; json: null }>((resolve, reject) => {
    let received = false;
    const client = request(application.origin + sample.path, { method: sample.method,
      headers: { Accept: sample.accept ?? 'application/json', 'X-Identity': sample.identity ?? 'admin', ...sample.headers } }, response => {
      const chunks: Uint8Array<ArrayBufferLike>[] = []; let length = 0;
      response.on('error', error => { if (!received) reject(error); });
      response.on('data', chunk => {
        chunks.push(chunk); length += chunk.length;
        if (length < 1024 || received) return;
        received = true;
        const value = { name: sample.name, status: response.statusCode, headers: response.headers, partial: true,
          bodyBase64: Buffer.concat(chunks).subarray(0, 1024).toString('base64'), json: null };
        response.destroy(); client.destroy(); resolve(value);
      });
      response.once('end', () => { if (!received) reject(new Error('The physical font ended before its cancellation prefix.')); });
    });
    client.on('error', error => { if (!received) reject(error); }); client.end();
  });
  await application.drainRequests(); return value;
}
function wire(value: { headers: Readonly<Record<string, unknown>>; json: unknown; status: unknown; bodyBase64: unknown }) {
  const headers: Record<string, unknown> = Object.fromEntries(physicalHeaders.map(name => [name, value.headers[name] ?? null] as const));
  if (headers['content-type']) {
    const type = new MIMEType(String(headers['content-type']));
    headers['content-type'] = { essence: type.essence, params: Object.fromEntries(type.params) };
  }
  // JSON escape and optional-length representation may differ; every DTO field
  // and each candidate's actual Content-Length are checked independently.
  if (value.json !== null) delete headers['content-length'];
  return { status: value.status, headers, ...(value.json === null ? { bodyBase64: value.bodyBase64 } : { json: value.json }) };
}

test('fallback fonts match the actual SubtitleController, file executor, configuration aliases and storage bytes', {
  skip: !nativeEnabled, timeout: 300000,
}, async () => {
  const output = path.join(validationOutputRoot(), 'fallback-fonts-' + randomUUID()), directory = path.join(output, 'files');
  await mkdir(output, { recursive: true }); await seedFiles(directory);
  const input = fallbackFontInput(), inputBytes = Buffer.from(JSON.stringify(input)), inputFile = path.join(output, 'input.json');
  await writeFile(inputFile, inputBytes, { flag: 'wx' });
  const initialReport = { scope: 'Actual authorized MVC controller, encoding store, ManagedFileSystem and PhysicalFile result versus mapped plugin files.',
    inputSha256: hash(inputBytes), fileInputs: [] as Array<Awaited<ReturnType<typeof describeFile>>>, comparisons: [] as Array<{ sample: ({ name: string; root: string | null; steps: { name: string; method: string; path: string; }[]; })['name']; step: { name: string; method: string; path: string; }; actual: unknown; expected: unknown }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; error: ReturnType<typeof errorValue> }>, cleanup: {} as { errors?: unknown; nodeHostClosed?: boolean },
    componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false,
    excluded: ['font parsing and rendering', 'media generation', 'unmapped or relative host-path access', 'server Date and transport connection headers'] };
  const report: typeof initialReport & {
    nativeBuild?: { identitySha256: string; runtimeEntriesSha256: unknown; };
    sourceBindings?: Array<{ relative: string; source: unknown }>;
    oracle?: Awaited<ReturnType<typeof recordOracle>>;
    frameworkAssemblies?: unknown;
    nativeDiagnostics?: unknown;
    nativeFileInputs?: unknown;
    failed?: boolean;
    failureType?: string;
    failure?: ReturnType<typeof errorValue>;
    nodeDiagnostics?: unknown;
  } = initialReport;
  let registry: StorageRegistry, fallbackFonts: InstanceType<typeof FallbackFonts>, application: Awaited<ReturnType<typeof host>> | undefined, failed = false, failure;
  const diagnostics: unknown[] = [];
  try {
    for (const entry of fallbackFontFiles) report.fileInputs.push(await describeFile(path.join(directory, entry.path)));
    const build = await verifyNativeBuild();
    report.nativeBuild = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256 };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    report.sourceBindings = [];
    for (const relative of ['Jellyfin.Api/Controllers/SubtitleController.cs', 'MediaBrowser.Model/Subtitles/FontFile.cs',
      'MediaBrowser.Model/Configuration/EncodingOptions.cs', 'MediaBrowser.Model/Net/MimeTypes.cs',
      'MediaBrowser.MediaEncoding/Configuration/EncodingConfigurationFactory.cs', 'MediaBrowser.MediaEncoding/Configuration/EncodingConfigurationStore.cs',
      'MediaBrowser.Common/Configuration/EncodingConfigurationExtensions.cs', 'Emby.Server.Implementations/AppBase/BaseConfigurationManager.cs',
      'Emby.Server.Implementations/Configuration/ServerConfigurationManager.cs', 'Emby.Server.Implementations/IO/ManagedFileSystem.cs',
      'Jellyfin.Server/Extensions/ApiServiceCollectionExtensions.cs', 'src/Jellyfin.Extensions/Json/JsonDefaults.cs',
      'src/Jellyfin.Extensions/Json/Converters/JsonDateTimeConverter.cs', 'Jellyfin.Api/Auth/DefaultAuthorizationPolicy/DefaultAuthorizationHandler.cs',
      'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']) {
      const expected = manifest.files.find((value: { path: string }) => value.path === relative); assert.ok(expected, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.available, true, relative); assert.equal(source.sha256, expected.sha256, relative);
      report.sourceBindings.push({ relative, source });
    }
    report.oracle = await recordOracle({ project: 'tests/http/fixtures/fallback-fonts/Oracle.csproj',
      output: path.join(output, 'native'), args: [inputFile, output, '{output}/native.json'] });
    const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; assemblies: Array<{ filename: string; sha256: unknown }>; frameworkAssemblies: Array<{ filename: unknown; sha256: unknown }>; diagnostics: unknown; fileInputs: Array<{ filename: string; }>; observations: Array<{ name: string; initial: { bodyBase64: unknown; status: unknown; headers: { [k: string]: {} | null; }; } | { json: {} | undefined; status: unknown; headers: { [k: string]: {} | null; }; }; steps: unknown[] }>; [key: string]: unknown };
    assert.equal(native!.inputSha256, hash(inputBytes));
    assert.equal(report.oracle.outputs.find((value) => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const name of ['actualMvc', 'actualSubtitleController', 'actualServerConfigurationManager', 'actualEncodingFactory',
      'actualManagedFileSystem', 'actualPhysicalFileExecutor', 'actualDefaultAuthorization', 'actualExceptionMiddleware', 'hostStopped', 'hostDisposed']) {
      assert.equal(native![name], true, name);
    }
    for (const assembly of native!.assemblies) {
      assert.equal(hash(await readFile(assembly.filename)), assembly.sha256);
      assert.equal(hash(await readFile(path.join(build.runtime, path.basename(assembly.filename)))), assembly.sha256);
    }
    report.frameworkAssemblies = native!.frameworkAssemblies;
    for (const assembly of native!.frameworkAssemblies) assert.equal(hash(await readFile((assembly.filename as Parameters<typeof readFile>[0]))), assembly.sha256);
    report.nativeDiagnostics = native!.diagnostics;
    report.nativeFileInputs = native!.fileInputs;
    assert.equal(native!.fileInputs.length, report.fileInputs.length, 'The native host records the complete prepared file input.');
    for (const input of report.fileInputs) {
      const actual = native!.fileInputs.find((value) => path.resolve(value.filename) === path.resolve(input.filename));
      assert.ok(actual, input.filename); assert.equal(fixtureValue(actual, "sha256"), input.sha256, input.filename); assert.equal(fixtureValue(actual, "size"), input.bytes, input.filename);
    }
    const storage = await localFiles(directory); registry = storage.registry;
    const localization = new Localization({ supportedCultures: cultures });
    let current: ReturnType<typeof options>;
    fallbackFonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => current, localization });
    application = await host(fallbackFonts, localization, diagnostics);
    const compare = (name: string, actual: unknown, expected: unknown) => {
      try { assert.deepEqual(actual, expected, name); }
      catch (error) { report.differences.push({ name, actual, expected, error: errorValue(error) }); }
    };
    assert.equal(native!.observations.length, input.length);
    for (const [caseIndex, sample] of input.entries()) {
      current = options(resolveRoot(directory, sample.root!)); const held = current;
      const configFile = path.join(output, 'node-configuration', sample.name, 'encoding.xml');
      await mkdir(path.dirname(configFile), { recursive: true }); await writeConfigurationFile(configFile, 'encoding', current);
      const expectedCase = native!.observations[caseIndex]; assert.equal(expectedCase.name, sample.name);
      compare(sample.name + ': complete initial encoding', cloneNativeValue(current), expectedCase.initial);
      for (const [index, step] of sample.steps.entries()) {
        if (Object.hasOwn(step, 'replaceRoot')) { current = options(resolveRoot(directory, (fixtureValue(step, "replaceRoot") as string))); await writeConfigurationFile(configFile, 'encoding', current); }
        if (Object.hasOwn(step, 'mutateHeldRoot')) held.FallbackFontPath = resolveRoot(directory, (fixtureValue(step, "mutateHeldRoot") as string));
        if (Object.hasOwn(step, 'mutateCurrentRoot')) current.FallbackFontPath = resolveRoot(directory, (fixtureValue(step, "mutateCurrentRoot") as string));
        const before = await readFile(configFile);
        const response: FontResponseObservation = step.cancelAfterFirstRead ? await observeCancellation(application, step) : await observe(application.origin, step);
        const actual: FontResponseObservation & { current: unknown; held: unknown; disk: unknown; diskBeforeBase64: string; diskAfterBase64: string; diagnostics: unknown[] } = { ...response,
          current: cloneNativeValue(current), held: cloneNativeValue(held),
          disk: parseConfigurationXml(await readFile(configFile), 'encoding'), diskBeforeBase64: before.toString('base64'),
          diskAfterBase64: (await readFile(configFile)).toString('base64'), diagnostics: diagnostics.map(errorValue) };
        const expected = expectedCase.steps[index]; assert.equal((expected as Record<string, unknown>).name, step.name);
        const name = sample.name + '/' + step.name;
        if (step.name === 'arbitrary-extension') {
          assert.equal(actual.status, 200);
          assert.equal(actual.bodyBase64, '');
          assert.notEqual((expected as Record<string, unknown>).bodyBase64, '');
        } else compare(name + ': complete wire values and physical headers', wire(actual), wire((expected as { headers: { [x: string]: unknown; }; json: null; status: unknown; bodyBase64: unknown; })));
        for (const key of ['current', 'held', 'disk'] as const) compare(name + ': complete ' + key, actual[key], (expected as Record<string, unknown>)[key]);
        assert.equal(actual.diskAfterBase64, actual.diskBeforeBase64, name + ': the font request did not save encoding.xml.');
        assert.equal((expected as Record<string, unknown>).diskAfterBase64, (expected as Record<string, unknown>).diskBeforeBase64, name + ': the actual native request did not save encoding.xml.');
        report.comparisons.push({ sample: sample.name, step, actual, expected });
      }
    }
    for (const [index, entry] of fallbackFontFiles.entries()) {
      const filename = path.join(directory, entry.path), bytes = await readFile(filename);
      if (entry.length !== undefined) assert.equal(bytes.length, entry.length);
      else assert.deepEqual(bytes, Buffer.from(entry.bytes, 'base64'));
      assert.equal(hash(bytes), report.fileInputs[index].sha256, entry.path + ': original file bytes remain intact.');
    }
    assert.deepEqual(report.differences, [], stringifyNativeJson(report.differences.slice(0, 6)));
    report.componentAcceptance = true;
  } catch (error) { failed = true; failure = error; report.failed = true; report.failureType = typeof error; report.failure = errorValue(error); }
  finally {
    const errors = [];
    application?.beginClose();
    for (const close of [() => fallbackFonts?.close(), () => closeHost(application), () => registry?.close()]) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    report.nodeDiagnostics = diagnostics.map(errorValue);
    report.cleanup.errors = errors.map(errorValue); report.cleanup.nodeHostClosed = !application?.server.listening;
    if (errors.length) report.componentAcceptance = false;
    await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, errorJson, 2) + '\n', { flag: 'wx' });
    if (errors.length) throw new AggregateError(failed ? [failure, ...errors] : errors, ((failed ? failureProperty(failure, 'message') : (errors[0] as { message: undefined | string })?.message as undefined | string) as undefined | string), { cause: failed ? failure : errors[0] });
  }
  if (failed) throw failure;
});

test('missing fallback fonts match native HTTP status, framing, received bytes and completion at both execution boundaries', {
  skip: !nativeEnabled, timeout: 300000,
}, async t => {
  const output = path.join(validationOutputRoot(), 'fallback-font-native-failures-' + randomUUID()), directory = path.join(output, 'files');
  await mkdir(output, { recursive: true }); await seedFiles(directory, fallbackFontFailureFiles);
  const input = fallbackFontFailureInput(), inputBytes = Buffer.from(JSON.stringify(input)), inputFile = path.join(output, 'input.json');
  await writeFile(inputFile, inputBytes, { flag: 'wx' });
  const build = await verifyNativeBuild();
  const oracle = await recordOracle({ project: 'tests/http/fixtures/fallback-fonts/Oracle.csproj', output: path.join(output, 'native'),
    args: [inputFile, output, '{output}/native.json'] });
  const nativeBytes = await readFile(path.join(output, 'native/native.json')), native = parseLosslessJson(nativeBytes.toString()) as { inputSha256: string; observations: Array<{ steps: ObservedFontFailure[]; name: string }>; [key: string]: unknown };
  assert.equal(native!.inputSha256, hash(inputBytes));
  assert.equal(oracle.outputs.find(value => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
  for (const name of ['actualMvc', 'actualSubtitleController', 'actualPhysicalFileExecutor', 'actualExceptionMiddleware', 'hostStopped', 'hostDisposed']) {
    assert.equal(native![name], true, name);
  }
  assert.equal(native!.observations.length, input.length);
  const initialReport = { scope: 'Actual designated SubtitleController PhysicalFile execution and ExceptionMiddleware, with independent Node mapped-local captures of the same missing files at both execution boundaries.',
    nativeBuild: { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256 }, oracle,
    faults: [] as Array<{ sample: ({ name: string; root: string; steps: { name: string; method: string; path: string; }[]; })['name']; request: { name: string; method: string; path: string; }; response: ObservedFontFailure; completeErrorBody: unknown; bodyBytes: (ReturnType<typeof Buffer.from>)['length']; declaredLengthMatchesBody: boolean | null; classification: "incomplete-transport" | "complete-error-body" | "different-public-body" ;
      nodeResponse?: unknown;
      publicComparison?: { statusEqual: boolean; mimeEqual: boolean; bodyBytesEqual: boolean; bodyCompletionEqual: boolean; clientFailureEqual: boolean; lengthEqual: boolean; lastModifiedEqual: boolean; };
    }> };
  const report: typeof initialReport & {
    nodeRaw?: { filename: string; sha256: string; };
    nodeRecordingFailed?: boolean;
    nodeRecordingFailureType?: string;
    nodeRecordingFailure?: ReturnType<typeof sourceError>;
  } = initialReport;
  for (const [index, sample] of input.entries()) {
    const observed = native!.observations[index], [failed, recovered] = observed.steps;
    assert.equal(observed.name, sample.name); assert.equal(failed.executionFault.phase, fixtureValue(sample, "steps", 0, "executionFault"));
    assert.equal(failed.executionFault.restored, true); assert.equal(failed.executionFault.cleanup, null);
    assert.ok(failed.executionFault.failure, 'The controlled missing file must reach the actual Native file executor.');
    const bytes = Buffer.from(failed.bodyBase64, 'base64'), declared = failed.headers['content-length'];
    const completeErrorBody = failed.status !== null && failed.status >= 400 && failed.bodyComplete && bytes.toString('utf8') === 'Error processing request.';
    report.faults.push({ sample: sample.name, request: sample.steps[0], response: failed,
      completeErrorBody, bodyBytes: bytes.length, declaredLengthMatchesBody: declared === undefined ? null : BigInt(declared) === BigInt(bytes.length),
      classification: !failed.bodyComplete ? 'incomplete-transport' : completeErrorBody ? 'complete-error-body' : 'different-public-body' });
    const selected = fallbackFontFailureFiles.find(file => sample.steps[1].path.endsWith(path.basename(file.path)));
    const expected = selected!.length === undefined ? Buffer.from(selected!.bytes, 'base64') : Buffer.alloc(selected!.length);
    assert.equal(recovered.status, 200); assert.equal(recovered.bodyComplete, true);
    assert.deepEqual(Buffer.from(recovered.bodyBase64, 'base64'), expected);
    if (recovered.headers['content-length'] !== undefined) assert.equal(BigInt(recovered.headers['content-length']), BigInt(expected.length));
    assert.deepEqual(await readFile(path.join(directory, selected!.path)), expected);
    assert.equal(failed.diskAfterBase64, failed.diskBeforeBase64); assert.equal(recovered.diskAfterBase64, recovered.diskBeforeBase64);
  }
  const nodeRoot = path.join(output, 'node'), nodeDirectory = path.join(nodeRoot, 'files');
  await seedFaultFiles(nodeDirectory);
  const initialNode = { inputSha256: hash(inputBytes), observations: [] as Array<{ name: string; steps: unknown[]; }>, diagnostics: [] as Array<{ error: unknown; request?: string; phase: string }>, cleanup: {} as {
    closed?: boolean;
    failed?: boolean;
    failureType?: string;
    failure?: ReturnType<typeof sourceError>;
  }, fileInputs: [] as Array<Awaited<ReturnType<typeof describeFile>>> };
  const node: typeof initialNode & { failed?: boolean; failureType?: string; failure?: ReturnType<typeof sourceError> } = initialNode;
  for (const file of fallbackFontFailureFiles) node.fileInputs.push(await describeFile(path.join(nodeDirectory, file.path)));
  let local: Awaited<ReturnType<typeof openMissingFontHost>> | undefined, nodeFailed = false, nodeFailure;
  try {
    local = await openMissingFontHost({ directory: nodeDirectory });
    for (const [index, sample] of input.entries()) {
      const fault = local.arm(sample.steps[0]), failed = (await captureFontResponse(local.origin, sample.steps[0], t.signal) as (Awaited<ReturnType<typeof import('./fixtures/fallback-fonts/node-failures.mts').captureFontResponse>>) & { executionFault: { failure: unknown; phase: unknown; restored: unknown; cleanup: unknown; bytes: unknown; sha256: unknown }; finalResponse: unknown });
      await local.drain();
      failed.executionFault = (fault.executionFault as typeof failed.executionFault); failed.finalResponse = fault.finalResponse;
      const observation: { name: string; steps: Array<Awaited<ReturnType<typeof captureFontResponse>>> } = { name: sample.name, steps: [failed] }; node.observations.push(observation);
      assert.ok(fixtureValue(failed, "executionFault"), 'The selected real missing-file boundary must execute.');
      failed.executionFault.failure = sourceError(fault.sourceFailure);
      const recovered = await captureFontResponse(local.origin, sample.steps[1], t.signal); await local.drain();
      observation.steps.push(recovered);
      assert.equal(fixtureValue(failed, "executionFault", "phase"), fixtureValue(sample, "steps", 0, "executionFault"));
      assert.equal(fixtureValue(failed, "executionFault", "restored"), true); assert.equal(fixtureValue(failed, "executionFault", "cleanup"), null);
      const sourceCode = failureProperty(fault.sourceFailure, 'code');
      assert.ok(sourceCode === 'ENOENT' || sourceCode === 'not-found', 'The real mapped local file operation must report its missing source.');
      assert.equal(failed.status, 404);
      const mime = requireFixture(failed.headers['content-type'], 'font error content type');
      assert.match(mime, /^text\/plain(?:;|$)/u);
      const fixture = fallbackFontFailureFiles.find(file => sample.steps[1].path.endsWith(path.basename(file.path)));
      const expected = fixture!.length === undefined ? Buffer.from(fixture!.bytes, 'base64') : Buffer.alloc(fixture!.length);
      assert.equal(fixtureValue(failed, "executionFault", "bytes"), expected.length); assert.equal(fixtureValue(failed, "executionFault", "sha256"), hash(expected));
      assert.equal(recovered.status, 200); assert.equal(recovered.bodyComplete, true); assert.equal(recovered.clientFailure, null);
      assert.deepEqual(Buffer.from(recovered.bodyBase64, 'base64'), expected);
      assert.equal(Number(recovered.headers['content-length']), expected.length);
      assert.deepEqual(await readFile(path.join(nodeDirectory, fixture!.path)), expected);
      const nativeResponse = report.faults[index].response;
      report.faults[index].nodeResponse = failed;
      report.faults[index].publicComparison = {
        statusEqual: failed.status === nativeResponse.status,
        mimeEqual: new MIMEType(mime).essence === new MIMEType(nativeResponse.headers['content-type']!).essence,
        bodyBytesEqual: failed.bodyBase64 === nativeResponse.bodyBase64,
        bodyCompletionEqual: failed.bodyComplete === nativeResponse.bodyComplete,
        clientFailureEqual: Boolean(failed.clientFailure) === Boolean(nativeResponse.clientFailure),
        lengthEqual: failed.headers['content-length'] === nativeResponse.headers['content-length'],
        lastModifiedEqual: failed.headers['last-modified'] === nativeResponse.headers['last-modified'],
      };
      assert.ok(Object.values(report.faults[index].publicComparison).every(Boolean), JSON.stringify(report.faults[index].publicComparison));
    }
    for (const [index, file] of fallbackFontFailureFiles.entries()) {
      assert.equal(hash(await readFile(path.join(nodeDirectory, file.path))), node.fileInputs[index].sha256);
    }
  } catch (error) { nodeFailed = true; nodeFailure = error; node.failed = true; node.failureType = typeof error; node.failure = sourceError(error); }
  finally {
    node.diagnostics = local?.diagnostics.map(value => ({ ...value, error: sourceError(value.error) })) ?? [];
    try { await local?.close(); node.cleanup.closed = true; }
    catch (error) {
      node.cleanup.failed = true; node.cleanup.failureType = typeof error; node.cleanup.failure = sourceError(error);
      nodeFailure = nodeFailed ? new AggregateError([nodeFailure, error], 'Missing-file capture and cleanup failed.', { cause: nodeFailure }) : error; nodeFailed = true;
    }
    try {
      await writeFile(path.join(nodeRoot, 'raw.json'), JSON.stringify(node, errorJson, 2) + '\n', { flag: 'wx' });
      report.nodeRaw = { filename: path.join(nodeRoot, 'raw.json'), sha256: hash(await readFile(path.join(nodeRoot, 'raw.json'))) };
    } catch (error) {
      report.nodeRecordingFailed = true; report.nodeRecordingFailureType = typeof error; report.nodeRecordingFailure = sourceError(error);
      nodeFailure = nodeFailed ? new AggregateError([nodeFailure, error], 'Missing-file capture and recording failed.', { cause: nodeFailure }) : error; nodeFailed = true;
    }
  }
  try { await writeFile(path.join(output, 'report.json'), JSON.stringify(report, errorJson, 2) + '\n', { flag: 'wx' }); }
  catch (error) { throw nodeFailed ? new AggregateError([nodeFailure, error], 'Missing-file capture and report failed.', { cause: nodeFailure }) : error; }
  if (nodeFailed) throw nodeFailure;
  t.diagnostic(JSON.stringify({ scope: report.scope,
    faults: report.faults.map(value => ({ sample: value.sample, classification: value.classification, status: value.response.status,
      bodyBytes: value.bodyBytes, declaredLengthMatchesBody: value.declaredLengthMatchesBody,
      before: value.response.executionFault.before, after: value.response.executionFault.after,
      publicComparison: value.publicComparison })) }));
});

test('fallback font lookup keeps the first OIC storage entry, including its empty-body result', async t => {
  const registry = new StorageRegistry(); registry.registerType('fixture', () => new MemoryStorageAdapter({ pageSize: 1 }));
  await registry.createInstance('fonts', 'fixture', {});
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/fonts', instanceId: 'fonts', capabilities: { create: true, replace: true } });
  const identityMap = new IdentityAccessMap(); identityMap.addPrefix({ identityRoot: '/configured-fonts', accessRoot: '/fonts', style: 'posix', returnAccess: 'Isolated font entry order.' });
  await vfs.write('/fonts/FIRST.TTF', new Uint8Array(), { size: 0n });
  await vfs.write('/fonts/first.ttf', Buffer.from('second nonempty'), { size: 15n });
  let current = options('/configured-fonts');
  const fonts = new FallbackFonts({ fileSystem: new StorageFileSystem({ vfs, identityMap }), getEncodingOptions: () => current });
  const application = await host(fonts);
  t.after(async () => { try { await fonts.close(); } finally { try { await closeHost(application); } finally { await registry.close(); } } });
  const result = await observe(application.origin, { name: 'first-empty', method: 'GET', path: '/FallbackFont/Fonts/first.ttf' });
  assert.equal(result.status, 200); assert.equal(result.bodyBase64, '');
  current = options(''); await fonts.list(); assert.equal(current.EnableFallbackFont, false);
  current = options(' '); await assert.rejects(fonts.list(), { code: 'invalid-path' }); assert.equal(current.EnableFallbackFont, true);
  current = options('/unmapped'); await assert.rejects(fonts.list(), { code: 'not-found' }); assert.equal(current.EnableFallbackFont, true);
});

async function controlledStream(t: import('node:test').TestContext, failures: { closeFailure?: unknown; completeRead?: boolean; readFailure?: undefined | null | string | number | boolean } = {}) {
  const { closeFailure, readFailure, completeRead = false } = failures;
  const failClose = Object.hasOwn(failures, 'closeFailure'), failRead = Object.hasOwn(failures, 'readFailure');
  const output = path.join(validationOutputRoot(), 'fallback-font-close-' + randomUUID()), directory = path.join(output, 'files');
  await mkdir(output, { recursive: true }); await seedFiles(directory, [
    { path: 'fonts-A/Body.TTF', bytes: 'AAECAwQFBgcICQoLDA0ODw==' },
    { path: 'fonts-A/stream.woff', length: 256 * 1024 },
  ]);
  const storage = await localFiles(directory), original = storage.fileSystem.openRead.bind(storage.fileSystem);
  const opened = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  const continueRead = Promise.withResolvers<void>();
  let active = true, abortReason: { message: unknown; code: unknown; status: unknown; statusCode: unknown; };
  storage.fileSystem.openRead = async (filename, { signal, ...rest } = {}) => {
    const file = (await original(filename, { signal, ...rest }) as (import('../../src/storage/contracts.js').StorageReadHandle<AsyncIterable<Uint8Array<ArrayBufferLike>> | Iterable<Uint8Array<ArrayBufferLike>>>) & { stream: { return: () => PromiseLike<unknown> } });
    if (!active) return file;
    const stopped = Promise.withResolvers<void>(), abort = () => { abortReason = signal!.reason; stopped.reject(abortReason); };
    signal!.addEventListener('abort', abort, { once: true });
    // Observe the abort promise immediately, including cancellation while the
    // real storage iterator is yielding its first chunk.
    stopped.promise.catch(() => {});
    return { ...file, stream: (async function* () {
      try {
        for await (const chunk of file.stream) {
          yield chunk; opened.resolve();
          if (failRead) { await continueRead.promise; throw readFailure; }
          if (completeRead) continue;
          if (signal!.aborted) throw signal!.reason; await stopped.promise;
        }
      } finally { signal!.removeEventListener('abort', abort); await file.stream.return?.(); }
    })(), async close() {
      closing.resolve(); await release.promise;
      try { await file.close(); if (failClose) throw closeFailure; released.resolve(); }
      catch (error) { released.reject(error); throw error; }
    } };
  };
  released.promise.catch(() => {});
  const diagnostics: undefined | unknown[] = [], fonts = new FallbackFonts({ fileSystem: storage.fileSystem,
    getEncodingOptions: () => options(path.join(directory, 'fonts-A')) });
  const application = await host(fonts, undefined, diagnostics);
  let client: ReturnType<typeof request>;
  const read = () => new Promise((resolve, reject) => {
    client = request(application.origin + '/FallbackFont/Fonts/stream.woff', response => {
      let received = false;
      response.once('data', () => { received = true; resolve(response); });
      response.once('end', () => { if (!received) reject(new Error('The accepted font reader produced no bytes; HTTP ' + response.statusCode)); });
      response.once('error', error => { if (!received) reject(error); });
    });
    client.once('error', reject); client.end();
  });
  t.after(async () => {
    continueRead.resolve(); release.resolve(); active = false; client?.destroy();
    let failed = false, primary;
    try { await fonts.close(); } catch (error) { failed = true; primary = error; }
    try { await closeHost(application); } finally { await storage.registry.close(); }
    t.diagnostic(JSON.stringify({ phase: 'font-stream-cleanup', diagnostics: diagnostics.map(value => ({ type: typeof value, value: errorValue(value) })) }));
    if (failed) {
      if (!failClose) throw primary;
      if (failRead) assertReadCleanupFailure((primary as { message: unknown; code: unknown; status: unknown; statusCode: unknown; }), readFailure, closeFailure);
      else if (completeRead) assert.deepEqual(functionalFailure(primary), functionalFailure(closeFailure));
      else assertReleaseFailure((primary as { message: unknown; code: unknown; status: unknown; statusCode: unknown; }), (closeFailure as Error & { code: string; }), abortReason);
    }
  });
  return { fonts, application, directory, storage, diagnostics, opened, closing, release, released,
    continueRead, read, get abortReason() { return abortReason; }, allowOrdinaryReads() { active = false; } };
}

function assertReadCleanupFailure(error: unknown, primary: unknown, cleanup: unknown) {
  assert.equal(Object.hasOwn(Object(error), 'cause'), true);
  assert.deepEqual(functionalFailure(failureProperty(error, 'cause')), functionalFailure(primary));
  assert.deepEqual((failureProperty(error, 'errors') as unknown[]).map(functionalFailure), [primary, cleanup].map(functionalFailure));
  for (const key of (['code', 'status', 'statusCode'] as const)) assert.equal(failureProperty(error, key), failureProperty(primary, key));
  return true;
}

function assertReleaseFailure(error: { message: unknown; code: unknown; status: unknown; statusCode: unknown; }, expected: Error & { code: string; }, abortReason: { message: unknown; code: unknown; status: unknown; statusCode: unknown }) {
  assert.ok(abortReason, 'The controlled physical reader captured its actual cancellation reason.');
  assertReadCleanupFailure(error, abortReason, expected);
  assert.equal(error.message, abortReason.message); assert.equal(error.code, abortReason.code);
  assert.equal(error.status, abortReason.status); assert.equal(error.statusCode, abortReason.statusCode);
  return true;
}

test('fallback font service close cancels an accepted HTTP reader, rejects new work and awaits real storage release', { timeout: 30000 }, async t => {
  const state = await controlledStream(t), response = (await state.read() as { destroy: () => unknown }); await state.opened.promise;
  const ending = state.fonts.close(); let completed = false; ending.then(() => { completed = true; }, () => { completed = true; });
  await state.closing.promise; await immediate(); assert.equal(completed, false, 'Close is waiting for the accepted reader to release.');
  await assert.rejects(state.fonts.list(), { code: 'closed' });
  await assert.rejects(state.fonts.file('Body.TTF'), { code: 'closed' });
  state.release.resolve(); await state.released.promise; await ending;
  response.destroy(); state.allowOrdinaryReads();
  assert.deepEqual(await state.storage.fileSystem.readFile(path.join(state.directory, 'fonts-A/Body.TTF')), Buffer.from('AAECAwQFBgcICQoLDA0ODw==', 'base64'));
  t.diagnostic(JSON.stringify({ phase: 'closed-font-diagnostics', diagnostics: state.diagnostics.map(errorValue) }));
});

test('an HTTP font cancellation closes its plugin reader and preserves complete cleanup failures', { timeout: 30000 }, async t => {
  const cause = Object.assign(new Error('Controlled physical reader release cause.'), { code: 'fixture-release-cause' });
  const cleanup = Object.assign(new Error('Controlled failure after the physical reader closed.', { cause }), { code: 'fixture-release' });
  const state = await controlledStream(t, { closeFailure: cleanup }), response = (await state.read() as { destroy: () => unknown }); await state.opened.promise;
  response.destroy(); await state.closing.promise; state.release.resolve(); await assert.rejects(state.released.promise, { code: 'fixture-release' });
  await assert.rejects(state.fonts.close(), error => {
    t.diagnostic(JSON.stringify({ phase: 'physical-font-cancellation-and-release',
      failure: errorValue(error), cancellation: errorValue(state.abortReason), cleanup: errorValue(cleanup) }));
    return assertReleaseFailure((error as { message: unknown; code: unknown; status: unknown; statusCode: unknown; }), cleanup, state.abortReason);
  });
  state.allowOrdinaryReads(); assert.equal((await stat(path.join(state.directory, 'fonts-A/Body.TTF'))).size, 16);
});

const falsyReasons = [['false', false], ['zero', 0], ['empty-string', ''], ['null', null], ['undefined', undefined]] satisfies [unknown, unknown][];

test('completed HTTP font bodies retain falsy source cleanup failures until owner close', { timeout: 30000 }, async t => {
  for (const [kind, reason] of falsyReasons) await t.test(kind, async current => {
    const state = await controlledStream(current, { completeRead: true, closeFailure: reason });
    const response = await fetch(state.application.origin + '/FallbackFont/Fonts/Body.TTF', { signal: current.signal });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from('AAECAwQFBgcICQoLDA0ODw==', 'base64'));
    await state.closing.promise;
    const ending = state.fonts.close(); let settled = false;
    ending.then(() => { settled = true; }, () => { settled = true; });
    await immediate(); assert.equal(settled, false, 'Owner close waits for the physical source cleanup.');
    state.release.resolve();
    await assert.rejects(state.released.promise, actual => { assert.equal(actual, reason); return true; });
    await assert.rejects(ending, actual => { assert.equal(actual, reason); return true; });
    await state.application.drainRequests();
    state.allowOrdinaryReads();
    assert.deepEqual(await state.storage.fileSystem.readFile(path.join(state.directory, 'fonts-A/Body.TTF')),
      Buffer.from('AAECAwQFBgcICQoLDA0ODw==', 'base64'));
    await assert.rejects(state.fonts.list(), { code: 'closed' });
  });
});

test('published font read and cleanup failures preserve falsy primary reasons in order', { timeout: 30000 }, async t => {
  for (const [kind, reason] of falsyReasons) await t.test(kind, async current => {
    const cleanup = Object.assign(new Error('The actual font source failed after releasing its file.',
      { cause: { name: 'business-name', stack: 'business-stack', value: kind } }), { code: 'fixture-release', status: 507 });
    const state = await controlledStream(current, { readFailure: reason, closeFailure: cleanup });
    const response = (await state.read() as { once: (arg1: string, arg2: (value: void | PromiseLike<void>) => void) => void }); await state.opened.promise;
    assert.equal(fixtureValue(response, "statusCode"), 200);
    const disconnected = new Promise<void>(resolve => response.once('close', resolve));
    state.continueRead.resolve(); await state.closing.promise; await disconnected;
    const ending = state.fonts.close(); let settled = false;
    ending.then(() => { settled = true; }, () => { settled = true; });
    await immediate(); assert.equal(settled, false, 'A failed public stream still owns its physical cleanup.');
    state.release.resolve();
    await assert.rejects(state.released.promise, actual => {
      assert.deepEqual(functionalFailure(actual), functionalFailure(cleanup)); return true;
    });
    await assert.rejects(ending, (actual: { message: unknown; code: unknown; status: unknown; statusCode: unknown; }) => assertReadCleanupFailure(actual, reason, cleanup));
    await state.application.drainRequests();
    state.allowOrdinaryReads();
    assert.equal((await state.storage.fileSystem.readFile(path.join(state.directory, 'fonts-A/Body.TTF'))).length, 16);
  });
});

test('font owner close preserves a pending directory operation rejecting a falsy storage reason', { timeout: 30000 }, async t => {
  for (const [kind, reason] of falsyReasons) await t.test(kind, async current => {
    const output = path.join(validationOutputRoot(), 'fallback-font-pending-' + randomUUID()); await mkdir(output, { recursive: true });
    const storage = await localFiles(output), underlying = storage.fileSystem.stat.bind(storage.fileSystem);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    storage.fileSystem.stat = async (...args) => {
      await underlying(...args); entered.resolve(); await release.promise; throw reason;
    };
    const fonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => options(output) });
    current.after(async () => {
      release.resolve();
      try { await assert.rejects(fonts.close(), actual => { assert.equal(actual, reason); return true; }); }
      finally { await storage.registry.close(); }
    });
    const reading = fonts.list(), readingRejected = assert.rejects(reading, actual => { assert.equal(actual, reason); return true; });
    await entered.promise;
    const ending = fonts.close(), endingRejected = assert.rejects(ending, actual => { assert.equal(actual, reason); return true; });
    let settled = false; ending.then(() => { settled = true; }, () => { settled = true; });
    await immediate(); assert.equal(settled, false, 'Close drains the already admitted storage operation.');
    release.resolve(); await readingRejected; await endingRejected;
    await assert.rejects(fonts.list(), { code: 'closed' });
    current.diagnostic(JSON.stringify({ phase: 'font-directory-close', reasonType: typeof reason, reason }));
  });
});

async function unpublishedFontFixture(t: import('node:test').TestContext) {
  const output = path.join(validationOutputRoot(), 'fallback-font-unpublished-' + randomUUID()), directory = path.join(output, 'files');
  await mkdir(output, { recursive: true }); await seedFiles(directory, fallbackFontFailureFiles);
  const storage = await localFiles(directory), original = storage.fileSystem.openRead.bind(storage.fileSystem);
  type FaultOptions = { stage: string; reason: unknown; outerModified?: string; cleanup?: unknown };
  type Fault = FaultOptions & { filename: string; url: string; closeEntered: PromiseWithResolvers<void>; releaseClose: PromiseWithResolvers<void>;
    released: PromiseWithResolvers<void>; response?: import('node:http').ServerResponse; beforeThrow?: { headersSent: boolean; headers: import('node:http').OutgoingHttpHeaders };
    sourcePrefix?: unknown; pending?: ReturnType<typeof read> };
  const observations: Array<{ url: unknown; phase: unknown; error: unknown }> = [], faults: Fault[] = [];
  let selected: Fault | undefined, application: Awaited<ReturnType<typeof host>>, expectedCloseFailure: unknown, closeFailureExpected = false;
  storage.fileSystem.openRead = async (...args) => {
    const fault = selected, handle = await original(...args);
    if (!fault) return handle;
    let iterator: AsyncIterator<Uint8Array> | undefined;
    const close = async () => {
      fault.closeEntered.resolve(); await fault.releaseClose.promise;
      try { await iterator?.return?.(); }
      finally { await handle.close(); fault.released.resolve(); }
      if (Object.hasOwn(fault, 'cleanup')) throw fault.cleanup;
    };
    const record = () => {
      assert.ok(fault.response, 'The HTTP request must own the response before the storage read.');
      fault.beforeThrow = { headersSent: fault.response.headersSent, headers: { ...fault.response.getHeaders() } };
    };
    if (fixtureValue(fault, "stage") === 'open') { record(); await close(); throw fault.reason; }
    assert.ok(Symbol.asyncIterator in handle.stream, 'The local adapter must return an async byte stream.');
    iterator = handle.stream[Symbol.asyncIterator]();
    const stream: AsyncIterableIterator<Uint8Array> = { [Symbol.asyncIterator]() { return this; }, async next() {
      const value = await iterator!.next(); fault.sourcePrefix = value.value;
      record(); throw fault.reason;
    } };
    return { ...handle, stream, close };
  };
  const fonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => options(path.join(directory, 'fonts-A')) });
  application = await host(fonts, undefined, [], (error: unknown, { request, phase }) => observations.push({ url: request.url, phase, error }));
  application.server.prependListener('request', (_request, response) => {
    response.setHeader('X-Outer-Font', 'retained');
    if (selected) { selected.response = response; if (fixtureValue(selected, "outerModified")) response.setHeader('Last-Modified', (fixtureValue(selected, "outerModified") as string | number | string[])); }
  });
  t.after(async () => {
    selected = undefined;
    for (const fault of faults) fault.releaseClose.resolve();
    const errors = [];
    for (const operation of [async () => {
      if (closeFailureExpected) await assert.rejects(fonts.close(), actual => {
        assert.deepEqual(functionalFailure(actual), functionalFailure(expectedCloseFailure)); return true;
      });
      else await fonts.close();
    }, () => closeHost(application), () => storage.registry.close()]) {
      try { await operation(); } catch (error) { errors.push(error); }
    }
    t.diagnostic(JSON.stringify({ phase: 'unpublished-font-cleanup', observations: observations.map(value => ({
      url: value.url, phase: value.phase, reasonType: typeof value.error, reason: errorValue(value.error) })) }));
    if (errors.length) throw new AggregateError(errors, 'Unpublished font fixture cleanup failed.', { cause: errors[0] });
  });
  const read = async (url: string) => {
    const response = await fetch(application.origin + url, { signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) });
    const bytes = Buffer.from(await response.arrayBuffer()); await application.drainRequests();
    const headers = Object.fromEntries(response.headers);
    if (headers['content-length'] !== undefined && !headers['content-encoding']) {
      assert.equal(BigInt(headers['content-length']), BigInt(bytes.length), 'The local declared GET length matches its complete unencoded body.');
    }
    return { status: response.status, headers, bytes };
  };
  return {
    fault(filename: string, values: FaultOptions) {
      const fault: Fault = { ...values, filename, url: '/FallbackFont/Fonts/' + filename + '?case=' + randomUUID(),
        closeEntered: Promise.withResolvers<void>(), releaseClose: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      faults.push(fault); selected = fault; return Object.assign(fault, { pending: read(fault.url) });
    },
    observation(fault: { url: unknown }) { return observations.find(value => value.url === fault.url && value.phase === 'response-stream'); },
    expectCloseFailure(value: unknown) { closeFailureExpected = true; expectedCloseFailure = value; },
    async recover(filename: string) {
      selected = undefined;
      const result = await read('/FallbackFont/Fonts/' + filename + '?recovered=' + randomUUID());
      const fixture = fallbackFontFailureFiles.find(file => path.basename(file.path) === filename);
      const expected = fixture!.length === undefined ? Buffer.from(fixture!.bytes, 'base64') : Buffer.alloc(fixture!.length);
      assert.equal(result.status, 200); assert.deepEqual(result.bytes, expected);
      assert.deepEqual(await storage.fileSystem.readFile(path.join(directory, 'fonts-A', filename)), expected);
      return result;
    },
  };
}

test('unpublished font open and first-read failures deliver complete error bodies and restore outer headers', { timeout: 60000 }, async t => {
  const state = await unpublishedFontFixture(t), errorBytes = Buffer.from('Error processing request.');
  const reasons = [...falsyReasons,
    ['error-status', Object.assign(new Error('The real local font reader failed.', { cause: null }), { code: 'font-read', status: 503 })],
    ['business-object', { message: 'The font backend refused the read.', name: 'business-name', stack: 'business-stack', statusCode: 509, errors: [false, undefined] } as { message: string; name: string; stack: string; statusCode: number; errors: Array<undefined | boolean> } & { status?: never }]];
  for (const filename of ['Body.TTF', 'Large.woff']) for (const stage of ['open', 'first-read']) {
    for (const [kind, reason] of reasons) await t.test(filename + '/' + stage + '/' + kind, async () => {
      const outerModified = filename === 'Body.TTF' ? 'Fri, 01 Jan 1999 00:00:00 GMT' : undefined;
      const fault = state.fault(filename, { stage, reason, outerModified });
      await fault.closeEntered.promise;
      assert.equal(fixtureValue(fault, "beforeThrow", "headersSent"), false);
      if (stage === 'first-read') assert.ok((fixtureValue(fault, "sourcePrefix", "byteLength") as number) > 0, 'The real local reader produced source bytes before the public iterator rejected.');
      fault.releaseClose.resolve(); await fault.released.promise;
      const result = await fault.pending;
      assert.equal(result.status, failureProperty(reason, 'status') ?? failureProperty(reason, 'statusCode') ?? 500);
      assert.deepEqual(result.bytes, errorBytes); assert.equal(result.bytes.length, Buffer.byteLength('Error processing request.'));
      assert.match(result.headers['content-type'], /^text\/plain(?:;|$)/u);
      assert.equal(result.headers['content-language'], 'en-US'); assert.equal(result.headers['x-outer-font'], 'retained');
      assert.equal(result.headers['last-modified'], outerModified);
      const observed = state.observation(fault); assert.ok(observed, 'The original font request keeps its actual failure.');
      assert.deepEqual(functionalFailure(observed.error), functionalFailure(reason));
      t.diagnostic(JSON.stringify({ phase: 'unpublished-font-read', filename, stage, kind, before: fixtureValue(fault, "beforeThrow"),
        response: { status: result.status, headers: result.headers, bodyBase64: result.bytes.toString('base64') } }));
      await state.recover(filename);
    });
  }
});

test('an unpublished font read retains its complete error response when real source cleanup also fails', { timeout: 30000 }, async t => {
  const state = await unpublishedFontFixture(t);
  const primary = Object.assign(new Error('The real font reader failed before publishing bytes.', { cause: { name: 'business-name', stack: 'business-stack' } }),
    { code: 'font-read', statusCode: 503 });
  const cleanup = Object.assign(new Error('The font source failed after its actual file release.', { cause: undefined }), { code: 'font-close', status: 507 });
  const fault = state.fault('Large.woff', { stage: 'first-read', reason: primary, cleanup });
  await fault.closeEntered.promise; assert.equal(fixtureValue(fault, "beforeThrow", "headersSent"), false);
  fault.releaseClose.resolve(); await fault.released.promise;
  const result = await fault.pending, observed = state.observation(fault);
  assert.equal(result.status, 503); assert.equal(result.bytes.toString(), 'Error processing request.');
  assert.equal(result.headers['x-outer-font'], 'retained'); assert.match(result.headers['content-type'], /^text\/plain(?:;|$)/u);
  assertReadCleanupFailure(observed!.error, primary, cleanup); state.expectCloseFailure(observed!.error);
  await state.recover('Large.woff');
});

test('font directory errors preserve the original storage failure instead of returning an empty success', async t => {
  const output = path.join(validationOutputRoot(), 'fallback-font-errors-' + randomUUID()); await mkdir(output, { recursive: true });
  const storage = await localFiles(output), underlying = storage.fileSystem.stat.bind(storage.fileSystem);
  const cause = Object.assign(new Error('Controlled storage permission cause.'), { code: 'permission-cause' });
  const denied = Object.assign(new StorageError('permission-denied', 'The configured font directory cannot be read.'), { cause });
  storage.fileSystem.stat = new Proxy(underlying, { async apply(target, receiver, args: Parameters<typeof underlying>) {
    if (args[0] === output) throw denied;
    return Reflect.apply(target, receiver, args);
  } });
  const current = options(output), fonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => current });
  t.after(async () => { try { await fonts.close(); } finally { await storage.registry.close(); } });
  for (const operation of [() => fonts.list(), () => fonts.file('Body.TTF')]) await assert.rejects(operation(), error => {
    t.diagnostic(JSON.stringify({ phase: 'font-directory-read-failure', failure: errorValue(error) }));
    assert.deepEqual(errorValue(error), errorValue(denied)); return true;
  });
  assert.equal(current.EnableFallbackFont, true);
});

test('an accepted font operation keeps its chosen root while later calls read the replacement current', async t => {
  const output = path.join(validationOutputRoot(), 'fallback-font-scope-' + randomUUID()); await mkdir(output, { recursive: true });
  await seedFiles(output, [{ path: 'A/Shared.ttf', bytes: 'b2xk' }, { path: 'B/Shared.ttf', bytes: 'bmV3LWJ5dGVz' }]);
  const storage = await localFiles(output), underlying = storage.fileSystem.stat.bind(storage.fileSystem);
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>(), oldRoot = path.join(output, 'A');
  let hold = true, current = options(oldRoot);
  storage.fileSystem.stat = new Proxy(underlying, { async apply(target, receiver, args: Parameters<typeof underlying>) {
    const [filename] = args;
    if (filename === oldRoot && hold) { hold = false; entered.resolve(); await proceed.promise; }
    return Reflect.apply(target, receiver, args);
  } });
  const fonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => current }), application = await host(fonts);
  t.after(async () => { proceed.resolve(); try { await fonts.close(); } finally { try { await closeHost(application); } finally { await storage.registry.close(); } } });
  const readingOld = fonts.list(); await entered.promise;
  current = options(path.join(output, 'B')); proceed.resolve();
  const old = await readingOld; assert.equal(old.length, 1); assert.equal(old[0].Name, 'Shared.ttf'); assert.equal(old[0].Size, 3n);
  const latest = await observe(application.origin, { name: 'current-root', method: 'GET', path: '/FallbackFont/Fonts/Shared.ttf' });
  assert.equal(latest.status, 200); assert.equal(Buffer.from(latest.bodyBase64, 'base64').toString(), 'new-bytes');
  assert.equal((await readFile(path.join(oldRoot, 'Shared.ttf'))).toString(), 'old');
});

test('a client disconnected during font selection drains without waiting for a later response close event', { timeout: 30000 }, async t => {
  const output = path.join(validationOutputRoot(), 'fallback-font-disconnect-' + randomUUID()); await mkdir(output, { recursive: true });
  await seedFiles(output, [{ path: 'A/Shared.ttf', bytes: 'b2xk' }]);
  const storage = await localFiles(output), underlying = storage.fileSystem.stat.bind(storage.fileSystem), root = path.join(output, 'A');
  const selected = Promise.withResolvers<void>(), continueSelection = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  let hold = true;
  storage.fileSystem.stat = new Proxy(underlying, { async apply(target, receiver, args: Parameters<typeof underlying>) {
    const [filename] = args;
    if (filename === root && hold) { hold = false; selected.resolve(); await continueSelection.promise; }
    return Reflect.apply(target, receiver, args);
  } });
  const diagnostics: undefined | unknown[] = [], fonts = new FallbackFonts({ fileSystem: storage.fileSystem, getEncodingOptions: () => options(root) }), application = await host(fonts, undefined, diagnostics);
  let client: ReturnType<typeof request>;
  t.after(async () => {
    client?.destroy(); continueSelection.resolve();
    try { await fonts.close(); } finally { try { await closeHost(application); } finally { await storage.registry.close(); } }
  });
  application.server.once('request', (_request, response) => response.once('close', () => disconnected.resolve()));
  client = request(application.origin + '/FallbackFont/Fonts/Shared.ttf'); client.on('error', () => {}); client.end();
  await selected.promise; client.destroy(); await disconnected.promise; continueSelection.resolve();
  await application.drainRequests(); await fonts.close();
  assert.deepEqual(await storage.fileSystem.readFile(path.join(root, 'Shared.ttf')), Buffer.from('old'));
  t.diagnostic(JSON.stringify({ phase: 'disconnected-font-selection-diagnostics', diagnostics: diagnostics.map(errorValue) }));
});
