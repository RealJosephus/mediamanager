import type { PluginActivationContext, PluginSimilarItem, PluginSimilarQuery } from '@mediamanager/plugin-sdk/plugin-context';

export interface Controls {
  opened: PromiseWithResolvers<AbortSignal>;
  release: PromiseWithResolvers<void>;
  closed: string[];
  seen: Array<{ item: PluginSimilarItem; query: PluginSimilarQuery }>;
}

export async function activate(context: PluginActivationContext<Controls>) {
  const controls = context.options;
  const itemTypes = ['Movie'];
  await context.register('similar', {
    name: 'Local neighbors', kind: 'local', itemTypes,
    async getItems(item, query, signal) {
      controls.seen.push({ item, query });
      controls.opened.resolve(signal);
      if (item.Name === 'late') await controls.release.promise;
      if (item.Name === 'catalog') return new Set([{ Id: 'neighbor' }]);
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (item.Name === 'pending') {
                signal.throwIfAborted();
                await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
              }
              return { done: false as const, value: { Id: 'neighbor' } };
            },
            async return() {
              controls.closed.push(item.Id);
              return { done: true as const, value: undefined };
            },
          };
        },
      };
    },
  });
  itemTypes.push('Series');
  await context.register('similar', {
    name: 'External neighbors', kind: 'remote', itemTypes: ['Movie'],
    async getReferences(item, query, signal) {
      signal.throwIfAborted();
      controls.seen.push({ item, query });
      return [{ ProviderName: 'External', ProviderId: '23', Score: 0.6 }];
    },
  });
}
