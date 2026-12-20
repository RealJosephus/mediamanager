import path from 'node:path';
import { createXmlTvListingsProvider, xmlTvCacheFile } from './provider.js';
import { controller, setup } from './setup.js';
import type { XmlTvFileSystem, XmlTvOptions, XmlTvSource } from './provider.js';
import type { ListingsActivationContext } from '@mediamanager/plugin-sdk/live-tv/listings-provider-types';
import type { PluginMetadataFilesCapability } from '@mediamanager/plugin-sdk/plugin-context';

type XmlTvProvider = ReturnType<typeof createXmlTvListingsProvider>;
type XmlTvContext = ListingsActivationContext<XmlTvOptions, XmlTvProvider>;

interface XmlTvServices {
  metadataFiles?: PluginMetadataFilesCapability;
  fileSystem?: XmlTvFileSystem;
  configuration?: { PreferredMetadataLanguage?: string | null };
  liveTvSources?: { clearListingsCache(type: string, remove: (id: string) => Promise<void>): Promise<void> };
}

const cacheDirectory = (context: XmlTvContext): string => {
  const configured = context.options.cachePath;
  if (configured != null) return configured;
  const root = context.paths.cachePath ?? context.cachePath;
  if (typeof root !== 'string') throw new TypeError('XMLTV requires a cache path.');
  return path.join(root, 'xmltv');
};

export async function clearCache(context: XmlTvContext, services?: XmlTvServices): Promise<void> {
  if (!services?.liveTvSources) return;
  const root = cacheDirectory(context), files = context.options.fileSystem ?? services.fileSystem;
  if (!files) return;
  await services.liveTvSources.clearListingsCache('xmltv', async id => {
    const cached = xmlTvCacheFile(root, id);
    for (const filename of [cached, cached + '.tmp']) {
      try { await files.unlink(filename); }
      catch (error) {
        const failure: Readonly<Record<string, unknown>> = Object(error);
        if (failure.code !== 'ENOENT' && failure.code !== 'not-found') throw error;
      }
    }
  });
}

export function validateConfiguration(configuration: unknown): void {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration) || Object.keys(configuration).length) {
    throw new TypeError('XMLTV settings belong to each native listings provider configuration.');
  }
}

export async function activate(context: XmlTvContext) {
  validateConfiguration(context.getConfiguration());
  let provider: XmlTvProvider | undefined;
  context.own?.(() => provider?.close());
  context.onReady?.(async capabilities => {
    if (provider) return;
    const metadataFiles = capabilities.metadataFiles;
    const mapped = (identity: string) => {
      if (!metadataFiles?.vfs || !metadataFiles.identityMap) throw Object.assign(new Error('The XMLTV local source has no storage mapping.'), { code: 'unmapped-path' });
      return { vfs: metadataFiles.vfs, location: metadataFiles.identityMap.resolve({ identityPath: identity }) };
    };
    const source: XmlTvSource = {
      stat(identity, options) { const { vfs, location } = mapped(identity); return vfs.stat(location, options); },
      openRead(identity, options) { const { vfs, location } = mapped(identity); return vfs.openRead(location, options); },
    };
    const options: XmlTvOptions = Object.create(context.options, {
      cachePath: { get: () => cacheDirectory(context) },
      logger: { get: () => context.options.logger ?? context.logger },
      fileSystem: { get: () => context.options.fileSystem ?? capabilities.fileSystem },
      preferredMetadataLanguage: { value: () => capabilities.configuration === undefined ? 'en' : capabilities.configuration.PreferredMetadataLanguage },
      source: { value: source },
    });
    provider = createXmlTvListingsProvider(options);
    await context.register('configurationPage', setup);
    await context.register('configurationPage', controller);
    await context.register('listings', provider);
  });
  return { configuration: {}, fields: {}, close: () => provider?.close() };
}
