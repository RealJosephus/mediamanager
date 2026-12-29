import assert from 'node:assert/strict';
import type { PluginActivationContext, PluginConfigurationPage } from '@mediamanager/plugin-sdk/plugin-context';
import { createConfigurationBinding, type ConfigurationBinding } from '@mediamanager/plugin-sdk/configuration';
import { StorageError, StorageErrorCode, waitForStorageRead } from '@mediamanager/plugin-sdk/storage/errors';
import { isTransformedResponse } from '@mediamanager/plugin-sdk/storage/range';

assert.equal(isTransformedResponse(new Headers({ 'X-Stream-Stripped-Bytes': '0' })), false);
assert.equal(isTransformedResponse({ 'x-stream-stripped-bytes': ['1234'] }), true);

const binding = createConfigurationBinding({
  getCurrent: () => ({ enabled: true }),
  save: async (enabled: boolean) => Number(enabled),
}) satisfies ConfigurationBinding<{ enabled: boolean }, boolean, Promise<number>>;

export async function activate(context: PluginActivationContext) {
  context.onReady(({ seriesLifecycle, loadContext, itemCreation }) => {
    if (!seriesLifecycle || !loadContext || !itemCreation) return;
    // @ts-expect-error The package cannot open host database scopes.
    void loadContext.linkedChildren;
    // @ts-expect-error Item creation exposes no library internals.
    void itemCreation.library;
    const inspect = async (item: Parameters<typeof seriesLifecycle.load>[0]) => {
      const state = await seriesLifecycle.load(item);
      try {
        const children = await state.recursive();
        // @ts-expect-error Child cursors never lend the host SQL session.
        void children.aggregationSession;
        await loadContext.withContext(item.Id, { draft: item, includeChildren: false }, loaded => {
          // @ts-expect-error An edit is bound to the current native draft and image context.
          void loaded.imageAssets;
          return loaded.savePrimaryIfMissing('https://images.invalid/cover.jpg');
        });
      } finally { await state.close(); }
    };
    void inspect;
  });
  const guid: string = context.guid;
  await context.register('route', {
    method: 'GET', path: '/Example/Status', policy: ['Default', 'RequiresElevation'],
    handle(input) {
      // @ts-expect-error Raw request credentials remain inside the HTTP application.
      void input.request;
      // @ts-expect-error The API token is never forwarded.
      void input.auth.Token;
      return { user: input.auth.UserId, values: input.query.getAll('value') };
    },
  });
  await context.register('intro', {
    getIntros(item, { user }) {
      // @ts-expect-error Intro providers have no access to a user's policy.
      void user?.Policy;
      return item.Type === 'Movie' ? [{ ItemId: 'intro' }] : [];
    },
  });
  // @ts-expect-error Register only known extension types.
  await context.register('arbitraryExtension', {});
  // @ts-expect-error Every scheduled task requires a factory.
  await context.register('task', { name: 'No factory' });
  // @ts-expect-error A storage factory returns a complete storage adapter.
  await context.register('storage', { type: 'test', create: () => ({}) });
  const page = { name: 'ExampleSettings', content: '<div data-role="page" data-plugin="' + guid + '">Settings</div>' } satisfies PluginConfigurationPage;
  await context.register('configurationPage', page);
  await context.register('context', {
    enrich(input, { signal }) {
      signal.throwIfAborted();
      // @ts-expect-error The loaded database and metadata service stay in the host.
      void input.loadLibraryState;
      return { extraImagePaths: ({ index, extension }) => ['art/frame' + index + extension] };
    },
  });
  await context.register('similar', {
    name: 'Catalog lookup', kind: 'remote', itemTypes: ['Movie'],
    async *getReferences(item, query, signal) {
      signal.throwIfAborted();
      const id = item.ProviderIds?.External;
      if (id && query.limit > 0) yield { ProviderName: 'External', ProviderId: id };
      // @ts-expect-error The identity projection does not include credentials.
      void query.user?.Password;
    },
  });
  await context.register('similar', {
    name: 'Local series', kind: 'local', itemTypes: ['Series'],
    select(item, query, signal) {
      signal.throwIfAborted();
      // @ts-expect-error Selectors receive no repository access.
      void query.catalog;
      return item.Type === 'Series' ? { itemTypes: ['Series'], matchTags: query.enableExternalContent } : null;
    },
  });
  await context.register('similar', {
    name: 'Local movies', kind: 'local', itemTypes: ['Movie'],
    movieRanking: { genre: 3, tag: 4, director: 7, studio: 8, cast: 6, candidateMultiplier: 2 },
  });
  // @ts-expect-error Local providers cannot register a remote operation.
  await context.register('similar', { name: 'Missing getItems', kind: 'local', getReferences: () => [] });
  // @ts-expect-error Dashboard resources are public static text, never arbitrary binaries.
  await context.register('configurationPage', { ...page, content: Uint8Array.of(42) });
}

// @ts-expect-error The save callback accepts a boolean from the plugin host.
binding.save satisfies (value: string) => Promise<number>;
assert.equal(await binding.save(binding.getCurrent().enabled), 1);

const missing = new StorageError(StorageErrorCode.NOT_FOUND, 'SDK consumer');
assert.equal(missing.code, 'not-found');
const bytes = (await waitForStorageRead(
  Promise.resolve(Uint8Array.of(42)), new AbortController().signal, () => missing,
)) satisfies Uint8Array;
// @ts-expect-error A binary storage read preserves the input's byte-array type.
bytes satisfies string;
assert.deepEqual(bytes, Uint8Array.of(42));
