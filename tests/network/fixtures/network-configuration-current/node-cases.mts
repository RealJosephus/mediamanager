import { fixtureBoolean, fixtureField, fixtureNumber, fixtureString, fixtureValue, requireFixture } from '../../../helpers/required-fixture.ts';
import type { ConfigurationValues } from '../../../../src/core/configuration-contract.js';

import { testDouble } from '../../../helpers/test-double.ts';
import type { WritableTestDouble } from '../../../helpers/test-double.ts';
import type { NamedConfigurationEvent } from '../../../../src/core/named-configuration-store.js';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as sync from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { NamedConfigurationStore } from '../../../../src/core/named-configuration-store.js';
import { defaultConfiguration, parseConfigurationXml } from '../../../../src/core/configuration-xml.js';
import { NetworkService } from '../../../../src/network/network-service.js';
import { StartupService } from '../../../../src/users/startup-service.js';
import { namedError, namedExpand, namedFailurePayload } from '../../../core/named-configuration-current.ts';
import type { namedCoreProjection } from '../../../core/named-configuration-current.ts';

export const disk = (filename: string) => {
  let bytes: Buffer<ArrayBuffer> | null = null, directory = false, value: null | import('../../../../src/core/configuration-contract.js').ConfigurationValues = null, error = null, failed = false;
  try { directory = sync.statSync(filename).isDirectory(); if (!directory) bytes = sync.readFileSync(filename); }
  catch (failure) { if (!['ENOENT', 'ENOTDIR'].includes((failureProperty(failure, 'code') as string))) { failed = true; error = namedError(failure); } }
  if (bytes !== null) try { value = parseConfigurationXml(bytes, 'network'); } catch (failure) { failed = true; error = namedError(failure); }
  return { bytes: bytes?.toString('base64') ?? null, directory, accepted: bytes === null ? null : !failed, value, error };
};

type CoreObservation = Parameters<typeof namedCoreProjection>[0];
interface NetworkStep {
  action: string;
  key?: string;
  retain?: string;
  values?: unknown;
  enabled?: boolean;
  mode?: string;
  phase?: string;
}
interface StepOwner { index: number; action: string; key: string }
interface ReadAttempt {
  owner?: StepOwner;
  filename: unknown;
  bytes: string | null;
  parserFailure: unknown;
  sourceFailure: unknown;
  sourceFailurePayload?: unknown;
}
type ObservedNetworkStep = CoreObservation['steps'][number] & { step: NetworkStep; failurePayload?: unknown };

export async function candidateNetworkConfiguration(sample: {
  key: string;
  xml?: unknown;
  steps: readonly NetworkStep[];
  name: string;
}, root: string) {
  const directory = path.join(root, 'config'), filename = path.join(directory, sample.key.toLowerCase() + '.xml'); await fs.mkdir(directory, { recursive: true });
  if (Object.hasOwn(sample, 'xml')) await fs.writeFile(filename, fixtureString(sample, 'xml'));
  let active: StepOwner | undefined, mode: string | undefined, observer: string | undefined;
  const warm = new Set<string>();
  const retained: Record<string, ConfigurationValues | null> = {};
  const events: CoreObservation['events'] = [], steps: ObservedNetworkStep[] = [], reads: ReadAttempt[] = [];
  const diagnostics: { owner?: StepOwner; error: unknown }[] = [];
  const store = new NamedConfigurationStore({ configurationDirectoryPath: directory, fileSystem: { ...fs, async readFile(name, ...args) {
    const attempt: ReadAttempt = { owner: active, filename: name, bytes: null, parserFailure: null, sourceFailure: null };
    reads.push(attempt);
    if (mode === 'io') {
      const cause = Object.assign(new Error('Original storage failure.'), { code: 'fixture-read-cause', status: 503, statusCode: 507,
        cause: undefined, errors: [false, 0, '', null, undefined], details: { name: 'Storage business name', stack: 'Storage business stack' } });
      const failure = Object.assign(new Error('Controlled named read failure.', { cause }), { code: 'EIO', status: 500, statusCode: 500 });
      attempt.sourceFailure = namedError(failure); attempt.sourceFailurePayload = namedFailurePayload(failure); throw failure;
    }
    try {
      const bytes = await fs.readFile(name, ...args); attempt.bytes = bytes.toString('base64');
      try { parseConfigurationXml((bytes as Parameters<typeof parseConfigurationXml>[0]), 'network'); } catch (error) { attempt.parserFailure = namedError(error); }
      return bytes;
    } catch (error) { attempt.sourceFailure = namedError(error); attempt.sourceFailurePayload = namedFailurePayload(error); throw error; }
  } }, onError: error => diagnostics.push({ owner: active, error: namedError(error) }) });
  const snapshot = () => structuredClone({ current: Object.fromEntries([...warm].map(key => [key, store.getCurrentConfiguration(key)] as const)), retained,
    disk: disk(filename), linkedDisk: null, files: sync.readdirSync(directory).filter(name => name === 'network.xml').sort() });
  store.on('updating', incoming => { events.push(structuredClone({ phase: 'updating', ...incoming, state: snapshot() }));
    if (observer === 'updating') throw new Error('Controlled named updating failure.'); });
  store.on('updated', incoming => { events.push(structuredClone({ phase: 'updated', ...incoming, state: snapshot() }));
    if (observer === 'updated') throw new Error('Controlled named updated failure.'); });
  let result: CoreObservation & { after: ReturnType<typeof snapshot>; reads: ReadAttempt[]; filename: string };
  try {
    const before = snapshot();
    for (const [index, step] of sample.steps.entries()) {
      active = { index, action: step.action, key: step.key ?? sample.key };
      let value: ConfigurationValues | null = null, error = null, failed = false, failurePayload: unknown;
      try {
        const key = active.key;
        if (step.action === 'get') {
          value = await store.getConfiguration(key);
          warm.add(key);
          if (step.retain) retained[step.retain] = value;
        } else if (step.action === 'save') {
          const incoming = Object.assign(defaultConfiguration('network'), namedExpand(step.values, root, key));
          if (step.retain) retained[step.retain] = incoming;
          await store.saveConfiguration(key, incoming);
        } else if (step.action === 'saveRetained' || step.action === 'mutate' || step.action === 'mutateBaseUrlFromSelf') {
          const name = fixtureString(step, 'retain');
          const incoming = requireFixture(retained[name], 'retained network configuration ' + name);
          if (step.action === 'saveRetained') await store.saveConfiguration(key, incoming);
          else if (step.action === 'mutate') Object.assign(incoming, namedExpand(step.values, root, key));
          else incoming.BaseUrl = incoming.BaseUrl;
        }
        else if (step.action === 'startup') {
          const startup = new StartupService({ users: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof StartupService>[0]>["users"]>>({}), configuration: {}, namedConfiguration: store });
          try { await startup.updateRemoteAccess({ EnableRemoteAccess: fixtureBoolean(step, 'enabled') }); } finally { await startup.close(); }
        }
        else if (step.action === 'observer') observer = step.phase;
        else if (step.action === 'readMode') mode = step.mode;
        else if (step.action === 'physical' && step.mode === 'target-directory') { await fs.unlink(filename); await fs.mkdir(filename); }
        else if (step.action === 'physical' && step.mode === 'readonly') await fs.chmod(filename, 0o444);
        else if (step.action === 'physical' && step.mode === 'writable') await fs.chmod(filename, 0o666);
        else throw new Error('Unknown Network configuration fixture operation.');
      } catch (failure) { failed = true; error = namedError(failure); failurePayload = namedFailurePayload(failure); }
      steps.push(structuredClone({ step, accepted: !failed, result: value, error, failurePayload, state: snapshot() }));
    }
    if (sample.name === 'real-read-io-failure') {
      const rejected = steps.find(row => row.step.action === 'get' && !row.accepted);
      assert.ok(rejected, 'The actual named read must reject its current operation.');
      const source = reads.find(read => read.owner?.index === steps.indexOf(rejected) && fixtureField(read.sourceFailurePayload, 'code') === 'EIO');
      assert.ok(source, 'The rejected operation must reach its actual EIO read owner.');
      assert.deepEqual(fixtureValue(rejected, "failurePayload"), source.sourceFailurePayload);
      assert.deepEqual(fixtureValue(fixtureValue(rejected, "failurePayload"), "cause", "errors"), [false, 0, '', null, undefined]);
      assert.deepEqual(fixtureValue(fixtureValue(rejected, "failurePayload"), "cause", "details"), { name: 'Storage business name', stack: 'Storage business stack' });
    }
    result = { name: sample.name, key: sample.key, root, before, steps, events, after: snapshot(), diagnostics, reads, filename };
  } finally { await store.close(); }
  return result;
}

export async function candidateNetworkConsumer(sample: { initial: unknown; prepareInterfaceFamilies?: unknown; publishedUrl?: unknown; steps: Array<{ action: string; values?: unknown; key?: string }>; requests?: Array<{ host: undefined | string; remote: unknown; scheme: string }>; localHosts?: string[]; addresses?: unknown[]; name: unknown }, interfaces: ReturnType<typeof import('./input.mts').networkConfigurationInput>['interfaces'], root: string, urls = false) {
  const directory = path.join(root, 'config'); await fs.mkdir(directory, { recursive: true });
  const store = new NamedConfigurationStore({ configurationDirectoryPath: directory });
  const initial = Object.assign(defaultConfiguration('network'), sample.initial);
  await store.saveConfiguration('network', initial);
  let interfaceInput = interfaces, preparation = null as { raw: { address: string; }[]; injected: { address: string; }[]; ipv4: unknown; ipv6: unknown; } | null;
  const prepareInterfaces = (configuration: import('../../../../src/core/configuration-contract.js').ConfigurationValues) => {
    interfaceInput = interfaces.filter((value) => isIP(value.address) === 4 ? configuration.EnableIPv4 : configuration.EnableIPv6);
    preparation = structuredClone({ raw: interfaces, injected: interfaceInput, ipv4: configuration.EnableIPv4, ipv6: configuration.EnableIPv6 });
  };
  if (sample.prepareInterfaceFamilies) prepareInterfaces(initial);
  const initialInterfaceInput = preparation;
  const network = new NetworkService({ getNetworkConfiguration: () => requireFixture(store.getCurrentConfiguration('network'), 'initialized network configuration'), namedConfiguration: store,
    getInterfaces: () => interfaceInput,
    getApplicationHost: () => ({ httpPort: fixtureNumber(initial, 'InternalHttpPort'), httpsPort: fixtureNumber(initial, 'InternalHttpsPort'), listenWithHttps: false }), publishedUrl: (sample.publishedUrl as undefined | null | string),
    lookup: async hostname => { throw new Error('Unspecified DNS fixture: ' + hostname); } });
  const events: NamedConfigurationEvent[] = [], steps: Array<ReturnType<typeof structuredClone>> = [], diagnostics: Array<{ error: unknown }> = [] as { error: unknown; }[];
  (network as WritableTestDouble<typeof network>).logger = { error: (error) => diagnostics.push({ error: namedError(error) }) };
  let primary, primaryFailed = false, result: { name: typeof sample.name; initialInterfaceInput: null | { raw: { address: string; }[]; injected: { address: string; }[]; ipv4: unknown; ipv6: unknown; }; steps: unknown; events: NamedConfigurationEvent[]; diagnostics: unknown[] } | undefined;
  try {
    await network.initialize();
    store.on('updated', incoming => events.push(structuredClone(incoming)));
    for (const step of sample.steps) {
      let error = null, failed = false, failurePayload: ReturnType<typeof namedFailurePayload>;
      try {
        if (step.action === 'save') {
          const incoming = Object.assign(defaultConfiguration('network'), step.values), key = step.key ?? 'network';
          if (sample.prepareInterfaceFamilies && key === 'network') prepareInterfaces(incoming);
          await store.saveConfiguration(key, incoming);
        }
        else if (step.action === 'mutate') Object.assign(store.getCurrentConfiguration('network')!, step.values);
        else if (step.action !== 'inspect') throw new Error('Unknown network consumer fixture operation.');
      } catch (failure) { failed = true; error = namedError(failure); failurePayload = namedFailurePayload(failure); }
      const initialState = { step, accepted: !failed, error, failurePayload, interfaceInput: preparation, configuration: store.getCurrentConfiguration('network') };
      const state: typeof initialState & {
        requests?: Array<{ request: { host: unknown; remote: unknown; scheme: string; }; value: string; }>;
        local?: Array<{ host: string; value: string; }>;
        addresses?: unknown;
        localUrls?: Array<{ host: string; value: string; }>;
      } = initialState;
      if (urls) {
        state.requests = sample.requests!.map((request) => ({ request,
          value: network.getSmartApiUrl({ headers: { host: request.host }, socket: { remoteAddress: (request.remote as undefined | string), encrypted: request.scheme === 'https' } }) }));
        state.local = sample.localHosts!.map((host) => ({ host, value: network.getLocalApiUrl(host) }));
      } else state.addresses = sample.addresses!.map((address: unknown) => ({ address, local: network.isInLocalNetwork(address), allowed: network.shouldAllowServerAccess(address),
        bind: network.getBindAddress(address), direct: network.getBindAddress(address, { skipOverrides: true }) }));
      if (!urls) state.localUrls = ['10.20.0.10', '2001:db8:1::10'].map(host => ({ host, value: network.getLocalApiUrl(host) }));
      steps.push(structuredClone(state));
    }
    result = { name: sample.name, initialInterfaceInput, steps, events, diagnostics };
  } catch (error) { primaryFailed = true; primary = error; }
  finally {
    const cleanup = [];
    for (const close of [() => network.close(), () => store.close()]) try { await close(); } catch (error) { cleanup.push(error); }
    if (cleanup.length) throw new AggregateError(primaryFailed ? [primary, ...cleanup] : cleanup, 'Network component resources failed to close.', { cause: primaryFailed ? primary : cleanup[0] });
  }
  if (primaryFailed) throw primary;
  return result;
}
