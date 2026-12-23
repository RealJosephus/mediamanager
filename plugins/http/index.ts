import { HttpAdapter } from './adapter.js';
import type { StorageFactoryContext, StorageInstanceSettings } from '@mediamanager/plugin-sdk/storage/contracts';

interface HttpPluginContext {
  getConfiguration(): object;
  register(kind: 'storage', extension: {
    type: 'http';
    instanceSettings: StorageInstanceSettings;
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
    instanceSettings: {
      label: 'HTTP', required: [], scope: ['allowedPrivateHosts'], permissions: [],
      defaults: { timeoutMs: 100000, allowedPrivateHosts: [] },
      fields: [
        { id: 'timeoutMs', kind: 'number', label: 'Request timeout (ms)', integer: true, min: 1, max: 2147483647 },
        { id: 'allowedPrivateHosts', kind: 'json', shape: 'array', editor: 'http-hosts', label: 'Allowed private hosts',
          description: 'Enter hostnames or IP addresses without ports or paths. Put IPv6 addresses in brackets.' },
      ],
    },
    create: (configuration, options) => new HttpAdapter(configuration, options),
    defaults: ['http:', 'https:'].map(protocol => ({
      id: protocol.slice(0, -1), config: {}, identityRoot: protocol, style: 'uri', capabilities: {},
      returnAccess: 'Retain the original public HTTP source URI.',
    })),
  });
}
