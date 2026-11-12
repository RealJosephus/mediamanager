import path from 'node:path';
import { namedConfigurationCodec } from '@mediamanager/plugin-sdk/configuration';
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
  register(kind: 'metadata', extension: ReturnType<typeof createNfoPlugin>): unknown;
  register(kind: 'context', extension: { enrich(context: NfoMetadataContext): Promise<void> }): unknown;
}

interface NfoServices extends Pick<NfoPluginOptions, 'store' | 'userData' | 'spoolRoot' | 'fileSystem'> {
  metadata?: unknown;
  metadataVfs: NfoPluginOptions['vfs'];
}

export const configurationCodec=namedConfigurationCodec('xbmcmetadata');
export const validateConfiguration=(values: unknown)=>configurationCodec.validate(values);
export async function activate(context: NfoActivationContext) {
  const getConfiguration = context.getConfiguration;
  return {get configuration(){return getConfiguration();},fields:configurationCodec.fields,async connect({metadata,metadataVfs:vfs,store,userData,spoolRoot,fileSystem}: NfoServices) {
    if(!metadata)return;
    await context.register('metadata',createNfoPlugin({vfs,getConfiguration,store,userData,spoolRoot,fileSystem,logger:context.logger}));
    await context.register('context',{async enrich(loaded){
      loaded.extraImagePaths=({index,extension,folder})=>getConfiguration().EnableExtraThumbsDuplication
        ? [path[folder.includes('\\')?'win32':'posix'].join(folder,'extrathumbs',`thumb${index}${extension}`)] : [];
    }});
  }};
}
