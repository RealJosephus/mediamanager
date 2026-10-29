
import type { BinaryLike } from 'node:crypto';
import { testDouble } from '../helpers/test-double.ts';
import { failureProperty } from '../../src/core/operation-failure.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { DomainStore } from '../../src/database/domain-store.js';
import type { ConnectionOperation, PostgresDatabase } from '../../src/database/postgres.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';
import { UserViewService } from '../../src/library/user-view-service.js';

const fixtureRoot = new URL('./fixtures/user-view-refresh-queue/', import.meta.url);
const nativeBytes = await readFile(new URL('native.json', fixtureRoot));
const native: typeof import('./fixtures/user-view-refresh-queue/native.json') = JSON.parse(nativeBytes.toString('utf8'));
const provenance: typeof import('./fixtures/user-view-refresh-queue/provenance.json') = JSON.parse(await readFile(new URL('provenance.json', fixtureRoot), 'utf8'));
const sha256 = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const selected = native.results.filter(value => value.calls != null);
const project = (value: { name: string; calls: number; peakConcurrentServices: number; events: Array<{ kind: string }>; disposal?: null | undefined | undefined | { finishedAtDisposeReturn: boolean | undefined; } | { finishedAtDisposeReturn: boolean; cancellationObserved: boolean; pendingBeforeAfterClose: number; pendingAfterQueueAfterDispose: number; } }) => ({
  name: value.name, calls: value.calls, peakConcurrentServices: value.peakConcurrentServices,
  services: value.events.filter((event) => event.kind.startsWith('service-')),
  cancellationObserved: value.events.some((event) => event.kind === 'token-cancelled'),
  ...(value.disposal ? { finishedAtDisposeReturn: value.disposal.finishedAtDisposeReturn } : {}),
});

test('UserView refresh queue fixtures retain actual DLL controls and raw source identities', async () => {
  assert.equal(native.actualFrozenProviderManager, true);
  assert.equal(native.actualFrozenUserView, true);
  assert.equal(native.actualFrozenUserViewMetadataService, true);
  assert.equal(native.results.length, 11);
  assert.equal(selected.length, 5);
  assert.equal(sha256(nativeBytes), provenance.native.sha256);
  assert.equal(sha256(await readFile(new URL('Program.cs', fixtureRoot))), provenance.program.sha256);
  assert.equal(sha256(await readFile(new URL('Oracle.csproj', fixtureRoot))), provenance.project.sha256);
  assert.deepEqual(native.assemblies, provenance.assemblies);
  assert.equal(new Set(native.assemblies.map(value => value.sha256)).size, 3);
  const disposal = selected.find(value => value.disposal);
  assert.equal(disposal!.disposal!.finishedAtDisposeReturn, false);
  assert.equal(disposal!.disposal!.cancellationObserved, true);
  assert.equal(provenance.phaseAcceptance, false);
});

for (const control of selected) test(`actual DLL queue control: ${control.name}`, { timeout: 10000 }, async t => {
  const events: Array<{ kind: string; Message?: unknown; Name?: undefined | string; call?: number; IsCancellationRequested?: boolean }> = [], errors: Array<{ name: unknown; code: unknown; message: unknown; stack: unknown }> = [] as { name: unknown; code: unknown; message: unknown; stack: unknown; }[], refreshFailures: Array<{ Name: undefined | string; call: number; code: unknown; message: unknown; signalAborted: boolean }> = [] as Array<{ Name: string | undefined; call: number; code: unknown; message: unknown; signalAborted: boolean; }>, started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const providerCancellation = new AbortController();
  let activeSignal;
  let calls = 0, active = 0, peakConcurrentServices = 0, finished = false, finishedAtDisposeReturn: boolean | undefined;
  const items = Object.fromEntries(['A', 'B', 'C', ...Array.from({ length: 9 }, (_, index) => String(index + 1))].map((name, index) => [
    name, Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.UserView'), {
      Id: `99520000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`, Name: name,
    }),
  ]));
  const names = new Map(Object.values(items).map(item => [item.Id, item.Name ?? undefined]));
  const database: PostgresDatabase = testDouble<PostgresDatabase>({
    dialect: 'postgres',
    async withConnection<Result>(operation: ConnectionOperation<Result>) { return operation(database); },
    runDetached: <Result>(operation: () => Result) => operation(),
    async close() {},
  });
  const library = { store: new DomainStore(database), options: {}, clock: () => new Date(),
    onError(error: { name: unknown; code: unknown; message: unknown; stack: unknown }) { errors.push({ name: error.name, code: error.code, message: error.message, stack: error.stack });
      events.push({ kind: 'logged-error', Message: error.message }); } };
  type ViewMetadata = NonNullable<NonNullable<ConstructorParameters<typeof UserViewService>[0]>['metadata']>;
  const metadata = testDouble<ViewMetadata>({ async refresh(itemId, options) {
    assert.ok(typeof itemId === 'string');
    const signal = options?.signal;
    assert.ok(signal, 'A queued refresh observes its own cancellation signal.');
    const Name = names.get(itemId), call = ++calls;
    activeSignal = signal;
    peakConcurrentServices = Math.max(peakConcurrentServices, ++active);
    events.push({ kind: 'service-start', Name, call, IsCancellationRequested: signal.aborted });
    try {
      if (call === 1) {
        const cancelled = () => events.push({ kind: 'token-cancelled', Name });
        signal.addEventListener('abort', cancelled, { once: true });
        started.resolve();
        try { await release.promise; } finally { signal.removeEventListener('abort', cancelled); }
      }
      if (call === 1 && control.name === 'failure-then-next-item') throw Object.assign(
        new Error('Controlled service failure'), { code: 'controlled-user-view-service-failure' });
      if (call === 1 && control.name === 'provider-own-cancellation-then-next-item') {
        providerCancellation.abort(Object.assign(new Error('Controlled provider cancellation'),
          { code: 'controlled-user-view-provider-cancellation' }));
        providerCancellation.signal.throwIfAborted();
      }
      signal.throwIfAborted();
      if (control.name !== 'normal-priority-distinct-id-order') events.push({ kind: 'service-success', Name, call });
    } catch (error) {
      refreshFailures.push({ Name, call, code: failureProperty(error, 'code'), message: failureProperty(error, 'message'), signalAborted: signal.aborted });
      throw error;
    } finally { active--; events.push({ kind: 'service-finish', Name, call }); if (call === 1) finished = true; }
    return { changed: false, UpdateType: 0, Failures: 0 };
  } });
  const views = new UserViewService({fileSystem: testFileSystem,  library: testDouble<import('../../src/library/library-service.js').LibraryService>(library), metadata, updates: testDouble<import('../../src/metadata/update-host.js').MetadataUpdateHost>({}), images: testDouble<import('../../src/metadata/images.js').MetadataImages>({}) });
  t.after(async () => { release.resolve(); await views.close(); });
  const first = control.name === 'normal-priority-distinct-id-order' ? items['1'] : items.A;
  views.queueRefresh(first);
  await started.promise;
  if (control.name === 'duplicate-id-while-running') { views.queueRefresh(first); views.queueRefresh(first); }
  else if (control.name === 'normal-priority-distinct-id-order') {
    for (let index = 2; index <= 9; index++) views.queueRefresh(items[index]);
  } else views.queueRefresh(items.B);
  if (control.disposal) {
    assert.equal(views.dispose(), undefined, 'disposal returns synchronously while the service is blocked');
    finishedAtDisposeReturn = finished;
    views.dispose();
    views.queueRefresh(items.C);
  }
  release.resolve();
  await views.drain();
  const candidate = { name: control.name, calls, peakConcurrentServices, events, refreshFailures, errors,
    providerCancellation: { aborted: providerCancellation.signal.aborted,
      ...(providerCancellation.signal.aborted ? { code: providerCancellation.signal.reason.code,
        message: providerCancellation.signal.reason.message } : {}) },
    ...(control.disposal ? { disposal: { finishedAtDisposeReturn } } : {}) };
  assert.deepEqual(project(candidate), project(control));
  const controlledFailure = control.name === 'failure-then-next-item'
    ? { code: 'controlled-user-view-service-failure', message: 'Controlled service failure' }
    : control.name === 'provider-own-cancellation-then-next-item'
      ? { code: 'controlled-user-view-provider-cancellation', message: 'Controlled provider cancellation' } : null;
  if (controlledFailure) {
    assert.deepEqual(refreshFailures, [{ Name: 'A', call: 1, ...controlledFailure, signalAborted: false }]);
    for (const error of errors) assert.deepEqual({ code: error.code, message: error.message }, controlledFailure);
    if (control.name === 'provider-own-cancellation-then-next-item') {
      assert.equal(providerCancellation.signal.aborted, true);
      assert.deepEqual({ code: providerCancellation.signal.reason.code,
        message: providerCancellation.signal.reason.message }, controlledFailure);
    }
  } else {
    assert.deepEqual(errors, []);
    assert.deepEqual(refreshFailures, control.disposal ? [{ Name: 'A', call: 1,
      code: activeSignal!.reason.code, message: activeSignal!.reason.message, signalAborted: true }] : []);
  }
  if (process.env.MEDIAMANAGER_USER_VIEW_REFRESH_QUEUE_EVIDENCE) await writeFile(
    path.join(process.env.MEDIAMANAGER_USER_VIEW_REFRESH_QUEUE_EVIDENCE, control.name + '.json'),
    JSON.stringify({ native: control, candidate, projectionEqual: true, phaseAcceptance: false }, null, 2), { flag: 'wx' });
});
