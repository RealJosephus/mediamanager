import type { PluginActivationContext, PluginSearchQuery, PluginSearchResult } from '@mediamanager/plugin-sdk/plugin-context';

export interface Controls {
  opened: PromiseWithResolvers<AbortSignal>;
  release: PromiseWithResolvers<void>;
  closed: string[];
  seen: PluginSearchQuery[];
  candidates: Record<string, PluginSearchResult[]>;
}

export async function activate(context: PluginActivationContext<Controls>) {
  const controls = context.options;
  await context.register('search', {
    name: 'External index', priority: 2,
    canSearch(query) {
      (query.includeItemTypes as string[]).push('Injected');
      return query.searchTerm !== 'skip';
    },
    async search(query, signal) {
      controls.seen.push(query);
      controls.opened.resolve(signal);
      if (query.searchTerm === 'late') await controls.release.promise;
      const candidates = controls.candidates[query.searchTerm] ?? [];
      let offset = 0;
      return {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<PluginSearchResult>> {
              if (query.searchTerm === 'pending') {
                if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
                signal.throwIfAborted();
              }
              if (query.searchTerm === 'broken' && offset) throw Error('A private index failed');
              return offset < candidates.length ? { done: false, value: candidates[offset++] } : { done: true, value: undefined };
            },
            async return() {
              controls.closed.push(query.searchTerm);
              return { done: true as const, value: undefined };
            },
          };
        },
      };
    },
  });
  await context.register('search', {
    name: 'Preferred index', priority: -1,
    canSearch: query => query.searchTerm === 'rank',
    *search() { yield* controls.candidates.preferred; },
  });
}
