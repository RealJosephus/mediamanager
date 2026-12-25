import { withCleanup } from '../core/operation-failure.js';
import type { ArchiveEntry } from '../storage/archive-contracts.js';
import type { ArchiveOpenOptions, BookArchive } from '../storage/archive-reader.js';

export interface PluginArchiveItem { Id?: string | null; Path: string }
export interface PluginArchiveCapability {
  open(item: PluginArchiveItem, options?: ArchiveOpenOptions): Promise<BookArchive>;
}

interface ArchiveScope {
  controller: AbortController;
  resources: Set<() => unknown>;
  track<T>(operation: PromiseLike<T>): Promise<Awaited<T>>;
  closeFailures: unknown[];
}

// Keep worker ownership in the host, including handles a plugin forgot to
// close and opens which complete after cancellation.
export function scopedArchives(service: PluginArchiveCapability, scope: ArchiveScope): PluginArchiveCapability {
  const capability: PluginArchiveCapability = {
    open(item, { signal: caller, zipOnly } = {}) {
      const owner = scope.controller.signal;
      const signal = caller ? AbortSignal.any([owner, caller]) : owner;
      return scope.track(Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const raw = await service.open({ Id: item.Id, Path: item.Path }, { signal, zipOnly: zipOnly === true });
        let closing: Promise<number> | undefined;
        function close(reason?: unknown) {
          if (closing) return closing;
          signal.removeEventListener('abort', abort);
          scope.resources.delete(close);
          closing = scope.track(Promise.resolve().then(() => raw.close(reason)));
          return closing;
        }
        function abort() {
          void close(signal.reason).catch(error => { if (owner.aborted) scope.closeFailures.push(error); });
        }
        function available() {
          signal.throwIfAborted();
          if (closing) throw new Error('The archive handle is closed.');
        }
        try {
          signal.throwIfAborted();
          const originals = new Map<ArchiveEntry, ArchiveEntry>();
          const entries = raw.entries.map(entry => {
            const snapshot = Object.freeze({ ...entry });
            originals.set(snapshot, entry);
            return snapshot;
          });
          Object.freeze(entries);
          const handle: BookArchive = {
            entries, comment: Buffer.from(raw.comment), close,
            findEntry(key) {
              available();
              return entries.find(entry => entry.key === key) ?? null;
            },
            async read(entry, { signal: cancel, maxBytes } = {}) {
              available();
              const original = originals.get(entry);
              if (!original) throw new TypeError('The archive entry belongs to a different reader.');
              const lifetime = cancel ? AbortSignal.any([signal, cancel]) : signal;
              return scope.track(Promise.resolve().then(async () => {
                available();
                lifetime.throwIfAborted();
                const bytes = await raw.read(original, { signal: lifetime, maxBytes });
                lifetime.throwIfAborted();
                available();
                return bytes;
              }));
            },
          };
          signal.throwIfAborted();
          scope.resources.add(close);
          signal.addEventListener('abort', abort, { once: true });
          return Object.freeze(handle);
        } catch (error) {
          return withCleanup(() => { throw error; }, [() => close(error)], 'Archive opening and cleanup failed.');
        }
      }));
    },
  };
  return Object.freeze(capability);
}
