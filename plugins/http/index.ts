import { HttpAdapter } from './adapter.js';
import type { StorageFactoryContext } from '@mediamanager/plugin-sdk/storage/contracts';

interface HttpPluginContext {
  getConfiguration(): object;
  register(kind: 'storage', extension: {
    type: 'http';
    create(configuration: unknown, options?: StorageFactoryContext): HttpAdapter;
    defaults: {
      id: string;
      config: object;
      identityRoot: string;
      style: 'uri';
      capabilities: object;
      returnAccess: string;
    }[];
  }): unknown;
}

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('HTTP settings belong to each storage instance.');
}

export async function activate(context: HttpPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage', {
    type: 'http',
    create: (configuration, options) => new HttpAdapter(configuration, options),
    defaults: ['http:', 'https:'].map(protocol => ({
      id: protocol.slice(0, -1), config: {}, identityRoot: protocol, style: 'uri', capabilities: {},
      returnAccess: 'Retain the original public HTTP source URI.',
    })),
  });
}
