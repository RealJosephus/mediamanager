import { BindingError, HttpResult, booleanValue, guidValue, httpError, noContent, queryValue, singleQueryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { bindPluginRepositories } from './server-configuration-binding.js';
import { configurationCheck, configurationSnapshot } from './configuration-revision.js';
import { parseConfigurationVersion } from '../core/configuration-xml.js';
import { failureProperty } from '../core/operation-failure.js';
import { withNativeNulls } from '../core/json.js';
import { StorageError } from '../storage/errors.js';
import { publicConfiguration } from '../storage/management.js';
import type { PluginRepositoryConfiguration, ServerConfigurationStore, ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { PluginHost } from '../plugins/host.js';
import { newerPluginReleases, type CatalogPackage, type InstalledSelection } from '../plugins/repository.js';
import type { ParsedRequestBody } from './binding.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

// Package schemas name dictionary keys, including nullable entries. Preserve
// their spelling and nulls in the response and in both entity tag projections.
function settingsValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settingsValue);
  if (value === null || typeof value !== 'object') return value;
  return new Map(Object.entries(value).map(([key, entry]) => [key, settingsValue(entry)]));
}

function pluginRevision(snapshot: ReturnType<PluginHost['configurationSnapshot']>) {
  return 'stored' in snapshot ? { ...snapshot, configuration: settingsValue(snapshot.configuration),
    stored: settingsValue(snapshot.stored) } : snapshot;
}

function packageVersion(value: string | undefined) {
  if (!value) return undefined;
  const parsed = parseConfigurationVersion(value);
  if (!parsed) throw new BindingError('version', 'A numeric plugin version is required.');
  return parsed;
}

// Emby Web hides installation for non-server packages and posts the selected
// versionStr / classification pair. The catalog admits numeric releases only.
function embyPackage(pkg: CatalogPackage) {
  const versions = pkg.versions.map(release => ({ ...release, versionStr: release.version,
    classification: 'Release', description: release.changelog }));
  // Emby interprets an absent owner as its own team and skips confirmation
  // for several internal accounts. Node package authors are self-declared.
  const author = pkg.owner.trim();
  const owner = !author ? 'Unknown' : /^(?:emby|luke|ebr|softworkz)$/iu.test(author) ? author + ' (Node)' : author;
  return { ...pkg, owner, targetSystem: 'Server', packageType: 'UserInstalled', shortDescription: pkg.description,
    isPremium: false, isAdult: false, versions };
}

interface PluginStorage {
  readonly portableMountContract?: unknown;
  configuration(): unknown;
  configure(value: unknown, options: { publicInput: true }): unknown;
  management(): unknown;
  manage(input: unknown): unknown;
  types(): unknown;
  status(): unknown;
  deliveryStatus(): unknown;
  checkMount(path: string, revision: string, signal: AbortSignal): unknown;
  checkProxy(id: string, revision: string, signal: AbortSignal): unknown;
  updateDelivery(input: unknown): unknown;
  bindPath(value: unknown): unknown;
}
interface PluginRouteServices {
  plugins?: Pick<PluginHost, 'catalog' | 'nativeList' | 'installedByGuid' | 'setEnabled' | 'setAutomaticUpdates'
    | 'uninstall' | 'manifest' | 'image' | 'inspectDirectory' | 'install' | 'configurationSnapshot' | 'installedPages'
    | 'configure' | 'update' | 'clearCache'>;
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

function installedSelection(digest: unknown, enabled: unknown, source?: unknown, automatic?: unknown): InstalledSelection {
  if (typeof enabled !== 'boolean') throw httpError(400, 'The installed plugin state is required.');
  const selected: InstalledSelection = { digest: checksum(digest), enabled };
  if (source === undefined && automatic === undefined) return selected;
  if (source === 'none' && automatic === undefined) return { ...selected, updates: null };
  if (typeof automatic !== 'boolean') throw httpError(400, 'The reviewed automatic update setting is required.');
  return { ...selected, updates: { source: checksum(source), enabled: automatic } };
}

function selectedInstallation({ query }: Pick<RouteContext, 'query'>) {
  const digest = singleQueryValue(query, 'installedDigest'), enabled = singleQueryValue(query, 'enabled');
  const source = singleQueryValue(query, 'installedSource'), automatic = singleQueryValue(query, 'installedAutoUpdate');
  if (digest === undefined && enabled === undefined && source === undefined && automatic === undefined) return;
  if (automatic === '') throw httpError(400, 'The reviewed automatic update setting is required.');
  return installedSelection(digest, booleanValue(enabled, 'enabled'), source, booleanValue(automatic, 'installedAutoUpdate'));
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

const folderProblems = new Map([
  ['authentication-required', 'storage_login'], ['permission-denied', 'storage_access'],
  ['not-found', 'storage_path'], ['not-directory', 'storage_path'],
  ['timeout', 'storage_unavailable'], ['unavailable', 'storage_unavailable'],
]);

async function storageOperation(operation: () => unknown, command?: unknown) {
  try { return await operation(); }
  catch (error) {
    // A provider rejecting its credentials is independent of the administrator
    // session. Never forward provider response bodies, paths or authentication headers.
    if (error instanceof StorageError && command && typeof command === 'object' &&
      'action' in command && command.action === 'create-library-source') {
      const code = folderProblems.get(error.code);
      if (code) throw new HttpResult(422, { status: 422, title: 'Folder validation failed', code },
        { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (error instanceof StorageError && error.code === 'version-changed') throw httpError(409, 'Reload the storage configuration.');
    if (error instanceof StorageError && error.code === 'invalid-path') throw httpError(400, 'Invalid storage path.');
    if (error instanceof StorageError && ['already-exists', 'invalid-response'].includes(error.code)) {
      throw httpError(400, 'Invalid storage settings.');
    }
    throw error;
  }
}

export function registerPluginRoutes(add: RouteRegistrar, services: PluginRouteServices) {
  const { plugins, storage, storageReadiness, configurationStore } = services;
  if (!plugins) return;
  const options={policy:'RequiresElevation'}, body={...options,body:true as const};
  if (storage) {
    const privateResult = (value: unknown) => new HttpResult(200, value, { headers: { 'Cache-Control': 'private, no-store' } });
    const settings = async (value: unknown) => privateResult(publicConfiguration(await value));
    add('GET', '/Storage/Configuration', protect(() => settings(storage.configuration())), options);
    add('POST', '/Storage/Configuration', protect(context => settings(storage.configure(context.body, { publicInput: true }))), body);
    add('GET', '/Storage/Management', protect(() => privateResult(settingsValue(storage.management()))), options);
    add('POST', '/Storage/Management', protect(async context =>
      privateResult(settingsValue(await storageOperation(() => storage.manage(context.body), context.body)))), body);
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
    add('POST', '/Storage/Bindings', protect(context => settings(storage.bindPath(context.body))), body);
  }
  const repositories = () => configurationStore?.configuration.PluginRepositories ?? services.configuration?.PluginRepositories ?? [];
  const packageId = (context: Pick<RouteContext, 'query'>, read = queryValue) => {
    const id = guidValue(read(context.query, 'assemblyGuid'), 'assemblyGuid');
    return id === '00000000000000000000000000000000' ? undefined : id;
  };
  const installed = (context: Pick<RouteContext, 'params'>, version?: string | null) => plugins.installedByGuid(guidValue(context.params.pluginId, 'pluginId'), version);
  const installationId = (context: Pick<RouteContext, 'query'>) => {
    const raw = singleQueryValue(context.query, 'installationId');
    if (raw === undefined) return;
    const id = guidValue(raw, 'installationId');
    if (!id || /^0+$/.test(id)) throw httpError(400, 'A nonempty installation ID is required.');
    return id;
  };
  add('GET', '/Plugins', protect(context => {
    const details = booleanValue(queryValue(context.query, 'includeNodeDetails'), 'includeNodeDetails', false);
    const rows = plugins.nativeList(details, repositories());
    if (details) for (const row of rows) {
      const updates = row.NodePackage?.updates;
      if (updates) withNativeNulls(updates, ['address']);
    }
    return rows;
  }), options);
  const catalog = (context: Pick<RouteContext, 'signal' | 'query' | 'embyClient'>) =>
    plugins.catalog.list(repositories(), context.signal, services.serverVersion, undefined,
      !context.embyClient && booleanValue(queryValue(context.query, 'includeNodeDetails'), 'includeNodeDetails', false));
  add('GET','/Packages',protect(async context=>{
    if (context.embyClient) {
      const targets = queryValue(context.query, 'targetSystems');
      if (queryValue(context.query, 'packageType')?.toLowerCase() === 'system'
        || targets && !targets.split(',').some(target => target.trim().toLowerCase() === 'server')) return [];
    }
    const packages = await catalog(context);
    return context.embyClient ? packages.map(embyPackage) : packages;
  }),options);
  add('GET','/Packages/{name}',protect(async (context: RouteContext<undefined, undefined, RouteParameters & { name: string }>)=>{
    const guid = packageId(context), name = context.params.name.toLowerCase();
    const updateType = context.embyClient && !guid && name === 'updates'
      ? queryValue(context.query, 'packageType')?.toLowerCase() : undefined;
    if (updateType === 'system') return [];
    const packages = await catalog(context);
    if (updateType === 'userinstalled') {
      return newerPluginReleases(packages, plugins.nativeList()).map(pkg => {
        const info = embyPackage(pkg);
        return { ...info, ...info.versions[0], assemblyGuid: info.guid };
      });
    }
    const found = packages.find(pkg => guid ? pkg.guid === guid : pkg.name.toLowerCase() === name);
    if (!found) throw httpError(404,'Compatible Node plugin package not found.');
    return context.embyClient ? embyPackage(found) : found;
  }),options);
  add('POST','/Packages/Installed/{name}',protect(async context=>{
    const classification = context.embyClient ? queryValue(context.query, 'updateClass') : undefined;
    if (classification && classification.toLowerCase() !== 'release') throw httpError(404, 'Plugin release channel not found.');
    const reviewed = singleQueryValue(context.query, 'checksum');
    const previous = selectedInstallation(context);
    const installOnly = booleanValue(singleQueryValue(context.query, 'installOnly'), 'installOnly', false);
    const retained = singleQueryValue(context.query, 'retained');
    if (retained === '') throw httpError(400, 'A retained settings selection is required.');
    const details = booleanValue(singleQueryValue(context.query, 'includeNodeDetails'), 'includeNodeDetails', false);
    if (installOnly && previous) throw httpError(400, 'Choose a first installation or an update.');
    const read = reviewed !== undefined || previous || installOnly ? singleQueryValue : queryValue;
    const receipt = await plugins.catalog.install(repositories(), { name: context.params.name, guid: packageId(context, read), installationId: installationId(context),
      version: packageVersion(read(context.query,'version')), repositoryUrl: read(context.query,'repositoryUrl'),
      ...(reviewed !== undefined && { checksum: checksum(reviewed) }),
      installed: installOnly ? null : previous, retained: booleanValue(retained, 'retained'), catalogOwner: singleQueryValue(context.query, 'catalogOwner'),
      requireUniqueBuild: context.embyClient,
      serverVersion: services.serverVersion },
    context.signal);
    return details ? receipt : noContent();
  }),{...options,abortOnDisconnect:true});
  const cancelPackage = protect((context: RouteContext) => {
    if (context.request.method === 'POST' && !context.embyClient) throw httpError(404, 'Route not found.');
    plugins.catalog.cancel(guidValue(context.params.packageId,'packageId'), installationId(context));
    return noContent();
  });
  add('DELETE','/Packages/Installing/{packageId}',cancelPackage,options);
  add('POST','/Packages/Installing/{packageId}/Delete',cancelPackage,options);
  const repositoryView = (context: Pick<RouteContext, 'query' | 'embyClient'>) => {
    const details = !context.embyClient && booleanValue(queryValue(context.query, 'includeNodeDetails'), 'includeNodeDetails', false);
    return {
      scope: details ? 'repositories/node' : 'repositories',
      project: (rows: ServerConfigurationValues['PluginRepositories']) => {
        const configured = rows ?? [];
        if (!details) return { value: configured, revision: configured };
        const value = plugins.catalog.repositories(configured);
        return { value, revision: { configured, value } };
      },
    };
  };
  add('GET','/Repositories',protect(context => {
    const { scope, project } = repositoryView(context);
    const { value, revision } = project(repositories());
    return configurationSnapshot(context, scope, value, revision);
  }), { ...options, corsExposeHeaders: ['ETag'] });
  add('POST','/Repositories',protect(async (context: RouteContext<PluginRepositoryConfiguration[], undefined>)=>{
    if (!configurationStore) throw httpError(503,'Server configuration persistence is unavailable.');
    const { scope, project } = repositoryView(context);
    await configurationStore.updatePluginRepositories(context.body,
      configurationCheck(context.request, scope, (current: ServerConfigurationValues) => project(current.PluginRepositories).revision));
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
  add('POST', '/Plugins/{pluginId}/UpdatePolicy', protect(async (context: PluginRouteContext<ParsedRequestBody>) => {
    if (typeof context.body?.autoUpdate !== 'boolean') throw httpError(400, 'An automatic update setting is required.');
    const { installedDigest, enabled, source, autoUpdate } = context.body;
    await plugins.setAutomaticUpdates(installed(context), installedSelection(installedDigest, enabled),
      checksum(source), autoUpdate, repositories);
    return noContent();
  }), body);
  add('GET','/Plugins/{pluginId}/{version}/Image',protect(async context=>{
    const version = packageVersion(context.params.version);
    const { bytes, contentType } = await plugins.image(installed(context,version),version);
    return new BinaryResult((request,response)=>{
      response.setHeader('Content-Disposition','attachment');
      return BinaryResult.bytes(bytes,contentType).send(request,response);
    });
  }),{public:true});
  add('POST', '/Plugins/Inspect', protect(async (context: RouteContext<ParsedRequestBody, undefined>) => {
    if (typeof context.body?.path !== 'string' || !context.body.path.trim()) throw httpError(400, 'A plugin package directory is required.');
    // An explicit null means that no installed bytes were present at review.
    // An absent selection must not be interpreted as permission to install.
    return withNativeNulls(await plugins.inspectDirectory(context.body.path, services.serverVersion), ['installedDigest']);
  }), body);
  add('POST','/Plugins/Install',protect(async (context: RouteContext<ParsedRequestBody, undefined>)=>{
    if(typeof context.body?.path!=='string' || !context.body.path.trim())throw httpError(400,'A plugin package directory is required.');
    const { path, retained } = context.body;
    if (retained !== undefined && typeof retained !== 'boolean') throw httpError(400, 'Invalid retained plugin selection.');
    if (context.body.checksum === undefined && retained === undefined) return plugins.install(path);
    await plugins.install(path, { review: { checksum: checksum(context.body.checksum), retained, serverVersion: services.serverVersion } });
    return noContent();
  }),body);
  const installedPages = (context: PluginRouteContext) => {
    const selection = selectedInstallation(context);
    if (!selection) throw httpError(400, 'The reviewed plugin installation is required.');
    return plugins.installedPages(installed(context), selection);
  };
  add('GET', '/Plugins/{pluginId}/ConfigurationPages', protect((context: PluginRouteContext) => {
    const pages = installedPages(context).map(page => ({
      Name: page.name, DisplayName: page.displayName || page.name, ContentType: page.contentType,
      ResourceOnly: page.resourceOnly === true,
    }));
    return new HttpResult(200, pages, { headers: { 'Cache-Control': 'private, no-store' } });
  }), options);
  add('GET', '/Plugins/{pluginId}/ConfigurationPage', protect((context: PluginRouteContext) => {
    const name = singleQueryValue(context.query, 'name');
    if (!name) throw httpError(400, 'A plugin resource name is required.');
    const page = installedPages(context).find(resource => resource.name === name);
    if (!page) throw httpError(404, 'Plugin resource not found.');
    return new BinaryResult((request, response) => {
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Content-Disposition', 'attachment');
      return BinaryResult.bytes(Buffer.from(page.content), page.contentType + '; charset=utf-8').send(request, response);
    });
  }), options);
  add('GET','/Plugins/{pluginId}/Configuration',protect((context: PluginRouteContext) => {
    const id = installed(context);
    const state = pluginRevision(plugins.configurationSnapshot(id));
    return configurationSnapshot(context, 'plugin/' + id, state.configuration, state);
  }), { ...options, corsExposeHeaders: ['ETag'] });
  add('POST','/Plugins/{pluginId}/Configuration',protect(async (context: PluginRouteContext<ParsedRequestBody>)=>{
    const id = installed(context);
    await plugins.configure(id, context.body, configurationCheck(context.request, 'plugin/' + id, pluginRevision));
    return noContent();
  }),body);
  add('POST','/Plugins/{pluginId}/Update',protect(async (context: PluginRouteContext<ParsedRequestBody>)=>{
    if(typeof context.body?.path!=='string' || !context.body.path.trim())throw httpError(400,'A plugin package directory is required.');
    const { path, installedDigest, enabled, installedSource, installedAutoUpdate } = context.body;
    if (context.body.checksum === undefined && installedDigest === undefined && enabled === undefined
      && installedSource === undefined && installedAutoUpdate === undefined)
      return plugins.update(context.params.pluginId, path);
    await plugins.update(context.params.pluginId, path, { checksum: checksum(context.body.checksum),
      installed: installedSelection(installedDigest, enabled, installedSource, installedAutoUpdate), serverVersion: services.serverVersion });
    return noContent();
  }),body);
  const removePlugin = protect(async (context: PluginRouteContext)=>{
    if (context.request.method === 'POST' && !context.embyClient) throw httpError(404, 'Route not found.');
    await plugins.uninstall(installed(context), undefined, selectedInstallation(context));
    return noContent();
  });
  add('DELETE','/Plugins/{pluginId}',removePlugin,options);
  add('POST','/Plugins/{pluginId}/Delete',removePlugin,options);
  add('DELETE','/Plugins/{pluginId}/Cache',protect(async context=>{
    const expected = selectedInstallation(context);
    if (!expected) return plugins.clearCache(context.params.pluginId);
    await plugins.clearCache(context.params.pluginId, expected);
    return noContent();
  }),options);
}
