import { AListAdapter } from './adapter.js';
import type { AListAdapterOptions, AListConfiguration } from './adapter.js';

interface AListPluginContext {
  getConfiguration(): object;
  options?: AListAdapterOptions;
  register(kind: 'storage', extension: {
    type: 'alist';
    create(config: AListConfiguration, options?: AListAdapterOptions): AListAdapter;
  }): unknown;
}

const fields=['baseUrl','credentialRef','password','timeoutMs','pageSize','maxJsonBytes','capabilities'];
export function validateConfiguration(configuration: object): void {
  if(Object.keys(configuration).length)throw new TypeError('AList configuration belongs to each storage instance.');
}
export async function activate(context: AListPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage',{type:'alist',create(config,options){
    if(Object.keys(config).some(key=>!fields.includes(key)))throw new TypeError('AList storage configuration contains unsupported fields.');
    return new AListAdapter(config,{...options,...context.options});
  }});
}
