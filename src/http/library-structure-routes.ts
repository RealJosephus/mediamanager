import { BindingError, HttpResult, booleanValue, noContent, notFound, httpError, queryValue } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule,
  type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { registerLibraryNotificationRoutes } from './library-notification-routes.js';
import { configurationCheck, configurationSnapshot } from './configuration-revision.js';
import { embyFilePage } from './emby-list.js';
import { defaultLibraryOptions } from '../library/options.js';
import { resumeDefaults, resumeFields, resumeOverrides } from '../core/resume-options.js';
import { parseCollectionTypeOption } from '../library/collection-type-options.js';
import type { LibraryConfigurationService, LibraryMediaPathRequest } from '../library/library-configuration-service.js';
import type { LibraryOptionsStore } from '../library/library-options-store.js';
import type { LibraryMediaPath, LibraryOptions } from '../library/options.js';
import { availableLibraryOptions } from '../library/available-library-options.js';
import type { LibraryOptionsInspectionServices } from '../library/available-library-options.js';
import { libraryMediaFolders, libraryPhysicalPaths } from '../library/postgres-library-folders.js';
import { clrTrim, clrWhitespace } from '../metadata/whitespace.js';
import type { QueryValues } from './binding.js';
import type { RouteContext, RouteRegistrar } from './route-contracts.js';

const text = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const integer = { type: 'integer', clrType: 'System.Int32' } satisfies JsonModelRule;
const object = (reference: string, clrType = 'MediaBrowser.Model.Configuration.' + reference): JsonModelObjectRule => ({ type: 'object', reference, clrType, nullable: true });
const array = (item: JsonModelRule): JsonModelRule => ({ type: 'array', item, nullable: true, clrType: item.clrType + '[]' });
const enumeration = (clrType: string, names: readonly string[]): JsonModelRule => ({ type: 'enum', clrType, values: Object.fromEntries(names.map((name, index) => [name, index])) });
const defaults = defaultLibraryOptions();
const optionFields: Record<string, JsonModelRule> = Object.fromEntries(Object.entries(defaults).map(([name, value]) => [name,
  typeof value === 'boolean' ? { type: 'boolean', clrType: 'System.Boolean' } satisfies JsonModelRule
    : typeof value === 'number' ? integer : Array.isArray(value) || name.endsWith('Order') || ['MetadataSavers', 'SubtitleDownloadLanguages'].includes(name) ? array(text) : text]));
optionFields.PathInfos = array(object('MediaPathInfo'));
optionFields.TypeOptions = array(object('TypeOptions'));
for (const key of resumeFields) optionFields[key] = { ...integer, nullable: true };
optionFields.ExcludeFromSearch = { type: 'boolean', clrType: 'System.Boolean' };
optionFields.AllowEmbeddedSubtitles = enumeration('MediaBrowser.Model.Configuration.EmbeddedSubtitleOptions', ['AllowAll', 'AllowText', 'AllowImage', 'AllowNone']);
const typeArrays = ['MetadataFetchers', 'MetadataFetcherOrder', 'ImageFetchers', 'ImageFetcherOrder', 'SimilarItemProviders', 'SimilarItemProviderOrder'];
const dto = (name: string) => 'Jellyfin.Api.Models.LibraryStructureDto.' + name;
const schema = { definitions: {
  LibraryOptions: { defaults, fields: optionFields,
    required: ['PathInfos', 'SeasonZeroDisplayName', 'DisabledLocalMetadataReaders', 'DisabledSubtitleFetchers', 'SubtitleFetcherOrder',
      'DisabledMediaSegmentProviders', 'MediaSegmentProviderOrder', 'DisabledLyricFetchers', 'LyricFetcherOrder', 'CustomTagDelimiters', 'DelimiterWhitelist', 'TypeOptions'] },
  MediaPathInfo: { defaults: { Path: '' }, fields: { Path: text }, required: ['Path'] },
  TypeOptions: { defaults: { Type: null, ...Object.fromEntries(typeArrays.map(name => [name, []])), ImageOptions: [] },
    fields: { Type: text, ...Object.fromEntries(typeArrays.map(name => [name, array(text)])), ImageOptions: array(object('ImageOption')) } },
  ImageOption: { defaults: { Type: 'Primary', Limit: 1, MinWidth: 0 }, fields: { Type: enumeration('MediaBrowser.Model.Entities.ImageType',
    ['Primary', 'Art', 'Backdrop', 'Banner', 'Logo', 'Thumb', 'Disc', 'Box', 'Screenshot', 'Menu', 'Chapter', 'BoxRear', 'Profile']), Limit: integer, MinWidth: integer } },
  AddVirtualFolderDto: { defaults: { LibraryOptions: null }, fields: { LibraryOptions: object('LibraryOptions') } },
  MediaPathDto: { defaults: { Name: null, Path: null, PathInfo: null }, fields: { Name: text, Path: text, PathInfo: object('MediaPathInfo') },
    jsonRequired: ['Name'], required: ['Name'], nonEmpty: ['Name'] },
  UpdateMediaPathRequestDto: { defaults: { Name: null, PathInfo: null }, fields: { Name: text, PathInfo: object('MediaPathInfo') },
    required: ['Name', 'PathInfo'], nonEmpty: ['Name'] },
  UpdateLibraryOptionsDto: { defaults: { Id: '00000000000000000000000000000000', LibraryOptions: null },
    fields: { Id: { type: 'guid', clrType: 'System.Guid', preserveEmptyGuid: true, nullAsDefault: '00000000000000000000000000000000' }, LibraryOptions: object('LibraryOptions') } },
} } satisfies JsonModelSchema;

interface StructureModels {
  AddVirtualFolderDto: { LibraryOptions: LibraryOptions | null };
  MediaPathDto: LibraryMediaPathRequest;
  UpdateMediaPathRequestDto: { Name: string | null; PathInfo: LibraryMediaPath | null };
  UpdateLibraryOptionsDto: { Id: string; LibraryOptions: LibraryOptions | null };
}
type StructureModel = keyof StructureModels;
function bindDto<Name extends StructureModel>(name: Name, optional: true): (body: unknown, source: string) => StructureModels[Name] | null | undefined;
function bindDto<Name extends StructureModel>(name: Name, optional?: false): (body: unknown, source: string) => StructureModels[Name];
function bindDto<Name extends StructureModel>(name: Name, optional = false) {
  return (body: unknown, source: string) => {
    if (body === null) { if (optional) return null; throw new BindingError('', 'A non-empty request body is required.'); }
    const root = object(name, dto(name));
    const result = bindJsonModel(body, { schema, root, source });
    try { return validateJsonModel(result, { schema, root }) as StructureModels[Name]; }
    catch (error) { if (error instanceof BindingError) error.modelValidated = true; throw error; }
  };
}

const whitespace = new RegExp(`[${clrWhitespace}]`, 'u');
function nameValue(query: QueryValues, key: string, { required = false, validate = false } = {}) {
  const raw = queryValue(query, key), value = raw == null || clrTrim(raw) === '' ? null : raw;
  if (required && value == null) throw new BindingError(key, `The ${key} field is required.`);
  if (validate && value != null && (whitespace.test(value[0]) || whitespace.test(value[value.length - 1]) || /\n/.test(value))) {
    throw new BindingError(key, 'Library name cannot be empty or have leading/trailing spaces.');
  }
  return value;
}
function refreshValue(query: QueryValues) {
  const raw = queryValue(query, 'refreshLibrary');
  if (raw !== undefined && clrTrim(raw) === '') throw new BindingError('refreshLibrary', `The value '${raw}' is invalid.`);
  return booleanValue(raw, 'refreshLibrary', false);
}
function bindings<Values extends object>(values: { [Key in keyof Values]: () => Values[Key] }): Values;
function bindings(values: Readonly<Record<string, () => unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {}, errors: Record<string, string[]> = {};
  for (const [key, bind] of Object.entries(values)) {
    try { result[key] = bind(); }
    catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
  }
  if (Object.keys(errors).length) { const error = new BindingError('', 'Library request binding failed.'); error.errors = errors; throw error; }
  return result;
}
function pathValues(query: QueryValues) {
  const values = [...query].filter(([key]) => key.toLowerCase() === 'paths').map(([, value]) => value);
  return (values.length > 1 ? values : values[0]?.split(',').filter(value => value !== '') ?? []).map(clrTrim);
}

function bindHidden(query: QueryValues) {
  const value = queryValue(query, 'isHidden');
  return value == null || clrTrim(value) === '' ? undefined : booleanValue(value, 'isHidden');
}
function bindNewLibrary(query: QueryValues) {
  const value = queryValue(query, 'isNewLibrary');
  if (value !== undefined && clrTrim(value) === '') throw new BindingError('isNewLibrary', `The value '${value}' is invalid.`);
  return booleanValue(value, 'isNewLibrary', false);
}
function bindAddFolder(query: QueryValues) {
  return bindings({ name: () => nameValue(query, 'name', { required: true, validate: true }), refresh: () => refreshValue(query) });
}

type LibraryConfigurationRoutes = Pick<LibraryConfigurationService, 'getVirtualFolders' | 'addVirtualFolder'
  | 'removeVirtualFolder' | 'renameVirtualFolder' | 'addMediaPathFromRequest' | 'updateMediaPath'
  | 'removeMediaPathAndRefresh' | 'updateLibraryOptions'>;
type LibraryStructureServices = Parameters<typeof registerLibraryNotificationRoutes>[1] & LibraryOptionsInspectionServices & {
  library?: Parameters<typeof libraryMediaFolders>[0];
  libraryConfiguration?: LibraryConfigurationRoutes;
  libraryScanHost?: Parameters<typeof libraryMediaFolders>[1];
  libraryOptionsStore?: Pick<LibraryOptionsStore, 'bind'>;
};

export function registerLibraryStructureRoutes(add: RouteRegistrar, services: LibraryStructureServices) {
  const { library, libraryConfiguration, libraryScanHost, libraryOptionsStore } = services;
  registerLibraryNotificationRoutes(add, services);
  const service = () => {
    if (!libraryConfiguration) throw httpError(501, 'Library management requires persistent application paths.');
    return libraryConfiguration;
  };
  const policy = 'FirstTimeSetupOrElevated', prefix = '/Library/VirtualFolders';
  const scanHost = () => {
    if (!libraryScanHost) throw httpError(501, 'Library folders require persistent application paths.');
    return libraryScanHost;
  };
  add('GET', '/Library/PhysicalPaths', ({ signal }) => libraryPhysicalPaths(library, scanHost(), signal), { policy: 'RequiresElevation' });
  add('GET', '/Library/MediaFolders', ({ queryInput, signal }) =>
    libraryMediaFolders(library, scanHost(), libraryOptionsStore, queryInput, signal), {
    policy: 'RequiresElevation', bindQuery: bindHidden,
  });
  add('GET', '/Library/SelectableMediaFolders', async ({ queryInput, signal }) => {
    const folders = await libraryMediaFolders(library, scanHost(), libraryOptionsStore, queryInput, signal);
    return folders.Items.map(folder => {
      if (!folder || typeof folder !== 'object') throw new TypeError('Expected a media folder DTO.');
      return { ...folder, IsUserAccessConfigurable: true, SubFolders: [] };
    });
  }, { policy: 'RequiresElevation', bindQuery: bindHidden });
  add('GET', '/Libraries/AvailableOptions', ({ query, queryInput, signal }) => {
    const options = { collectionType: queryValue(query, 'libraryContentType'), newLibrary: queryInput, signal };
    return availableLibraryOptions(services, options);
  }, { policy: 'FirstTimeSetupOrDefault', bindQuery: bindNewLibrary });
  const folders = async (emby: boolean) => {
    const rows = await service().getVirtualFolders(true);
    if (!emby) return rows;
    const inherited = { ...resumeDefaults, ...resumeOverrides(services.configuration) };
    return rows.map(row => row.LibraryOptions ? { ...row, LibraryOptions: { ...inherited, ...row.LibraryOptions } } : row);
  };
  const check = ({ request }: Pick<RouteContext, 'request'>) => configurationCheck(request, prefix, rows => rows);
  add('GET', prefix, async context => {
    if (context.embyClient || booleanValue(queryValue(context.query, 'includeRefreshState'), 'includeRefreshState', true)) {
      return folders(context.embyClient);
    }
    return configurationSnapshot(context, prefix, await service().getVirtualFolders(false));
  }, { policy, corsExposeHeaders: ['ETag'] });
  add('GET', prefix + '/Query', async ({ query }) => embyFilePage(query, await folders(true)), { policy: 'RequiresElevation' });
  add<typeof prefix, StructureModels['AddVirtualFolderDto'] | null | undefined, ReturnType<typeof bindAddFolder>>('POST', prefix, async context => {
    const { name, refresh } = context.queryInput;
    const options = context.body?.LibraryOptions ?? defaultLibraryOptions(), paths = pathValues(context.query);
    if (paths.length) options.PathInfos = paths.map(Path => ({ Path }));
    await service().addVirtualFolder(name, parseCollectionTypeOption(queryValue(context.query, 'collectionType')), options, refresh, check(context));
    return noContent();
  }, { policy, body: true, optionalBody: true, bindBody: bindDto('AddVirtualFolderDto', true), bodyType: dto('AddVirtualFolderDto'),
    bindQuery: bindAddFolder });
  for (const [method, route] of [['DELETE', prefix], ['POST', prefix + '/Delete']] as const) add(method, route, async context => {
    const { name, refresh } = bindings({ name: () => nameValue(context.query, 'name', { required: true }), refresh: () => refreshValue(context.query) });
    await service().removeVirtualFolder(name, refresh, check(context)); return noContent();
  }, { policy });
  add('POST', prefix + '/Name', async context => {
    const result = await service().renameVirtualFolder(nameValue(context.query, 'name'), nameValue(context.query, 'newName'), refreshValue(context.query), check(context));
    return new HttpResult(result.status, result.body);
  }, { policy });
  add<string, StructureModels['MediaPathDto'], ReturnType<typeof refreshValue>>('POST', prefix + '/Paths', async context => {
    await service().addMediaPathFromRequest(context.body, context.queryInput, check(context)); return noContent();
  }, { policy, body: true, bindBody: bindDto('MediaPathDto'), bodyParameter: 'mediaPathDto', bodyType: dto('MediaPathDto'), bindQuery: refreshValue });
  add<string, StructureModels['UpdateMediaPathRequestDto']>('POST', prefix + '/Paths/Update', async context => {
    await service().updateMediaPath(context.body.Name, context.body.PathInfo, check(context)); return noContent();
  }, { policy, body: true, bindBody: bindDto('UpdateMediaPathRequestDto'), bodyParameter: 'mediaPathRequestDto', bodyType: dto('UpdateMediaPathRequestDto') });
  for (const [method, route] of [['DELETE', prefix + '/Paths'], ['POST', prefix + '/Paths/Delete']] as const) add(method, route, async context => {
    const { name, path, refresh } = bindings({ name: () => nameValue(context.query, 'name', { required: true }),
      path: () => nameValue(context.query, 'path', { required: true }), refresh: () => refreshValue(context.query) });
    await service().removeMediaPathAndRefresh(name, path, refresh, check(context)); return noContent();
  }, { policy });
  add<string, StructureModels['UpdateLibraryOptionsDto']>('POST', prefix + '/LibraryOptions', async context => {
    return await service().updateLibraryOptions(context.body.Id, context.body.LibraryOptions, {
      emby: context.embyClient, embyWeb: context.embyClient && context.auth.Client?.toLowerCase() === 'emby web',
    }, check(context)) ? noContent() : notFound();
  }, { policy, body: true, bindBody: bindDto('UpdateLibraryOptionsDto'), bodyParameter: 'request', bodyType: dto('UpdateLibraryOptionsDto') });
}
