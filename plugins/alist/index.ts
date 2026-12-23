import { AListAdapter } from './adapter.js';
import type { AListAdapterOptions, AListConfiguration } from './adapter.js';
import type { StorageFactoryContext, StorageInstanceSettings } from '@mediamanager/plugin-sdk/storage/contracts';

type Instance = Omit<AListConfiguration, 'password'>;

interface AListPluginContext {
  getConfiguration(): object;
  options?: AListAdapterOptions;
  register(kind: 'storage', extension: {
    type: 'alist';
    instanceSettings: StorageInstanceSettings;
    create(config: Instance, options?: StorageFactoryContext): AListAdapter;
  }): unknown;
}

const instanceSettings: StorageInstanceSettings = {
  label: 'AList', required: ['baseUrl'], scope: ['baseUrl'],
  permissions: ['create', 'replace', 'mkdir', 'delete', 'rename'],
  defaults: { baseUrl: '', timeoutMs: 30000, pageSize: 200, maxJsonBytes: 8388608 },
  fields: [
    { id: 'baseUrl', kind: 'text', label: 'Server URL' },
    { id: 'token', kind: 'secret', label: 'API token' },
    { id: 'password', kind: 'secret', label: 'Folder password' },
    { id: 'timeoutMs', kind: 'number', label: 'Request timeout (ms)', integer: true, min: 1, max: 2147483647 },
    { id: 'pageSize', kind: 'number', label: 'Items per page', integer: true, min: 1 },
    { id: 'maxJsonBytes', kind: 'number', label: 'Maximum response size (bytes)', integer: true, min: 1 },
  ],
};

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('AList configuration belongs to each storage instance.');
}

export async function activate(context: AListPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage', {
    type: 'alist', instanceSettings,
    create(config, options) {
      if (Object.keys(config).some(key => key !== 'capabilities' && !Object.hasOwn(instanceSettings.defaults, key))) {
        throw new TypeError('AList storage configuration contains unsupported fields.');
      }
      const { token, password } = options?.credentials ?? {};
      return new AListAdapter({ ...config, password }, { ...context.options, authorization: token ? () => token : undefined });
    },
  });
}
