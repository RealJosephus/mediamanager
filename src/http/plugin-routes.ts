import { BindingError, booleanValue, guidValue, httpError, noContent, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { bindPluginRepositories } from './server-configuration-binding.js';
import { configurationCheck, configurationSnapshot } from './configuration-revision.js';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { failureProperty } from '../core/operation-failure.js';
import { StorageError } from '../storage/errors.js';
import type { PluginRepositoryConfiguration, ServerConfigurationStore, ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { PluginHost } from '../plugins/host.js';
import type { ParsedRequestBody } from './binding.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

function packageVersion(value: string | undefined) {
  if (!value) return undefined;
  const parsed = parseConfigurationVersion(value);
  if (!parsed) throw new BindingError('version', 'A numeric plugin version is required.');
  return parsed;
}

interface PluginStorage {
  readonly portableMountContract?: unknown;
  configuration(): unknown;
  configure(value: unknown): unknown;
  types(): unknown;
  status(): unknown;
  deliveryStatus(): unknown;
  checkMount(path: string, revision: string, signal: AbortSignal): unknown;
  checkProxy(id: string, revision: string, signal: AbortSignal): unknown;
  updateDelivery(input: unknown): unknown;
  bindPath(value: unknown): unknown;
}
interface PluginRouteServices {
  plugins?: Pick<PluginHost, 'catalog' | 'list' | 'nativeList' | 'get' | 'installedByGuid' | 'setEnabled'
    | 'uninstall' | 'manifest' | 'image' | 'inspectDirectory' | 'install' | 'configurationSnapshot' | 'configure' | 'update' | 'clearCache'>;
  storage?: PluginStorage;
  storageReadiness?: unknown;
  configuration?: ServerConfigurationValues;
  configurationStore?: Pick<ServerConfigurationStore, 'configuration' | 'updatePluginRepositories'>;
  serverVersion?: string;
}
type PluginRouteContext<Body = undefined> = RouteContext<Body, undefined, RouteParameters & { pluginId: string }>;

function checksum(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw httpError(400, 'A plugin SHA-256 digest is required.');
  return value;
}

function installedSelection(digest: unknown, enabled: unknown) {
  if (typeof enabled !== 'boolean') throw httpError(400, 'The installed plugin state is required.');
  return { digest: checksum(digest), enabled };
}

function selectedInstallation({ query }: Pick<RouteContext, 'query'>) {
  const digest = queryValue(query, 'installedDigest'), enabled = queryValue(query, 'enabled');
  if (digest === undefined && enabled === undefined) return;
  return installedSelection(digest, booleanValue(enabled, 'enabled'));
}

function protect<Context extends RouteContext>(handler: (context: Context) => unknown) {
  return async (context: Context) => {
    try { return await handler(context); }
    catch (error) {
      if (error instanceof TypeError && failureProperty(error, 'status') === undefined) throw httpError(400, error.message);
      throw error;
    }
  };
}

function isRepository(value: unknown): value is PluginRepositoryConfiguration {
  if (!value || typeof value !== 'object') return false;
  const { Name, Url, Enabled }: Record<string, unknown> = Object(value);
  return (Name == null || typeof Name === 'string') && (Url == null || typeof Url === 'string')
    && (Enabled === undefined || typeof Enabled === 'boolean');
}
function bindRepositories(body: unknown, source: string) {
  const repositories = bindPluginRepositories(body, source);
  if (!repositories.every(isRepository)) throw new TypeError('Expected bound plugin repositories.');
  return repositories;
}

const redactedSecret = '[REDACTED]';
const secretConfigKey = /(?:^|[_-])(?:password|passwd|secret|token|apikey|authorization|privatekey)$/iu;

function redactConfigObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfigObject);
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (secretConfigKey.test(key) && typeof entry === 'string' && entry.length > 0) output[key] = redactedSecret;
    else output[key] = redactConfigObject(entry);
  }
  return output;
}

function redactStorageConfiguration(configuration: unknown): unknown {
  if (!configuration || typeof configuration !== 'object') return configuration;
  const record = structuredClone(configuration) as Record<string, unknown>;
  if (Array.isArray(record.instances)) {
    record.instances = record.instances.map(instance => {
      if (!instance || typeof instance !== 'object') return instance;
      const item = instance as Record<string, unknown>;
      return { ...item, ...(item.config !== undefined ? { config: redactConfigObject(item.config) } : {}) };
    });
  }
  return record;
}

function restoreConfigSecrets(incoming: unknown, existing: unknown): unknown {
  if (Array.isArray(incoming)) return incoming.map((entry, index) => restoreConfigSecrets(entry, Array.isArray(existing) ? existing[index] : undefined));
  if (!incoming || typeof incoming !== 'object') return incoming;
  const current = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing as Record<string, unknown> : null;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(incoming)) {
    if (secretConfigKey.test(key) && entry === redactedSecret && current && typeof current[key] === 'string') {
      output[key] = current[key];
    } else {
      output[key] = restoreConfigSecrets(entry, current?.[key]);
    }
  }
  return output;
}

function restoreStorageSecrets(incoming: unknown, existing: unknown): unknown {
  if (!incoming || typeof incoming !== 'object' || !existing || typeof existing !== 'object') return incoming;
  const next = structuredClone(incoming) as Record<string, unknown>;
  const prev = existing as Record<string, unknown>;
  if (!Array.isArray(next.instances) || !Array.isArray(prev.instances)) return next;
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of prev.instances) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string') {
      byId.set((item as Record<string, unknown>).id as string, item as Record<string, unknown>);
    }
  }
  next.instances = next.instances.map(instance => {
    if (!instance || typeof instance !== 'object') return instance;
    const item = instance as Record<string, unknown>;
    const previous = typeof item.id === 'string' ? byId.get(item.id) : undefined;
    if (!previous || item.config === undefined) return item;
    return { ...item, config: restoreConfigSecrets(item.config, previous.config) };
  });
  return next;
}

async function storageOperation(operation: () => unknown) {
  try { return await operation(); }
  catch (error) {
    if (error instanceof StorageError && error.code === 'version-changed') throw httpError(409, 'Reload the storage configuration.');
    if (error instanceof StorageError && error.code === 'invalid-path') throw httpError(400, 'Invalid storage path.');
    throw error;
  }
}

export function registerPluginRoutes(add: RouteRegistrar, services: PluginRouteServices) {
  const { plugins, storage, storageReadiness, configurationStore } = services;
  if (!plugins) return;
  const options={policy:'RequiresElevation'}, body={...options,body:true as const};
  if (storage) {
    add('GET','/Storage/Configuration',protect(()=>redactStorageConfiguration(storage.configuration())),options);
    add('POST','/Storage/Configuration',protect(async context=>redactStorageConfiguration(await storage.configure(restoreStorageSecrets(context.body, storage.configuration())))),body);
    add('GET','/Storage/Types',protect(()=>storage.types()),options);
    add('GET', '/Storage/Status', protect(({ query, signal }) => {
      const path = queryValue(query, 'checkMount'), id = queryValue(query, 'checkProxy'), revision = queryValue(query, 'revision');
      if (path === undefined && id === undefined && revision === undefined) return { instances: storage.status(), application: storageReadiness,
        portableMountContract: storage.portableMountContract, delivery: storage.deliveryStatus() };
      if (!revision || [...query.keys()].filter(key => /^(?:checkMount|checkProxy|revision)$/iu.test(key)).length !== 2)
        throw new TypeError('Expected one check and a storage revision.');
      if (id) return storageOperation(() => storage.checkProxy(id, revision, signal));
      if (!path) throw new TypeError('Expected a mount path.');
      return storageOperation(() => storage.checkMount(path, revision, signal));
    }), { ...options, abortOnDisconnect: true });
    add('PATCH', '/Storage/Configuration', protect(context => storageOperation(() => storage.updateDelivery(context.body))), body);
    add('POST','/Storage/Bindings',protect(async context=>redactStorageConfiguration(await storage.bindPath(context.body))),body);
  }
  const repositories = () => configurationStore?.configuration.PluginRepositories ?? services.configuration?.PluginRepositories ?? [];
  const packageId = (context: Pick<RouteContext, 'query'>) => {
    const id = guidValue(queryValue(context.query, 'assemblyGuid'), 'assemblyGuid');
    return id === '00000000000000000000000000000000' ? undefined : id;
  };
  const installed = (context: Pick<RouteContext, 'params'>, version?: string | null) => plugins.installedByGuid(guidValue(context.params.pluginId, 'pluginId'), version);
  const installationId = (context: Pick<RouteContext, 'query'>) => {
    const raw = queryValue(context.query, 'installationId');
    if (raw === undefined) return;
    const id = guidValue(raw, 'installationId');
    if (!id || /^0+$/.test(id)) throw httpError(400, 'A nonempty installation ID is required.');
    return id;
  };
  add('GET', '/Plugins', protect(context => booleanValue(queryValue(context.query, 'includeUninstalled'), 'includeUninstalled', false)
    ? plugins.list() : plugins.nativeList(booleanValue(queryValue(context.query, 'includeNodeDetails'), 'includeNodeDetails', false))), options);
  add('GET','/Packages',protect(context=>plugins.catalog.list(repositories(),context.signal,services.serverVersion)),options);
  add('GET','/Packages/{name}',protect(async (context: RouteContext<undefined, undefined, RouteParameters & { name: string }>)=>{
    const guid = packageId(context), name = context.params.name.toLowerCase();
    const packages: readonly { guid?: string; name: string }[] = await plugins.catalog.list(repositories(),context.signal,services.serverVersion);
    const found = packages.find(pkg => guid ? pkg.guid === guid : pkg.name.toLowerCase() === name);
    if (!found) throw httpError(404,'Compatible Node plugin package not found.');
    return found;
  }),options);
  add('POST','/Packages/Installed/{name}',protect(async context=>{
    const reviewed = queryValue(context.query, 'checksum');
    await plugins.catalog.install(repositories(), { name: context.params.name, guid: packageId(context), installationId: installationId(context),
      version: packageVersion(queryValue(context.query,'version')), repositoryUrl: queryValue(context.query,'repositoryUrl'),
      ...(reviewed !== undefined && { checksum: checksum(reviewed) }),
      serverVersion: services.serverVersion },
    context.signal);
    return noContent();
  }),{...options,abortOnDisconnect:true});
  add('DELETE','/Packages/Installing/{packageId}',protect(context=>{
    plugins.catalog.cancel(guidValue(context.params.packageId,'packageId'), installationId(context));
    return noContent();
  }),options);
  add('GET','/Repositories',protect(context => configurationSnapshot(context, 'repositories', repositories())),
    { ...options, corsExposeHeaders: ['ETag'] });
  add('POST','/Repositories',protect(async (context: RouteContext<PluginRepositoryConfiguration[], undefined>)=>{
    if (!configurationStore) throw httpError(503,'Server configuration persistence is unavailable.');
    await configurationStore.updatePluginRepositories(context.body,
      configurationCheck(context.request, 'repositories', (current: ServerConfigurationValues) => current.PluginRepositories ?? []));
    return noContent();
  }),{...body,bodyParameter:'repositoryInfos',bindBody:bindRepositories});
  const setVersionEnabled = (enabled: boolean) => protect(async (context: RouteContext) => {
    const version = packageVersion(context.params.version);
    await plugins.setEnabled(installed(context,version),enabled,version,selectedInstallation(context));
    return noContent();
  });
  add('POST','/Plugins/{pluginId}/{version}/Enable',setVersionEnabled(true),options);
  add('POST','/Plugins/{pluginId}/{version}/Disable',setVersionEnabled(false),options);
  add('DELETE','/Plugins/{pluginId}/{version}',protect(async context=>{
    const version = packageVersion(context.params.version);
    await plugins.uninstall(installed(context,version),version,selectedInstallation(context));
    return noContent();
  }),options);
  add('POST','/Plugins/{pluginId}/Manifest',protect(context=>plugins.manifest(installed(context))),options);
  add('GET','/Plugins/{pluginId}/{version}/Image',protect(async context=>{
    const version = packageVersion(context.params.version);
    const { bytes, contentType } = await plugins.image(installed(context,version),version);
    return new BinaryResult((request,response)=>{
      response.setHeader('Content-Disposition','attachment');
      return BinaryResult.bytes(bytes,contentType).send(request,response);
    });
  }),{public:true});
  add('POST', '/Plugins/Inspect', protect((context: RouteContext<ParsedRequestBody, undefined>) => {
    if (typeof context.body?.path !== 'string' || !context.body.path.trim()) throw httpError(400, 'A plugin package directory is required.');
    return plugins.inspectDirectory(context.body.path, services.serverVersion);
  }), body);
  add('POST','/Plugins/Install',protect(async (context: RouteContext<ParsedRequestBody, undefined>)=>{
    if(typeof context.body?.path!=='string' || !context.body.path.trim())throw httpError(400,'A plugin package directory is required.');
    if (context.body.checksum === undefined) return plugins.install(context.body.path);
    await plugins.install(context.body.path, { review: { checksum: checksum(context.body.checksum), serverVersion: services.serverVersion } });
    return noContent();
  }),body);
  add('GET','/Plugins/{pluginId}/Configuration',protect((context: PluginRouteContext) => {
    const id = installed(context);
    return booleanValue(queryValue(context.query, 'includeRevision'), 'includeRevision', false)
      ? plugins.configurationSnapshot(id) : plugins.get(id).configuration;
  }),options);
  add('POST','/Plugins/{pluginId}/Configuration',protect(async (context: PluginRouteContext<ParsedRequestBody>)=>{
    const revision = queryValue(context.query, 'configurationRevision');
    await plugins.configure(installed(context),context.body,revision === undefined ? undefined : checksum(revision));
    return noContent();
  }),body);
  add('POST','/Plugins/{pluginId}/Update',protect(async (context: PluginRouteContext<ParsedRequestBody>)=>{
    if(typeof context.body?.path!=='string' || !context.body.path.trim())throw httpError(400,'A plugin package directory is required.');
    const { path, installedDigest, enabled } = context.body;
    if (context.body.checksum === undefined && installedDigest === undefined && enabled === undefined)
      return plugins.update(context.params.pluginId, path);
    await plugins.update(context.params.pluginId, path, { checksum: checksum(context.body.checksum),
      installed: installedSelection(installedDigest, enabled), serverVersion: services.serverVersion });
    return noContent();
  }),body);
  add('DELETE','/Plugins/{pluginId}',protect(async (context: PluginRouteContext)=>{
    await plugins.uninstall(installed(context), undefined, selectedInstallation(context));
    return noContent();
  }),options);
  add('DELETE','/Plugins/{pluginId}/Cache',protect(async context=>{
    const expected = selectedInstallation(context);
    if (!expected) return plugins.clearCache(context.params.pluginId);
    await plugins.clearCache(context.params.pluginId, expected);
    return noContent();
  }),options);
}
