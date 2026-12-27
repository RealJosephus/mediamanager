import { AsyncResource } from 'node:async_hooks';
import type { LibraryEvent } from '../library/library-service.js';
import { wireGuid } from '../users/native.js';

export interface PluginLibraryItem {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: string;
  readonly name: string | null;
  readonly originalTitle: string | null;
  readonly productionYear: number | null;
  readonly providerIds: Readonly<Record<string, string>>;
}

export type PluginLibraryQuery = {
  readonly types?: readonly string[];
} & ({ readonly ids: readonly string[]; readonly afterId?: never; readonly limit?: never }
  | { readonly afterId?: string; readonly limit?: number; readonly ids?: never });

export interface PluginLibraryPage {
  readonly items: readonly PluginLibraryItem[];
  readonly nextAfterId: string | null;
}

export interface PluginLibraryChange {
  readonly kind: 'added' | 'updated' | 'removed';
  readonly itemId: string;
  readonly parentId: string | null;
  readonly itemType: string | null;
  readonly updateReason: number | null;
}

export type PluginLibraryNotification =
  | { readonly kind: 'reset'; readonly reason: 'activation' | 'overflow' | 'failure' }
  | { readonly kind: 'changes'; readonly changes: readonly PluginLibraryChange[] };

export interface PluginLibraryContext {
  readonly signal: AbortSignal;
  /** A callback-scoped read. Await one page before starting the next. */
  read(query?: PluginLibraryQuery): Promise<PluginLibraryPage>;
}

export interface PluginLibraryObserver {
  onLibraryChanged(event: PluginLibraryNotification, context: PluginLibraryContext): void | PromiseLike<void>;
}

export type LibraryReader = (query: PluginLibraryQuery, signal: AbortSignal) => Promise<PluginLibraryPage>;

export interface HostedLibraryObserver {
  readonly signal: AbortSignal;
  deliver(event: PluginLibraryNotification, read: LibraryReader, lifetime: AbortSignal): Promise<void>;
}

export function hostedLibraryObserver(value: object, signal: AbortSignal, admitted: () => boolean,
  track: (operation: Promise<void>) => Promise<void>): HostedLibraryObserver {
  const { onLibraryChanged } = value as PluginLibraryObserver;
  if (typeof onLibraryChanged !== 'function') throw new TypeError('A library observer requires onLibraryChanged.');
  return Object.freeze({
    signal,
    deliver(event: PluginLibraryNotification, reader: LibraryReader, lifetime: AbortSignal) {
      return track(Promise.resolve().then(async () => {
        if (signal.aborted || lifetime.aborted || !admitted()) return;
        const controller = new AbortController();
        const active = AbortSignal.any([signal, lifetime, controller.signal]);
        let pending: Promise<PluginLibraryPage> | undefined;
        const context: PluginLibraryContext = Object.freeze({
          signal: active,
          read(query: PluginLibraryQuery = {}) {
            if (active.aborted || !admitted()) return Promise.reject(active.reason ?? new Error('The library observer is no longer active.'));
            if (pending) return Promise.reject(new Error('Await the previous library page before reading another.'));
            pending = reader(query, active).then(page => {
              active.throwIfAborted();
              return page;
            }).finally(() => { pending = undefined; });
            // The plugin can return without awaiting its read. Its callback's
            // finally block still cancels and drains that operation.
            void pending.catch(() => undefined);
            return pending;
          },
        });
        try { await onLibraryChanged.call(value, event, context); }
        finally {
          controller.abort();
          await pending?.catch(() => undefined);
        }
      }));
    },
  });
}

const batchSize = 128;
const maxPending = batchSize * 4;
type Admission = { isAdmitted(): boolean; whenAdmitted(): Promise<boolean> };
type Reset = Extract<PluginLibraryNotification, { kind: 'reset' }>['reason'];
type Subscription = { enqueue(event: PluginLibraryChange): void; close(): void };
type EventSource = Record<'on' | 'off', (kind: 'ItemAdded' | 'ItemUpdated' | 'ItemRemoved',
  listener: (event: LibraryEvent) => void) => unknown>;

function snapshot(kind: PluginLibraryChange['kind'], { Item, Parent, UpdateReason }: LibraryEvent): PluginLibraryChange {
  const parent = Parent?.Id || Item.ParentId;
  return Object.freeze({
    kind, itemId: wireGuid(Item.Id), parentId: parent ? wireGuid(parent) : null,
    itemType: (Item.Type || Item.NativeType)?.split('.').pop() || null,
    updateReason: kind === 'updated' && Number.isSafeInteger(UpdateReason) ? UpdateReason! : null,
  });
}

/** All observers share the native lifecycle listeners. Each plugin gets a
 * separate serial queue outside the writer's transaction and request context. */
export function observeLibrary(library: EventSource, read: LibraryReader,
  report: (error: unknown, detail?: unknown) => unknown) {
  const subscriptions = new Set<Subscription>();
  const scope = new AsyncResource('MediaManagerLibraryObservers');
  let closed = false;
  function diagnostic(error: unknown, plugin?: string) {
    try { void Promise.resolve(report(error, { plugin, extension: 'libraryObserver' })).catch(() => {}); }
    catch { /* An observer must never fail a library write. */ }
  }
  function forward(kind: PluginLibraryChange['kind']) {
    return (event: LibraryEvent) => {
      if (!subscriptions.size || closed) return;
      try {
        const change = snapshot(kind, event);
        for (const target of subscriptions) target.enqueue(change);
      } catch (error) { diagnostic(error); }
    };
  }
  const added = forward('added'), updated = forward('updated'), removed = forward('removed');
  library.on('ItemAdded', added);
  library.on('ItemUpdated', updated);
  library.on('ItemRemoved', removed);

  function add(observer: HostedLibraryObserver, plugin: string, admission: Admission) {
    if (closed) throw new Error('The library is closing.');
    const controller = new AbortController();
    const active = () => !closed && !controller.signal.aborted && !observer.signal.aborted && admission.isAdmitted();
    let reset: Reset | undefined = 'activation';
    const pending: PluginLibraryChange[] = [];
    let running = false, requested = false;
    async function drain() {
      while (active() && (reset || pending.length)) {
        requested = false;
        const event: PluginLibraryNotification = reset
          ? Object.freeze({ kind: 'reset', reason: reset })
          : Object.freeze({ kind: 'changes', changes: Object.freeze(pending.splice(0, batchSize)) });
        reset = undefined;
        try { await observer.deliver(event, read, controller.signal); }
        catch (error) {
          if (!active()) return;
          diagnostic(error, plugin);
          // A missed batch invalidates any incremental index. Allow a single
          // repair, then wait for a new write if the rebuild itself failed.
          reset = 'failure';
          const changed = pending.length > 0;
          pending.length = 0;
          if (event.kind === 'reset' && !changed) return;
        }
      }
    }
    function schedule() {
      requested = true;
      if (!running && active()) {
        running = true;
        scope.runInAsyncScope(() => {
          void Promise.resolve().then(drain).catch(error => diagnostic(error, plugin)).finally(() => {
            running = false;
            if (active() && requested && (reset || pending.length)) schedule();
          });
        });
      }
    }
    const subscription: Subscription = {
      enqueue(change) {
        if (!active()) return;
        if (pending.length === maxPending) {
          pending.length = 0;
          reset = 'overflow';
        }
        // A reset reads the entire catalog as it exists on entry. Changes
        // arriving during that read must be delivered afterwards.
        if (!reset) pending.push(change);
        schedule();
      },
      close() {
        controller.abort();
        pending.length = 0;
        subscriptions.delete(subscription);
        observer.signal.removeEventListener('abort', subscription.close);
      },
    };
    subscriptions.add(subscription);
    observer.signal.addEventListener('abort', subscription.close, { once: true });
    void admission.whenAdmitted().then(ready => {
      if (ready && active()) schedule();
      else subscription.close();
    });
    return subscription.close;
  }
  return { add, close() {
    if (closed) return;
    closed = true;
    library.off('ItemAdded', added);
    library.off('ItemUpdated', updated);
    library.off('ItemRemoved', removed);
    for (const target of subscriptions) target.close();
    scope.emitDestroy();
  } };
}
