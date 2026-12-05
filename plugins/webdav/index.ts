import { WebDavAdapter } from './adapter.js';
import type { WebDavAdapterOptions, WebDavConfiguration } from './adapter.js';

interface WebDavPluginContext {
  getConfiguration(): object;
  options?: WebDavAdapterOptions;
  register(kind: 'storage', extension: {
    type: 'webdav';
    create(config: WebDavConfiguration, options?: WebDavAdapterOptions): WebDavAdapter;
  }): unknown;
}

const fields=['baseUrl','credentialRef','timeoutMs','pageSize','maxXmlBytes','capabilities'];
export function validateConfiguration(configuration: object): void {
  if(Object.keys(configuration).length)throw new TypeError('WebDAV configuration belongs to each storage instance.');
}
export async function activate(context: WebDavPluginContext): Promise<void> {
  validateConfiguration(context.getConfiguration());
  await context.register('storage',{type:'webdav',create(config,options){
    if(Object.keys(config).some(key=>!fields.includes(key)))throw new TypeError('WebDAV storage configuration contains unsupported fields.');
    return new WebDavAdapter(config,{...options,...context.options});
  }});
}
