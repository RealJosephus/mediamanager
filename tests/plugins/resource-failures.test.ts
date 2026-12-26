import { failureProperty } from '../../src/core/operation-failure.js';
import type { LiveTvTunerLease } from '../../src/plugins/tuner-provider-types.js';
import type { ResourceControls, ResourceOutcome, ResourcePhase, ResourcePrepared, ResourceState } from './fixtures/resource-failures/plugin.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPluginEntry } from './fixture.ts';
import { setImmediate as immediate } from 'node:timers/promises';
import { inspect, isDeepStrictEqual } from 'node:util';
import { PluginHost } from '../../src/plugins/host.js';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

const originalBytes = Buffer.from('Controlled plugin resource bytes.\n');
const appliedBytes = Buffer.from('Applied metadata.\n');
const source = { mode: 'native', mediaSource: { Id: 'resource-source', Path: 'http://127.0.0.1:12345/original', Protocol: 'Http' } };
const primitiveReasons = [['false', false], ['zero', 0], ['empty-string', ''], ['null', null], ['undefined', undefined]] satisfies [unknown, unknown][];
const failure = (label: string) => Object.assign(new Error(label, { cause: { name: 'business-name', stack: 'business-stack', value: label } }),
  { code: 'controlled-resource', status: 509, statusCode: 508 });
const functionalFailure = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(functionalFailure);
  const keys = value instanceof Error ? Object.getOwnPropertyNames(value).filter(key => !['name', 'stack'].includes(key)) : Object.keys(value);
  return Object.fromEntries(keys.map(key => [key, functionalFailure((value as Record<string, unknown>)[key])] as const));
};
const rejected = async (pending: unknown) => {
  const result: ResourceOutcome = await Promise.resolve(pending).then(() => ({ failed: false }), (reason: unknown) => ({ failed: true, reason }));
  assert.equal(result.failed, true, 'The operation must reject rather than return an empty or successful result.');
  return result.reason;
};
function assertFailure(actual: unknown, expected: unknown) {
  assert.deepEqual(functionalFailure(actual), functionalFailure(expected));
}

function assertFailures(actual: unknown, expected: readonly unknown[]) {
  assert.ok(actual instanceof AggregateError);
  assert.equal(Object.hasOwn(actual, 'cause'), true);
  assertFailure(actual.cause, expected[0]);
  assert.deepEqual(actual.errors.map(functionalFailure), expected.map(functionalFailure));
  const message = failureProperty(expected[0], 'message');
  if (message !== undefined) assert.equal(actual.message, message);
  for (const key of ['code', 'status', 'statusCode']) assert.equal(failureProperty(actual, key), failureProperty(expected[0], key));
}

type HostedIterator = AsyncIterator<Uint8Array, unknown, unknown> & {
  return(value?: unknown): Promise<IteratorResult<Uint8Array, unknown>>;
  throw(reason?: unknown): Promise<IteratorResult<Uint8Array, unknown>>;
};

type HostedLease = LiveTvTunerLease & { stream: AsyncIterable<Uint8Array> & HostedIterator };

async function fixture(t: import('node:test').TestContext, checkClose?: (result: ResourceOutcome) => void) {
  const output = path.resolve(validationOutputRoot()); await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(output, 'plugin-resource-failures-'));
  const directory = path.join(root, 'source'); await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@test/resource-failures', version: '0.1.0', type: 'module',
    mediamanager: { id: 'resource-failures', name: 'Controlled resource failures', entry: 'index.js' } }));
  const pluginSource = await readPluginEntry(new URL('./fixtures/resource-failures/plugin.mts', import.meta.url));
  await fs.writeFile(path.join(directory, 'index.js'), pluginSource);
  const options: { current?: ResourceState } = {};
  const states: ResourceState[] = [], expectedHostFailures: unknown[] = [];
  const host = await PluginHost.open({ directory: path.join(root, 'host'), preinstalled: false,
    options: { 'resource-failures': options }, onError: cause => t.diagnostic('plugin diagnostic ' + inspect(cause, { depth: null })) });
  t.after(async () => {
    for (const state of states) { state.advance.resolve(); state.release.resolve(); }
    try {
      const result: ResourceOutcome = await host.close().then(() => ({ failed: false }), (reason: unknown) => ({ failed: true, reason }));
      if (checkClose) checkClose(result);
      else if (!expectedHostFailures.length) {
        if (result.failed) throw result.reason;
      } else {
        assert.equal(result.failed, true, 'A live source cleanup failure remains visible when its plugin owner closes.');
        const leaves = (value: unknown): unknown[] => value instanceof AggregateError ? value.errors.flatMap(leaves) : [value];
        for (const cause of leaves(result.reason)) assert.ok(expectedHostFailures.some(expected =>
          isDeepStrictEqual(functionalFailure(cause), functionalFailure(expected))), inspect(cause, { depth: null }));
        t.diagnostic('plugin owner cleanup ' + inspect(result.reason, { depth: null }));
      }
      for (const state of states) await verifyFilesClosed(state);
    } finally {
      assert.equal(path.dirname(root), output); assert.ok(path.basename(root).startsWith('plugin-resource-failures-'));
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  await host.install(directory);
  return {
    host, expectedHostFailures,
    state(values: ResourceControls = {}) {
      const state: ResourceState = { id: randomUUID(), files: [], read: Promise.withResolvers<Buffer>(),
        advance: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(),
        entered: { iterator: Promise.withResolvers<void>(), prepared: Promise.withResolvers<void>(),
          body: Promise.withResolvers<void>(), lease: Promise.withResolvers<void>() },
        cleanup: { iterator: { failed: false }, prepared: { failed: false }, body: { failed: false }, lease: { failed: false } },
        ...values };
      states.push(state); options.current = state; return state;
    },
    references() {
      const provider = host.entries('similar')[0];
      assert.ok(typeof provider.getReferences === 'function');
      return provider.getReferences({ Id: 'seed' }, { user: null, limit: 1, fields: [], excludeItemIds: [], excludeArtistIds: [] }) as HostedIterator;
    },
    prepare() {
      const provider = host.entries('metadata')[0].providers[0];
      assert.ok('prepareSave' in provider && typeof provider.prepareSave === 'function');
      return provider.prepareSave({ Type: 'Movie' }, {}) as Promise<ResourcePrepared>;
    },
    async open() {
      const lease = await host.entries('tuner')[0].getChannelStream('channel', null, [], { source });
      const { stream } = lease;
      assert.ok(stream && 'next' in stream && typeof stream.next === 'function');
      return lease as HostedLease;
    },
  };
}

async function verifyFilesClosed(state: ResourceState) {
  for (const { handle } of state.files) await assert.rejects(handle.stat(), { code: 'EBADF' });
}

async function waitForCleanup(state: ResourceState, phases: readonly ResourcePhase[], pending: PromiseLike<unknown>) {
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await Promise.all(phases.map(phase => state.entered[phase].promise));
  await immediate(); assert.equal(settled, false, 'The operation waits for its actual file cleanup.');
  state.release.resolve();
}

test('loaded plugin iterators preserve caller failures and ordered cleanup failures after real file access', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const method of ['next', 'throw', 'missing-throw']) {
    for (const [kind, primary] of [...primitiveReasons, ['error', failure('The iterator failed after reading its source.')]]) await t.test(method + '/' + kind, async () => {
      const cleanup = failure('The iterator cleanup failed after closing its source.');
      const state = current.state({ primaryFailed: true, primary, hasThrow: method === 'throw' });
      state.cleanup.iterator = { failed: true, reason: cleanup };
      const iterator = current.references(), pending = method === 'next' ? iterator.next() : iterator.throw(primary);
      const result = rejected(pending);
      if (method !== 'missing-throw') assert.deepEqual(await state.read.promise, originalBytes);
      state.advance.resolve(); await waitForCleanup(state, ['iterator'], pending);
      assertFailures(await result, [primary, cleanup]);
      assertFailure(await rejected(iterator.return()), cleanup);
      await verifyFilesClosed(state);
      assert.deepEqual(await fs.readFile(state.files[0].filename), originalBytes);
    });
  }
  for (const [kind, cleanup] of primitiveReasons) await t.test('primitive-cleanup/' + kind, async () => {
    const primary = failure('The iterator read was rejected.');
    const state = current.state({ primaryFailed: true, primary }); state.cleanup.iterator = { failed: true, reason: cleanup };
    const pending = current.references().next(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve();
    await waitForCleanup(state, ['iterator'], pending); assertFailures(await result, [primary, cleanup]); await verifyFilesClosed(state);
  });
  for (const [kind, primary] of primitiveReasons) await t.test('successful-cleanup/' + kind, async () => {
    const state = current.state({ primaryFailed: true, primary }), pending = current.references().next(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['iterator'], pending);
    assertFailure(await result, primary!); await verifyFilesClosed(state);
  });
});

test('loaded prepared saves retain committed file prefixes, apply failures and cleanup reasons', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const [kind, primary] of [...primitiveReasons, ['error', failure('The metadata apply failed after writing its file prefix.')]]) await t.test('apply/' + kind, async () => {
    const cleanup = failure('The prepared save cleanup failed after releasing its file.');
    const state = current.state({ primaryFailed: true, primary }); state.cleanup.prepared = { failed: true, reason: cleanup };
    const prepared = await current.prepare(), pending = prepared.apply(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['prepared'], pending);
    assertFailures(await result, [primary, cleanup]);
    assertFailure(await rejected(prepared.close()), cleanup);
    await verifyFilesClosed(state); assert.deepEqual(await fs.readFile(state.files[0].filename), Buffer.concat([originalBytes, appliedBytes]));
  });
  for (const [kind, cleanup] of primitiveReasons) await t.test('successful-apply/' + kind, async () => {
    const state = current.state(); state.cleanup.prepared = { failed: true, reason: cleanup };
    const prepared = await current.prepare(), pending = prepared.apply(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['prepared'], pending);
    assertFailure(await result, cleanup!); await verifyFilesClosed(state);
    assert.deepEqual(await fs.readFile(state.files[0].filename), Buffer.concat([originalBytes, appliedBytes]));
  });
  for (const [kind, primary] of primitiveReasons) await t.test('successful-cleanup/' + kind, async () => {
    const state = current.state({ primaryFailed: true, primary }), prepared = await current.prepare(), pending = prepared.apply(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['prepared'], pending);
    assertFailure(await result, primary!); await verifyFilesClosed(state);
  });
  const state = current.state(), prepared = await current.prepare(), pending = prepared.apply();
  assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['prepared'], pending);
  assert.deepEqual(await pending, { applied: true, name: 'business-result', stack: 'business-result-stack' });
  await prepared.close(); await verifyFilesClosed(state);
});

test('loaded original live inputs preserve read and parallel resource cleanup failures without repeating EOF failures', { timeout: 60000 }, async t => {
  const current = await fixture(t);
  for (const [kind, primary] of [...primitiveReasons, ['error', failure('The live input failed after reading original bytes.')]]) await t.test('read/' + kind, async () => {
    const leaseCleanup = failure('The live lease failed after closing its file.');
    const bodyCleanup = kind === 'error' ? failure('The live body failed after closing its file.') : primary;
    const state = current.state({ primaryFailed: true, primary });
    state.cleanup.lease = { failed: true, reason: leaseCleanup }; state.cleanup.body = { failed: true, reason: bodyCleanup };
    current.expectedHostFailures.push(leaseCleanup, bodyCleanup!);
    const lease = await current.open(), pending = lease.stream!.next(), result = rejected(pending);
    assert.deepEqual(await state.read.promise, originalBytes); state.advance.resolve(); await waitForCleanup(state, ['lease', 'body'], pending);
    const actual = await result, cleanup = await rejected(lease.close());
    assertFailures(cleanup, [leaseCleanup, bodyCleanup]); assertFailures(actual, [primary, cleanup]); await verifyFilesClosed(state);
  });
  for (const [kind, leaseCleanup] of primitiveReasons) await t.test('EOF/' + kind, async () => {
    const bodyCleanup = failure('The exhausted live body failed after closing its file.');
    const state = current.state(); state.cleanup.lease = { failed: true, reason: leaseCleanup }; state.cleanup.body = { failed: true, reason: bodyCleanup };
    current.expectedHostFailures.push(leaseCleanup!, bodyCleanup);
    const lease = await current.open(); state.advance.resolve();
    assert.deepEqual(await lease.stream!.next(), { done: false, value: originalBytes });
    const pending = lease.stream!.next(), result = rejected(pending);
    await waitForCleanup(state, ['lease', 'body'], pending);
    assertFailures(await result, [leaseCleanup, bodyCleanup]); await verifyFilesClosed(state);
    await assert.rejects(lease.stream!.next(), { status: 503 });
  });
  const invalidCleanup = failure('The rejected input still closed its real lease.');
  const invalid = current.state({ invalidSource: true }); invalid.cleanup.lease = { failed: true, reason: invalidCleanup };
  current.expectedHostFailures.push(invalidCleanup);
  const opening = current.open(), invalidResult = rejected(opening);
  await waitForCleanup(invalid, ['lease', 'body'], opening);
  const rejectedInput = await invalidResult;
  assert.ok(rejectedInput instanceof AggregateError);
  assert.equal(failureProperty(rejectedInput.cause, 'code'), 'not-supported');
  assert.equal(failureProperty(rejectedInput.cause, 'status'), 400);
  assertFailures(rejectedInput.errors[1], [invalidCleanup]); assertFailures(rejectedInput, [rejectedInput.cause, rejectedInput.errors[1]]);
  await verifyFilesClosed(invalid);
  const recovered = current.state(), lease = await current.open(); recovered.advance.resolve();
  assert.deepEqual(await lease.stream!.next(), { done: false, value: originalBytes });
  const ending = lease.stream!.next(); await waitForCleanup(recovered, ['lease', 'body'], ending);
  assert.deepEqual(await ending, { done: true, value: undefined }); await lease.close(); await verifyFilesClosed(recovered);
});

test('a long-lived plugin reports every live cleanup to its reader and bounds deferred owner diagnostics', async t => {
  const causes = Array.from({ length: 67 }, (_, index) => 'cleanup ' + index);
  const leaves = (value: unknown): unknown[] => value instanceof AggregateError ? value.errors.flatMap(leaves) : [value];
  const current = await fixture(t, result => {
    assert.equal(result.failed, true);
    const errors = leaves(result.reason);
    assert.deepEqual(errors.slice(0, -1), causes.slice(0, 64));
    assert.match(String(failureProperty(errors.at(-1), 'message')), /^3 additional live stream cleanup failures/u);
  });
  for (const cause of causes) {
    const state = current.state();
    state.cleanup.lease = { failed: true, reason: cause };
    state.advance.resolve(); state.release.resolve();
    const lease = await current.open();
    await lease.stream!.next();
    assert.deepEqual(leaves(await rejected(lease.stream!.next())), [cause]);
  }
});

test('plugin owner close waits for an explicitly closing prepared file and rejects stale work', { timeout: 30000 }, async t => {
  const current = await fixture(t), state = current.state(), prepared = await current.prepare();
  const closing = prepared.close(); await state.entered.prepared.promise;
  const stopping = current.host.close(); let settled = false;
  stopping.then(() => { settled = true; }, () => { settled = true; });
  await immediate(); assert.equal(settled, false, 'Plugin host close retains a manually closing prepared file.');
  assert.equal((await state.files[0].handle.stat()).size, originalBytes.length);
  assert.throws(() => prepared.apply(), { status: 503 });
  state.release.resolve(); await closing; await prepared.close(); await stopping; await verifyFilesClosed(state);
  assert.deepEqual(await fs.readFile(state.files[0].filename), originalBytes);
});
