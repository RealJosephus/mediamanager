import path from 'node:path';
import { createHash } from 'node:crypto';
import { identityPathStyle } from '@mediamanager/plugin-sdk/storage/uri';
import { LocalAdapter } from './adapter.js';
import type { MountCapabilityDeclaration, StorageFactoryContext, StorageInstanceSettings } from '@mediamanager/plugin-sdk/storage/contracts';

interface LocalDefault {
  id: string;
  config: { root: string; createRoot: true; writable: true };
  identityRoot: string;
  style: 'windows' | 'posix';
  capabilities: MountCapabilityDeclaration;
}

interface LocalPluginContext {
  getConfiguration(): object;
  paths: Partial<Record<'programDataPath' | 'dataPath' | 'metadataPath' | 'cachePath' | 'imageCachePath'
    | 'pluginStoragePath' | 'configurationDirectoryPath', string | null>>;
  register(kind: 'storage', extension: {
    type: 'local';
    instanceSettings: StorageInstanceSettings;
    create(configuration: unknown, options?: StorageFactoryContext): Promise<LocalAdapter>;
    defaults: LocalDefault[];
  }): unknown;
}

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('Local file settings belong to each storage instance.');
}

export async function activate(context: LocalPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  const hostStyle = process.platform === 'win32' ? 'windows' : 'posix';
  const metadataPath = context.paths.metadataPath;
  const roots = [...new Set([context.paths.programDataPath, context.paths.dataPath,
    identityPathStyle(metadataPath) === hostStyle && metadataPath, context.paths.cachePath, context.paths.imageCachePath,
    context.paths.pluginStoragePath, context.paths.configurationDirectoryPath].filter((value): value is string => Boolean(value))
    .map(value => path.resolve(value)))];
  await context.register('storage', {
    type: 'local',
    instanceSettings: {
      label: 'Local folder', required: ['root'], scope: ['root'], permissions: [],
      defaults: { root: '', createRoot: false, writable: false },
      fields: [
        { id: 'root', kind: 'text', label: 'Server folder' },
        { id: 'createRoot', kind: 'switch', label: 'Create the folder if missing' },
        { id: 'writable', kind: 'switch', label: 'Allow writes' },
      ],
    },
    create: (configuration, options) => LocalAdapter.open(configuration, options),
    defaults: roots.map(root => ({
      id: `application-${createHash('sha256').update(root).digest('hex').slice(0,16)}`, config: { root, createRoot: true, writable: true },
      identityRoot: root, style: hostStyle,
      capabilities: { create:true,replace:true,mkdir:true,delete:true,rename:true,atomicReplace:true,conditionalWrite:false },
    })),
  });
}
