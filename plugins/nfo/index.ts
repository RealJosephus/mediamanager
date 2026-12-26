import { namedConfigurationCodec } from '@mediamanager/plugin-sdk/configuration';
import type { PluginCapabilities, PluginMetadataContextProvider, PluginRecordingNfoProvider } from '@mediamanager/plugin-sdk/plugin-context';
import { recordingNfoProvider } from './recording.js';
import { createNfoPlugin } from './plugin.js';
import type { NfoPluginOptions } from './plugin.js';
import type { ReadNfoConfiguration } from './configuration.js';

interface NfoActivationContext {
  getConfiguration: ReadNfoConfiguration;
  logger?: NfoPluginOptions['logger'];
  onReady?(callback: (capabilities: PluginCapabilities) => unknown): void;
  register(kind: 'metadata', extension: ReturnType<typeof createNfoPlugin>): unknown;
  register(kind: 'recordingNfo', extension: PluginRecordingNfoProvider): unknown;
  register(kind: 'context', extension: PluginMetadataContextProvider): unknown;
}

export const configurationCodec = namedConfigurationCodec('xbmcmetadata');
export const validateConfiguration = (values: unknown) => configurationCodec.validate(values);
export async function activate(context: NfoActivationContext) {
  const getConfiguration = context.getConfiguration;
  await context.register('recordingNfo', recordingNfoProvider(getConfiguration));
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
      enrich() {
        return {
          extraImagePaths: ({ index, extension }) => getConfiguration().EnableExtraThumbsDuplication
            ? [`extrathumbs/thumb${index}${extension}`] : [],
        };
      },
    });
  });
  return { get configuration() { return getConfiguration(); }, fields: configurationCodec.fields };
}
