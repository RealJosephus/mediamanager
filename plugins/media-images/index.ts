import path from 'node:path';
import type { PluginActivationContext, PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import { createMediaImageProviders } from './plugin.js';

export function activate(context: PluginActivationContext) {
  context.onReady(async ({ metadataEnabled, mediaFrames, fileSystem }) => {
    if (!metadataEnabled || !mediaFrames || !fileSystem) return;
    await context.register('metadata', createMediaImageProviders({
      mediaFrames, fileSystem, getCachePath: () => context.paths.cachePath ?? context.cachePath,
    }));
  });
}

export async function clearCache(context: Pick<PluginActivationContext, 'paths'>, capabilities?: PluginCapabilities) {
  const root = context.paths.cachePath;
  if (root) await capabilities?.fileSystem?.rm(path.join(root, 'extracted-audio-images'), { recursive: true, force: true });
}
