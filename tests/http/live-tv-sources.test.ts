import { fixtureField } from '../helpers/required-fixture.ts';


import { testDouble } from '../helpers/test-double.ts';
import type { RouteRegistrar } from '../../src/http/route-contracts.js';
import test from 'node:test';
import { fixtureAuthentication } from '../helpers/application.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerLiveTvSourceRoutes } from '../../src/http/live-tv-source-routes.js';
import { AuthenticationService } from '../../src/users/authentication-service.js';

test('source action registration preserves elevation, typed bodies, aliases and password/query conversion', async () => {
  const routes = new Map<string, { handler: unknown; options: { policy?: unknown; bindBody?: unknown } }>();
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const sources = Object.fromEntries(['saveTunerHost', 'deleteTunerHost', 'getTunerHostTypes', 'discoverTuners',
    'saveListingProvider', 'deleteListingsProvider', 'getLineups', 'getChannelMappingOptions', 'setChannelMapping']
    .map(name => [name, (...args: unknown[]) => { calls.push({ name, args }); return args[0]; }] as const));
  const bytes = Buffer.from('{"fixture":true}'); sources.getCountries = () => bytes;
  const register: RouteRegistrar = (method: string, paths: string | readonly string[], handler: unknown,
    options: { policy?: unknown; bindBody?: unknown } = {}) => {
    for (const route of typeof paths === 'string' ? [paths] : paths) routes.set(method + ' ' + route, { handler, options });
  };
  type LiveTvSourceActions = NonNullable<Parameters<typeof registerLiveTvSourceRoutes>[1]['liveTvSources']>;
  registerLiveTvSourceRoutes(register, { liveTvSources: sources as LiveTvSourceActions });
  const authentication = new AuthenticationService({ store: testDouble<import('../../src/database/query-contracts.js').PostgresStore<import('../../src/users/device-contracts.js').DeviceDatabase>>({}), users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof AuthenticationService>[0]>["users"]>>({}), serverId: 'source-action-control' });
  const ordinary = fixtureAuthentication(authentication, {}, { IsAuthenticated: true, User: { Policy: { EnableLiveTvAccess: true } } });
  for (const [name, { options }] of routes) {
    const readAccess = ['GET /LiveTv/TunerHosts/Types', 'GET /LiveTv/ListingProviders/Default', 'GET /LiveTv/ListingProviders/Lineups'].includes(name);
    const { policy } = options;
    assert.ok(typeof policy === 'string', name);
    assert.equal(policy, readAccess ? 'LiveTvAccess' : 'RequiresElevation', name);
    if (!readAccess) assert.throws(() => authentication.authorize(ordinary, { policy }), { status: 403 });
  }
  const invoke = async (name: string, query = '', source?: string): Promise<unknown> => {
    const route = routes.get(name);
    assert.ok(typeof route?.handler === 'function', name);
    const context: { query: URLSearchParams; request: { headers: object }; body?: unknown } = { query: new URLSearchParams(query), request: { headers: {} } };
    if (source !== undefined) {
      assert.ok(typeof route.options.bindBody === 'function', name);
      context.body = Reflect.apply(route.options.bindBody, undefined, [null, source, { embyClient: false }]);
    }
    return Reflect.apply(route.handler, undefined, [context]);
  };
  await invoke('POST /LiveTv/TunerHosts', '', '{"type":"controlled","tunercount":"2"}');
  assert.equal(fixtureField(calls.at(-1)!.args[0], 'TunerCount'), 2); assert.equal(fixtureField(calls.at(-1)!.args[0], 'AllowHWTranscoding'), true);
  for (const suffix of ['Discover', 'Discvover']) {
    await invoke('GET /LiveTv/Tuners/' + suffix, 'NEWDEVICESONLY=true');
    assert.deepEqual(calls.at(-1), { name: 'discoverTuners', args: [true] });
  }
  const beforeInvalid = calls.length;
  await assert.rejects(invoke('GET /LiveTv/Tuners/Discover', 'newDevicesOnly=1'), { status: 400 });
  assert.equal(calls.length, beforeInvalid);
  await invoke('POST /LiveTv/ListingProviders', 'pw=' + encodeURIComponent(' controlled fixture ') + '&validateLogin=true', '{"Type":"controlled"}');
  assert.equal(fixtureField(calls.at(-1)!.args[0], 'Password'), createHash('sha1').update(' controlled fixture ').digest('hex'));
  assert.deepEqual(calls.at(-1)!.args[1], { validateListings: false, validateLogin: true, check: undefined });
  await invoke('POST /LiveTv/ListingProviders', 'pw=%20%20', '{"Password":"retained-fixture"}');
  assert.equal(fixtureField(calls.at(-1)!.args[0], 'Password'), 'retained-fixture');
  await invoke('GET /LiveTv/ListingProviders/Lineups', 'id=%20%20&type=%20controlled%20&country=US');
  assert.deepEqual(calls.at(-1)!.args, [{ type: ' controlled ', id: null, location: null, country: 'US' }]);
  assert.equal(((await invoke('DELETE /LiveTv/TunerHosts', 'id=%20%20')) as Record<string, unknown>).status, 204);
  assert.deepEqual(calls.at(-1)!.args, [null, undefined]);
  for (const [path, name] of [['TunerHosts', 'deleteTunerHost'], ['ListingProviders', 'deleteListingsProvider']]) {
    const action = 'POST /LiveTv/' + path + '/Delete';
    await assert.rejects(invoke(action, 'Id='), { status: 400 });
    await invoke(action, 'Id=source');
    assert.deepEqual(calls.at(-1), { name, args: ['source', undefined] });
  }
  await assert.rejects(invoke('POST /LiveTv/ChannelMappings', '', '{}'), { status: 400 });
  await assert.rejects(invoke('POST /LiveTv/TunerHosts', '', 'null'), { status: 400 });
  await invoke('POST /LiveTv/ChannelMappings', '', '{"providerid":1,"tunerchannelid":true,"providerchannelid":"epg"}');
  assert.deepEqual(calls.at(-1)!.args, ['1', 'true', 'epg', undefined]);
  const result = await invoke('GET /LiveTv/ListingProviders/SchedulesDirect/Countries') as { send: (arg1: { method: string; }, arg2: unknown) => unknown };
  const headers: Record<string, unknown> = {}, chunks: Uint8Array<ArrayBufferLike>[] = [];
  await result.send({ method: 'GET' }, { setHeader: (key: string | number, value: unknown) => { headers[key] = value; }, write: (chunk: unknown) => chunks.push((chunk as Uint8Array<ArrayBuffer | SharedArrayBuffer>)), end() {} });
  assert.equal(headers['Content-Type'], 'application/json'); assert.deepEqual(Buffer.concat(chunks), bytes);
});
