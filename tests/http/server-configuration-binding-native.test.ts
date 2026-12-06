import { fixtureValue, fixtureField } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { inspect } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import 'node:url';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { cloneNativeValue, parseLosslessJson, type LosslessJsonValue } from '../../src/core/json.js';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { verifyNativeBuild } from '../../tools/validation/native-build-inputs.ts';
import { describeFile } from '../../tools/validation/inventory.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';
import { serverConfigurationBindingInput } from './fixtures/server-configuration-binding/input.mts';
import { errorObservation } from '../helpers/error-observation.ts';
import { projectProblemTrace } from '../helpers/http-body-projection.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const hash = (value: BinaryLike) => createHash('sha256').update(value).digest('hex');
const enabled = Boolean(process.env.MEDIAMANAGER_JELLYFIN_DLL);
const userId = 'f81b0000000000000000000000000001';
const baseline = () => ({ ...defaultConfiguration('server'), IsStartupWizardCompleted: true,
  PreviousVersion: '10.20.30', PreviousVersionStr: '10.20.30' });
const errorJson = (_key: unknown, value: unknown) => value instanceof Error
  ? { name: value.name, ...Object.fromEntries(Object.getOwnPropertyNames(value).map(key => [key, Reflect.get(value, key)])) }
  : typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value;
interface RecordedWireResponse {
  status?: unknown;
  contentType?: unknown;
  text?: unknown;
  json?: unknown;
}

const wire = (value: RecordedWireResponse) => {
  const json = projectProblemTrace(value.json === null ? null : cloneNativeValue(value.json), value.status);
  return { status: value.status, contentType: value.contentType ?? null,
    ...(json !== null ? { json } : { text: value.text }) };
};

test('server configuration and metadata defaults match current MVC, typed setters, validation and authorization', {
  skip: !enabled, timeout: 300000,
}, async () => {
  const output = path.join(validationOutputRoot(), 'server-configuration-binding-' + randomUUID());
  await mkdir(output);
  const input = serverConfigurationBindingInput(), inputBytes = Buffer.from(JSON.stringify(input));
  const inputFile = path.join(output, 'input.json'); await writeFile(inputFile, inputBytes, { flag: 'wx' });
  const initialReport = { scope: 'Current MVC and typed model component with a controlled configuration replacement boundary.',
    inputSha256: hash(inputBytes), comparisons: [] as Array<{ sample: unknown; actual: unknown; expected: unknown }>, differences: [] as Array<{ name: string; actual: unknown; expected: unknown; message: unknown; }>, cleanup: {} as {
      nodeHostClosed?: boolean;
      errors?: unknown[];
      unownedErrors?: typeof unownedErrors;
      rawErrors?: string[];
    },
    componentAcceptance: false, phaseAcceptance: false, releaseAcceptance: false,
    excluded: ['production manager path validation and persistence', 'configuration events and runtime consumers', 'PostgreSQL and restart'] };
  const report: typeof initialReport & {
    nativeBuild?: { identitySha256: string; runtimeEntriesSha256: unknown; };
    sourceBindings?: Array<{ relative: string; source: unknown }>;
    oracle?: Awaited<ReturnType<typeof recordOracle>>;
    nativeProcessorCount?: unknown;
    failure?: ReturnType<typeof errorObservation>;
    failureRaw?: ReturnType<typeof inspect>;
  } = initialReport;
  let application: Awaited<ReturnType<typeof createTestApplication>> | undefined, failed = false, failure, activeRequest: { index: number; sample: ReturnType<typeof serverConfigurationBindingInput>[number]; open: boolean; diagnostics: Array<{ failure: unknown; raw: string; }>; replacementFailed: boolean; replacementFailure?: ReturnType<typeof errorObservation> } | null;
  const unownedErrors: Array<{ failure: unknown; raw: string; }> = [] as { failure: unknown; raw: string; }[];
  try {
    const build = await verifyNativeBuild();
    report.nativeBuild = { identitySha256: build.identitySha256, runtimeEntriesSha256: build.runtimeEntriesSha256 };
    const manifest = JSON.parse(await readFile(path.join(build.root, 'source-offer/jellyfin-source-manifest.json'), 'utf8'));
    report.sourceBindings = [];
    for (const relative of ['Jellyfin.Api/Controllers/ConfigurationController.cs', 'MediaBrowser.Model/Configuration/ServerConfiguration.cs',
      'MediaBrowser.Model/Configuration/ServerConfigurationDto.cs', 'Jellyfin.Api/Helpers/ConfigurationMapper.cs',
      'Jellyfin.Api/Helpers/ConfigurationJsonTypeInfoModifier.cs',
      'MediaBrowser.Model/Configuration/BaseApplicationConfiguration.cs', 'MediaBrowser.Model/Configuration/MetadataOptions.cs',
      'MediaBrowser.Model/System/CastReceiverApplication.cs', 'MediaBrowser.Model/Configuration/PathSubstitution.cs',
      'MediaBrowser.Model/Configuration/TrickplayOptions.cs', 'MediaBrowser.Model/Updates/RepositoryInfo.cs', 'MediaBrowser.Model/Dto/NameValuePair.cs',
      'src/Jellyfin.Extensions/Json/JsonDefaults.cs', 'src/Jellyfin.Extensions/Json/Converters/JsonVersionConverter.cs',
      'src/Jellyfin.Extensions/Json/Converters/JsonStringConverter.cs', 'Jellyfin.Server/Extensions/ApiServiceCollectionExtensions.cs',
      'Jellyfin.Api/Auth/DefaultAuthorizationPolicy/DefaultAuthorizationHandler.cs', 'Jellyfin.Api/Middleware/ExceptionMiddleware.cs']) {
      const expected = manifest.files.find((value: { path: string }) => value.path === relative); assert.ok(expected, relative);
      const source = await describeFile(path.join(build.root, 'source', relative));
      assert.equal(source.available, true, relative); assert.equal(source.sha256, expected.sha256, relative);
      report.sourceBindings.push({ relative, source });
    }
    report.oracle = await recordOracle({ project: 'tests/http/fixtures/server-configuration-binding/Oracle.csproj',
      output: path.join(output, 'native'), args: [inputFile, '{output}/native.json'] });
    const nativeBytes = await readFile(path.join(output, 'native/native.json'));
    const native = parseLosslessJson(nativeBytes.toString('utf8')) as { inputSha256: string; persistenceOrRuntimeConsumersExecuted: boolean; assemblies: Array<{ filename: string; sha256: unknown }>; processorCount: unknown; observations: Array<RecordedWireResponse & { name: string; received: unknown; live: unknown; currentRead: RecordedWireResponse | null }>; [key: string]: unknown };
    assert.equal(native!.inputSha256, hash(inputBytes));
    assert.equal(report.oracle.outputs.find((value) => path.basename(value.filename) === 'native.json')!.sha256, hash(nativeBytes));
    for (const name of ['actualMvc', 'actualController', 'actualTypedModelsAndSetters', 'actualDefaultAuthorization',
      'actualExceptionMiddleware', 'hostStopped', 'hostDisposed']) assert.equal(native![name], true, name);
    assert.equal(native!.persistenceOrRuntimeConsumersExecuted, false);
    for (const assembly of native!.assemblies) {
      assert.equal(hash(await readFile(assembly.filename)), assembly.sha256);
      assert.equal(hash(await readFile(path.join(build.runtime, path.basename(assembly.filename)))), assembly.sha256);
    }
    report.nativeProcessorCount = native!.processorCount;
    const received: unknown[] = [];
    const user = { Id: userId, Policy: { IsAdministrator: false, EnableRemoteAccess: true }, AccessSchedules: [] };
    const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'configuration-binding', isLocalNetwork: () => true });
    authentication.authenticate = async request => {
      const identity = fixtureField(request.headers, 'x-identity') ?? 'admin';
      const isAuthenticated = identity !== 'anonymous' && identity !== 'invalid';
      return fixtureAuthentication(authentication, request, { IsAuthenticated: isAuthenticated, IsApiKey: identity === 'apiKey',
        IsAdministrator: isAuthenticated && identity !== 'regular', UserId: userId, User: testDouble<NonNullable<import('../../src/users/authentication-service.js').AuthenticatedUser>>(user) });
    };
    const configurationStore = { configuration: baseline(), async replaceConfiguration(value: { IsStartupWizardCompleted: boolean; PreviousVersion: string; PreviousVersionStr: string; }) {
      received.push(cloneNativeValue(value));
      if (fixtureField(activeRequest!.sample, 'rejectReplacement')) {
        const error = Object.assign(new Error('Controlled configuration replacement failure.'), { code: 'controlled-configuration-replacement' });
        activeRequest!.replacementFailed = true; activeRequest!.replacementFailure = errorObservation(error); throw error;
      }
      this.configuration = value;
    } };
    application = await createTestApplication({ get configuration() { return configurationStore.configuration; }, configurationStore, authentication, onError: error => {
      const snapshot = { failure: errorObservation(error), raw: inspect(error, { depth: null }) };
      if (activeRequest?.open) activeRequest.diagnostics.push(snapshot);
      else unownedErrors.push(snapshot);
    } });
    await new Promise<void>((resolve, reject) => { application!.server.once('error', reject); application!.server.listen(0, '127.0.0.1', () => {
      application!.server.off('error', reject); resolve();
    }); });
    const compare = (name: string, actual: unknown, expected: unknown) => {
      try { assert.deepEqual(actual, expected, name); }
      catch (error) { report.differences.push({ name, actual, expected, message: failureProperty(error, 'message') }); }
    };
    assert.equal(native!.observations.length, input.length);
    for (const [index, sample] of input.entries()) {
      configurationStore.configuration = baseline(); received.length = 0;
      activeRequest = { index, sample, open: true, diagnostics: [], replacementFailed: false };
      const body = fixtureField(sample, 'body');
      assert.ok(body == null || typeof body === 'string');
      const response: Response = await fetch('http://127.0.0.1:' + listeningPort(application.server) + sample.path, {
        method: sample.method, headers: { Accept: (fixtureValue(sample, "accept") as string | null | undefined) ?? 'application/json', 'X-Identity': sample.identity ?? 'admin',
          ...(Object.hasOwn(sample, 'body') ? { 'Content-Type': (fixtureValue(sample, "contentType") as string | null | undefined) ?? 'application/json' } : {}) },
        ...(Object.hasOwn(sample, 'body') ? { body } : {}),
      });
      const text = await response.text(); let json: LosslessJsonValue = null;
      try { json = parseLosslessJson(text); } catch { }
      let currentRead: { status: number; contentType: string | null; text: string; json: LosslessJsonValue } | null = null;
      if (response.ok && sample.method === 'POST' && received.length) {
        const read: Response = await fetch('http://127.0.0.1:' + listeningPort(application.server) + '/System/Configuration', {
          headers: { Accept: 'application/json', 'X-Identity': sample.identity ?? 'admin' },
        });
        const text = await read.text(); let json: LosslessJsonValue = null;
        try { json = parseLosslessJson(text); } catch { }
        currentRead = { status: read.status, contentType: read.headers.get('content-type'), text, json };
      }
      activeRequest!.open = false;
      const actual = { name: sample.name, status: response.status, contentType: response.headers.get('content-type'), text, json,
        received: cloneNativeValue(received), live: cloneNativeValue(configurationStore.configuration), currentRead, diagnostics: activeRequest!.diagnostics,
        replacementFailed: activeRequest!.replacementFailed, replacementFailure: activeRequest!.replacementFailure };
      const expected = native!.observations[index]; assert.equal(expected.name, sample.name);
      compare(sample.name + ': full public wire', wire(actual), wire(expected));
      compare(sample.name + ': complete typed replacement arguments', actual.received, expected.received);
      compare(sample.name + ': complete live model', actual.live, expected.live);
      compare(sample.name + ': current configuration HTTP read', (currentRead && wire(currentRead))!, expected.currentRead && wire(expected.currentRead));
      if (fixtureValue(sample, "rejectReplacement")) assert.equal(actual.replacementFailed, true, 'The real replacement callback must enter its controlled failure.');
      report.comparisons.push({ sample, actual, expected });
    }
    assert.equal(report.differences.length, 0, report.differences.slice(0, 8).map(row => row.name).join('\n'));
    report.componentAcceptance = true;
  } catch (error) { failed = true; failure = error; report.failure = errorObservation(error); report.failureRaw = inspect(error, { depth: null }); }
  finally {
    activeRequest = null;
    const cleanupErrors = [];
    try {
      application?.beginClose(); await application?.drainRequests();
      if (application?.server.listening) await new Promise<void>((resolve, reject) => application!.server.close((error) => error ? reject(error) : resolve()));
      report.cleanup.nodeHostClosed = true;
    } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) report.componentAcceptance = false;
    report.cleanup.errors = cleanupErrors.map(error => errorObservation(error)); report.cleanup.unownedErrors = unownedErrors;
    report.cleanup.rawErrors = cleanupErrors.map(error => inspect(error, { depth: null }));
    await writeFile(path.join(output, 'comparison.json'), JSON.stringify(report, errorJson, 2) + '\n', { flag: 'wx' });
    if (cleanupErrors.length) throw new AggregateError(failed ? [failure, ...cleanupErrors] : cleanupErrors,
      'Server configuration HTTP and cleanup failed.', { cause: failed ? failure : cleanupErrors[0] });
  }
  if (failed) throw failure;
});
