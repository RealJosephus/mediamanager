import { observationVariants } from '../helpers/observation-variants.ts';

import { testDouble } from '../helpers/test-double.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApplication, fixtureAuthentication } from '../helpers/application.ts';
import { AuthenticationService } from '../../src/users/authentication-service.js';
import { QuickConnectService } from '../../src/users/quick-connect-service.js';
import { currentQuickConnect, quickConnectInput, quickConnectObservation } from './quick-connect-current.ts';

export const requiredValidationServices = ['dotnet', 'jellyfinDll'];
const userId = 'ce100000000000000000000000000001';

test('Quick Connect current Native executes public consumers independently twice', { timeout: 600_000 }, async () => {
  const { report } = await currentQuickConnect();
  assert.equal(report.nativeExecutionRecorded, true); assert.equal(report.independentRepeatAgrees, true);
});

async function observe(t: import('node:test').TestContext, sample: typeof quickConnectInput['httpCases'][number] | typeof quickConnectInput['expiryCases'][number], expiry = false) {
  const started = Date.now(), calls: Array<{ userId: unknown; DeviceId: unknown; DeviceName: unknown; App: unknown; AppVersion: unknown; RemoteEndPoint: null }> = [] as { userId: unknown; DeviceId: unknown; DeviceName: unknown; App: unknown; AppVersion: unknown; RemoteEndPoint: null; }[], identity = observationVariants(sample).identity ?? 'ordinary';
  const initialConfiguration = { IsStartupWizardCompleted: true };
  const configuration: typeof initialConfiguration & { QuickConnectAvailable?: boolean | null } = initialConfiguration;
  let time = started, fail = false;
  const authorization = { DeviceId: 'target-device', Device: 'Target', Client: 'Target app', Version: '1.2', ...(observationVariants(sample).auth as Record<string, unknown>) };
  const direct = { async authenticateDirect(id: unknown, auth: { DeviceId: unknown; Device: unknown; Client: unknown; Version: unknown }) {
    calls.push({ userId: id, DeviceId: auth.DeviceId, DeviceName: auth.Device, App: auth.Client, AppVersion: auth.Version, RemoteEndPoint: null });
    if (fail) throw Object.assign(new Error('Controlled direct authentication failure'), { status: 401 });
    if (observationVariants(sample).prepare === 'expired-authorized') time = 0;
    if (expiry && observationVariants(sample).authorized) time = started - observationVariants(sample).tokenAgeMs!;
    return { AccessToken: 'fixture-token', ServerId: 'fixture-server' };
  } };
  const quickConnect = new QuickConnectService({ configuration, authentication: direct, now: () => new Date(time) });
  t.after(() => quickConnect.close());
  let issued: { Authenticated: boolean; Secret: string; Code: string; DeviceId: string; DeviceName: string; AppName: string; AppVersion: string; DateAdded: string | null; } | undefined;
  if (expiry) {
    time = started - observationVariants(sample).pendingAgeMs!; issued = quickConnect.initiate(authorization);
    if (observationVariants(sample).authorized) {
      time = started - observationVariants(sample).pendingAgeMs! - 60_000;
      await quickConnect.authorize(userId, issued.Code);
    }
  } else if (observationVariants(sample).prepare) {
    if (observationVariants(sample).prepare === 'expired') time = 0;
    if (observationVariants(sample).prepare === 'expired-both') time = -60_000;
    issued = quickConnect.initiate(authorization);
    if (['authorized', 'expired-authorized', 'expired-both'].includes(observationVariants(sample).prepare!)) await quickConnect.authorize(userId, issued.Code);
  }
  time = Date.now(); fail = observationVariants(sample).fail === true;
  configuration.QuickConnectAvailable = observationVariants(sample).enabled ?? true;
  const user = { Id: userId, Policy: { IsAdministrator: identity === 'admin', EnableRemoteAccess: true }, AccessSchedules: [] };
  const auth = { ...authorization, IsAuthenticated: identity !== 'anonymous', IsApiKey: identity === 'apiKey',
    IsAdministrator: ['admin', 'apiKey'].includes(identity), User: identity === 'apiKey' ? null : user,
    ...(identity === 'apiKey' ? {} : { UserId: userId }) };
  const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'quick-connect-http' });
  authentication.authenticate = async request => fixtureAuthentication(authentication, request, auth);
  const runtimeErrors: unknown[] = [];
  const application = await createTestApplication({ configuration, authentication, quickConnect,
    onError: (error: unknown) => runtimeErrors.push(error) });
  t.after(() => new Promise<Error | undefined>(resolve => application.server.close(resolve)));
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  const expand = (text: string) => text.replaceAll('$secretLower', issued?.Secret.toLowerCase() ?? '').replaceAll('$secret', issued?.Secret ?? '').replaceAll('$code', issued?.Code ?? '');
  async function send(method: string, path: string, body?: string, contentType: undefined | string = 'application/json') {
    const before = runtimeErrors.length;
    const response = await fetch(`http://127.0.0.1:${listeningPort(application.server)}${path}`, {
      method, headers: { Accept: 'application/json', ...(body !== undefined && { 'Content-Type': contentType }) },
      ...(body !== undefined && { body })
    });
    const text = await response.text(); let value = null, hasJson = false;
    if (path === '/Users/AuthenticateWithQuickConnect' && response.status === 404) {
      assert.deepEqual(runtimeErrors.slice(before), []);
      assert.equal(text, 'Error processing request.');
      assert.equal(response.headers.get('content-type'), 'text/plain');
    }
    try { value = JSON.parse(text); hasJson = true; } catch { }
    return { status: response.status, body: text, hasJson, json: value,
      contentType: response.headers.get('content-type'), allow: response.headers.get('allow') ?? '' };
  }
  let response: Awaited<ReturnType<typeof send>> | undefined;
  if (!expiry) {
    response = await send(observationVariants(sample).method!, expand(observationVariants(sample).path!), observationVariants(sample).body === undefined ? undefined : expand(observationVariants(sample).body!), observationVariants(sample).contentType);
    if (observationVariants(sample).path === '/QuickConnect/Initiate' && response.status === 200) issued = response.json;
  }
  const callsBeforeRead = [...calls], followUp: Array<{ operation: string; response: unknown }> = [];
  if (issued) for (const operation of ['poll', 'redeem', 'redeem-again', 'poll-again']) {
    const result = operation.startsWith('poll') ? await send('GET', '/QuickConnect/Connect?secret=' + issued.Secret)
      : await send('POST', '/Users/AuthenticateWithQuickConnect', JSON.stringify({ Secret: issued.Secret }));
    followUp.push({ operation, response: result });
  }
  return { name: sample.name, ...(response && { response }), followUp, started: new Date(started).toISOString(),
    finished: new Date().toISOString(), issued, calls: callsBeforeRead, callsAfterRead: calls,
    ...(expiry && { dateOffsetMs: -observationVariants(sample).pendingAgeMs! }) };
}

for (const sample of quickConnectInput.httpCases) test('Quick Connect current Native HTTP differential: ' + sample.name, async t => {
  const current = await currentQuickConnect(), actual = await observe(t, sample);
  const expected = current.native.results.find((value: { name: string }) => value.name === sample.name);
  await current.recordComparison({ scope: 'http', name: sample.name, actual, expected });
  assert.deepEqual(quickConnectObservation(actual), quickConnectObservation(expected));
});

for (const sample of quickConnectInput.expiryCases) test('Quick Connect current Native public expiry and repeated reads: ' + sample.name, async t => {
  const current = await currentQuickConnect(), actual = await observe(t, sample, true);
  const expected = current.native.expiryResults.find((value: { name: string }) => value.name === sample.name);
  await current.recordComparison({ scope: 'expiry', name: sample.name, actual, expected });
  assert.deepEqual(quickConnectObservation(actual), quickConnectObservation(expected));
});
