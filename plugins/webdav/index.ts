import { WebDavAdapter } from './adapter.js';
import type { WebDavAdapterOptions, WebDavConfiguration } from './adapter.js';
import type { StorageFactoryContext, StorageInstanceSettings } from '@mediamanager/plugin-sdk/storage/contracts';

type Instance = WebDavConfiguration & { username?: string };

interface WebDavPluginContext {
  getConfiguration(): object;
  options?: WebDavAdapterOptions;
  register(kind: 'storage', extension: {
    type: 'webdav';
    instanceSettings: StorageInstanceSettings;
    create(config: Instance, options?: StorageFactoryContext): WebDavAdapter;
  }): unknown;
}

const instanceSettings: StorageInstanceSettings = {
  label: 'WebDAV', required: ['baseUrl'], scope: ['baseUrl', 'username'],
  permissions: ['create', 'replace', 'mkdir', 'delete', 'rename', 'conditionalWrite'],
  defaults: { baseUrl: '', username: '', timeoutMs: 30000, pageSize: 200, maxXmlBytes: 8388608 },
  fields: [
    { id: 'baseUrl', kind: 'text', label: 'Server URL' },
    { id: 'username', kind: 'text', label: 'Username' },
    { id: 'password', kind: 'secret', label: 'Password' },
    { id: 'timeoutMs', kind: 'number', label: 'Request timeout (ms)', integer: true, min: 1, max: 2147483647 },
    { id: 'pageSize', kind: 'number', label: 'Items per page', integer: true, min: 1 },
    { id: 'maxXmlBytes', kind: 'number', label: 'Maximum response size (bytes)', integer: true, min: 1 },
  ],
};

export function validateConfiguration(configuration: object): void {
  if (Object.keys(configuration).length) throw new TypeError('WebDAV configuration belongs to each storage instance.');
}

export async function activate(context: WebDavPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage', {
    type: 'webdav', instanceSettings,
    create(config, options) {
      if (Object.keys(config).some(key => key !== 'capabilities' && !Object.hasOwn(instanceSettings.defaults, key))) {
        throw new TypeError('WebDAV storage configuration contains unsupported fields.');
      }
      const { username = '', ...settings } = config;
      const password = options?.credentials?.password;
      if (typeof username !== 'string' || /[:\r\n\0]/u.test(username) || (password || username) && !username.trim()) {
        throw new TypeError('Enter a valid WebDAV username.');
      }
      const authorization = username ? 'Basic ' + Buffer.from(username + ':' + (password ?? '')).toString('base64') : undefined;
      return new WebDavAdapter(settings, { ...context.options, authorization: authorization ? () => authorization : undefined });
    },
  });
}
