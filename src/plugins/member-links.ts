import { operationFailure, withCleanup } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { PostgresLinkedChildrenStore } from '../library/postgres-linked-children.js';
import { withMemberIndex, type PluginMemberIndex } from './member-index.js';

type Work<T> = T | PromiseLike<T>;
export interface PluginMemberRow {
  Type: 'Manual' | 0;
  ItemId?: string | null;
  Path?: string | null;
  LibraryItemId?: string | null;
}
export interface PluginMemberWriter {
  readonly count: bigint;
  append(member: PluginMemberRow): Promise<void>;
  finish(): Promise<unknown>;
  abort(): Promise<void>;
}
export interface PluginMemberSession {
  createWriter(parentId: string): Promise<PluginMemberWriter>;
  withIndex<T>(kind: PluginMemberIndex['kind'], operation: (index: PluginMemberIndex) => Work<T>): Promise<T>;
  pages(links: unknown): AsyncIterable<readonly { Path: string | null }[]>;
  release(links: unknown): Promise<void>;
  flushReleases(): Promise<void>;
}
export interface PluginMemberSnapshot {
  readonly manualCount: bigint;
  pages(options: { limit: number }): AsyncIterable<readonly { Path: string | null }[]>;
  close(): Promise<void>;
}
export interface PluginMemberLinksCapability {
  withSession<T>(operation: (session: PluginMemberSession) => Work<T>, signal?: AbortSignal): Promise<T>;
  snapshot(links: unknown, options: { parentId?: string; expandPath?(value: string): unknown }): Promise<PluginMemberSnapshot>;
  flushReleases(): Promise<void>;
}

interface MemberScope {
  controller: AbortController;
  pending: ReadonlySet<Promise<unknown>>;
  resources: Set<() => unknown>;
  track<T>(operation: PromiseLike<T>): Promise<Awaited<T>>;
}

/** Never let a provider retain a checked-out connection, including through a
 * writer or page iterator. Drain unfinished writes before returning the lease. */
export async function withMemberSession<T>(store: PostgresLinkedChildrenStore, database: PostgresDatabase,
  operation: (session: PluginMemberSession) => Work<T>, signal?: AbortSignal): Promise<T> {
  const cleanup = new Set<() => Promise<unknown>>();
  const pending = new Set<Promise<unknown>>();
  let closed = false, retire = false, dropFailure: unknown;
  function check(releasing = false) {
    if (closed) throw new Error('The member import session is closed.');
    if (!releasing) signal?.throwIfAborted();
  }
  async function run<R>(task: () => Promise<R>, releasing = false): Promise<R> {
    check(releasing);
    const promise = task();
    pending.add(promise);
    try { return await promise; } finally { pending.delete(promise); }
  }
  const session: PluginMemberSession = {
    createWriter(parentId) {
      return run(async () => {
        if (typeof parentId !== 'string') throw new TypeError('A parent item ID is required.');
        const raw = await store.createWriter({ session: database, parentId });
        const abort = () => raw.abort();
        cleanup.add(abort);
        const writer: PluginMemberWriter = {
          get count() { check(); return raw.count; },
          async append({ Type, ItemId, Path, LibraryItemId }) {
            check();
            if (Type !== 'Manual' && Type !== 0 || [ItemId, Path, LibraryItemId].some(value => value != null && typeof value !== 'string')) {
              throw new TypeError('A manual link with text fields is required.');
            }
            await raw.append({ Type, ItemId, Path, LibraryItemId });
          },
          finish() { return run(() => { cleanup.delete(abort); return raw.finish(); }); },
          abort() { return run(() => { cleanup.delete(abort); return abort(); }, true); },
        };
        return Object.freeze(writer);
      });
    },
    withIndex(kind, action) {
      return run(() => withMemberIndex(database, kind, action, check, error => { retire = true; dropFailure = error; }));
    },
    async *pages(links) {
      check();
      const pages = store.pages(links, { session: database });
      const close = () => pages.return(undefined);
      cleanup.add(close);
      try {
        for (;;) {
          const page = await run(() => pages.next());
          if (page.done) return;
          check();
          yield page.value;
        }
      } finally {
        if (cleanup.delete(close)) await close();
      }
    },
    release(links) { return run(() => store.release(links, { session: database }), true); },
    flushReleases() { return run(() => store.flushReleases({ session: database }), true); },
  };
  return withCleanup(() => { check(); return operation(Object.freeze(session)); }, [async () => {
    closed = true;
    const errors: unknown[] = [];
    for (const result of await Promise.allSettled(pending)) if (result.status === 'rejected') errors.push(result.reason);
    for (const close of [...cleanup].reverse()) try { await close(); } catch (error) { errors.push(error); }
    cleanup.clear();
    // An uncertain index must never reenter the pool. Let all writers drop
    // their own tables first, even if the original rejection was undefined.
    if (retire) database.discardConnection(dropFailure);
    if (errors.length) throw operationFailure(errors, 'Member import resources failed to close.');
  }], 'Member import failed.');
}

export function memberLinks(store: PostgresLinkedChildrenStore): PluginMemberLinksCapability {
  const service: PluginMemberLinksCapability = {
    withSession(operation, signal) {
      return store.withSession(database => withMemberSession(store, database, operation, signal));
    },
    async snapshot(links, { parentId, expandPath }) {
      const { manualCount, paths } = await store.xmlPaths(links, { parentId, expandPath });
      let closed: Promise<void> | undefined;
      const snapshot: PluginMemberSnapshot = {
        manualCount,
        async *pages({ limit }) {
          if (closed) throw new Error('The member snapshot is closed.');
          for await (const page of store.pages(paths, { limit })) yield page;
        },
        close() { return closed ??= store.release(paths); },
      };
      return Object.freeze(snapshot);
    },
    flushReleases() { return store.flushReleases(); },
  };
  return Object.freeze(service);
}

export function scopedMemberLinks(service: PluginMemberLinksCapability, scope: MemberScope): PluginMemberLinksCapability {
  const signal = scope.controller.signal;
  const capability: PluginMemberLinksCapability = {
    async withSession(operation, caller) {
      signal.throwIfAborted();
      return scope.track(service.withSession(operation, caller ? AbortSignal.any([signal, caller]) : signal));
    },
    async snapshot(links, options) {
      signal.throwIfAborted();
      return scope.track(Promise.resolve().then(async () => {
        const raw = await service.snapshot(links, options);
        const close = () => { scope.resources.delete(close); return scope.track(raw.close()); };
        if (signal.aborted) {
          await close();
          signal.throwIfAborted();
        }
        scope.resources.add(close);
        const snapshot: PluginMemberSnapshot = {
          manualCount: raw.manualCount,
          async *pages({ limit }) {
            signal.throwIfAborted();
            const pages = raw.pages({ limit })[Symbol.asyncIterator]();
            const release = async () => {
              if (scope.resources.delete(release) && pages.return) await scope.track(pages.return());
            };
            scope.resources.add(release);
            try {
              for (;;) {
                signal.throwIfAborted();
                const page = await scope.track(pages.next());
                if (page.done) return;
                signal.throwIfAborted();
                yield page.value;
              }
            } finally { await release(); }
          },
          close,
        };
        return Object.freeze(snapshot);
      }));
    },
    async flushReleases() {
      // Admitted providers can still relinquish their entity after abort.
      if (!scope.pending.size) signal.throwIfAborted();
      return scope.track(service.flushReleases());
    },
  };
  return Object.freeze(capability);
}
