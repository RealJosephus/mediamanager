import { BindingError, booleanValue, guidValue, httpError, noContent, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { bindPluginRepositories } from './server-configuration-binding.js';
import { parseConfigurationVersion } from '../core/configuration-xml.js';

function packageVersion(value) {
  if (!value) return undefined;
  const parsed = parseConfigurationVersion(value);
  if (!parsed) throw new BindingError('version', 'A numeric plugin version is required.');
  return parsed;
}

export function registerPluginRoutes(register, services) {
  const { plugins, storage, storageReadiness, configurationStore } = services;
  if (!plugins) return;
  const add = (method,path,handler,options) => register(method,path,async context=>{
    try { return await handler(context); }
    catch (error) { if (error instanceof TypeError && error.status === undefined) throw httpError(400,error.message); throw error; }
  },options);
  const options={policy:'RequiresElevation'}, body={...options,body:true};
  if (storage) {
    add('GET','/Storage/Configuration',()=>storage.configuration(),options);
    add('POST','/Storage/Configuration',context=>storage.configure(context.body),body);
    add('GET','/Storage/Types',()=>storage.types(),options);
    add('GET','/Storage/Status',()=>({instances:storage.status(),application:storageReadiness}),options);
    add('POST','/Storage/Bindings',context=>storage.bindPath(context.body),body);
  }
  const repositories = () => configurationStore?.configuration.PluginRepositories ?? services.configuration?.PluginRepositories ?? [];
  const packageId = context => {
    const id = guidValue(queryValue(context.query, 'assemblyGuid'), 'assemblyGuid');
    return id === '00000000000000000000000000000000' ? undefined : id;
  };
  const installed = (context, version) => plugins.installedByGuid(guidValue(context.params.pluginId, 'pluginId'), version);
  const isGuid = value => !plugins.hasProfile(value) && (/^[0-9a-f]{32}$/iu.test(value) || /^[({]?[0-9a-f]{8}-[0-9a-f-]{27}[)}]?$/iu.test(value));
  add('GET','/Plugins',context=>{
    const extended = booleanValue(queryValue(context.query,'includeUninstalled'),'includeUninstalled',undefined);
    if (extended !== undefined) return extended ? plugins.list() : plugins.nativeList();
    const declared = services.authentication?.read?.(context.request)?.Client || context.request.headers['x-emby-client']
      || (!context.auth.IsApiKey && context.auth.Client);
    // The extension's slug "id" and the native GUID "Id" cannot share one
    // DTO for clients which deserialize JSON case-insensitively.
    return declared && /^mediamanager\b/iu.test(declared) ? plugins.list() : plugins.nativeList();
  },options);
  add('GET','/Packages',context=>plugins.catalog.list(repositories(),context.signal,services.serverVersion),options);
  add('GET','/Packages/{name}',async context=>{
    const guid = packageId(context), name = context.params.name.toLowerCase();
    const packages = await plugins.catalog.list(repositories(),context.signal,services.serverVersion);
    const found = packages.find(pkg => guid ? pkg.guid === guid : pkg.name.toLowerCase() === name);
    if (!found) throw httpError(404,'Compatible Node plugin package not found.');
    return found;
  },options);
  add('POST','/Packages/Installed/{name}',async context=>{
    await plugins.catalog.install(repositories(), { name: context.params.name, guid: packageId(context),
      version: packageVersion(queryValue(context.query,'version')), repositoryUrl: queryValue(context.query,'repositoryUrl'),
      serverVersion: services.serverVersion },
    context.signal);
    return noContent();
  },{...options,abortOnDisconnect:true});
  add('DELETE','/Packages/Installing/{packageId}',context=>{
    plugins.catalog.cancel(guidValue(context.params.packageId,'packageId'));
    return noContent();
  },options);
  add('GET','/Repositories',repositories,options);
  add('POST','/Repositories',async context=>{
    if (!configurationStore) throw httpError(503,'Server configuration persistence is unavailable.');
    await configurationStore.updatePluginRepositories(context.body);
    return noContent();
  },{...body,bodyParameter:'repositoryInfos',bindBody:bindPluginRepositories});
  const setVersionEnabled = enabled => async context => {
    const version = packageVersion(context.params.version);
    await plugins.setEnabled(installed(context,version),enabled,version);
    return noContent();
  };
  add('POST','/Plugins/{pluginId}/{version}/Enable',setVersionEnabled(true),options);
  add('POST','/Plugins/{pluginId}/{version}/Disable',setVersionEnabled(false),options);
  add('DELETE','/Plugins/{pluginId}/{version}',async context=>{
    const version = packageVersion(context.params.version);
    await plugins.uninstall(installed(context,version),version);
    return noContent();
  },options);
  add('POST','/Plugins/{pluginId}/Manifest',context=>plugins.manifest(installed(context)),options);
  add('GET','/Plugins/{pluginId}/{version}/Image',async context=>{
    const version = packageVersion(context.params.version);
    const { bytes, contentType } = await plugins.image(installed(context,version),version);
    return new BinaryResult((request,response)=>{
      response.setHeader('Content-Disposition','attachment');
      return BinaryResult.bytes(bytes,contentType).send(request,response);
    });
  },{public:true});
  add('POST','/Plugins/Install',context=>{
    if(typeof context.body?.path!=='string')throw httpError(400,'A plugin package directory is required.');
    return plugins.install(context.body.path);
  },body);
  add('GET','/Plugins/{pluginId}',context=>plugins.get(context.params.pluginId),options);
  add('GET','/Plugins/{pluginId}/Configuration',context=>isGuid(context.params.pluginId)
    ? plugins.get(installed(context)).configuration : plugins.get(context.params.pluginId),options);
  add('POST','/Plugins/{pluginId}/Configuration',async context=>{
    if (!isGuid(context.params.pluginId)) return plugins.configure(context.params.pluginId,context.body);
    await plugins.configure(installed(context),context.body);
    return noContent();
  },body);
  add('POST','/Plugins/{pluginId}/Enabled',context=>plugins.setEnabled(context.params.pluginId,context.body?.enabled),body);
  add('POST','/Plugins/{pluginId}/Update',context=>{
    if(typeof context.body?.path!=='string')throw httpError(400,'A plugin package directory is required.');
    return plugins.update(context.params.pluginId,context.body.path);
  },body);
  add('DELETE','/Plugins/{pluginId}',async context=>{
    if (!isGuid(context.params.pluginId)) return plugins.uninstall(context.params.pluginId);
    await plugins.uninstall(installed(context));
    return noContent();
  },options);
  add('DELETE','/Plugins/{pluginId}/Cache',context=>plugins.clearCache(context.params.pluginId),options);
}
