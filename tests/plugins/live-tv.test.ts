import { fixtureObject, fixtureValue } from '../helpers/required-fixture.ts';
import type { LiveTvExtensionKind } from '../../src/plugins/live-tv-contract.js';
import type { OpenPluginHost } from '../../src/plugins/host.js';

import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PluginHost } from '../../src/plugins/host.js';
import { LiveTvTunerService } from '../../src/library/live-tv-tuner-service.js';
import { liveTvSignalPositions, validateNativeLiveTvSource } from '../../src/plugins/live-tv-contract.js';
import * as sdk from '../../packages/plugin-sdk/live-tv/contract.js';
import { pluginFixture, readPluginEntry } from './fixture.ts';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';

const source = <Value extends object = {}>(changes: Value = {} as Value) => ({ mode: 'native', profile: 'native', mediaSource: {
  Id: 'native_fixture', Path: 'http://127.0.0.1:12345/auto/v1', Protocol: 'Http',
  SupportsTranscoding: true, UseMostCompatibleTranscodingProfile: true,
  RequiredHttpHeaders: { 'X-Controlled': 'retained' }, ...changes,
} });
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const aborting = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

async function packageSource(fixture: { root: string; readonly host: OpenPluginHost ; reopen(): Promise<OpenPluginHost >; }, code: string, directory = path.join(fixture.root, 'source-' + randomUUID())) {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@test/live-tv', version: '0.1.0', type: 'module',
    dependencies: { '@mediamanager/plugin-sdk': '0.1.0' }, mediamanager: { id: 'live-tv', name: 'Controlled Live TV', entry: 'index.js' } }));
  await writeFile(path.join(directory, 'index.js'), code);
  return directory;
}

const providers = await readPluginEntry(new URL('./fixtures/hosted-live-tv/plugin.mts', import.meta.url));

test('a replaced tuner loses outstanding readers and drains late configuration before restart', { timeout: 30000 }, async t => {
  const activations: PluginCapabilities[] = [], maintenance: PluginCapabilities[] = [];
  const fixture = await pluginFixture(t, { options: { 'live-tv': {
    ready: (api: PluginCapabilities) => activations.push(api),
    cleanup: (api: PluginCapabilities) => maintenance.push(api),
  } } });
  const directory = await packageSource(fixture, [
    'export function activate(context) { context.onReady(context.options.ready); }',
    'export function clearCache(context, capabilities) { context.options.cleanup(capabilities); }',
  ].join('\n'));
  let releases = 0, admissions = 0;
  const released = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const tuner = { Id: 'station', Type: 'network', TunerCount: 1, Url: 'http://127.0.0.1/feed' };
  await fixture.host.connect({ liveTv: {
    admitRead() {
      admissions++;
      return {
        async getConfiguration() {
          await finish.promise;
          return { TunerHosts: [tuner], ListingProviders: [{ Password: 'not exposed' }] };
        },
        release() { if (++releases === 2) released.resolve(); },
      };
    },
  } });
  await fixture.host.install(directory);
  const { admitRead } = activations[0].liveTv!;
  const idle = admitRead(), pending = admitRead();
  const rejected = assert.rejects(pending.getConfiguration(), { name: 'AbortError' });
  const replacing = fixture.host.clearCache('live-tv');
  try {
    await released.promise;
    await turn();
    assert.equal(activations.length, 1);
    assert.equal(maintenance.length, 0);
    assert.throws(admitRead, { name: 'AbortError' });
    await assert.rejects(idle.getConfiguration(), { name: 'AbortError' });
    idle.release(); pending.release();
    assert.equal(releases, 2);
  } finally { finish.resolve(); }
  await Promise.all([replacing, rejected]);
  assert.equal('liveTv' in maintenance[0], false);
  const next = activations[1].liveTv!.admitRead();
  assert.deepEqual(await next.getConfiguration(), { TunerHosts: [tuner] });
  next.release(); next.release();
  await assert.rejects(next.getConfiguration(), /released/);
  assert.equal(admissions, 3);
  assert.equal(releases, 3);
});

type LiveOperation = {
  [Kind in LiveTvExtensionKind]: [Kind, keyof typeof liveTvSignalPositions[Kind], unknown[]];
}[LiveTvExtensionKind];

function signalPosition(kind: LiveTvExtensionKind, method: string): number {
  const positions: Readonly<Record<string, number>> = liveTvSignalPositions[kind];
  assert.ok(Object.hasOwn(positions, method));
  return positions[method];
}

function callOptions(args: unknown[], position = args.length - 1) {
  const options = fixtureObject(args[position]);
  assert.ok(options.signal instanceof AbortSignal);
  return { signal: options.signal, marker: options.marker };
}

interface OwnerRecord {
  closed: boolean;
  closes: number;
  returns: number;
  read: PromiseWithResolvers<unknown>;
  closeGate?: PromiseWithResolvers<void>;
  resource?: object;
}

function sharedOwners<Value extends object>(chosen: Value, tunerHostId: null | string = 'controlled-host') {
  const records: OwnerRecord[] = [], signals: AbortSignal[] = [];
  let retainer: ((options: { signal: AbortSignal }) => unknown) | undefined;
  const group = { get enabled() { return records.some(record => !record.closed); },
    retain(options: { signal: AbortSignal }): unknown { signals.push(options.signal); return retainer ? retainer(options) : acquire(); } };
  const acquire = (changes = {}) => {
    const record: OwnerRecord = { closed: false, closes: 0, returns: 0, read: Promise.withResolvers() };
    records.push(record);
    const iterator = { next: () => record.read.promise, return() { record.returns++; record.read.resolve({ done: true }); return { done: true }; } };
    const resource = { ...chosen, tunerHostId, sharing: group, stream: { [Symbol.asyncIterator]: () => iterator },
      async close() { if (record.closed) return; record.closed = true; record.closes++; record.read.resolve({ done: true }); await record.closeGate?.promise; }, ...changes };
    record.resource = resource; return resource;
  };
  return { group, records, signals, acquire, retainWith(callback: (options: { signal: AbortSignal }) => unknown) { retainer = callback; } };
}

test('installed and preinstalled Live TV extensions share SDK signatures, caller signals and untouched native DTOs', { timeout: 30000 }, async t => {
  const calls: Array<{ kind: LiveTvExtensionKind; method: string; args: unknown[] }> = [];
  const chosen = source(), request = new AbortController();
  const invoke = (kind: LiveTvExtensionKind, method: string, args: unknown[]) => {
    calls.push({ kind, method, args });
    if (method === 'getChannelStreamMediaSources' || method === 'getChannelItemMediaInfo') return [chosen];
    if (method === 'getChannelItems') return { Items: [{ Id: 'item', MediaSources: [chosen] }], TotalRecordCount: 1 };
    if (method === 'getChannelImage') return { bytes: Buffer.from('finite image'), mimeType: 'image/png' };
    if (method === 'downloadArtwork') return { bytes: Buffer.from('guide image'), mimeType: 'image/png', contentLength: null };
    if (method === 'canDownloadImage' || method === 'reportImageFailure') return true;
    if (['getChannels', 'discoverDevices', 'getPrograms', 'getLineups', 'getSupportedChannelImages'].includes(method)) return [];
    if (method === 'isEnabledFor') return true;
    return { kind, method };
  };
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke } } });
  const directory = await packageSource(fixture, providers, path.join(fixture.root, 'preinstalled', 'live-tv'));
  await fixture.host.install(directory);
  let bundled: Awaited<ReturnType<typeof PluginHost.open>> | undefined;
  try {
    bundled = await PluginHost.open({ directory: path.join(fixture.root, 'bundled-host'), preinstalled: path.dirname(directory), options: { 'live-tv': { invoke } } });
    assert.equal(sdk.validateNativeLiveTvSource, validateNativeLiveTvSource, 'The SDK facade and core use one contract implementation.');
    const operations = [
      ['tuner', 'getChannels', [true]], ['tuner', 'getChannelStreamMediaSources', ['channel']],
      ['tuner', 'discoverDevices', [350]], ['tuner', 'validate', [{ AllowHWTranscoding: true, RecordingPath: '/retained/recordings' }]],
      ['listings', 'getPrograms', [{ Id: 'listings' }, 'channel', '2026-10-21T00:00:00.1234567Z', '2026-10-22T00:00:00.7654321Z']],
      ['listings', 'getChannels', [{ Id: 'listings' }]], ['listings', 'validate', [{ Id: 'listings' }, true, false]],
      ['listings', 'getLineups', [{ Id: 'listings' }, 'US', '90210']],
      ['listings', 'downloadArtwork', ['https://artwork.example/cover', []]],
      ['listings', 'canDownloadImage', ['https://artwork.example/cover']],
      ['listings', 'reportImageSuccess', ['https://artwork.example/cover']],
      ['listings', 'reportImageFailure', ['https://artwork.example/cover', { status: 404 }]],
      ['channel', 'getChannelFeatures', []], ['channel', 'isEnabledFor', ['user']],
      ['channel', 'getChannelItems', [{ FolderId: 'folder', StartIndex: 2, Limit: 3 }]],
      ['channel', 'getChannelImage', ['Primary']], ['channel', 'getSupportedChannelImages', []],
      ['channel', 'getChannelItemMediaInfo', ['item']],
    ] satisfies LiveOperation[];
    for (const host of [fixture.host, bundled]) for (const [kind, method, args] of operations) {
      const extension = host.entries(kind)[0], options = { marker: kind + ':' + method, signal: request.signal };
      assert.equal(Object.getPrototypeOf(extension), null); assert.equal(fixtureValue(extension, "unmanagedOpen"), undefined);
      assert.equal(Object.getOwnPropertyDescriptor(extension, 'unmanagedOpen'), undefined);
      const callback: unknown = Reflect.get(extension, method);
      assert.ok(typeof callback === 'function');
      assert.equal(Object.getOwnPropertyDescriptor(extension, method)!.value, callback, 'Introspection cannot recover the raw provider callback.');
      const result: unknown = await Reflect.apply(callback, extension, [...args, options]);
      const actual = calls.at(-1);
      assert.ok(actual);
      assert.equal(fixtureValue(extension, "type"), 'controlled-' + kind); assert.equal(actual.kind, kind); assert.equal(actual.method, method);
      assert.deepEqual(actual.args.slice(0, -1), args); assert.equal(actual.args.length - 1, signalPosition(kind, method));
      assert.equal(callOptions(actual.args).marker, options.marker); assert.ok(callOptions(actual.args).signal instanceof AbortSignal);
      assert.notEqual(callOptions(actual.args).signal, request.signal); assert.equal(callOptions(actual.args).signal.aborted, false);
      if (method === 'getChannelStreamMediaSources' || method === 'getChannelItemMediaInfo') {
        assert.deepEqual(result, [chosen]);
        const mediaSource = fixtureObject(result, 0, 'mediaSource');
        assert.notEqual(mediaSource, chosen.mediaSource);
        assert.equal(mediaSource.SupportsTranscoding, true, 'Native constructor defaults are data, not an execution advertisement.');
      }
      if (method === 'getChannelItems') assert.deepEqual(result, { Items: [{ Id: 'item', MediaSources: [chosen] }], TotalRecordCount: 1 });
      if (method === 'getChannelImage') {
        const bytes = fixtureValue(result, 'bytes');
        assert.ok(bytes instanceof Uint8Array);
        assert.equal(Buffer.from(bytes).toString(), 'finite image');
      }
    }
    request.abort(); assert.ok(calls.every(call => callOptions(call.args).signal.aborted));
    const before = calls.length;
    assert.throws(() => fixture.host.entries('tuner')[0].getChannels(false, { signal: request.signal }), { name: 'AbortError' });
    assert.equal(calls.length, before, 'A canceled request must not enter the provider.');
  } finally { await bundled?.close(); }
});

test('Live TV registration rejects missing identities, methods and executable capabilities before admission', { timeout: 30000 }, async t => {
  const fixture = await pluginFixture(t);
  for (const expression of [
    `{ name:'Missing type', getChannels(){} }`,
    `{ type:'partial', name:'Missing methods', getChannels(){} }`,
    `{ type:'recording', name:'Forbidden', getChannels(){},getChannelStream(){},getChannelStreamMediaSources(){},discoverDevices(){},startRecording(){} }`,
    `{ type:'transcoder', name:'Forbidden', getChannels(){},getChannelStream(){},getChannelStreamMediaSources(){},discoverDevices(){},openTranscoder(){} }`,
    `{ type:'capability', name:'Forbidden', getChannels(){},getChannelStream(){},getChannelStreamMediaSources(){},discoverDevices(){},supportsRecording:true }`,
    ...[['native'], ['mobile', 'Mobile'], ['not_valid'], ['\u212ait']].map(names =>
      `{ type:'invalid', name:'Invalid', getChannels(){},getChannelStream(){},getChannelStreamMediaSources(){},discoverDevices(){},deviceProfiles:${JSON.stringify(names)} }`),
  ]) {
    const directory = await packageSource(fixture, `export async function activate(context){await context.register('tuner', ${expression});}`);
    await assert.rejects(fixture.host.install(directory)); assert.deepEqual(fixture.host.entries('tuner'), []);
    assert.equal(fixture.host.list().some(plugin => plugin.status === 'active'), false);
  }
});

test('caller abort and plugin disable cancel each Live TV kind at its own signal position and drain cleanup', { timeout: 30000 }, async t => {
  const started: Array<{ kind: LiveTvExtensionKind; method: string; signal: AbortSignal }> = [];
  const finishing: LiveTvExtensionKind[] = [], gates: Array<PromiseWithResolvers<void>> = [];
  t.signal.addEventListener('abort', () => gates.forEach(gate => gate.resolve()), { once: true });
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: async (kind: LiveTvExtensionKind, method: string, args: unknown[]) => {
    const gate = Promise.withResolvers<void>(), { signal } = callOptions(args, signalPosition(kind, method));
    gates.push(gate); started.push({ kind, method, signal });
    try { await aborting(signal); }
    finally { await gate.promise; finishing.push(kind); }
  } } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const request = new AbortController(), tuner = fixture.host.entries('tuner')[0];
  try {
  const canceled = tuner.getChannels(true, { signal: request.signal }), canceledRejection = assert.rejects(canceled, { name: 'AbortError' });
  request.abort(); await turn(); assert.deepEqual(finishing, []); gates[0].resolve(); await canceledRejection;
  assert.equal(fixture.host.get('live-tv').status, 'active');
  const channel = fixture.host.entries('channel')[0];
  const work = [tuner.getChannels(false, {}), fixture.host.entries('listings')[0].getPrograms({}, 'channel', 'start', 'end', {}),
    channel.getChannelItems(testDouble<Parameters<typeof channel.getChannelItems>[0]>({}), {})];
  const rejected = work.map(value => assert.rejects(value, { name: 'AbortError' }));
  let disabled = false; const disabling = fixture.host.setEnabled('live-tv', false).then(() => { disabled = true; });
  await assert.rejects(aborting(started[1].signal), { name: 'AbortError' });
  await turn(); assert.equal(disabled, false); assert.equal(started.length, 4);
  assert.deepEqual(fixture.host.entries('tuner'), []); assert.deepEqual(fixture.host.entries('listings'), []); assert.deepEqual(fixture.host.entries('channel'), []);
  gates.slice(1).forEach(gate => gate.resolve()); await Promise.all(rejected); await disabling;
  assert.deepEqual(finishing.sort(), ['channel', 'listings', 'tuner', 'tuner']);
  assert.throws(() => tuner.getChannels(false, {}), { status: 503 });
  } finally { request.abort(); gates.forEach(gate => gate.resolve()); }
});

test('device profiles preserve their upstream identity and reject server encoder declarations', { timeout: 30000 }, async t => {
  let advertised: ReturnType<typeof source>, openings = 0;
  const fixture = await pluginFixture(t, { options: { 'live-tv': {
    deviceProfiles: ['heavy', 'mobile', 'internet540', 'internet360', 'internet720'],
    invoke: (_kind: unknown, method: unknown) => {
    if (method === 'getChannelStreamMediaSources' || method === 'getChannelItemMediaInfo') return [advertised];
    if (method === 'getChannelItems') return { Items: [{ Id: 'channel-item', MediaSources: [advertised] }] };
    if (method === 'getChannelStream') { openings++; return { ...advertised, tunerHostId: null, close() {} }; }
  } } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const tuner = fixture.host.entries('tuner')[0], channel = fixture.host.entries('channel')[0];
  for (const invalid of [
    { ...source(), mode: 'transcoded' }, { ...source(), profile: 'heavy' }, { ...source(), profile: 'mobile' },
    { ...source(), profile: 'internet720' }, source({ Id: 'heavy_0123_4567' }), source({ Id: 'mobile_0123_4567' }),
    source({ Id: 'internet540_0123_4567' }), source({ Path: 'http://127.0.0.1/auto/v1?transcode=internet360' }),
    { ...source({ Id: 'internet540_0123_4567' }), mode: 'device', profile: 'internet360' },
    { ...source({ Id: 'internet360_0123_4567', Path: 'http://127.0.0.1/auto/v1?transcode=heavy' }), mode: 'device', profile: 'internet360' },
    source({ EncoderPath: '/controlled/encoder' }), source({ TranscodingUrl: '/encoded-output' }),
  ]) {
    advertised = invalid;
    await assert.rejects(tuner.getChannelStreamMediaSources('channel', {}), { code: 'not-supported' });
    await assert.rejects(channel.getChannelItemMediaInfo!('item', {}), { code: 'not-supported' });
    await assert.rejects(channel.getChannelItems(testDouble<NonNullable<Parameters<typeof channel.getChannelItems>[0]>>({}), {}), { code: 'not-supported' });
    assert.throws(() => tuner.getChannelStream('channel', invalid.mediaSource.Id, [], { source: invalid }), { code: 'not-supported' });
  }
  assert.equal(openings, 0, 'Rejected profiles must not reach a tuner or an external encoder.');
  advertised = source();
  const lease = await tuner.getChannelStream('channel', 'different', [], { source: advertised });
  assert.equal(lease.mediaSource.Id, advertised.mediaSource.Id); assert.equal(openings, 1); await lease.close();
  advertised = { ...source({ Id: 'internet360_0123_4567', Path: 'http://127.0.0.1/auto/v1?transcode=internet360' }),
    mode: 'device', profile: 'internet360' };
  assert.deepEqual(await tuner.getChannelStreamMediaSources('channel', {}), [advertised]);
  const device = await tuner.getChannelStream('channel', advertised.mediaSource.Id, [], { source: advertised });
  assert.equal(device.mode, 'device'); assert.equal(device.profile, 'internet360'); await device.close();
});

test('only the issuing activation can open a declared device profile', { timeout: 30000 }, async t => {
  const fixture = await pluginFixture(t);
  const descriptor = { ...source({ Id: 'studio-4k_news', Path: 'http://fixture.invalid/tv?transcode=studio-4k' }),
    mode: 'device', profile: 'Studio-4K' };
  await fixture.host.install(await packageSource(fixture, `
    export async function activate(context) {
      const base = { name:'Native tuner', type:'plain', getChannels(){ return []; }, discoverDevices(){ return []; },
        getChannelStreamMediaSources(){ return []; }, getChannelStream(){ throw Error('Wrong tuner'); } };
      await context.register('tuner', base);
      const deviceProfiles = ['Studio-4K'];
      await context.register('tuner', { ...base, name:'Studio tuner', type:'studio', deviceProfiles,
        getChannelStreamMediaSources(){ return [${JSON.stringify(descriptor)}]; },
        getChannelStream(channel, original, current, options) {
          return { ...options.source, tunerHostId:'studio-input', close(){} };
        } });
      deviceProfiles.push('injected');
    }`));
  const [plain, studio] = fixture.host.entries('tuner');
  assert.equal(plain.deviceProfiles, undefined);
  assert.deepEqual(studio.deviceProfiles, ['studio-4k']);
  assert.equal(Object.isFrozen(studio.deviceProfiles), true);
  const untrusted = { source: descriptor, deviceProfiles: ['studio-4k'] };
  assert.throws(() => plain.getChannelStream('news', null, [], untrusted), { code: 'not-supported' });
  assert.throws(() => validateNativeLiveTvSource(descriptor), { code: 'not-supported' });
  assert.doesNotThrow(() => validateNativeLiveTvSource(source({ Id: 'mobile_news' })));
  const service = new LiveTvTunerService({ plugins: fixture.host, sources: {
    async addProviderMetadata() {}, async getPrograms() { return []; },
  } });
  try {
    const [selected] = await service.getChannelStreamMediaSources('news');
    const input = { source: selected, currentLiveStreams: [] };
    const id = descriptor.mediaSource.Id;
    await assert.rejects(service.getChannelStream('sports', id, input), { status: 400 });
    await assert.rejects(service.getChannelStream('news', id, { ...input, source: structuredClone(selected) }), { code: 'not-supported' });
    const lease = await service.getChannelStream('news', id, input);
    assert.equal(lease.profile, 'Studio-4K'); assert.equal(lease.tunerHostId, 'studio-input');
    await lease.close();
    await fixture.host.setEnabled('live-tv', false);
    await fixture.host.setEnabled('live-tv', true);
    await assert.rejects(service.getChannelStream('news', id, input), { status: 503 });
    const [fresh] = await service.getChannelStreamMediaSources('news');
    await (await service.getChannelStream('news', id, { ...input, source: fresh })).close();
  } finally { await service.close(); }
});

test('original stream keys pass unchanged independently of the selected native source identity', { timeout: 30000 }, async t => {
  let delayed: ReturnType<typeof Promise.withResolvers>;
  const chosen = source(), originals: unknown[] = [], fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: (_kind: unknown, method: unknown, args: unknown[]) => {
    assert.equal(method, 'getChannelStream'); originals.push(args[1]); return delayed?.promise ?? { ...chosen, tunerHostId: 'controlled-host', close() {} };
  } } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  for (const original of [null, '', ' \t', 'different-original', 'heavy_opaque-key']) {
    const lease = await tuner.getChannelStream('channel', original, [], { source: chosen });
    assert.equal(originals.at(-1), original); assert.equal(lease.mediaSource.Id, chosen.mediaSource.Id); await lease.close();
  }
  assert.throws(() => Reflect.apply(tuner.getChannelStream, tuner, ['channel', 42, [], { source: chosen }]), TypeError); assert.equal(originals.length, 5);
  delayed = Promise.withResolvers(); const selection = source(); let closes = 0, returns = 0;
  const pending = tuner.getChannelStream('channel', null, [], { source: selection });
  const rejected = assert.rejects(pending, /different source identity/);
  selection.mediaSource.Id = 'replacement-native';
  delayed.resolve({ ...selection, tunerHostId: 'controlled-host', stream: { [Symbol.asyncIterator]() { return { next: async () => ({ done: true }),
    return() { returns++; return { done: true }; } }; } }, close() { closes++; } });
  await rejected; assert.equal(closes, 1); assert.equal(returns, 1, 'Mutating a pending selection cannot replace its admitted source identity.');
});

test('opened leases preserve nullable host identities and reject missing or invalid host types after owning cleanup', { timeout: 30000 }, async t => {
  const chosen = source(); let identity: unknown = null, closes = 0, current: (typeof chosen & { tunerHostId: unknown; close(): void }) | undefined, invoke: (() => unknown) | undefined;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => invoke ? invoke() : current = { ...chosen, tunerHostId: identity, close() { closes++; } } } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  for (identity of [null, '', 'Mixed-Host']) {
    const lease = await tuner.getChannelStream('channel', null, [], { source: chosen });
    assert.equal(lease.tunerHostId, identity); assert.equal(Object.isFrozen(lease), true);
    current!.tunerHostId = 'mutated-after-admission'; assert.equal(lease.tunerHostId, identity); await lease.close();
  }
  assert.equal(closes, 3);
  for (identity of [undefined, 42, {}, false]) {
    await assert.rejects(tuner.getChannelStream('channel', null, [], { source: chosen }), /nullable tuner host identity/);
  }
  assert.equal(closes, 7);
  for (const identity of [null, '']) {
    const owners = sharedOwners(chosen, identity);
    invoke = () => owners.acquire();
    const parent = await tuner.getChannelStream('channel', null, [], { source: chosen }), child = await parent.sharing!.retain({});
    assert.equal(parent.tunerHostId, identity); assert.equal(child.tunerHostId, identity);
    invoke = () => owners.acquire({ tunerHostId: 'changed-host' });
    await assert.rejects(tuner.getChannelStream('channel', null, [], { source: chosen }), /cannot change source or tuner host identity/);
    assert.equal(owners.records.at(-1)!.closes, 1); assert.equal(owners.records[0].closed, false); assert.equal(owners.records[1].closed, false);
    await parent.close(); await child.close();
  }
});

test('idle and reading live leases close once, return iterators, reject future reads and drain pending bytes on disable', { timeout: 30000 }, async t => {
  const started = Promise.withResolvers<void>(), read = Promise.withResolvers<{ done: boolean; } | { done: boolean; value: Buffer<ArrayBuffer>; }>(), closeGate = Promise.withResolvers<void>();
  const release = () => { read.resolve({ done: true }); closeGate.resolve(); };
  t.signal.addEventListener('abort', release, { once: true });
  let closes = 0, returned = 0, moduleClosed = 0, capturedSignal;
  const chosen = source();
  const fixture = await pluginFixture(t, { options: { 'live-tv': { closed: () => { moduleClosed++; }, invoke: (_kind: unknown, method: unknown, args: unknown[]) => {
    assert.equal(method, 'getChannelStream'); assert.equal(args[0], 'channel'); assert.equal(args[1], chosen.mediaSource.Id); assert.deepEqual(args[2], []);
    assert.equal(fixtureValue(args[3], 'source'), chosen); assert.ok(callOptions(args, 3).signal instanceof AbortSignal);
    capturedSignal = callOptions(args, 3).signal;
    return { ...chosen, tunerHostId: 'controlled-host', stream: { [Symbol.asyncIterator]() { return { next() { started.resolve(); return read.promise; }, return() { returned++; return { done: true }; } }; } },
      async close() { closes++; read.resolve({ done: false, value: Buffer.from('late byte') }); await closeGate.promise; } };
  } } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  try {
  const idle = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  const reading = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  const next = reading.stream!.next(), rejected = assert.rejects(next, error => failureProperty(error, 'status') === 503 || failureProperty(error, 'name') === 'AbortError'); await started.promise;
  let disabled = false; const disabling = fixture.host.setEnabled('live-tv', false).then(() => { disabled = true; });
  await assert.rejects(aborting(capturedSignal!), { name: 'AbortError' });
  await turn(); assert.equal(disabled, false); assert.equal(closes, 2); assert.equal(returned, 2);
  closeGate.resolve(); await rejected; await disabling;
  await Promise.all([idle.close(), idle.close(), reading.close()]); assert.equal(closes, 2); assert.equal(moduleClosed, 1);
  await assert.rejects(idle.stream!.next(), { status: 503 }); await assert.rejects(reading.stream!.next(), { status: 503 });
  assert.equal(idle.mediaSource.SupportsTranscoding, true); assert.notEqual(idle.mediaSource, chosen.mediaSource);
  } finally { release(); }
});

test('a live lease acquired after disable is closed and never delivered outside the host', { timeout: 30000 }, async t => {
  const acquired = Promise.withResolvers(), closing = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>(); let closeCount = 0;
  const chosen = source();
  const release = () => { acquired.resolve({ ...chosen, tunerHostId: 'controlled-host', close() {} }); closed.resolve(); };
  t.signal.addEventListener('abort', release, { once: true });
  let capturedSignal;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: (_kind: unknown, _method: unknown, args: unknown[]) => { capturedSignal = callOptions(args, 3).signal; return acquired.promise; } } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  try {
  const work = tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  const rejected = assert.rejects(work, { status: 503 }); let disabled = false;
  const disabling = fixture.host.setEnabled('live-tv', false).then(() => { disabled = true; });
  await assert.rejects(aborting(capturedSignal!), { name: 'AbortError' }); await turn(); assert.equal(disabled, false);
  acquired.resolve({ ...chosen, tunerHostId: 'controlled-host', async close() { closeCount++; closing.resolve(); await closed.promise; } });
  await closing.promise; assert.equal(disabled, false); closed.resolve(); await rejected; await disabling; assert.equal(closeCount, 1);
  } finally { release(); }
});

test('live byte completion, consumer break and invalid chunks release their upstream ownership', { timeout: 30000 }, async t => {
  const chosen = source(); let phase = 'complete', closes = 0, returns = 0;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => ({ ...chosen, tunerHostId: 'controlled-host',
    stream: { [Symbol.asyncIterator]() { let offset = 0; return {
      next() { return Promise.resolve(++offset === 1 ? { done: false, value: phase === 'invalid' ? 'not bytes' : Buffer.from('original bytes') } : { done: true }); },
      return() { returns++; return { done: true }; },
    }; } }, close() { closes++; },
  }) } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  for (phase of ['complete', 'break', 'invalid']) {
    const before = closes, owner = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
    if (phase === 'invalid') await assert.rejects(owner.stream!.next(), /must yield bytes/);
    else {
      const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>> = []; for await (const bytes of owner.stream!) { chunks.push(bytes); if (phase === 'break') break; }
      assert.equal(Buffer.concat(chunks).toString(), 'original bytes');
    }
    await owner.close(); assert.equal(closes, before + 1);
  }
  assert.equal(closes, 3); assert.equal(returns, 3);
});

test('caller cancellation closes a late or already returned lease without disabling its plugin', { timeout: 30000 }, async t => {
  const late = Promise.withResolvers(), chosen = source(); let calls = 0, closed = 0;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => ++calls === 1 ? late.promise : { ...chosen, tunerHostId: 'controlled-host', close() { closed++; } } } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0], request = new AbortController();
  const work = tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen, signal: request.signal });
  const rejected = assert.rejects(work, { name: 'AbortError' }); request.abort(); late.resolve({ ...chosen, tunerHostId: 'controlled-host', close() { closed++; } }); await rejected;
  assert.equal(closed, 1); assert.equal(fixture.host.get('live-tv').status, 'active');
  const activeRequest = new AbortController(), owner = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen, signal: activeRequest.signal });
  activeRequest.abort(); await owner.close(); assert.equal(closed, 2); assert.equal(fixture.host.get('live-tv').status, 'active');
});

test('a live lease reports its close failure without affecting a later plugin disable', { timeout: 30000 }, async t => {
  const chosen = source(); let closes = 0;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => ({
    ...chosen, tunerHostId: 'controlled-host', close() { closes++; throw new Error('Controlled close failure.'); },
  }) } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const tuner = fixture.host.entries('tuner')[0];
  const owner = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  await assert.rejects(owner.close(), /Controlled close failure/);
  const disabled = await fixture.host.setEnabled('live-tv', false);
  assert.equal(disabled.status, 'disabled');
  assert.equal(closes, 1);
});

test('invalid opened sources are closed before rejection and a close failure still drains other owners', { timeout: 30000 }, async t => {
  const chosen = source(); let invalid = true, closed = 0, moduleClosed = 0, first = true;
  const fixture = await pluginFixture(t, { options: { 'live-tv': { closed: () => { moduleClosed++; }, invoke: () => ({
    ...chosen, tunerHostId: 'controlled-host', ...(invalid ? { profile: 'heavy' } : {}), close() { closed++; if (!invalid && first) { first = false; throw new Error('Controlled close failure.'); } },
  }) } } });
  await fixture.host.install(await packageSource(fixture, providers)); const tuner = fixture.host.entries('tuner')[0];
  await assert.rejects(tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen }), { code: 'not-supported' }); assert.equal(closed, 1);
  invalid = false;
  await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  await assert.rejects(fixture.host.setEnabled('live-tv', false), /Plugin shutdown failed/);
  assert.equal(closed, 3); assert.equal(moduleClosed, 1); assert.equal(fixture.host.get('live-tv').status, 'active', 'The failed change restores the previous admitted release.');
  assert.throws(() => tuner.getChannels(false, {}), { status: 503 });
});

test('shared input capabilities retain distinct owned consumers independently of the first caller', { timeout: 30000 }, async t => {
  const chosen = source(), owners = sharedOwners(chosen), firstRequest = new AbortController();
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => owners.acquire() } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const tuner = fixture.host.entries('tuner')[0], first = await tuner.getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen, signal: firstRequest.signal });
  const child = await first.sharing!.retain({}); assert.notEqual(first.stream, child.stream); assert.equal(first.sharing, child.sharing);
  assert.equal(first.tunerHostId, 'controlled-host'); assert.equal(child.tunerHostId, first.tunerHostId); assert.equal(Object.isFrozen(child), true);
  assert.notEqual(first.sharing, owners.group); assert.deepEqual(Object.keys(first.sharing!).sort(), ['enabled', 'retain']);
  const canceled = new AbortController(); canceled.abort();
  assert.throws(() => first.sharing!.retain({ signal: canceled.signal }), { name: 'AbortError' }); assert.equal(owners.signals.length, 1);
  firstRequest.abort(); await first.close(); assert.equal(owners.records[0].closes, 1); assert.equal(owners.records[1].closed, false);
  assert.equal(owners.signals[0].aborted, false, 'The retained consumer does not inherit the first caller signal.');
  const thirdRequest = new AbortController(), third = await first.sharing!.retain({ signal: thirdRequest.signal });
  assert.equal(third.sharing, child.sharing); assert.equal(first.sharing!.enabled, true);
  const left = child.stream!.next(), right = third.stream!.next();
  owners.records[1].read.resolve({ done: false, value: Buffer.from('child bytes') });
  owners.records[2].read.resolve({ done: false, value: Buffer.from('third bytes') });
  const leftChunk = await left, rightChunk = await right;
  assert.ok(!leftChunk.done && !rightChunk.done);
  assert.equal(Buffer.from(leftChunk.value).toString(), 'child bytes'); assert.equal(Buffer.from(rightChunk.value).toString(), 'third bytes');
  thirdRequest.abort(); await third.close(); assert.equal(child.sharing!.enabled, true); assert.equal(owners.records[1].closed, false);
  await child.close(); assert.equal(first.sharing!.enabled, false);
  await assert.rejects(first.sharing!.retain({}), { status: 503 });
  assert.deepEqual(owners.records.map(record => [record.closes, record.returns]), [[1, 1], [1, 1], [1, 1]]);
  await fixture.host.setEnabled('live-tv', false); assert.throws(() => first.sharing!.retain({}), { status: 503 });
});

test('invalid and canceled retained resources close their own iterator without harming existing consumers', { timeout: 30000 }, async t => {
  const chosen = source(), owners = sharedOwners(chosen);
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => owners.acquire() } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const parent = await fixture.host.entries('tuner')[0].getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  for (const changes of [ { mediaSource: { ...chosen.mediaSource, Id: 'different' } }, { profile: 'heavy' },
    { tunerHostId: 'different-host' }, { tunerHostId: 'CONTROLLED-HOST' }, { tunerHostId: null }, { tunerHostId: undefined },
    { sharing: { enabled: true, retain() {} } }, { sharing: { enabled: 'invalid', retain() {} } } ]) {
    owners.retainWith(() => owners.acquire(changes)); await assert.rejects(parent.sharing!.retain({}));
    const record = owners.records.at(-1); assert.equal(record!.closes, 1); assert.equal(record!.returns, 1);
    assert.equal(owners.records[0].closed, false); assert.equal(parent.sharing!.enabled, true);
  }
  const delayed = Promise.withResolvers(), started = Promise.withResolvers<void>(), request = new AbortController(); let returned;
  const release = () => delayed.resolve(returned ??= owners.acquire()); t.signal.addEventListener('abort', release, { once: true });
  owners.retainWith(() => { started.resolve(); return delayed.promise; });
  try {
    const pending = parent.sharing!.retain({ signal: request.signal }), rejected = assert.rejects(pending, { name: 'AbortError' });
    await started.promise; request.abort(); release(); await rejected;
    assert.equal(owners.records.at(-1)!.closes, 1); assert.equal(owners.records.at(-1)!.returns, 1);
    assert.equal(owners.records[0].closed, false); assert.equal(parent.sharing!.enabled, true);
  } finally { release(); }
  await parent.close(); assert.equal(parent.sharing!.enabled, false);
});

test('disable revokes a shared capability and drains a late retained consumer before completing', { timeout: 30000 }, async t => {
  const chosen = source(), owners = sharedOwners(chosen), delayed = Promise.withResolvers(), started = Promise.withResolvers<void>();
  const closeEntered = Promise.withResolvers<void>(), closeGate = Promise.withResolvers<void>(); let returned: ReturnType<typeof owners.acquire>;
  const release = () => { delayed.resolve(returned ??= owners.acquire()); closeGate.resolve(); };
  t.signal.addEventListener('abort', release, { once: true });
  const fixture = await pluginFixture(t, { options: { 'live-tv': { invoke: () => owners.acquire() } } });
  await fixture.host.install(await packageSource(fixture, providers));
  const parent = await fixture.host.entries('tuner')[0].getChannelStream('channel', chosen.mediaSource.Id, [], { source: chosen });
  owners.retainWith(() => { started.resolve(); return delayed.promise; });
  try {
    const pending = parent.sharing!.retain({}), rejected = assert.rejects(pending, error => failureProperty(error, 'status') === 503 || failureProperty(error, 'name') === 'AbortError'); await started.promise;
    let disabled = false; const disabling = fixture.host.setEnabled('live-tv', false).then(() => { disabled = true; });
    await assert.rejects(aborting(owners.signals[0]), { name: 'AbortError' });
    await turn(); assert.equal(parent.sharing!.enabled, false); assert.equal(disabled, false);
    returned = owners.acquire(); const record = owners.records.at(-1); record!.closeGate = closeGate;
    const originalClose = returned.close; returned.close = async () => { closeEntered.resolve(); await originalClose(); };
    delayed.resolve(returned); await closeEntered.promise; await turn(); assert.equal(disabled, false); assert.equal(record!.returns, 1);
    closeGate.resolve(); await rejected; await disabling; assert.equal(record!.closes, 1); assert.equal(parent.sharing!.enabled, false);
    assert.throws(() => parent.sharing!.retain({}), { status: 503 });
  } finally { release(); }
});
