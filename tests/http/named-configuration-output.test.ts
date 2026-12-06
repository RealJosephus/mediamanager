import { fixtureValue } from '../helpers/required-fixture.ts';
import { testDouble } from '../helpers/test-double.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { inspect } from 'node:util';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { NamedConfigurationStore } from '../../src/core/named-configuration-store.js';
import { defaultConfiguration, readConfigurationDocument } from '../../src/core/configuration-xml.js';
import { stringifyNativeJson } from '../../src/core/json.js';
import { currentNamedConfiguration, namedInput, namedWire, namedError } from '../core/named-configuration-current.ts';
import { configurationJson } from '../core/fixtures/configuration/observations.mts';
import { validationOutputRoot, assertValidationOutputChild } from '../../tools/validation/paths.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];

test('formal named routes retain non-finite XML values and return the current Native output failure', {
  skip: !process.env.MEDIAMANAGER_JELLYFIN_DLL, timeout: 300000,
}, async t => {
  const captured = await currentNamedConfiguration();
  const sample = namedInput.http.find(row => row.name === 'encoding-float-special');
  const expected = captured.native.http.find((row) => row.name === sample!.name);
  const repeated = captured.repeat.http.find((row) => row.name === sample!.name);
  const root = await fs.mkdtemp(path.join(validationOutputRoot(), 'named-output-')); assertValidationOutputChild(root);
  const store = new NamedConfigurationStore({ configurationDirectoryPath: path.join(root, 'config') });
  const initialReport = { scope: 'Formal configuration route/body/output with actual named XML persistence and cold read; authenticated admin gateway, no full runtime boot.',
    nativeCapture: captured.output, requests: [] as Array<{ method: string; requestBody: string | undefined; status: (Awaited<ReturnType<typeof fetch>>)['status']; contentType: string | null; headers: { [k: string]: string; }; text: string; bytes: string; json: null; error: null }>, diagnostics: [] as Array<{ request?: string; failure: ReturnType<typeof namedError>; raw: string }>,
    unowned: [] as Array<{ request?: string; failure: ReturnType<typeof namedError>; raw: string }>, cleanup: {} as Partial<Record<string, boolean>>, phaseAcceptance: false, releaseAcceptance: false };
  const report: typeof initialReport & {
    xml?: { bytes: string; nonFinitePersisted: boolean; };
    outputFailure?: ReturnType<typeof namedError>;
    outputFailureRaw?: ReturnType<typeof inspect>;
    coldNonFinite?: boolean;
    failures?: unknown;
    failureRaw?: string[];
  } = initialReport;
  const failures = [];
  let application: Awaited<ReturnType<typeof createTestApplication>>, cold: InstanceType<typeof NamedConfigurationStore>, active: string | undefined;
  try {
    const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'named-output', isLocalNetwork: () => true });
    authentication.authenticate = async request => fixtureAuthentication(authentication, request, { IsAuthenticated: true, IsApiKey: true, IsAdministrator: true });
    application = await createTestApplication({ configuration: { ...defaultConfiguration('server'), IsStartupWizardCompleted: true },
      authentication, namedConfiguration: store, onError: error => (active ? report.diagnostics : report.unowned)
        .push({ request: active, failure: namedError(error), raw: inspect(error, { depth: null }) }) });
    await new Promise<void>((resolve, reject) => { application.server.once('error', reject); application.server.listen(0, '127.0.0.1', () => {
      application.server.off('error', reject); resolve();
    }); });
    const call = async (method: string, body?: string) => {
      active = method;
      try {
        const response = await fetch('http://127.0.0.1:' + (fixtureValue(application.server.address(), "port")) + '/System/Configuration/encoding', {
          method, signal: t.signal, ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body }),
        });
        const bytes = Buffer.from(await response.arrayBuffer()), text = bytes.toString();
        const observation = { method, requestBody: body, status: response.status, contentType: response.headers.get('content-type'),
          headers: Object.fromEntries(response.headers), text, bytes: bytes.toString('base64'), json: null, error: null };
        report.requests.push(observation); return observation;
      } finally { active = undefined; }
    };
    const response = await call(sample!.method, sample!.body);
    assert.deepEqual(namedWire(response, root), namedWire(expected!.response, expected!.root));
    const filename = path.join(root, 'config', 'encoding.xml'), bytes = await fs.readFile(filename);
    report.xml = { bytes: bytes.toString('base64'), nonFinitePersisted: Number.isNaN(readConfigurationDocument(bytes, 'encoding').value!.DownMixAudioBoost) };
    assert.equal(report.xml.nonFinitePersisted, true);
    let outputFailed = false, outputFailure;
    try { stringifyNativeJson(store.getCurrentConfiguration('encoding')); }
    catch (error) { outputFailed = true; outputFailure = error; }
    assert.equal(outputFailed, true, 'The actual retained value must fail JSON output.');
    report.outputFailure = namedError(outputFailure);
    report.outputFailureRaw = inspect(outputFailure, { depth: null });
    const afterRead = await call('GET');
    assert.deepEqual(namedWire(repeated!.afterRead, repeated!.root), namedWire(expected!.afterRead, expected!.root));
    assert.deepEqual(namedWire(afterRead, root), namedWire(expected!.afterRead, expected!.root));
    cold = new NamedConfigurationStore({ configurationDirectoryPath: path.join(root, 'config') });
    report.coldNonFinite = Number.isNaN((await cold.getConfiguration('encoding'))!.DownMixAudioBoost);
    assert.equal(report.coldNonFinite, true);
  } catch (error) { failures.push(error); }
  finally {
    for (const [name, close] of [['http', async () => {
      application?.beginClose(); await application?.drainRequests();
      if (application?.server.listening) await new Promise<void>((resolve, reject) => application.server.close((error) => error ? reject(error) : resolve()));
    }], ['store', () => store.close()], ['cold', () => cold?.close()]] satisfies [unknown, unknown][]) {
      try { await close(); report.cleanup[name] = true; } catch (error) { failures.push(error); }
    }
    report.failures = failures.map(namedError);
    report.failureRaw = failures.map(error => inspect(error, { depth: null }));
    await fs.writeFile(path.join(root, 'comparison.json'), configurationJson(report), { flag: 'wx' });
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Named output and cleanup failed.', { cause: failures[0] });
});
