import projection from './resources/jellyfin-contract.json' with { type: 'json' };

// Generated from the designated controller and DTO declarations by tools/compat/project-api-contracts.ps1.
// Only live routes and the types they actually reference are published.
interface Model {
  values?: string[];
  fields?: Record<string, string>;
  parameter?: string;
  base?: string;
}
interface Contract {
  path?: string[];
  query?: Record<string, string>;
  required?: string[];
  body?: string;
  result?: string;
  binary?: boolean;
  status?: string[];
  media?: string;
}
export interface ApiSchema {
  type?: string;
  format?: string;
  $ref?: string;
  items?: ApiSchema;
  properties?: Record<string, ApiSchema>;
  additionalProperties?: ApiSchema;
  enum?: string[];
  nullable?: boolean;
  description?: string;
}

const models: Record<string, Model> = {
  ...projection.models,
  MatroskaProxyMode: { values: ['Disabled', 'BuiltIn', 'External'] },
  MatroskaProxyInfo: { fields: { Mode: 'MatroskaProxyMode', ProxyUrl: 'string?' } },
  StorageMatroskaMode: { values: ['disabled', 'built-in', 'external'] },
  StorageMatroskaProxy: { fields: { mode: 'StorageMatroskaMode', profile: 'string?' } },
  StorageStreamMode: { values: ['server', 'proxy-via-server', 'redirect-302', 'redirect-proxy'] },
  StorageStreamRule: { fields: { pathPrefix: 'string', mode: 'StorageStreamMode' } },
  StorageDeliveryMountUpdate: { fields: { path: 'string', streamDelivery: 'StorageStreamRule[]' } },
  StorageDeliveryMount: { base: 'StorageDeliveryMountUpdate', fields: { instanceId: 'string', available: 'bool', caseSensitive: 'bool', writes: 'string[]' } },
  StorageProxyProfile: { fields: { id: 'string', url: 'string', separateKey: 'bool' } },
  StorageStreamProxy: { fields: { selected: 'string', profiles: 'StorageProxyProfile[]' } },
  StorageDeliveryUpdate: { fields: { revision: 'string', mounts: 'StorageDeliveryMountUpdate[]', streamProxy: 'string', matroskaProxy: 'StorageMatroskaProxy' } },
  StorageDelivery: { fields: { revision: 'string', mounts: 'StorageDeliveryMount[]', streamProxy: 'StorageStreamProxy', matroskaProxy: 'StorageMatroskaProxy' } },
  OutboundProxyMode: { values: ['system', 'manual', 'direct'] },
  OutboundProxySettings: { fields: { Mode: 'OutboundProxyMode', Url: 'string', Bypass: 'string[]', HasCredentials: 'bool' } },
  OutboundProxyUpdate: { fields: { Mode: 'OutboundProxyMode', Url: 'string', Bypass: 'string[]', Credentials: 'OutboundProxyCredentials?' } },
  OutboundProxyCredentials: { fields: { Username: 'string', Password: 'string' } },
  ListAddition: { fields: { Ids: 'string', UserId: 'Guid?', SkipDuplicates: 'bool?' } },
  ListAdditionResult: { fields: { ItemAddedCount: 'int' } },
  PlaylistAdditionInfo: { fields: { ContainsDuplicates: 'bool', ItemCount: 'int' } },
  DeleteInfo: { fields: { Paths: 'string[]' } },
  TunerHostSummary: { fields: { Id: 'string', Type: 'string', FriendlyName: 'string?', Url: 'string?' } },
  ListingProviderSetup: { fields: { Id: 'string', Name: 'string', SetupUrl: 'string' } },
  ListingProviderSummary: { fields: { Id: 'string', Type: 'string', Name: 'string?', SetupUrl: 'string?', Path: 'string?', ListingsId: 'string?',
    EnableAllTuners: 'bool', EnabledTuners: 'string[]' } },
  IntroSkipMode: { values: ['None', 'ShowButton', 'AutoSkip'] },
  SelectableMediaFolder: { fields: { Id: 'Guid', Name: 'string', IsUserAccessConfigurable: 'bool', SubFolders: 'object[]' } },
  UserCopyOption: { values: ['userpolicy', 'userconfiguration', 'userdata'] },
  UserCopyOptionInfo: { fields: { Id: 'UserCopyOption', Name: 'string' } },
  UserCopyOptions: { fields: { DataOptions: 'UserCopyOptionInfo[]' } },
  UserDataCopy: { fields: { ToUserIds: 'Guid[]', CopyOptions: 'UserCopyOption[]' } },
  SearchedItems: { fields: { Ids: 'Guid[]' } },
  ItemTypeCount: { fields: { Name: 'string', Count: 'int' } },
  HomeSectionChange: { fields: { Ids: 'string[]', NewIndex: 'int' } },
  HomeQuery: { fields: { StudioIds: 'string[]', TagIds: 'string[]', GenreIds: 'string[]', CollectionTypes: 'string[]',
    IsFavorite: 'bool?', IsPlayed: 'bool?', IsMovie: 'bool?', IsSeries: 'bool?', IsSports: 'bool?', IsNews: 'bool?',
    IsRepeat: 'bool?', IsResumable: 'bool?' } },
  HomeSectionText: { fields: { Id: 'string', Name: 'string', Text: 'string', Level: 'string' } },
  HomeSection: { fields: { Id: 'string', UserId: 'string', Name: 'string', CustomName: 'string', Subtitle: 'string',
    SectionType: 'string', CollectionType: 'string', DisplayMode: 'string', ViewType: 'string', ImageType: 'string',
    ParentId: 'string', SortBy: 'string', SortOrder: 'string', PremiumFeature: 'string', PremiumMessage: 'string',
    ItemTypes: 'string[]', ExcludedFolders: 'string[]', Monitor: 'string[]', CardSizeOffset: 'int', RefreshInterval: 'int?',
    IncludeNextUpInResume: 'bool', ScrollDirection: 'string', Query: 'HomeQuery', TextInfo: 'HomeSectionText' } },
};
const extraFields: Record<string, Record<string, string>> = {
  CreateUserByName: { CopyFromUserId: 'Guid', UserCopyOptions: 'UserCopyOption[]' },
  BaseItemDto: { Subviews: 'string[]' },
  MediaSourceInfo: { DirectStreamUrl: 'string?' },
  ChapterInfo: { MarkerType: 'string', ChapterIndex: 'int' },
  SystemInfo: { HttpServerPortNumber: 'int', HttpsPortNumber: 'int' },
  UserConfiguration: { IntroSkipMode: 'IntroSkipMode', ResumeRewindSeconds: 'int', ShowSubtitlesOnSkipBack: 'bool' },
  UserPolicy: { IsTagBlockingModeInclusive: 'bool', AllowTagOrRating: 'bool', EnableSubtitleDownloading: 'bool' },
  LibraryOptions: { MinResumePct: 'int?', MaxResumePct: 'int?', MinResumeDurationSeconds: 'int?', ExcludeFromSearch: 'bool' },
};
const scalars: Record<string, ApiSchema> = {
  int: { type: 'integer', format: 'int32' }, long: { type: 'integer', format: 'int64' },
  float: { type: 'number', format: 'float' }, double: { type: 'number', format: 'double' },
  bool: { type: 'boolean' }, string: { type: 'string' }, object: { type: 'object' },
  DateTime: { type: 'string', format: 'date-time' }, DateTimeOffset: { type: 'string', format: 'date-time' },
  Guid: { type: 'string', description: 'GUID with or without hyphens.' },
  Version: { type: 'string' }, SysVersion: { type: 'string' }, LogLevel: { type: 'string' },
  DayOfWeek: { type: 'string' }, ProcessPriorityClass: { type: 'string' },
};

export class ApiModels {
  readonly schemas: Record<string, ApiSchema> = {};

  schema(type: string): ApiSchema {
    if (type.endsWith('?')) {
      const schema = this.schema(type.slice(0, -1));
      return schema.$ref ? schema : { ...schema, nullable: true };
    }
    if (type.endsWith('[]')) return { type: 'array', items: this.schema(type.slice(0, -2)) };
    if (scalars[type]) return scalars[type];
    const list = /^(?:IAsyncEnumerable|IEnumerable|IReadOnlyList|IReadOnlyCollection|List|IList)<(.+)>$/u.exec(type);
    if (list) return { type: 'array', items: this.schema(list[1]) };
    const dictionary = /^Dictionary<[^,]+,(.+)>$/u.exec(type);
    if (dictionary) return { type: 'object', additionalProperties: this.schema(dictionary[1]) };
    const generic = /^(\w+)<(.+)>$/u.exec(type);
    const name = generic?.[1] ?? type, model = models[name];
    if (!model) return { type: 'object' };
    const key = type.replace(/\W+/gu, '');
    const ref = { $ref: '#/components/schemas/' + key };
    if (this.schemas[key]) return ref;
    if (model.values) this.schemas[key] = { type: 'string', enum: model.values };
    else {
      const properties: Record<string, ApiSchema> = {};
      this.schemas[key] = { type: 'object', properties };
      if (model.base && models[model.base]) {
        this.schema(model.base);
        Object.assign(properties, this.schemas[model.base].properties);
      }
      for (const [field, property] of Object.entries({ ...model.fields, ...extraFields[name] })) {
        const actual = generic && model.parameter ? property.replace(/\bT\b/gu, generic[2]) : property;
        properties[field] = this.schema(actual);
      }
    }
    return ref;
  }
}

const native: Record<string, Contract> = projection.routes;
const paging = { startIndex: 'int', limit: 'int', sortBy: 'string', sortOrder: 'SortOrder', searchTerm: 'string' };
const extra: Record<string, Contract> = {
  'GET /playback/matroskaproxy': { result: 'MatroskaProxyInfo', status: ['200', '401', '403'] },
  'PATCH /storage/configuration': { body: 'StorageDeliveryUpdate', result: 'StorageDelivery', status: ['200', '400', '401', '403', '409'] },
  'GET /health': { result: 'string', media: 'text/plain', status: ['200', '503'] },
  'GET /metrics': { result: 'string', media: 'text/plain' },
  'GET /features': { result: 'object[]', query: { featureType: 'string' } },
  'GET /library/selectablemediafolders': { result: 'SelectableMediaFolder[]', query: { isHidden: 'bool' } },
  'GET /library/virtualfolders/query': { result: 'QueryResult<VirtualFolderInfo>', query: paging },
  'GET /users/query': { result: 'QueryResult<UserDto>', query: { ...paging, isDisabled: 'bool', isHidden: 'bool' } },
  'GET /users/copydataoptions': { result: 'UserCopyOptions' },
  'POST /users/{}/copydata': { body: 'UserDataCopy', status: ['204'] },
  'POST /users/{}/searcheditems': { body: 'SearchedItems', status: ['204'] },
  'POST /users/{}/recentlysearched/delete': { status: ['204'] },
  'POST /users/{}/trackselections/{}/delete': { status: ['204'] },
  'DELETE /users/{}/trackselections/{}': { status: ['204'] },
  'GET /itemtypes': { result: 'QueryResult<ItemTypeCount>', query: { ...native['GET /items'].query, ...paging } },
  'GET /users/{}/homesections': { query: { isEditMode: 'bool', displayMode: 'string' }, result: 'HomeSection[]' },
  'GET /users/{}/sections/{}/items': { path: ['Guid', 'string'], result: native['GET /items'].result,
    query: { startIndex: 'int', limit: 'int', enableTotalRecordCount: 'bool', fields: 'string[]',
      enableImages: 'bool', enableImageTypes: 'string[]', imageTypeLimit: 'int', enableUserData: 'bool', randomSeed: 'int' } },
  'POST /users/{}/homesections': { body: 'HomeSection', status: ['204'] },
  'POST /users/{}/homesections/move': { body: 'HomeSectionChange', status: ['204'] },
  'POST /users/{}/homesections/delete': { body: 'HomeSectionChange', status: ['204'] },
  'GET /system/logs/query': { result: 'QueryResult<LogFile>', query: paging },
  'GET /items/{}/deleteinfo': { path: ['Guid'], result: 'DeleteInfo', status: ['200', '401', '404'] },
  'GET /livetv/tunerhosts': { result: 'TunerHostSummary[]' },
  'GET /livetv/tunerhosts/default/{}': { path: ['string'], result: 'TunerHostInfo', status: ['200', '401', '403', '404'] },
  'GET /livetv/listingproviders/available': { query: { country: 'string' }, result: 'ListingProviderSetup[]' },
  'GET /livetv/listingproviders': { result: 'ListingProviderSummary[]' },
  'POST /livetv/tunerhosts/delete': { query: { id: 'string' }, required: ['id'], status: ['204', '400'] },
  'POST /livetv/listingproviders/delete': { query: { id: 'string' }, required: ['id'], status: ['204', '400'] },
  'POST /videos/{}/subtitles/{}/delete': { ...native['DELETE /videos/{}/subtitles/{}'], query: { mediaSourceId: 'Guid' } },
  'GET /playlists/{}/addtoplaylistinfo': { result: 'PlaylistAdditionInfo', query: { ids: 'Guid[]', userId: 'Guid' } },
  'POST /users/{}/configuration/partial': { body: 'UserConfiguration', status: ['204'] },
  'POST /system/configuration/partial': { body: 'ServerConfigurationDto', status: ['204'] },
  'GET /system/configuration/branding': { result: 'BrandingOptionsDto' },
  'GET /usersettings/{}': { result: 'Dictionary<string,string?>' },
  'POST /usersettings/{}': { body: 'Dictionary<string,string?>', status: ['204'] },
  'POST /usersettings/{}/partial': { body: 'Dictionary<string,string?>', status: ['204'] },
};

export function apiContract(method: string, path: string): Contract {
  const shape = path.toLowerCase().replace(/\{\w+\}/gu, '{}');
  if (shape === '/system/configuration/outboundproxy' || shape === '/jellyfin/system/configuration/outboundproxy') {
    if (method === 'POST') return { body: 'OutboundProxyUpdate', status: ['204', '400', '401', '403', '412', '503'] };
    if (method === 'GET') return { result: 'OutboundProxySettings', status: ['200', '304', '401', '403', '412'] };
  }
  const key = method + ' ' + shape;
  const contract = native[key] ?? extra[key];
  if (method === 'GET' || method === 'HEAD') {
    const status = ['200', '206', '302', '400', '401', '403', '404', '416'];
    if (/^\/(?:videos|audio)\/\{\}\/stream(?:\.\{\})?$/u.test(shape)) return { ...contract, status };
    if (/^\/videos\/\{\}\/original(?:\.\{\})?$/u.test(shape)) {
      return { path: shape.endsWith('.{}') ? ['Guid', 'string'] : ['Guid'], binary: true, status,
        query: { mediaSourceId: 'string', userId: 'Guid', deviceId: 'string', tag: 'string', streamDelivery: 'string' } };
    }
  }
  if (method === 'POST' && shape.endsWith('/delete')) return contract ?? native['DELETE ' + shape.slice(0, -7)] ?? { status: ['204'] };
  if (method === 'HEAD') return native[key] ?? apiContract('GET', path);
  if (method === 'GET' && (shape === '/items' || shape === '/users/{}/items')) {
    return { ...contract, query: { ...contract.query, canEditItems: 'bool', listItemIds: 'Guid[]', wasSearched: 'bool' } };
  }
  if (method === 'POST' && (shape === '/playlists/{}/items' || shape === '/collections/{}/items')) {
    return { ...contract, required: [], body: 'ListAddition', result: 'ListAdditionResult', status: ['200', ...contract.status ?? []] };
  }
  if (shape.endsWith('.m3u8')) return { ...contract, media: 'application/vnd.apple.mpegurl', result: 'string' };
  return contract ?? {};
}

export function apiResponses(contract: Contract, models: ApiModels, head: boolean) {
  type Response = { description: string; content?: Record<string, { schema: ApiSchema }> };
  const responses: Record<string, Response> = {};
  const codes = contract.status ?? (contract.result || contract.binary ? ['200'] : ['default']);
  for (const code of codes) {
    const content = !head && code.startsWith('2') && code !== '204';
    const response: Response = { description: code === 'default' ? 'HTTP response from the server.' : 'HTTP ' + code };
    if (content && contract.binary) response.content = { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } };
    else if (content && contract.result) response.content = { [contract.media ?? 'application/json']: { schema: models.schema(contract.result) } };
    responses[code] = response;
  }
  return responses;
}
