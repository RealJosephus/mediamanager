import { testDouble } from '../helpers/test-double.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { DomainStore } from '../../src/database/domain-store.js';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import { testFileSystem } from '../storage/plugin-files.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { LibraryService } from '../../src/library/library-service.js';
import { UserViewService } from '../../src/library/user-view-service.js';
import { newNativeItemEntity } from '../../src/library/native-item-entity.js';

test('library closure cancels view refreshes before rejecting their later library dependencies', { timeout: 5000 }, async t => {
  const active = Promise.withResolvers<void>(), refreshEntered = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<void>(), finishRefresh = Promise.withResolvers<void>();
  const errors: Array<{ message: unknown; status: unknown; stack: unknown }> = [] as { message: unknown; status: unknown; stack: unknown; }[], store = testDouble<DomainStore<PostgresDatabase>>({
    run: async <Result>(operation: (database: PostgresDatabase) => Result | PromiseLike<Result>) => operation(testDouble<PostgresDatabase>({})),
    currentOperationCompletion() { return undefined; },
    runDetached: <Result>(operation: () => Result) => operation()
  });
  const library = new LibraryService({fileSystem: testFileSystem,  store, serverId: 'view-close', onError: (error: { message: unknown; status: unknown; stack: unknown; }) => errors.push(error), configuration: { CacheSize: 16 } });
  const item = newNativeItemEntity('MediaBrowser.Controller.Entities.Folder'); item.Id = 'eb150000000000000000000000000001';
  const lookup = library.getItemRecord.bind(library);
  library.getItemRecord = (id, options) => id === item.Id ? Promise.resolve(item) : lookup(id, options);
  let refreshSignal, pending: Promise<void> | undefined;
  const views = new UserViewService({fileSystem: testFileSystem,  library, metadata: testDouble<NonNullable<NonNullable<ConstructorParameters<typeof UserViewService>[0]>['metadata']>>({ async refresh(_id, options) {
    const signal = requireFixture(options?.signal, 'view refresh shutdown signal');
    refreshSignal = signal; refreshEntered.resolve(); await finishRefresh.promise; signal.throwIfAborted();
    await library.getItemRecord('eb150000000000000000000000000002');
    return { changed: false, UpdateType: 1, Failures: 0 };
  } }), images: testDouble<import('../../src/metadata/images.js').MetadataImages>({}), updates: testDouble<import('../../src/metadata/update-host.js').MetadataUpdateHost>({}) });
  library.userViews = views;
  try {
    pending = library.withItemRecord(item.Id, {}, async () => { active.resolve(); await finishRead.promise; });
    await active.promise;
    views.queueRefresh(testDouble<import('../../src/library/native-item-entity-contracts.js').NativeItemEntity>({ Id: 'eb150000000000000000000000000002' })); await refreshEntered.promise;
    const closing = library.close(), cancelledBeforeRejection = refreshSignal!.aborted;
    await assert.rejects(library.getItemRecord('eb150000000000000000000000000003'), { status: 503 });
    finishRefresh.resolve(); await views.drain();
    const observed = { cancelledBeforeRejection,
      errors: errors.map(error => ({ message: error.message, status: error.status, stack: error.stack })) };
    finishRead.resolve(); await pending; await closing;
    assert.equal(cancelledBeforeRejection, true, JSON.stringify(observed));
    t.diagnostic(inspect({ observed, errors }, { depth: null }));
  } finally {
    finishRefresh.resolve(); finishRead.resolve();
    await pending?.catch(() => {}); await library.close();
  }
});
