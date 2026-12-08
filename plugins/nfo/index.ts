import path from 'node:path';
import { namedConfigurationCodec } from '@mediamanager/plugin-sdk/configuration';
import type { PluginCapabilities } from '@mediamanager/plugin-sdk/plugin-context';
import { createNfoPlugin } from './plugin.js';
import type { NfoPluginOptions } from './plugin.js';
import type { ReadNfoConfiguration } from './configuration.js';

interface ExtraImageRequest {
  index: number;
  extension: string;
  folder: string;
}

interface NfoMetadataContext {
  extraImagePaths?(request: ExtraImageRequest): string[];
}

interface NfoActivationContext {
  getConfiguration: ReadNfoConfiguration;
  logger?: NfoPluginOptions['logger'];
  onReady?(callback: (capabilities: PluginCapabilities) => unknown): void;
  register(kind: 'metadata', extension: ReturnType<typeof createNfoPlugin>): unknown;
  register(kind: 'context', extension: { enrich(context: NfoMetadataContext): Promise<void> }): unknown;
}

export const configurationCodec = namedConfigurationCodec('xbmcmetadata');
export const validateConfiguration = (values: unknown) => configurationCodec.validate(values);
export async function activate(context: NfoActivationContext) {
  const getConfiguration = context.getConfiguration;
  context.onReady?.(async capabilities => {
    const metadataFiles = capabilities.metadataFiles;
    if (!capabilities.metadataEnabled || !metadataFiles) return;
    await context.register('metadata', createNfoPlugin({
      vfs: metadataFiles.vfs,
      getConfiguration,
      users: capabilities.users,
      userData: capabilities.userData as NfoPluginOptions['userData'],
      spoolRoot: metadataFiles.spoolRoot,
      fileSystem: capabilities.fileSystem,
      logger: context.logger,
    }));
    await context.register('context', {
      async enrich(loaded) {
        loaded.extraImagePaths = ({ index, extension, folder }) => getConfiguration().EnableExtraThumbsDuplication
          ? [path[folder.includes('\\') ? 'win32' : 'posix'].join(folder, 'extrathumbs', `thumb${index}${extension}`)] : [];
      },
    });
  });
  return { get configuration() { return getConfiguration(); }, fields: configurationCodec.fields };
}
