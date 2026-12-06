import assert from 'node:assert/strict';
import type { MetadataRegistry } from '../../src/metadata/registry.js';
import { createNfoPlugin, type NfoPluginOptions } from '../../plugins/nfo/plugin.js';

type NfoPlugin = ReturnType<typeof createNfoPlugin>;

export function installedNfoPlugin(registry: Pick<MetadataRegistry, 'plugins'>): NfoPlugin {
  const plugin = registry.plugins().find((entry): entry is typeof entry & NfoPlugin => entry.id === 'nfo'
    && typeof Reflect.get(entry, 'save') === 'function' && typeof Reflect.get(entry, 'getMetadata') === 'function');
  assert.ok(plugin, 'Expected the active NFO plugin with its reader and saver.');
  return plugin;
}

export function registerFixtureNfo(registry: MetadataRegistry, options: NfoPluginOptions) {
  return registry.register(createNfoPlugin(options));
}
