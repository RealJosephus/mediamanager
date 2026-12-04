import path from 'node:path';
import { createHash } from 'node:crypto';
import { identityPathStyle } from '@mediamanager/plugin-sdk/storage/uri';
import { LocalAdapter } from './adapter.js';

export function validateConfiguration(configuration) {
  if (Object.keys(configuration).length) throw new TypeError('Local file settings belong to each storage instance.');
}

export async function activate(context) {
  validateConfiguration(context.getConfiguration());
  const hostStyle = process.platform === 'win32' ? 'windows' : 'posix';
  const metadataPath = context.paths.metadataPath;
  const roots = [...new Set([context.paths.programDataPath, context.paths.dataPath,
    identityPathStyle(metadataPath) === hostStyle && metadataPath, context.paths.cachePath, context.paths.imageCachePath,
    context.paths.pluginStoragePath, context.paths.configurationDirectoryPath].filter(Boolean).map(value => path.resolve(value)))];
  await context.register('storage', {
    type: 'local',
    create: (configuration, options) => LocalAdapter.open(configuration, options),
    defaults: roots.map(root => ({
      id: `application-${createHash('sha256').update(root).digest('hex').slice(0,16)}`, config: { root, createRoot: true, writable: true },
      identityRoot: root, style: hostStyle,
      capabilities: { create:true,replace:true,mkdir:true,delete:true,rename:true,atomicReplace:true,conditionalWrite:false },
    })),
  });
}
