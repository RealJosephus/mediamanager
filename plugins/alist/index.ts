import { AListAdapter } from './adapter.js';
import type { AListAdapterOptions, AListConfiguration } from './adapter.js';
import type { StorageFactoryContext } from '@mediamanager/plugin-sdk/storage/contracts';

type Instance = Omit<AListConfiguration, 'password'> & { directoryPasswordRef?: string };

interface AListPluginContext {
  getConfiguration(): object;
  options?: AListAdapterOptions;
  register(kind: 'storage', extension: {
    type: 'alist';
    create(config: Instance, options?: StorageFactoryContext): AListAdapter;
  }): unknown;
}

const fields=['baseUrl','credentialRef','directoryPasswordRef','timeoutMs','pageSize','maxJsonBytes','capabilities'];
export function validateConfiguration(configuration: object): void {
  if(Object.keys(configuration).length)throw new TypeError('AList configuration belongs to each storage instance.');
}
export async function activate(context: AListPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage',{type:'alist',create(config,options){
    if(Object.keys(config).some(key=>!fields.includes(key)))throw new TypeError('AList storage configuration contains unsupported fields.');
    const { directoryPasswordRef, ...settings } = config;
    if (directoryPasswordRef === undefined) return new AListAdapter(settings, { ...options, ...context.options });
    if (!options?.resolveCredential) throw new TypeError('A directory password requires a credential resolver.');
    const password = options.resolveCredential(directoryPasswordRef);
    if (typeof password !== 'string' || !password) throw new TypeError('The directory password is unavailable.');
    return new AListAdapter({ ...settings, password }, { ...options, ...context.options });
  }});
}
