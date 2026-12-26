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
  const guid: string = context.guid;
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
  // @ts-expect-error Local providers must return library items.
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
