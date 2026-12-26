import type { PluginActivationContext, PluginResolverContext, PluginResolverEntry } from '@mediamanager/plugin-sdk/plugin-context';

export interface ResolverControls {
  release: PromiseWithResolvers<void>;
  opened: PromiseWithResolvers<AbortSignal>;
  observed: PluginResolverContext[];
  previous?: PluginResolverEntry;
}

export async function activate(context: PluginActivationContext<ResolverControls>) {
  const state = context.options;
  await context.register('itemResolver', {
    id: 'guest', types: ['Book'], collections: ['books'],
    resolveMultiple({ entries }) {
      const primary = entries.find(entry => entry.name === 'pair.bin');
      const cover = entries.find(entry => entry.name === 'pair.sidecar');
      if (primary && cover) return [{ type: 'Book', primary, consume: [cover], name: 'Paired' }];
    },
    async resolveFile(input) {
      const { candidate, signal, entries } = input;
      if (!entries.includes(candidate) || !Object.isFrozen(entries)) throw new TypeError('Expected immutable siblings.');
      state.observed.push(input);
      if (candidate.name === 'wait.epub') {
        state.opened.resolve(signal);
        await state.release.promise;
      }
      if (candidate.name === 'remember') { state.previous = candidate; return; }
      if (candidate.name === 'reuse') return { type: 'Book', primary: state.previous!, name: 'Repeat' };
      if (candidate.name === 'foreign') return { type: 'Book', primary: { ...candidate }, name: 'Copied' };
      if (candidate.name === 'undeclared') return { type: 'Video', primary: candidate, name: 'Wrong' };
      if (candidate.name === 'error') throw new TypeError('Unusable source');
      if (candidate.name === 'wait.epub' || candidate.name === 'preferred.epub') {
        return { type: 'Book', primary: candidate, name: 'Guest', indexNumber: 8, productionYear: 2020 };
      }
    },
    async resolveDirectory(input) {
      const { candidate } = input;
      if (candidate.name !== 'Archive') return;
      const snapshot = await input.children(candidate);
      state.observed.push(input);
      if (!snapshot.complete) return { withhold: true };
      if (snapshot.entries.length === 1) {
        return { type: 'Book', primary: candidate, itemSource: snapshot.entries[0], name: 'Installed source' };
      }
    }
  });
}
