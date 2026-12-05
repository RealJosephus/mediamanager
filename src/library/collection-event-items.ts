import { operationFailure } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresStore } from '../database/query-contracts.js';
import type { NativeItemCohort, CohortLinkStore } from './native-item-cohort.js';
import type { NativeItemEntity, NativeItemLease, NativeLinkSession } from './native-item-entity-contracts.js';
import type { FolderPageOptions, FolderWork } from './postgres-folder-contracts.js';

type EventReleaseOptions = { session?: NativeLinkSession };
type EventView = Pick<NativeItemCohort, 'page'> & {
  retain(): EventView;
  release(options?: EventReleaseOptions): FolderWork<void>;
};
type EventItemsOptions = {
  linkedChildren: Pick<CohortLinkStore, 'flushReleases'>;
  view: EventView;
  itemCreation: { retainItem(item: NativeItemEntity): NativeItemLease };
  store: Pick<PostgresStore<PostgresDatabase>, 'run'>;
  count: bigint;
  scope: CollectionEventScope;
  collection: NativeItemEntity;
  retainView?: boolean;
};

async function releaseEventResources(releases: readonly (() => unknown)[], errors: unknown[] = []) {
  for (const release of releases) {
    try { await release(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw operationFailure(errors, 'Collection event resource cleanup failed.');
}

/** One event invocation borrows this bounded raw relation. A listener that
 * crosses an asynchronous boundary must synchronously retain its own lease.
 * Entries preserve the original request order and repeated new members. */
export class CollectionEventScope {
  #count = 0;
  #idle: PromiseWithResolvers<void> | undefined;
  acquire() {
    this.#count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#count === 0) { this.#idle?.resolve(); this.#idle = undefined; }
    };
  }
  async drain() {
    while (this.#count) { this.#idle ??= Promise.withResolvers<void>(); await this.#idle.promise; }
  }
}

export class CollectionEventItems {
  #released = false;
  #releaseScope: () => void;
  #collectionOwner: NativeItemLease;
  declare readonly linkedChildren: EventItemsOptions['linkedChildren'];
  declare view: EventView;
  declare readonly itemCreation: EventItemsOptions['itemCreation'];
  declare readonly store: EventItemsOptions['store'];
  declare readonly count: bigint;
  declare readonly scope: CollectionEventScope;
  declare readonly collection: NativeItemEntity;

  constructor({ linkedChildren, view, itemCreation, store, count, scope, collection, retainView = false }: EventItemsOptions) {
    Object.assign(this, { linkedChildren, view, itemCreation, store, count, scope, collection });
    this.#releaseScope = scope.acquire();
    try {
      this.#collectionOwner = itemCreation.retainItem(collection);
      // A retained view is acquired only after its synchronous owners exist.
      // A failed constructor leaves an incoming view with its original caller.
      if (retainView) this.view = view.retain();
    } catch (error) {
      const errors = [error];
      for (const release of [() => this.#collectionOwner?.release(), () => this.#releaseScope()]) {
        try { release(); } catch (cleanup) { errors.push(cleanup); }
      }
      throw operationFailure(errors, 'Collection event ownership acquisition failed.');
    }
  }
  retain() {
    if (this.#released) throw new Error('Collection event items have been released.');
    return new CollectionEventItems({ linkedChildren: this.linkedChildren, view: this.view, retainView: true,
      itemCreation: this.itemCreation, store: this.store, count: this.count, scope: this.scope, collection: this.collection });
  }
  async page(options: FolderPageOptions = {}) {
    if (this.#released) throw new Error('Collection event items have been released.');
    const retained = this.retain();
    let captured: Awaited<ReturnType<EventView['page']>> | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await releaseEventResources([() => captured?.release(), async () => {
        let entered = false;
        try {
          await this.store.run(session => {
            entered = true;
            return releaseEventResources([
              () => retained.release({ session }), () => this.linkedChildren.flushReleases({ session }),
            ]);
          });
        } catch (error) {
          if (entered) throw error;
          // Failed native admission never borrowed these owners. Their SQL
          // cohort can still drain through its independent relation pool.
          await releaseEventResources([
            () => retained.release(), () => this.linkedChildren.flushReleases(),
          ], [error]);
        }
      }]);
    };
    try {
      captured = await retained.view.page(options);
      const entries = captured.entries.map(row => ({ Ordinal: row.Ordinal, Item: row.item }));
      return Object.freeze({ entries, release });
    } catch (error) {
      try { await release(); } catch (cleanup) { throw operationFailure([error, cleanup], 'Collection event page read failed.'); }
      throw error;
    }
  }
  async *pages(options: FolderPageOptions = {}) {
    const retained = this.retain();
    const errors: unknown[] = [];
    try {
      for (let after = options.after ?? 0n; ; ) {
        const page = await retained.page({ ...options, after });
        const pageErrors: unknown[] = [];
        try {
          if (!page.entries.length) return;
          yield page; after = page.entries[page.entries.length - 1].Ordinal;
        } catch (error) { pageErrors.push(error); throw error; }
        finally { await releaseEventResources([() => page.release()], pageErrors); }
      }
    } catch (error) { errors.push(error); throw error; }
    finally { await releaseEventResources([() => retained.release()], errors); }
  }
  async release({ session }: EventReleaseOptions = {}) {
    if (this.#released) return;
    this.#released = true;
    const errors: unknown[] = [];
    for (const release of [() => this.view.release({ session }), () => this.#collectionOwner.release(), () => this.#releaseScope()]) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw operationFailure(errors, 'Collection event ownership release failed.');
  }
}
