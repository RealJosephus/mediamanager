import { isDeepStrictEqual } from 'node:util';
import type { ScheduledTaskManager } from '../tasks/scheduled-task-manager.js';
import { accountRevisionCheck, checkResourceRevision, configurationCheck, configurationSnapshot, entityTag, resourceSnapshot } from './configuration-revision.js';
import { HttpResult, BindingError, noContent, notFound, badRequest, httpError, member, requireMember,
  queryValue, booleanValue, integerValue, guidValue, commaStringValues, pipeStringValues, commaGuidValues, commaInt32Values } from './binding.js';
import { validateUserBody } from './user-binding.js';
import { embyListOptions } from './emby-list.js';
import { embyChannelFilters, embyGuideWindow, embyTvPage } from './emby-live-tv.js';
import { embyAccountPreferences, embyCreationTemplate, embyItemDetail, embyLibraryItem, embyLibraryPage, embyNamedPage, embyPreferencePatch, embyThemeMedia, embyUserResponse } from './emby-dto.js';
import type { SegmentReader } from './media-segment-routes.js';
import { parsePlayedDate } from './date-binding.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { failureProperty } from '../core/operation-failure.js';
import { validateClientCapabilitiesDto } from './client-capabilities-binding.js';
import { bindSessionsQuery } from './session-management-binding.js';
import { playbackJobOwner } from './session-control-routes.js';
import { embyPlaybackDuration, embyPlaybackReport, embyQueuePosition, playerSession, readPlayerQueue } from './session-queue-protocol.js';
import { bindDevicesUserId, requiredDeviceId, deviceIds, validateDeviceOptionsBody } from './device-binding.js';
import { bindUserDataBody } from './user-data-binding.js';
import type { SpokenPreference } from '../sessions/spoken-preferences.js';
import { bindUserViewPresets } from './user-view-binding.js';
import { programsBodyBinding } from './live-tv-binding.js';
import type { LiveTvChannelManagement } from '../library/live-tv-channel-management.js';
import { refreshItemDetail } from './item-detail-refresh.js';
import { enumName, generalCommands, mediaTypes, itemKinds } from '../sessions/binding.js';
import { AUTHENTICATION_PROVIDER } from '../users/native.js';
import { isPluginAuthentication } from '../plugins/account-provider.js';
import { clrTrim } from '../metadata/whitespace.js';
import { itemFields, itemImageTypes, type DtoQuery } from '../library/dto.js';
import { catalogProviders, type CatalogIdentifiers } from '../library/catalog-match.js';
import { itemFilterNames, parseQuery, type EmbyFacetPage, type EmbyTagPage } from '../library/query.js';
import { embyTextResponse } from './client-protocol.js';
import { controllerItemFields } from './item-fields.js';
import { registerChannelItemRoutes } from './channel-item-routes.js';
import { registerYearRoutes } from './year-routes.js';
import { registerTrailerRoutes } from './trailer-routes.js';
import { registerSuggestionsRoutes } from './suggestions-routes.js';
import { publicItemQueryEntries } from './item-query-parameters.js';
import type { EmbyMediaFacet } from '../database/postgres-media-facets.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { ChannelService } from '../library/channel-service.js';
import type { PeopleDiscoveryInput } from '../library/postgres-people-query.js';
import type { SessionService } from '../sessions/service.js';
import type { UserDataService } from '../sessions/user-data.js';
import type { DeviceService } from '../users/device-service.js';
import { isEmbyRegistration } from '../users/emby-device-query.js';
import type { UserService } from '../users/user-service.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteRegistrar } from './route-contracts.js';

type QueryContext = Pick<RouteContext, 'query'>;
type ParameterContext = Pick<RouteContext, 'query' | 'params'>;
type UserContext = Pick<RouteContext, 'query' | 'params' | 'auth' | 'embyClient'>;
interface UserOptions { user: UserSnapshot | null }
interface ProjectionOptions extends UserOptions { beforeProjection: () => void }
type DomainQuery = Readonly<Record<string, unknown>>;
type PeopleQuery = PeopleDiscoveryInput & DtoQuery & { fields: readonly string[] };
interface ItemQueryResult { StartIndex?: number; TotalRecordCount: number }
type DomainLibrary = Parameters<typeof registerYearRoutes>[1]['library'] & Parameters<typeof registerSuggestionsRoutes>[1]['library'] & {
  clock?: () => Date;
  queryItems(input: URLSearchParams, options: UserOptions & { isApiKey?: boolean; embyClient: boolean; signal: AbortSignal;
    catalogIds?: CatalogIdentifiers; sessionQueue?: readonly { id: string; occurrence: string }[] }): PromiseLike<ItemQueryResult>;
  queryItemTypes(input: URLSearchParams, options: UserOptions & { isApiKey?: boolean; signal: AbortSignal }, page: ReturnType<typeof embyListOptions>): PromiseLike<ItemQueryResult>;
  queryItemPrefixes(input: URLSearchParams, options: UserOptions & { isApiKey?: boolean; signal: AbortSignal }, page?: EmbyTagPage): unknown;
  queryEmbyFacets(input: URLSearchParams, options: UserOptions & { isApiKey?: boolean; signal: AbortSignal }, page: EmbyFacetPage): PromiseLike<ItemQueryResult>;
  queryRecommendedPrograms(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryLiveTvChannels(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryLiveTvChannelTags(input: DomainQuery, options: UserOptions & { signal: AbortSignal }, page: EmbyTagPage, prefixes?: boolean): unknown;
  queryLiveTvGuide(channels: DomainQuery, programs: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  getLiveTvView(options: UserOptions & { includeChannelTags: boolean; signal: AbortSignal }): Promise<{ view: unknown; hasChannelTags: boolean }>;
  queryLiveTvPrograms(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  getItem(id: string | undefined, options: UserOptions & { embyClient?: boolean; signal?: AbortSignal }): unknown;
  updateEmbyAlbumPreference(id: string, user: UserSnapshot, change: SpokenPreference): PromiseLike<boolean>;
  getLiveTvProgram(id: string, options: UserOptions & { signal: AbortSignal }): unknown;
  queryUpcomingEpisodes(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryNextUpEpisodes(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryEmbyContinuation(kind: 'series' | 'album', id: string | null | undefined, input: DomainQuery,
    options: { user: UserSnapshot; signal: AbortSignal; scopedResume?: boolean; partialOnly?: boolean }): PromiseLike<ItemQueryResult | null>;
  querySeriesEpisodes(input: DomainQuery, options: UserOptions & { isApiKey?: boolean; signal: AbortSignal }): unknown;
  querySeriesSeasons(input: DomainQuery, options: ProjectionOptions & { signal: AbortSignal }): unknown;
  querySimilarItems(input: DomainQuery, options: ProjectionOptions & { signal: AbortSignal; embyClient?: boolean }): unknown;
  queryInstantMix(input: DomainQuery, options: ProjectionOptions & { playlistOnly: boolean; signal: AbortSignal }): unknown;
  queryItemFilters(input: DomainQuery, options: UserOptions & { legacy?: boolean; signal: AbortSignal }): unknown;
  queryNamedItems(kind: string, input: DomainQuery, options: UserOptions & { autoMusicGenre?: boolean; itemValueTypes?: number[]; signal: AbortSignal }): unknown;
  queryNamedPrefixes(kind: string, input: DomainQuery, options: UserOptions & { autoMusicGenre?: boolean; itemValueTypes?: number[]; signal: AbortSignal }): unknown;
  getStudioDto(name: string, options: UserOptions): unknown;
  queryPeople(input: PeopleQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  getNamedItemDto(kind: string, name: string, options: UserOptions): unknown;
  queryLatestItems(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryResumeItems(input: URLSearchParams, options: UserOptions & { activeItemIds: unknown[]; signal?: AbortSignal;
    emby?: { includeNextUp: boolean; signal: AbortSignal } }): PromiseLike<ItemQueryResult>;
  getViews(input: DomainQuery, options: { user: UserSnapshot; embyClient?: boolean; signal: AbortSignal }): unknown;
  getViewGroupingOptions(user: UserSnapshot, signal: AbortSignal): unknown;
  getRoot(options: UserOptions & { signal: AbortSignal }): unknown;
  getAncestors(id: string | undefined, options: UserOptions & { embyClient?: boolean; signal: AbortSignal }): unknown;
  queryItemCounts(input: DomainQuery, options: UserOptions & { embyClient?: boolean; signal: AbortSignal }): unknown;
  querySearchHints(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  queryMovieRecommendations(input: DomainQuery, options: UserOptions & { signal: AbortSignal }): unknown;
  getItemRecord(id: string | undefined, options: UserOptions & { embyClient?: boolean; signal?: AbortSignal }): PromiseLike<Parameters<typeof refreshItemDetail>[0]>;
  getIntros(id: string | undefined, options: UserOptions): unknown;
  getAdditionalParts(id: string | undefined, options: UserOptions & { userRoot: boolean }): unknown;
  getLocalTrailers(id: string | undefined, options: UserOptions & { embyClient?: boolean }): unknown;
  getSpecialFeatures(id: string | undefined, options: UserOptions & { embyClient?: boolean }): unknown;
  getThemeMedia(id: string | undefined, options: UserOptions & { kind: 'songs' | 'videos' | 'all'; userRoot: boolean;
    embyClient?: boolean; enableThemeSongs?: boolean; enableThemeVideos?: boolean;
    inheritFromParent: boolean; sortBy: string[]; sortOrder: string[] }): unknown;
};

export interface DomainRouteServices {
  authentication: {
    login(request: unknown, auth: RouteAuthentication, options: { remoteEndPoint: string | null; signal?: AbortSignal }): unknown;
    consumePasswordLogin?(token: string, user: UserSnapshot, remoteEndPoint: string | null): boolean;
    revokeUserTokens(userId: unknown, exceptToken?: string | null): unknown;
    logout(token: string | null | undefined): unknown;
  };
  users: Pick<UserService, 'getUser' | 'getUserDto' | 'listUsers' | 'queryUsers' | 'queryUserPrefixes' | 'createUser' | 'updatePolicy' | 'updateConfiguration'
    | 'updateUser' | 'authenticateUser' | 'changePassword' | 'deleteUser' | 'embyPreferences'>
    & Partial<Pick<UserService, 'authenticationProviders'>>;
  devices: Pick<DeviceService, 'list' | 'info' | 'options' | 'updateOptions' | 'delete'>;
  library: DomainLibrary;
  channels: Pick<ChannelService, 'getChannels' | 'getAllChannelFeatures' | 'getChannelFeatures'>
    & Parameters<typeof registerChannelItemRoutes>[1]['channels'];
  liveTv: { getInfo(): PromiseLike<{ IsEnabled: boolean; EnabledUsers: readonly string[] }>; getGuideInfo(): unknown };
  liveTvManagement?: Pick<LiveTvChannelManagement, 'detail'>;
  tasks?: Pick<ScheduledTaskManager, 'has'>;
  playlists?: { removeForDeletedUser(user: UserSnapshot): unknown };
  mediaSegments?: SegmentReader;
  sessions: Pick<SessionService, 'logActivity' | 'logPlayedActivity' | 'getSessions' | 'reportCapabilities' | 'getSessionUserSnapshot' | 'addUser' | 'removeUser'
    | 'playbackStart' | 'playbackProgress' | 'playbackStopped' | 'sendMessageToUserSessions'>;
  userData: Pick<UserDataService, 'get' | 'update' | 'setFavorite' | 'setLikes' | 'setPlayed' | 'clearTrackSelections'>;
  hls?: { stop(deviceId: string | null, sessionId: string, owner: ReturnType<typeof playbackJobOwner>): unknown };
  metadata?: NonNullable<Parameters<typeof refreshItemDetail>[1]>['metadata'];
  configuration: Pick<ServerConfigurationValues, 'IsStartupWizardCompleted'>;
  onError?(error: unknown): unknown;
}

const itemSortNames = ['Default', 'AiredEpisodeOrder', 'Album', 'AlbumArtist', 'Artist', 'DateCreated',
  'OfficialRating', 'DatePlayed', 'PremiereDate', 'StartDate', 'SortName', 'Name', 'Random', 'Runtime',
  'CommunityRating', 'ProductionYear', 'PlayCount', 'CriticRating', 'IsFolder', 'IsUnplayed', 'IsPlayed',
  'SeriesSortName', 'VideoBitRate', 'AirTime', 'Studio', 'IsFavoriteOrLiked', 'DateLastContentAdded',
  'SeriesDatePlayed', 'ParentIndexNumber', 'IndexNumber'];
export function registerDomainRoutes(add: RouteRegistrar, services: DomainRouteServices) {
  const { authentication, users, devices, library, channels, liveTv, playlists, sessions, userData, hls, metadata, onError } = services;
  const query = (context: QueryContext, name: string) => queryValue(context.query, name);
  function boolean(context: QueryContext, name: string): boolean | undefined;
  function boolean<Default>(context: QueryContext, name: string, fallback: Default): boolean | Default;
  function boolean(context: QueryContext, name: string, fallback?: unknown) {
    return booleanValue(query(context, name), name, fallback);
  }
  function integer(context: QueryContext, name: string): number | undefined;
  function integer<Default>(context: QueryContext, name: string, fallback: Default): number | Default;
  function integer(context: QueryContext, name: string, fallback?: unknown) {
    return integerValue(query(context, name), name, fallback);
  }
  function guid(context: ParameterContext, name: string): string | undefined;
  function guid<Default>(context: ParameterContext, name: string, fallback: Default): string | Default;
  function guid(context: ParameterContext, name: string, fallback?: unknown) {
    return guidValue(context.params[name] ?? query(context, name), name, fallback);
  }
  const commaEnums = <Name extends string>(context: { query: QueryValues }, name: string, names: readonly Name[]) => commaStringValues(context.query, name).flatMap(value => {
    try { return [enumName(value, names)]; }
    catch { return []; }
  });
  const commaGuids = (context: QueryContext, name: string) => commaGuidValues(context.query, name);
  const namedDetailName = (context: ParameterContext, parameterName: string) => {
    const name = context.params.name;
    if (name == null || !clrTrim(name)) throw new BindingError(parameterName, `The ${parameterName} field is required.`);
    return name;
  };
  const privateItemQueryNames = new Set([
    'hasnoaudiotrackwithlanguage', 'hasnosubtitletrackwithlanguage',
    'hasnointernalsubtitletrackwithlanguage', 'hasnoexternalsubtitletrackwithlanguage',
    'haschapterimages',
  ]);
  const locations = ['FileSystem', 'Remote', 'Virtual', 'Offline'];
  const itemEnums = new Map([
    ['includeitemtypes', itemKinds], ['excludeitemtypes', itemKinds], ['mediatypes', mediaTypes],
    ['locationtypes', locations], ['excludelocationtypes', locations], ['enableimagetypes', itemImageTypes],
    ['filters', itemFilterNames],
  ]);
  const bindItemCollections = (context: Pick<UserContext, 'embyClient'>, input: QueryValues) => {
    // Convert repeated occurrences as distinct values before serializing the
    // typed list. Splitting each occurrence first changes the enum operation.
    const query = [...input];
    const result = new URLSearchParams();
    const bound = new Set<string>();
    for (const [name, value] of query) {
      const key = name.toLowerCase();
      const names = key === 'fields' ? controllerItemFields : !context.embyClient && itemEnums.get(key);
      if (!names && (context.embyClient || !['ids', 'excludeitemids', 'years'].includes(key))) {
        result.append(name, value);
        continue;
      }
      if (bound.has(key)) continue;
      bound.add(key);
      const values = names ? commaEnums({ query }, key, names).filter(entry =>
        (key !== 'fields' && key !== 'filters') || typeof entry === 'string' && entry !== '')
        : key === 'years' ? commaInt32Values(query, key) : commaGuidValues(query, key);
      if (values.length) result.set(key, values.join(','));
    }
    return result;
  };
  const itemQuery = (context: Pick<UserContext, 'query' | 'params' | 'embyClient'>) => bindItemCollections(context, publicItemQueryEntries(context.query, {
    userScoped: Boolean(context.params.userId), embyClient: context.embyClient,
  }).filter(([name]) => {
    const key = name.toLowerCase();
    // These are InternalItemsQuery-only properties and are not controller
    // parameters, so ASP.NET ignores them instead of exposing a public filter.
    if (privateItemQueryNames.has(key)) return false;
    if (!context.embyClient && (key === 'wassearched' || key === 'projecttomedia')) return false;
    // The obsolete user-scoped action predates the two language parameters.
    return context.embyClient || !context.params.userId || !['audiolanguages', 'subtitlelanguages'].includes(key);
  }));
  function requestUser(context: UserContext, options?: { required?: true; currentEmbyUser?: boolean }): Promise<UserSnapshot>;
  function requestUser(context: UserContext, options: { required: false; currentEmbyUser?: boolean }): Promise<UserSnapshot | null>;
  async function requestUser(context: UserContext, { required = true, currentEmbyUser = false } = {}) {
    let id = guid(context, 'userId', context.auth.UserId);
    if (currentEmbyUser && context.embyClient && !context.auth.IsAdministrator) id = context.auth.UserId;
    if (/^0{32}$/.test(id ?? '')) id = context.auth.UserId;
    if (id && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    const user = id && !/^0{32}$/.test(id) ? await users.getUser(id, { embyPlayback: context.embyClient }) : null;
    if (!user && (required || id && !/^0{32}$/.test(id))) throw new HttpResult(404);
    return user;
  }
  function optionalRequestUserId(context: UserContext, id = guid(context, 'userId', context.auth.UserId)) {
    if (/^0{32}$/.test(id ?? '')) id = context.auth.UserId;
    if (id && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return id;
  }
  async function optionalRequestUser(context: UserContext, requestedId?: string) {
    const id = optionalRequestUserId(context, requestedId);
    return id && !/^0{32}$/.test(id) ? await users.getUser(id, { embyPlayback: context.embyClient }) : null;
  }
  // Emby Web sends OuterIds when restoring a label. On the advertised
  // 4.9 line and again on 4.11, Ids constrains the media linking that label.
  // Only 4.10 applies both lists to the label itself.
  const choiceIds = ({ auth, query }: UserContext) => {
    const read = (key: string) => commaStringValues(query, key)
      .filter(id => id && !(key === 'outerIds' && id === '0')).map(id => guidValue(id, key, ''));
    const ids = read('ids'), outer = read('outerIds');
    if (!/^4\.10(?:\.|$)/u.test(auth.Version ?? '')) return { ids: outer.length ? outer : undefined, mediaIds: ids };
    if (!ids.length) return outer.length ? { ids: outer } : {};
    if (!outer.length) return { ids };
    // An empty intersection must stay distinct from an omitted selector.
    const selected = new Set(outer);
    return { ids: ids.filter(id => selected.has(id)) };
  };
  // Emby accepts the label's own type here. Other types restrict the media
  // that link to the label. Jellyfin binds the whole list as media types.
  const choiceMediaTypes = (context: UserContext, kind: string) =>
    commaEnums(context, 'includeItemTypes', itemKinds).map(String)
      .filter(type => !context.embyClient || type !== kind);
  const embyTagsPage = (context: RouteContext): EmbyTagPage => ({
    ...embyListOptions(context.query), enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true), facet: 'tags',
    ...choiceIds(context),
    startsWith: query(context, 'nameStartsWith'), lowerBound: query(context, 'nameStartsWithOrGreater'),
    upperBound: query(context, 'nameLessThan'),
  });
  const embyChoices = async (context: RouteContext, facet: 'years' | 'ratings' | 'tags' | EmbyMediaFacet) => {
    const paging = { ...embyListOptions(context.query), enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true) };
    const page: EmbyFacetPage = facet === 'tags' ? embyTagsPage(context)
      : facet === 'ratings' || facet === 'years' ? { ...paging, facet,
        descending: (paging.sortBy === 'sortname' || paging.sortBy === 'name') && paging.descending }
        : { ...paging, facet: 'media', field: facet, ids: commaStringValues(context.query, 'outerIds').filter(Boolean),
          startsWith: query(context, 'nameStartsWith'), lowerBound: query(context, 'nameStartsWithOrGreater'),
          upperBound: query(context, 'nameLessThan') };
    return library.queryEmbyFacets(itemQuery(context), {
      user: await requestUser(context, { required: false, currentEmbyUser: true }), isApiKey: context.auth.IsApiKey, signal: context.signal,
    }, page);
  };
  registerYearRoutes(add, services, { optionalRequestUserId, sortNames: itemSortNames, embyYears: context => embyChoices(context, 'years') });
  registerTrailerRoutes(add);
  registerSuggestionsRoutes(add, services, { optionalRequestUser });
  const controllerDtoOptions = (context: QueryContext, { userData = true } = {}) => {
    const enableImageTypes = commaEnums(context, 'enableImageTypes', itemImageTypes).map(String);
    const requestedFields = commaEnums(context, 'fields', controllerItemFields).filter(value => typeof value === 'string');
    return {
      fields: requestedFields,
      enableimages: boolean(context, 'enableImages'),
      imagetypelimit: integer(context, 'imageTypeLimit'),
      enableimagetypes: enableImageTypes.length ? enableImageTypes : undefined,
      enableuserdata: userData ? boolean(context, 'enableUserData') : false,
    };
  };
  type ControllerDtoQuery = ReturnType<typeof controllerDtoOptions> & Record<string, unknown>;
  const requireSupportedDtoFields = (options: { fields: readonly string[] }, controller = 'Shows', additionalFields: readonly string[] = []) => {
    const supported = new Set([...itemFields, ...additionalFields].map(value => value.toLowerCase()));
    const missing = options.fields.find(value => !supported.has(value.toLowerCase()));
    if (missing) throw httpError(501, `${controller} item field '${missing}' is not implemented.`);
  };
  const nullableEnum = <Name extends string>(context: QueryContext, name: string, names: readonly Name[]) => {
    const value = query(context, name);
    if (value === undefined || value === '') return undefined;
    try { return enumName(value, names); }
    catch { return undefined; }
  };
  const dateTime = (context: QueryContext, name: string, { repositoryUtc = false } = {}) => {
    const value = query(context, name);
    if (value === undefined || value.trim() === '') return undefined;
    // Preserve wall ticks for controller consumers that use them directly.
    // Programs additionally applies the repository's UTC value conversion.
    const parsed = parseInvariantDate(value, repositoryUtc ? {} : { offsetMinutes: () => 0 });
    if (parsed == null) throw new BindingError(name, `The value '${value}' is not valid.`);
    return parsed;
  };
  async function updateTarget(context: UserContext, message: string) {
    const user = await users.getUser(guid(context, 'userId', context.auth.UserId));
    if (!user) throw new HttpResult(404);
    if (!context.auth.IsAdministrator && (guidValue(user.Id, 'userId') !== context.auth.UserId || !user.EnableUserPreferenceAccess)) throw new HttpResult(403, message);
    return user;
  }
  async function currentSession(context: Pick<RouteContext, 'auth' | 'remoteEndPoint'>) {
    const session = await sessions.logActivity(context.auth, { remoteEndPoint: context.remoteEndPoint });
    if (!session) throw httpError(404, 'Session not found.');
    return session.Id;
  }

  add('GET', '/Users/Public', context => users.listUsers({ publicOnly: true, startupWizardCompleted: Boolean(services.configuration.IsStartupWizardCompleted),
    deviceId: context.auth.IsAuthenticated ? context.auth.DeviceId : undefined, remoteEndPoint: context.remoteEndPoint }), { public: true });
  const userResponse = async (context: UserContext, value: unknown) =>
    context.embyClient ? embyUserResponse(await value, users) : value;
  // UserManager publishes UserUpdated on rename and policy changes. Emby
  // also refreshes preferences for configuration-only writes. Never expose
  // the elevated review projection or wait for delivery under a writer lock.
  async function accountNotice(current: UserSnapshot | null, kind: 'policy' | 'configuration' | 'rename',
    rename?: UserSnapshot | null) {
    if (!current) return;
    try {
      const data = users.getUserDto(current);
      const type = kind === 'policy' ? 'UserPolicyUpdated' : kind === 'rename' ? 'UserUpdated' : 'UserConfigurationUpdated';
      const embyMessage = { type, data: await embyUserResponse(data, users) };
      await sessions.sendMessageToUserSessions([current.Id], 'UserUpdated', rename ? users.getUserDto(rename) : data,
        { embyMessage, embyOnly: kind === 'configuration' });
    } catch (error) {
      try { await onError?.(error); } catch { /* Notification failures cannot reverse a committed change. */ }
    }
  }
  add('POST', '/Users/AuthenticateByName', context => {
    return userResponse(context, authentication.login(validateUserBody('login', context.body), context.auth,
      { remoteEndPoint: context.remoteEndPoint, signal: context.signal }));
  }, { public: true, body: true, allowForm: true });
  add('POST', '/Users/{userId}/Authenticate', async context => {
    const user = await users.getUser(guid(context, 'userId'));
    if (!user) return new HttpResult(404, 'User not found');
    const pw = query(context, 'pw');
    if (!pw) throw new BindingError('pw', 'The pw field is required.');
    return userResponse(context, authentication.login({ Username: user.Username, Pw: pw }, context.auth,
      { remoteEndPoint: context.remoteEndPoint, signal: context.signal }));
  }, { public: true });
  // An authenticated editor needs its own effective lyric grant. Directory
  // lookups, login responses and Emby clients keep the native projection.
  add('GET', '/Users/Me', context => context.auth.User
    ? userResponse(context, users.getUserDto(context.auth.User, !context.embyClient)) : new HttpResult(400));
  add('GET', '/Users', context => users.listUsers({ emby: context.embyClient, isHidden: boolean(context, 'isHidden'),
    isDisabled: boolean(context, 'isDisabled'), remoteEndPoint: context.remoteEndPoint }));
  const accountPage = (context: RouteContext) => ({ ...embyListOptions(context.query),
    ...(context.embyClient ? { lowerBound: query(context, 'nameStartsWithOrGreater') } : {}) });
  const accountFilters = (context: RouteContext) => ({
    emby: context.embyClient, isHidden: boolean(context, 'isHidden'), isDisabled: boolean(context, 'isDisabled'),
  });
  add('GET', '/Users/Query', context => users.queryUsers(accountPage(context), accountFilters(context)), { policy: 'RequiresElevation' });
  // Built-in user capabilities are represented by UserPolicy. No optional feature providers are installed.
  add('GET', '/Features', () => [], { policy: 'RequiresElevation' });
  add('POST', '/Users/New', async context => {
    const body = validateUserBody('create', context.body);
    requireMember(body, 'Name');
    const template = context.embyClient ? embyCreationTemplate(context.body) : undefined;
    return userResponse(context, users.createUser(body, template, template ? accountRevisionCheck(context, users) : undefined));
  }, { policy: 'RequiresElevation', body: true, allowForm: 'emby' });
  add('POST', '/Users/{userId}/Policy', async context => {
    const extended = !context.embyClient && boolean(context, 'includeSubtitlePermissions', false);
    const body = validateUserBody('policy', context.body, context.embyClient, extended);
    // The administrative projection carries the stored grants independently
    // of elevation and the native permission. Require that exact review.
    const download = body.EnableEmbySubtitleDownloading, remove = body.EnableEmbySubtitleDeletion;
    if (extended && !/^"[0-9a-f]{64}"$/.test(context.request.headers['if-match']?.trim() ?? '')) return new HttpResult(428);
    if (extended && (typeof download !== 'boolean' || typeof remove !== 'boolean')) return badRequest();
    // Jellyfin returns both block lists but its policy writer leaves them alone.
    // Editing them requires Emby's policy contract or a matching account revision.
    const check = accountRevisionCheck(context, users, extended);
    const updated = await users.updatePolicy(guid(context, 'userId'), body, { currentToken: context.auth.Token,
      storedSubtitlePermissions: extended ? { download: download === true, remove: remove === true } : undefined,
      embySubtitlePolicy: context.embyClient ? {
        download: typeof body.EnableSubtitleDownloading === 'boolean' ? body.EnableSubtitleDownloading : undefined,
        remove: typeof body.EnableSubtitleManagement === 'boolean' ? body.EnableSubtitleManagement : undefined,
      } : undefined,
      editBlockedAccess: context.embyClient || (check !== undefined && context.request.headers['if-match']?.trim() !== '*'),
      check });
    await accountNotice(updated, 'policy');
    return noContent();
  }, { policy: 'RequiresElevation', body: true });
  add('POST', ['/Users/Configuration', '/Users/{userId}/Configuration'], async context => {
    const body = validateUserBody('configuration', context.body, context.embyClient);
    const updated = await users.updateConfiguration((await updateTarget(context, 'User configuration update not allowed')).Id, body, {
      check: accountRevisionCheck(context, users),
      emby: context.embyClient ? embyPreferencePatch(context.body, body, false) : undefined,
    });
    await accountNotice(updated, 'configuration');
    return noContent();
  }, { body: true });
  add('POST', '/Users/{userId}/Configuration/Partial', async context => {
    const user = await updateTarget(context, 'User configuration update not allowed');
    const body = validateUserBody('configuration', context.body, true);
    const updated = await users.updateConfiguration(user.Id, body, { partial: true, emby: embyPreferencePatch(context.body, body, true) });
    await accountNotice(updated, 'configuration');
    return noContent();
  }, { body: true });
  const clearTracks = async (context: RouteContext) => {
    const userId = guid(context, 'userId', '');
    if (context.embyClient && !context.auth.IsAdministrator && userId !== context.auth.UserId) {
      return embyTextResponse(403, `User ${context.auth.User?.Username} does not have access to ManageServer feature.`);
    }
    const mode = context.params.type?.toLowerCase();
    if (mode !== 'audio' && mode !== 'subtitles') {
      await updateTarget(context, 'User configuration update not allowed');
      return context.embyClient ? embyTextResponse(400, 'Unrecognized track type: ' + context.params.type) : badRequest();
    }
    const check = context.embyClient ? undefined : accountRevisionCheck(context, users);
    await userData.clearTrackSelections(userId, mode === 'audio' ? 'audio' : 'subtitle', async () => {
      // Re-read the owner and permissions inside the same writer as the reset.
      const owner = await updateTarget(context, 'User configuration update not allowed');
      check?.(owner);
    });
    return noContent();
  };
  add('POST', '/Users/{userId}/TrackSelections/{type}/Delete', clearTracks);
  add('DELETE', '/Users/{userId}/TrackSelections/{type}', context =>
    context.embyClient ? clearTracks(context) : new HttpResult(404));
  add('POST', ['/Users/Password', '/Users/{userId}/Password'], async context => {
    const body = validateUserBody('password', context.body);
    const user = await updateTarget(context, 'User is not allowed to update the password.');
    const selfChange = context.auth.UserId && guidValue(user.Id, 'userId') === context.auth.UserId;
    const exceptToken = selfChange ? context.auth.Token : undefined;
    if (member(body, 'ResetPassword') === true) {
      await users.changePassword(user.Id, '', { expectedAccount: user, signal: context.signal });
      await authentication.revokeUserTokens(user.Id, exceptToken);
    } else {
      const explicitId = context.params.userId ?? query(context, 'userId');
      let verified: UserSnapshot | undefined;
      const newPassword = member(body, 'NewPw') ?? '';
      if (!context.auth.IsAdministrator || explicitId && guidValue(explicitId, 'userId') === context.auth.UserId) {
        const recentLoginForm = (user.Password || isPluginAuthentication(user.AuthenticationProviderId)) &&
          selfChange && context.embyClient && !context.auth.IsApiKey
          && context.auth.Client?.toLowerCase() === 'emby web' && explicitId && typeof newPassword === 'string' && newPassword.length
          && /^application\/x-www-form-urlencoded(?:\s*;|$)/iu.test(context.request.headers['content-type'] ?? '')
          && member(context.body, 'CurrentPw') === undefined && member(context.body, 'CurrentPassword') === undefined;
        if (recentLoginForm) {
          if (!exceptToken || !authentication.consumePasswordLogin?.(exceptToken, user, context.remoteEndPoint)) {
            return new HttpResult(403, 'Sign in again before changing your password.');
          }
        } else {
          verified = await users.authenticateUser(user.Username, member(body, 'CurrentPw') ?? '',
            { remoteEndPoint: context.remoteEndPoint, isUserSession: false, signal: context.signal, expectedAccount: user }) ?? undefined;
          if (!verified) return new HttpResult(403, 'Invalid user or password entered.');
        }
      }
      await users.changePassword(user.Id, newPassword, { expectedPassword: user.Password, expectedAccount: user, verified, signal: context.signal });
      await authentication.revokeUserTokens(user.Id, exceptToken);
    }
    return noContent();
  }, { body: true, allowForm: 'emby' });
  add('POST', ['/Users', '/Users/{userId}'], async context => {
    const body = validateUserBody('update', context.body, context.embyClient);
    const { updated, rename } = await users.updateUser((await updateTarget(context, 'User update not allowed.')).Id, body,
      accountRevisionCheck(context, users), context.embyClient ? embyAccountPreferences(context.body) : undefined);
    await accountNotice(updated, rename ? 'rename' : 'configuration', rename);
    return noContent();
  }, { body: true });
  add('GET', '/Users/{userId}', async context => {
    if (context.embyClient && context.params.userId?.toLowerCase() === 'prefixes')
      return users.queryUserPrefixes(accountPage(context), accountFilters(context));
    const id = guid(context, 'userId');
    const user = await users.getUser(id);
    if (!user) return new HttpResult(404, 'User not found');
    if (context.embyClient) return userResponse(context, users.getUserDto(user));
    const extended = context.auth.IsAdministrator && boolean(context, 'includeSubtitlePermissions', false);
    const dto = users.getUserDto(user, context.auth.IsAdministrator, extended);
    // Profile controls may conditionally replace the viewer's own picture.
    // Use the same non-elevated projection as accountRevisionCheck.
    if (context.auth.UserId && id === context.auth.UserId) return resourceSnapshot(context.request, 'user', dto);
    return configurationSnapshot(context, 'user', dto);
  }, { policy: context => context.embyClient && context.params.userId?.toLowerCase() === 'prefixes'
    ? 'RequiresElevation' : 'IgnoreParentalControl', corsExposeHeaders: ['ETag'] });
  for (const [method, path] of [['DELETE', '/Users/{userId}'], ['POST', '/Users/{userId}/Delete']] as const) add(method, path, async context => {
    const id = guid(context, 'userId');
    const deleted = await users.deleteUser(id, { allowMissing: true, beforeDelete: async user => {
      await authentication.revokeUserTokens(id);
      if (playlists) await playlists.removeForDeletedUser(user);
    } });
    return deleted ? noContent() : new HttpResult(404);
  }, { policy: 'RequiresElevation' });
  add('GET', '/Auth/Providers', () => [{ Name: 'Default', Id: AUTHENTICATION_PROVIDER },
    ...users.authenticationProviders?.() ?? []], { policy: 'RequiresElevation' });

  add('GET', '/Devices', context => {
    let userId = bindDevicesUserId(context);
    if (!userId || /^0{32}$/.test(userId)) userId = context.auth.UserId;
    if (context.embyClient) return devices.list(userId, undefined, { ...embyListOptions(context.query), version: context.auth.Version });
    const revisions = boolean(context, 'includeDeviceRevisions', false);
    return devices.list(userId, revisions ? state => entityTag(context.request, 'registered-device', state) : undefined);
  }, { policy: 'RequiresElevation' });
  add('GET', '/Devices/Info', async context => {
    const id = requiredDeviceId(context);
    return await devices.info(id, context.embyClient) ?? (context.embyClient && isEmbyRegistration(id) ? noContent() : notFound());
  }, { policy: 'RequiresElevation' });
  add('GET', '/Devices/Options', async context => await devices.options(requiredDeviceId(context), context.embyClient) ?? notFound(), { policy: 'RequiresElevation' });
  add('POST', '/Devices/Options', async context => {
    const deviceId = requiredDeviceId(context);
    const name = context.body.CustomName;
    if (name !== null && typeof name !== 'string') throw new TypeError('Expected a bound device name.');
    await devices.updateOptions(deviceId, name, context.embyClient ? undefined
      : configurationCheck(context.request, 'registered-device', state => state), context.embyClient);
    return noContent();
  }, { policy: 'RequiresElevation', body: true, bindBody: validateDeviceOptionsBody, bodyParameter: 'deviceOptions' });
  for (const [method, path] of [['DELETE', '/Devices'], ['POST', '/Devices/Delete']] as const) add(method, path, async context => {
    const ids = deviceIds(context);
    if (ids.includes('')) throw httpError(400, 'Invalid device id.');
    const check = context.embyClient ? undefined : configurationCheck(context.request, 'registered-device', state => state);
    return await devices.delete(ids, check, context.embyClient) ? noContent() : badRequest();
  }, { policy: 'RequiresElevation' });

  add('GET', '/Tags', context => embyChoices(context, 'tags'), { abortOnDisconnect: true });
  for (const [path, field] of [
    ['Containers', 'containers'], ['AudioCodecs', 'audiocodecs'], ['AudioLayouts', 'audiolayouts'],
    ['VideoCodecs', 'videocodecs'], ['ExtendedVideoTypes', 'extendedvideotypes'], ['SubtitleCodecs', 'subtitlecodecs'],
  ] as const) {
    add('GET', '/' + path, context => context.embyClient ? embyChoices(context, field) : notFound(),
      { abortOnDisconnect: true });
  }
  add('GET', '/StreamLanguages', context => {
    if (!context.embyClient) return notFound();
    switch (query(context, 'streamType')?.trim().toLowerCase()) {
      case '0': case 'audio': return embyChoices(context, 'audiolanguages');
      case '1': case 'video': return embyChoices(context, 'videolanguages');
      case '2': case 'subtitle': return embyChoices(context, 'subtitlelanguages');
      case undefined: case '': return embyChoices(context, 'streamlanguages');
      default: throw new BindingError('streamType', 'The stream type is invalid.');
    }
  }, { abortOnDisconnect: true });
  add('GET', '/OfficialRatings', context => context.embyClient ? embyChoices(context, 'ratings') : notFound(),
    { abortOnDisconnect: true });
  add('GET', '/ItemTypes', async context => library.queryItemTypes(itemQuery(context), {
    user: await requestUser(context, { required: false, currentEmbyUser: true }), isApiKey: context.auth.IsApiKey, signal: context.signal,
  }, embyListOptions(context.query)), { abortOnDisconnect: true });
  // An on-demand discovery lookup never sends a localized title to a search
  // provider and cannot be used to browse a different account's catalog.
  add('GET', '/Users/Me/Items/ByProviderIds', async context => {
    const user = context.auth.User;
    if (context.auth.IsApiKey || !user || user.Policy.IsDisabled || user.Policy.EnableMediaPlayback === false) {
      throw httpError(403, 'A playback account is required.');
    }
    const seen = new Set<string>();
    for (const [name] of context.query) {
      const key = name.toLowerCase();
      if (seen.has(key) || !['domain', 'startindex', 'limit', ...catalogProviders].includes(key)) {
        throw new BindingError(name, 'Unexpected or repeated catalog parameter.');
      }
      seen.add(key);
    }
    const type = query(context, 'domain');
    if (type !== 'movie' && type !== 'series') throw new BindingError('Domain', 'Expected movie or series.');
    const catalogIds: CatalogIdentifiers = catalogProviders.flatMap(key => {
      const value = query(context, key)?.trim();
      if (value === undefined) return [];
      if (!value || value.length > 256 || /[\x00-\x1f\x7f]/u.test(value)) throw new BindingError(key, 'Invalid catalog identifier.');
      return [[key, value] as const];
    });
    if (!catalogIds.length) throw new BindingError('ProviderIds', 'At least one identifier is required.');
    const start = integer(context, 'StartIndex', 0), limit = integer(context, 'Limit', 40);
    if (start < 0 || limit < 1 || limit > 100) throw httpError(400, 'Invalid catalog page.');
    const result = await library.queryItems(new URLSearchParams({
      IncludeItemTypes: type === 'movie' ? 'Movie' : 'Series', Recursive: 'true', CollapseBoxSetItems: 'false',
      IsMissing: 'false', ...(type === 'movie' && { IsPlaceHolder: 'false' }),
      EnableImages: 'false', EnableUserData: 'false', Fields: 'ProviderIds',
      SortBy: 'PremiereDate,SortName', SortOrder: 'Descending,Ascending', StartIndex: String(start), Limit: String(limit),
    }), { user, embyClient: false, signal: context.signal, catalogIds });
    const latest = await users.getUser(user.Id);
    if (!latest || !isDeepStrictEqual(latest.Policy, user.Policy)) throw httpError(403, 'The account policy changed.');
    return new HttpResult(200, result, { headers: { 'Cache-Control': 'private, no-store' } });
  }, { abortOnDisconnect: true });

  add('GET', ['/Items', '/Users/{userId}/Items'], async context => {
    try {
      const input = itemQuery(context);
      const fields = context.embyClient ? commaStringValues(context.query, 'fields').map(value => value.toLowerCase()) : [];
      const channelFallback = fields.includes('channelimageifnoimage') && !fields.includes('channelimage');
      if (channelFallback) input.set('fields', [input.get('fields'), 'ChannelImage'].filter(Boolean).join(','));
      const result = await library.queryItems(input, {
        user: await requestUser(context, { required: false, currentEmbyUser: true }), isApiKey: context.auth.IsApiKey,
        embyClient: context.embyClient, signal: context.signal,
      });
      if (context.embyClient) {
        delete result.StartIndex;
        if (boolean(context, 'enableTotalRecordCount') === false) result.TotalRecordCount = 0;
        return embyLibraryPage(result, channelFallback);
      }
      return result;
    } catch (error) {
      if (context.embyClient && error instanceof BindingError && Object.hasOwn(error.errors, 'wassearched')) {
        return embyTextResponse(500, `String '${query(context, 'wasSearched')}' was not recognized as a valid Boolean.`);
      }
      if (failureProperty(error, 'status') === 401) {
        const message = failureProperty(error, 'message');
        if (typeof message === 'string' && message.includes(' is not permitted to access Library ')) return new HttpResult(401, message);
      }
      throw error;
    }
  }, { abortOnDisconnect: true });
  const tvRestricted = (context: UserContext) => context.embyClient && !context.auth.IsAdministrator
    && !context.auth.IsApiKey && !context.auth.User?.Policy.EnableLiveTvAccess;
  add('GET', '/LiveTv/Info', async context => {
    const info = await liveTv.getInfo();
    return context.embyClient ? { IsEnabled: info.IsEnabled, EnabledUsers: info.EnabledUsers } : info;
  }, { policy: context => context.embyClient ? 'Default' : 'LiveTvAccess' });
  add('GET', '/LiveTv/Folder', async context => {
    if (!context.embyClient) return notFound();
    const user = await requestUser(context, { required: false, currentEmbyUser: true });
    const { view, hasChannelTags } = await library.getLiveTvView({ user, signal: context.signal,
      includeChannelTags: !tvRestricted(context) && (!user || user.Policy.IsAdministrator || user.Policy.EnableLiveTvAccess === true) });
    const folder = embyLibraryItem(view);
    return hasChannelTags && folder && typeof folder === 'object' ? { ...folder, Subviews: ['tags', 'folders'] } : folder;
  }, { abortOnDisconnect: true });
  add('GET', '/LiveTv/GuideInfo', () => liveTv.getGuideInfo(), { policy: 'LiveTvAccess' });
  add('GET', '/LiveTv/Programs/Recommended', async context => {
    const input: ControllerDtoQuery = {
      ...controllerDtoOptions(context),
      startindex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      genreids: commaGuids(context, 'genreIds'),
      enabletotalrecordcount: boolean(context, 'enableTotalRecordCount', true),
    };
    for (const name of ['isAiring', 'hasAired', 'isSeries', 'isMovie', 'isNews', 'isKids', 'isSports']) {
      input[name.toLowerCase()] = boolean(context, name);
    }
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Live TV');
    return library.queryRecommendedPrograms(input, { user, signal: context.signal });
  }, { policy: 'LiveTvAccess', abortOnDisconnect: true });
  add('GET', '/Channels', async context => {
    const input: Record<string, unknown> = {}, errors: Record<string, string[]> = {};
    let failure: BindingError | undefined;
    for (const [name, read] of [['UserId', () => guid(context, 'userId', context.auth.UserId)],
      ['StartIndex', () => integer(context, 'startIndex')], ['Limit', () => integer(context, 'limit')],
      ['SupportsLatestItems', () => boolean(context, 'supportsLatestItems')], ['SupportsMediaDeletion', () => boolean(context, 'supportsMediaDeletion')],
      ['IsFavorite', () => boolean(context, 'isFavorite')]] as const) {
      try { input[name] = read(); }
      catch (error) { if (!(error instanceof BindingError)) throw error; failure ??= error; Object.assign(errors, error.errors); }
    }
    if (failure) { failure.errors = errors; throw failure; }
    let userId = typeof input.UserId === 'string' ? input.UserId : undefined;
    if (/^0{32}$/u.test(userId ?? '')) userId = context.auth.UserId;
    if (userId && userId !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return channels.getChannels({ ...input, UserId: userId ?? '0'.repeat(32) });
  });
  add('GET', '/Channels/Features', () => channels.getAllChannelFeatures());
  add('GET', '/Channels/{channelId}/Features', context => channels.getChannelFeatures(guid(context, 'channelId')));
  registerChannelItemRoutes(add, { channels, users }, { sortNames: itemSortNames });

  const liveTvChannelPage = async (context: RouteContext, mode: 'guide' | 'channels' | 'tags' | 'prefixes') => {
    const empty = mode === 'prefixes' ? [] : { Items: [], TotalRecordCount: 0 };
    if (tvRestricted(context)) return empty;
    // These two values are bound by the controller but not forwarded by the native manager.
    nullableEnum(context, 'type', ['TV', 'Radio']); boolean(context, 'isDisliked');
    const input: ControllerDtoQuery = { ...controllerDtoOptions(context), startindex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      sortby: commaEnums(context, 'sortBy', itemSortNames).map(String),
      sortorder: [String(nullableEnum(context, 'sortOrder', ['Ascending', 'Descending']) ?? 'Ascending')],
      isfavorite: boolean(context, 'isFavorite'), likes: boolean(context, 'isLiked'),
      enablefavoritesorting: boolean(context, 'enableFavoriteSorting', false), addcurrentprogram: boolean(context, 'addCurrentProgram', true) };
    if (context.embyClient) {
      try {
        const filters = embyChannelFilters(context.query);
        Object.assign(input, filters, { enablefavoritesorting: input.enablefavoritesorting || filters.enablefavoritesorting });
      } catch (error) {
        if (error instanceof BindingError && Object.hasOwn(error.errors, 'TagIds')) return embyTextResponse(500, 'Unrecognized Guid format.');
        throw error;
      }
    } else for (const name of ['isMovie', 'isSeries', 'isNews', 'isKids', 'isSports']) input[name.toLowerCase()] = boolean(context, name);
    const user = context.embyClient ? await requestUser(context, { required: false, currentEmbyUser: true }) : await optionalRequestUser(context);
    if (context.embyClient && user && !user.Policy.IsAdministrator && !user.Policy.EnableLiveTvAccess)
      return empty;
    requireSupportedDtoFields(input, 'Live TV');
    if (mode === 'tags' || mode === 'prefixes')
      return library.queryLiveTvChannelTags(input, { user, signal: context.signal }, embyTagsPage(context), mode === 'prefixes');
    if (mode === 'guide') {
      const fields = commaEnums(context, 'programFields', controllerItemFields).filter(value => typeof value === 'string');
      requireSupportedDtoFields({ fields }, 'Live TV');
      const programs = { ...controllerDtoOptions(context), fields, ...embyGuideWindow(context.query) };
      return embyTvPage(await library.queryLiveTvGuide({ ...input, addcurrentprogram: boolean(context, 'addCurrentProgram', false) }, programs, { user, signal: context.signal }));
    }
    const result = await library.queryLiveTvChannels(input, { user, signal: context.signal });
    return context.embyClient ? embyTvPage(result) : result;
  };
  add('GET', '/LiveTv/EPG', context => context.embyClient ? liveTvChannelPage(context, 'guide') : notFound(),
    { abortOnDisconnect: true });
  add('GET', '/LiveTv/ChannelTags', context => context.embyClient ? liveTvChannelPage(context, 'tags') : notFound(),
    { abortOnDisconnect: true });
  add('GET', '/LiveTv/ChannelTags/Prefixes', context => context.embyClient ? liveTvChannelPage(context, 'prefixes') : notFound(),
    { abortOnDisconnect: true });
  add('GET', '/LiveTv/Channels', context => liveTvChannelPage(context, 'channels'),
    { abortOnDisconnect: true, policy: context => context.embyClient ? 'Default' : 'LiveTvAccess' });
  add('GET', '/LiveTv/Channels/{channelId}', async context => {
    const id = guid(context, 'channelId');
    try { return await library.getItem(id, { user: await optionalRequestUser(context), signal: context.signal }); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { policy: 'LiveTvAccess', abortOnDisconnect: true });
  add('GET', '/LiveTv/Programs', async context => {
    // The series page also asks for a schedule when the account cannot use TV.
    // No program query or library lookup is allowed for that viewer.
    if (tvRestricted(context)) return { Items: [], TotalRecordCount: 0 };
    const input: ControllerDtoQuery = { ...controllerDtoOptions(context), channelids: commaGuids(context, 'channelIds'),
      genreids: commaGuids(context, 'genreIds'), genres: pipeStringValues(context.query, 'genres'),
      startindex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      sortby: commaEnums(context, 'sortBy', itemSortNames).map(String),
      sortorder: commaEnums(context, 'sortOrder', ['Ascending', 'Descending']).map(String),
      seriestimerid: query(context, 'seriesTimerId'), libraryseriesid: guid(context, 'librarySeriesId'),
      enabletotalrecordcount: boolean(context, 'enableTotalRecordCount', true) };
    for (const name of ['isAiring', 'hasAired', 'isSeries', 'isMovie', 'isNews', 'isKids', 'isSports']) input[name.toLowerCase()] = boolean(context, name);
    for (const name of ['minStartDate', 'maxStartDate', 'minEndDate', 'maxEndDate']) input[name.toLowerCase()] = dateTime(context, name, { repositoryUtc: true });
    requireSupportedDtoFields(input, 'Live TV');
    const result = await library.queryLiveTvPrograms(input, { user: await optionalRequestUser(context), signal: context.signal });
    return context.embyClient ? embyTvPage(result) : result;
  }, { abortOnDisconnect: true, policy: context => context.embyClient ? 'Default' : 'LiveTvAccess' });
  add('POST', '/LiveTv/Programs', async context => {
    if (tvRestricted(context)) return { Items: [], TotalRecordCount: 0 };
    const input = context.body;
    if (input.userid && !context.auth.IsAdministrator && !context.auth.IsApiKey
      && input.userid.replaceAll('-', '').toLowerCase() !== context.auth.UserId?.replaceAll('-', '').toLowerCase()) {
      throw httpError(403, 'Forbidden');
    }
    const effectiveUserId = input.userid ?? (!context.auth.IsAdministrator && !context.auth.IsApiKey ? context.auth.UserId : null);
    requireSupportedDtoFields({ fields: input.fields ?? [] }, 'Live TV');
    const result = await library.queryLiveTvPrograms(input, { user: effectiveUserId ? await users.getUser(effectiveUserId) : null, signal: context.signal });
    return context.embyClient ? embyTvPage(result) : result;
  }, { abortOnDisconnect: true, policy: context => context.embyClient ? 'Default' : 'LiveTvAccess',
    ...programsBodyBinding({ sortNames: itemSortNames, fields: controllerItemFields, imageTypes: itemImageTypes }) });
  add('GET', '/LiveTv/Programs/{programId}', async context => {
    if (!clrTrim(context.params.programId)) throw new BindingError('programId', 'The programId field is required.');
    return await library.getLiveTvProgram(context.params.programId, { user: await optionalRequestUser(context), signal: context.signal }) ?? notFound();
  }, { policy: 'LiveTvAccess', abortOnDisconnect: true });
  add('GET', '/Shows/Upcoming', async context => {
    const input = {
      ...controllerDtoOptions(context),
      parentid: guid(context, 'parentId'),
      startindex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'),
    };
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input);
    return library.queryUpcomingEpisodes(input, { user, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Shows/Missing', async context => {
    if (!context.embyClient) return notFound();
    const user = await requestUser(context, { currentEmbyUser: true });
    const specials = boolean(context, 'includeSpecials', false);
    const upcoming = boolean(context, 'includeUnaired', false);
    const count = boolean(context, 'enableTotalRecordCount', true);
    // The dialog always lists missing episodes. It is independent of the
    // normal episode browser's preferences and never expands playable queues.
    const fixed = new Set(['includeitemtypes', 'recursive', 'ismissing', 'locationtypes', 'excludelocationtypes',
      'mediatypes', 'collapseboxsetitems', 'filters', 'adjacentto', 'ids']);
    if (!upcoming) fixed.add('isunaired');
    const input = bindItemCollections(context, publicItemQueryEntries(context.query)
      .filter(([name]) => !fixed.has(name.toLowerCase())));
    input.set('IncludeItemTypes', 'Episode');
    input.set('Recursive', 'true');
    input.set('IsMissing', 'true');
    input.set('CollapseBoxSetItems', 'false');
    if (!specials) input.set('IsSpecialEpisode', 'false');
    if (!upcoming) input.set('IsUnaired', 'false');
    if (![...input.keys()].some(name => name.toLowerCase() === 'sortby'))
      input.set('SortBy', 'SeriesSortName,ParentIndexNumber,IndexNumber,SortName');
    const result = await library.queryItems(input, { user, embyClient: true, signal: context.signal });
    delete result.StartIndex;
    if (!count) result.TotalRecordCount = 0;
    return embyLibraryPage(result);
  }, { abortOnDisconnect: true });
  const continuation = async (context: RouteContext, kind: 'series' | 'album') => {
    const id = guid(context, kind === 'series' ? 'seriesId' : 'albumId');
    const input = { ...controllerDtoOptions(context), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit') };
    const count = boolean(context, 'enableTotalRecordCount', true);
    const user = await requestUser(context, { currentEmbyUser: true });
    requireSupportedDtoFields(input);
    const result = await library.queryEmbyContinuation(kind, id, input, { user, signal: context.signal });
    if (!result) return embyTextResponse(500, 'The method or operation is not implemented.');
    if (!count) result.TotalRecordCount = 0;
    return embyLibraryPage(result);
  };
  add('GET', '/AudioBooks/NextUp', context => context.embyClient ? continuation(context, 'album') : notFound(),
    { abortOnDisconnect: true });
  add('GET', '/Shows/NextUp', async context => {
    if (context.embyClient) {
      if (query(context, 'seriesId') || !boolean(context, 'legacyNextUp', false)) return continuation(context, 'series');
      const user = await requestUser(context, { currentEmbyUser: true });
      const filters = bindItemCollections(context, publicItemQueryEntries(context.query, { resumeItems: true }));
      for (const name of [...filters.keys()]) {
        if (['includeitemtypes', 'mediatypes'].includes(name.toLowerCase())) filters.delete(name);
      }
      filters.set('IncludeItemTypes', 'Episode');
      filters.set('MediaTypes', 'Video');
      const result = await library.queryResumeItems(filters, { user, activeItemIds: [],
        emby: { includeNextUp: true, signal: context.signal } });
      delete result.StartIndex;
      if (!boolean(context, 'enableTotalRecordCount', true)) result.TotalRecordCount = 0;
      return embyLibraryPage(result);
    }
    const input = {
      ...controllerDtoOptions(context),
      seriesId: guid(context, 'seriesId'),
      parentId: guid(context, 'parentId'),
      startIndex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'),
      nextUpDateCutoff: dateTime(context, 'nextUpDateCutoff'),
      enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true),
      enableResumable: boolean(context, 'enableResumable', true),
      enableRewatching: boolean(context, 'enableRewatching', false),
    };
    const user = await requestUser(context);
    requireSupportedDtoFields(input);
    return library.queryNextUpEpisodes(input, { user, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Shows/{seriesId}/Episodes', async context => {
    const input = {
      ...controllerDtoOptions(context),
      seriesId: guid(context, 'seriesId'),
      seasonId: guid(context, 'seasonId'),
      season: integer(context, 'season'),
      isMissing: boolean(context, 'isMissing'),
      adjacentTo: guid(context, 'adjacentTo'),
      startItemId: guid(context, 'startItemId'),
      startIndex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'),
      sortBy: nullableEnum(context, 'sortBy', itemSortNames),
    };
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input);
    try {
      return await library.querySeriesEpisodes(input, { user, isApiKey: context.auth.IsApiKey, signal: context.signal });
    } catch (error) {
      if (failureProperty(error, 'showsNotFound')) return new HttpResult(404, failureProperty(error, 'message'));
      throw error;
    }
  }, { abortOnDisconnect: true });
  add('GET', '/Shows/{seriesId}/Seasons', async context => {
    const input = {
      ...controllerDtoOptions(context),
      seriesId: guid(context, 'seriesId'),
      isSpecialSeason: boolean(context, 'isSpecialSeason'),
      isMissing: boolean(context, 'isMissing'),
      adjacentTo: guid(context, 'adjacentTo'),
    };
    const user = await optionalRequestUser(context);
    try {
      return await library.querySeriesSeasons(input, { user, signal: context.signal,
        beforeProjection: () => requireSupportedDtoFields(input) });
    } catch (error) {
      if (failureProperty(error, 'showsNotFound')) return new HttpResult(404);
      throw error;
    }
  }, { abortOnDisconnect: true });
  add('GET', ['/Artists/{itemId}/Similar', '/Items/{itemId}/Similar', '/Albums/{itemId}/Similar',
    '/Shows/{itemId}/Similar', '/Movies/{itemId}/Similar', '/Trailers/{itemId}/Similar'], async context => {
    const input = {
      ...controllerDtoOptions(context),
      itemId: guid(context, 'itemId'),
      excludeArtistIds: commaGuids(context, 'excludeArtistIds'),
      limit: integer(context, 'limit'),
    };
    try {
      context.signal.throwIfAborted();
      const user = await optionalRequestUser(context);
      context.signal.throwIfAborted();
      const result = await library.querySimilarItems(input, { user, ...(context.embyClient && { embyClient: true }),
        signal: context.signal,
        beforeProjection: () => requireSupportedDtoFields(input) });
      if (!context.embyClient || !result || typeof result !== 'object' || !('Items' in result)) return result;
      return embyLibraryPage({ Items: result.Items, TotalRecordCount: boolean(context, 'enableTotalRecordCount', true)
        ? failureProperty(result, 'TotalRecordCount') : 0 });
    } catch (error) {
      if (failureProperty(error, 'showsNotFound')) return new HttpResult(404);
      throw error;
    }
  }, { abortOnDisconnect: true });
  const instantMix = async (context: RouteContext, { genreName, queryId = false, playlistOnly = false }:
    { genreName?: string; queryId?: boolean; playlistOnly?: boolean } = {}) => {
    if (queryId && query(context, 'id') === '') throw new BindingError('id', "The value '' is invalid.");
    const input = {
      ...controllerDtoOptions(context), limit: integer(context, 'limit'),
      ...(genreName === undefined ? { itemId: guid(context, queryId ? 'id' : 'itemId') } : { genreName }),
    };
    if (queryId && (!('itemId' in input) || input.itemId === undefined)) throw new BindingError('id', 'The id field is required.');
    const user = await optionalRequestUser(context);
    try { return await library.queryInstantMix(input, { user, playlistOnly, signal: context.signal,
      beforeProjection: () => requireSupportedDtoFields(input, 'InstantMix') }); }
    catch (error) { if (failureProperty(error, 'instantMixNotFound')) return notFound(); throw error; }
  };
  add('GET', ['/Songs/{itemId}/InstantMix', '/Albums/{itemId}/InstantMix',
    '/Artists/{itemId}/InstantMix', '/Items/{itemId}/InstantMix'], context => instantMix(context), { abortOnDisconnect: true });
  add('GET', '/Playlists/{itemId}/InstantMix', context => instantMix(context, { playlistOnly: true }), { abortOnDisconnect: true });
  add('GET', '/MusicGenres/{name}/InstantMix', context => instantMix(context, {
    genreName: requireMember(context.params, 'name'),
  }), { abortOnDisconnect: true });
  add('GET', ['/Artists/InstantMix', '/MusicGenres/InstantMix'], context => instantMix(context, { queryId: true }), { abortOnDisconnect: true });
  add('GET', '/Items/Filters', async context => {
    const input = {
      parentId: guid(context, 'parentId'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      mediaTypes: commaEnums(context, 'mediaTypes', mediaTypes).map(String),
    };
    return library.queryItemFilters(input, { user: await optionalRequestUser(context), legacy: true, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Items/Filters2', async context => {
    const input: Record<string, unknown> = {
      parentId: guid(context, 'parentId'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      recursive: boolean(context, 'recursive'),
    };
    for (const name of ['isAiring', 'isMovie', 'isSports', 'isKids', 'isNews', 'isSeries']) {
      input[name] = boolean(context, name);
    }
    return library.queryItemFilters(input, { user: await optionalRequestUser(context), signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Studios', async context => {
    const input = {
      ...controllerDtoOptions(context),
      ...(context.embyClient ? { namedQuery: choiceIds(context) } : {}),
      parentId: guid(context, 'parentId'),
      startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      includeItemTypes: choiceMediaTypes(context, 'Studio'),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds).map(String),
      isFavorite: boolean(context, 'isFavorite'), searchTerm: query(context, 'searchTerm'),
      nameStartsWith: query(context, 'nameStartsWith'),
      nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'), nameLessThan: query(context, 'nameLessThan'),
      enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true),
    };
    if (!context.embyClient && input.includeItemTypes.length && !input.fields.includes('ItemCounts')) input.fields.push('ItemCounts');
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Studios', ['ItemCounts']);
    const result = await library.queryNamedItems('Studio', input, { user, signal: context.signal });
    return context.embyClient ? embyNamedPage(result) : result;
  }, { abortOnDisconnect: true });
  add('GET', '/Studios/{name}', async context => library.getStudioDto(namedDetailName(context, 'name'),
    { user: await optionalRequestUser(context) }));
  add('GET', '/Persons', async context => {
    const input: PeopleQuery = {
      ...controllerDtoOptions(context), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      searchTerm: query(context, 'searchTerm'), nameStartsWith: query(context, 'nameStartsWith'),
      nameLessThan: query(context, 'nameLessThan'), nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'),
      personTypes: commaStringValues(context.query, 'personTypes'), excludePersonTypes: commaStringValues(context.query, 'excludePersonTypes'),
      parentId: guid(context, 'parentId'), appearsInItemId: guid(context, 'appearsInItemId'),
    };
    const favorite = commaEnums(context, 'filters', itemFilterNames).includes('IsFavorite');
    input.isFavorite = boolean(context, 'isFavorite', favorite ? true : undefined);
    requireSupportedDtoFields(input, 'Persons', ['ItemCounts']);
    return library.queryPeople(input, { user: await optionalRequestUser(context), signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Persons/{name}', async context => await library.getNamedItemDto('Person', namedDetailName(context, 'name'),
    { user: await optionalRequestUser(context) }) ?? notFound());
  const namedList = async (context: RouteContext, kind: string, { artist = false, albumArtists = false, autoMusicGenre = false,
    prefixes = false } = {}) => {
    const input: ControllerDtoQuery & { includeItemTypes: string[]; namedQuery?: object } = {
      ...controllerDtoOptions(context, { userData: artist || context.embyClient }),
      parentId: guid(context, 'parentId'), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      includeItemTypes: artist && !context.embyClient ? commaEnums(context, 'includeItemTypes', itemKinds).map(String) : choiceMediaTypes(context, kind),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds).map(String),
      isFavorite: boolean(context, 'isFavorite'), searchTerm: query(context, 'searchTerm'),
      nameStartsWith: query(context, 'nameStartsWith'), nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'),
      nameLessThan: query(context, 'nameLessThan'), enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true),
    };
    const allowed = new Set(['sortby', 'sortorder', ...(artist ? ['mincommunityrating', 'genres', 'genreids',
      'officialratings', 'tags', 'person', 'personids', 'persontypes', 'studios', 'studioids'] : [])]);
    try {
      const filterQuery = new URLSearchParams([...context.query].filter(([key]) => allowed.has(key.toLowerCase())));
      const namedQuery: ReturnType<typeof parseQuery> & { mediatypes?: string[] } = parseQuery(filterQuery, { allowNegativePaging: true });
      if (context.embyClient && !artist) Object.assign(namedQuery, choiceIds(context));
      input.namedQuery = namedQuery;
      if (artist) {
        const filters = commaEnums(context, 'filters', itemFilterNames).map(String)
          .filter(name => name && itemFilterNames.includes(name));
        Object.assign(namedQuery, parseQuery({ filters }, { allowNegativePaging: true }));
        namedQuery.mediatypes = commaEnums(context, 'mediaTypes', mediaTypes).map(String);
        namedQuery.years = commaInt32Values(context.query, 'years');
      }
    } catch (error) {
      if (error instanceof BindingError) throw error;
      if (failureProperty(error, 'status') === 400) throw httpError(400, 'Error processing request.');
      throw error;
    }
    if ((!context.embyClient || artist) && input.includeItemTypes.length && !input.fields.includes('ItemCounts')) input.fields.push('ItemCounts');
    const user = context.embyClient ? await requestUser(context, { required: false, currentEmbyUser: true }) : await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Named items', ['ItemCounts']);
    const roles = context.embyClient && artist ? commaStringValues(context.query, 'artistType').map(role => role.toLowerCase()) : [];
    const itemValueTypes = albumArtists ? [1] : !roles.length ? [0]
      : ['artist', 'albumartist'].flatMap((role, type) => roles.includes(role) || roles.includes('all') ? [type] : []);
    const options = { user, autoMusicGenre, signal: context.signal, ...(artist ? { itemValueTypes } : {}) };
    if (prefixes) return library.queryNamedPrefixes(kind, input, options);
    const result = await library.queryNamedItems(kind, input, options);
    return context.embyClient && !artist ? embyNamedPage(result) : result;
  };
  add('GET', '/Genres', context => namedList(context, 'Genre', { autoMusicGenre: true }), { abortOnDisconnect: true });
  add('GET', '/MusicGenres', context => namedList(context, 'MusicGenre'), { abortOnDisconnect: true });
  add('GET', '/Artists', context => namedList(context, 'MusicArtist', { artist: true }), { abortOnDisconnect: true });
  add('GET', '/Artists/AlbumArtists', context => namedList(context, 'MusicArtist', { artist: true, albumArtists: true }),
    { abortOnDisconnect: true });
  for (const [route, kind] of [['Genres', 'Genre'], ['MusicGenres', 'MusicGenre'], ['Artists', 'MusicArtist']]) {
    add('GET', `/${route}/{name}`, async context => {
      if (context.embyClient && kind === 'MusicArtist' && context.params.name?.toLowerCase() === 'prefixes')
        return namedList(context, kind, { artist: true, prefixes: true });
      return await library.getNamedItemDto(kind, namedDetailName(context, ['Genre', 'MusicGenre'].includes(kind) ? 'genreName' : 'name'),
        { user: await optionalRequestUser(context) }) ?? notFound();
    }, { abortOnDisconnect: true });
  }
  add('GET', ['/Items/Latest', '/Users/{userId}/Items/Latest'], async context => {
    const input = {
      ...controllerDtoOptions(context),
      parentId: guid(context, 'parentId'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      isPlayed: boolean(context, 'isPlayed'),
      limit: integer(context, 'limit', 20),
      groupItems: boolean(context, 'groupItems', true),
    };
    const user = await requestUser(context);
    requireSupportedDtoFields(input, 'Latest media');
    return library.queryLatestItems(input, { user, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', ['/UserItems/Resume', '/Users/{userId}/Items/Resume'], async context => {
    const user = await requestUser(context, { currentEmbyUser: true });
    const excludeActiveSessions = boolean(context, 'excludeActiveSessions', false);
    if (context.embyClient && !excludeActiveSessions && query(context, 'parentId')) {
      const type = query(context, 'includeItemTypes')?.toLowerCase();
      const media = query(context, 'mediaTypes')?.toLowerCase();
      const kind = (type === 'audio' || !type && media === 'audio') && (!media || media === 'audio') ? 'album'
        : (type === 'episode' || !type && media === 'video') && (!media || media === 'video') ? 'series' : undefined;
      if (kind) {
        const input = { ...controllerDtoOptions(context), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit') };
        requireSupportedDtoFields(input);
        const page = await library.queryEmbyContinuation(kind, guid(context, 'parentId'), input,
          { user, signal: context.signal, scopedResume: true, partialOnly: kind === 'series' && !boolean(context, 'includeNextUp', true) });
        if (page) {
          if (boolean(context, 'enableTotalRecordCount') === false) page.TotalRecordCount = 0;
          return embyLibraryPage(page);
        }
      }
    }
    let activeItemIds: unknown[] = [];
    if (excludeActiveSessions) {
      const target = String(user.Id).replaceAll('-', '').toLowerCase();
      activeItemIds = (await sessions.getSessions(context.auth))
        .filter(session => String(session.UserId ?? '').replaceAll('-', '').toLowerCase() === target)
        .map(session => {
          const item = session.NowPlayingItem;
          return item != null && typeof item === 'object' && 'Id' in item ? item.Id : undefined;
        }).filter(Boolean);
    }
    const resumeQuery = bindItemCollections(context, publicItemQueryEntries(context.query, { resumeItems: true }));
    const result = await library.queryResumeItems(resumeQuery, { user, activeItemIds, signal: context.signal,
      ...(context.embyClient && { emby: { includeNextUp: boolean(context, 'includeNextUp', true), signal: context.signal } }) });
    if (!context.embyClient) return result;
    delete result.StartIndex;
    if (boolean(context, 'enableTotalRecordCount') === false) result.TotalRecordCount = 0;
    return embyLibraryPage(result);
  }, { abortOnDisconnect: true });
  add('GET', ['/UserViews', '/Users/{userId}/Views'], async context => {
    const query = { includeHidden: boolean(context, 'includeHidden', false),
      includeExternalContent: boolean(context, 'includeExternalContent'), presetViews: bindUserViewPresets(context.query) };
    const user = await requestUser(context);
    // Shutdown may have started during authentication or the user lookup.
    // Only views already admitted by the library can still use its providers.
    if (context.signal.aborted) return new HttpResult(503);
    const page = await library.getViews(query, { user, signal: context.signal, ...(context.embyClient && { embyClient: true }) });
    return context.embyClient ? embyLibraryPage(page) : page;
  }, { abortOnDisconnect: true });
  add('GET', ['/UserViews/GroupingOptions', '/Users/{userId}/GroupingOptions'], async context => {
    const userId = optionalRequestUserId(context);
    if (!userId || /^0{32}$/.test(userId)) throw httpError(400, 'Error processing request.');
    const user = await users.getUser(userId);
    return user ? library.getViewGroupingOptions(user, context.signal) : notFound();
  }, { abortOnDisconnect: true });
  add('GET', ['/Items/Root', '/Users/{userId}/Items/Root'], async context =>
    library.getRoot({ user: await requestUser(context), signal: context.signal }), { abortOnDisconnect: true });
  add('GET', '/Items/{itemId}/Ancestors', async context => {
    try { return await library.getAncestors(guid(context, 'itemId'), { user: await optionalRequestUser(context), signal: context.signal,
      ...(context.embyClient && { embyClient: true }) }); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { abortOnDisconnect: true });
  add('GET', '/Items/Counts', async context => {
    if (context.embyClient) return library.queryItemCounts({}, {
      user: await requestUser(context, { required: false, currentEmbyUser: true }), embyClient: true, signal: context.signal,
    });
    const isFavorite = boolean(context, 'isFavorite');
    return library.queryItemCounts({ isFavorite }, { user: await optionalRequestUser(context), signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Search/Hints', async context => {
    const searchTerm = query(context, 'searchTerm');
    if (!searchTerm || !clrTrim(searchTerm)) throw new BindingError('searchTerm', 'The searchTerm field is required.');
    const input: Record<string, unknown> = { searchTerm, parentId: guid(context, 'parentId'), startIndex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'), includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds), mediaTypes: commaEnums(context, 'mediaTypes', mediaTypes) };
    for (const flag of ['isMovie', 'isSeries', 'isNews', 'isKids', 'isSports']) input[flag] = boolean(context, flag);
    for (const flag of ['includePeople', 'includeMedia', 'includeGenres', 'includeStudios', 'includeArtists']) {
      if (query(context, flag) === '') throw new BindingError(flag, "The value '' is invalid.");
      input[flag] = boolean(context, flag, true);
    }
    return library.querySearchHints(input, { user: await optionalRequestUser(context), signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Movies/Recommendations', async context => {
    const input = {
      fields: commaEnums(context, 'fields', controllerItemFields).filter(value => typeof value === 'string'),
      parentId: guid(context, 'parentId'), categoryLimit: integer(context, 'categoryLimit', 5), itemLimit: integer(context, 'itemLimit', 8),
    };
    requireSupportedDtoFields(input, 'Movie recommendations');
    return library.queryMovieRecommendations(input, { user: await optionalRequestUser(context), signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', ['/Items/{itemId}', '/Users/{userId}/Items/{itemId}'], async context => {
    try {
      if (context.embyClient && !context.params.userId && context.params.itemId?.toLowerCase() === 'prefixes') {
        const kinds = commaStringValues(context.query, 'includeItemTypes');
        const kind = kinds.length === 1 ? kinds[0].toLowerCase() : undefined;
        const named = ['MusicArtist', 'MusicGenre', 'Genre', 'Studio'].find(name => name.toLowerCase() === kind);
        if (named) return namedList(context, named, { artist: named === 'MusicArtist', autoMusicGenre: named === 'Genre', prefixes: true });
        return library.queryItemPrefixes(itemQuery(context), {
          user: await requestUser(context, { required: false, currentEmbyUser: true }), isApiKey: context.auth.IsApiKey, signal: context.signal,
        }, kind === 'tag' ? embyTagsPage(context) : undefined);
      }
      const itemId = guid(context, 'itemId'), user = await requestUser(context, { required: false });
      if (!user) throw httpError(400, 'Error processing request.');
      const { signal } = context;
      signal.throwIfAborted();
      if (/^0{32}$/.test(itemId ?? '')) return await library.getRoot({ user, signal });
      const options = { user, signal, ...(context.embyClient ? { embyClient: true } : {}) };
      const item = await library.getItemRecord(itemId, options);
      signal.throwIfAborted();
      await refreshItemDetail(item, { metadata, signal, clock: library.clock, onError });
      signal.throwIfAborted();
      const dto = await library.getItem(itemId, options);
      signal.throwIfAborted();
      if (context.embyClient && context.auth.IsAdministrator && services.liveTvManagement && itemId &&
        failureProperty(dto, 'Type') === 'TvChannel' &&
        commaStringValues(context.query, 'Fields').some(field => field.toLowerCase() === 'channelmappinginfo')) {
        const { providerIds: _providers, ...assignment } = await services.liveTvManagement.detail(itemId, signal);
        if (dto && typeof dto === 'object') Object.assign(dto, assignment);
      }
      return context.embyClient ? await embyItemDetail(dto, services.mediaSegments, user, signal) : dto;
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { abortOnDisconnect: true });
  add('GET', ['/Items/{itemId}/Intros', '/Users/{userId}/Items/{itemId}/Intros'], async context => {
    try {
      const itemId = guid(context, 'itemId');
      const user = await requestUser(context, { required: false });
      if (!user) throw httpError(400, 'Error processing request.');
      return await library.getIntros(itemId, { user });
    }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  });
  add('GET', '/Videos/{itemId}/AdditionalParts', async context => {
    const itemId = guid(context, 'itemId');
    let userId = guid(context, 'userId', context.auth.UserId);
    if (/^0{32}$/.test(userId ?? '')) userId = context.auth.UserId;
    const user = await optionalRequestUser(context);
    try { return await library.getAdditionalParts(itemId, { user, userRoot: Boolean(userId && !/^0{32}$/.test(userId)) }); }
    catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  });
  for (const [endpoint, method] of [['LocalTrailers', 'getLocalTrailers'], ['SpecialFeatures', 'getSpecialFeatures']] as const) {
    add('GET', [`/Items/{itemId}/${endpoint}`, `/Users/{userId}/Items/{itemId}/${endpoint}`], async context => {
      const itemId = guid(context, 'itemId');
      const userId = optionalRequestUserId(context);
      // Both actions require a real user selector even for an API key.
      if (!userId || /^0{32}$/.test(userId)) throw httpError(400, 'Error processing request.');
      const user = await users.getUser(userId);
      try { return await library[method](itemId, { user, ...(context.embyClient && { embyClient: true }) }); }
      catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
    });
  }
  for (const [endpoint, kind] of [['ThemeSongs', 'songs'], ['ThemeVideos', 'videos'], ['ThemeMedia', 'all']] as const) {
    add('GET', `/Items/{itemId}/${endpoint}`, async context => {
      const itemId = guid(context, 'itemId');
      let userId = guid(context, 'userId', context.auth.UserId);
      if (/^0{32}$/.test(userId ?? '')) userId = context.auth.UserId;
      const user = await optionalRequestUser(context);
      try {
        const page = await library.getThemeMedia(itemId, { kind, user, userRoot: Boolean(userId && !/^0{32}$/.test(userId)),
          ...(context.embyClient && { embyClient: true, ...(kind === 'all' && {
            enableThemeSongs: boolean(context, 'enableThemeSongs', true),
            enableThemeVideos: boolean(context, 'enableThemeVideos', true),
          }) }),
          inheritFromParent: boolean(context, 'inheritFromParent', false),
          sortBy: commaEnums(context, 'sortBy', itemSortNames).map(String),
          sortOrder: commaEnums(context, 'sortOrder', ['Ascending', 'Descending']).map(String) });
        return context.embyClient ? embyThemeMedia(page) : page;
      } catch (error) {
        if (failureProperty(error, 'status') !== 404) throw error;
        // Emby Web announces task details to its theme player as a media item.
        // Prefer actual media and keep task discovery behind dashboard access.
        if (kind === 'all' && context.embyClient && context.auth.IsAdministrator && itemId && services.tasks?.has(itemId)) {
          const empty = { OwnerId: 0, Items: [], TotalRecordCount: 0 };
          return { ThemeSongsResult: empty, ThemeVideosResult: empty, SoundtrackSongsResult: empty };
        }
        return notFound();
      }
    });
  }
  const albumUserData = async (itemId: string, user: UserSnapshot, notify: boolean) => {
    const data = failureProperty(await library.getItem(itemId, { user, embyClient: true }), 'UserData');
    if (!data) throw httpError(404, 'Item not found.');
    if (notify) {
      try {
        await sessions.sendMessageToUserSessions([user.Id], 'UserDataChanged',
          { UserId: guidValue(user.Id, 'userId'), UserDataList: [data] }, { embyOnly: true });
      } catch (error) { onError?.(error); }
    }
    return data;
  };
  const preference = async (context: UserContext, change: SpokenPreference) => {
    const user = await requestUser(context), itemId = guid(context, 'itemId', '');
    if (context.embyClient && await library.updateEmbyAlbumPreference(itemId, user, change)) {
      return albumUserData(itemId, user, true);
    }
    return 'favorite' in change ? userData.setFavorite(user.Id, itemId, change.favorite)
      : userData.setLikes(user.Id, itemId, change.likes);
  };
  const userDataPaths = ['/UserItems/{itemId}/UserData', '/Users/{userId}/Items/{itemId}/UserData'] as const;
  const itemUserData = async (context: UserContext, method: 'GET' | 'POST', run: (userId: string, itemId: string) => unknown) => {
    try {
      const user = await requestUser(context);
      if (!context.auth.IsAdministrator && !user.EnableUserPreferenceAccess) throw new HttpResult(403,
        `User is not allowed to ${method === 'GET' ? 'view' : 'update'} this item user data.`);
      const itemId = guid(context, 'itemId', '');
      if (context.embyClient && method === 'GET') {
        const record = await library.getItemRecord(itemId, { user, embyClient: true });
        if (guidValue(record.Id, 'itemId') !== itemId) return await albumUserData(itemId, user, false);
      }
      return await run(user.Id, itemId);
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  };
  add('GET', userDataPaths, context => itemUserData(context, 'GET', (userId, itemId) => userData.get(userId, itemId)),
    { body: false, bindBody: bindUserDataBody, bodyParameter: 'userDataDto' });
  add('POST', userDataPaths, context => itemUserData(context, 'POST', (userId, itemId) => userData.update(userId, itemId, context.body)),
    { body: true, bindBody: bindUserDataBody, bodyParameter: 'userDataDto' });
  for (const [method, embyDelete] of [['POST', false], ['DELETE', false], ['POST', true]] as const) {
    const set = method === 'POST' && !embyDelete;
    const paths = (kind: 'FavoriteItems' | 'PlayedItems') => embyDelete ? [`/Users/{userId}/${kind}/{itemId}/Delete`]
      : [`/User${kind}/{itemId}`, `/Users/{userId}/${kind}/{itemId}`];
    add(method, paths('FavoriteItems'), context => preference(context, { favorite: set }));
    add(method, paths('PlayedItems'), async context => {
      const datePlayed = set ? parsePlayedDate(context.query) : undefined;
      const user = await requestUser(context);
      const itemId = guid(context, 'itemId', '');
      const record = await library.getItemRecord(itemId, { user, ...(context.embyClient && { embyClient: true }) });
      const spokenAlbum = context.embyClient && guidValue(record.Id, 'itemId') !== itemId;
      const additionalUsers = await sessions.logPlayedActivity({ ...context.auth, User: user, UserId: guidValue(user.Id, 'userId') },
        context.remoteEndPoint);
      if (spokenAlbum) {
        const update = async (viewer: UserSnapshot, isCurrentViewer?: () => boolean) => {
          const item = await library.getItemRecord(itemId, { user: viewer, embyClient: true });
          if (isCurrentViewer && !isCurrentViewer()) return;
          if (item.Id !== record.Id) throw httpError(404, 'Item not found.');
          await userData.setPlayed(viewer.Id, item.Id, set, { datePlayed, spokenAlbum: true, isCurrentViewer });
          if (isCurrentViewer && !isCurrentViewer()) return;
          return albumUserData(itemId, viewer, true);
        };
        const result = await update(user);
        for (const { UserId, isCurrentViewer } of additionalUsers) {
          if (!isCurrentViewer()) continue;
          const viewer = await users.getUser(UserId);
          if (viewer && isCurrentViewer()) await update(viewer, isCurrentViewer);
        }
        return result;
      }
      const dto = await userData.setPlayed(user.Id, itemId, set, { datePlayed });
      for (const { UserId, isCurrentViewer } of additionalUsers) {
        if (isCurrentViewer()) await userData.setPlayed(UserId, itemId, set, { datePlayed, isCurrentViewer });
      }
      return dto;
    });
    add(method, embyDelete ? ['/Users/{userId}/Items/{itemId}/Rating/Delete'] : ['/UserItems/{itemId}/Rating', '/Users/{userId}/Items/{itemId}/Rating'],
      context => preference(context, { likes: set ? boolean(context, 'likes', null) : null }));
  }

  add('GET', '/Sessions', async context => {
    const options = bindSessionsQuery(context);
    let { controllableByUserId } = options;
    if (controllableByUserId && /^0{32}$/.test(controllableByUserId)) controllableByUserId = context.auth.UserId;
    if (controllableByUserId && controllableByUserId !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    const rows = await sessions.getSessions(context.auth, { ...options, controllableByUserId });
    return rows.map(row => playerSession(row, context.embyClient));
  });
  add('GET', '/Sessions/PlayQueue', async context => {
    if (!context.embyClient) return notFound();
    const empty = { Items: [], TotalRecordCount: 0 };
    const id = query(context, 'Id');
    const target = await readPlayerQueue(sessions, context.auth, id);
    if (!target?.entries.length || !context.auth.User) return empty;
    // The Web player expects the full ordered list, including repeats.
    // Project the caller's visible catalog and preferences. Never return
    // paths, streams, or the receiver's private per-user data.
    const fields = 'DateCreated,CanDelete,CanDownload,DisplayPreferencesId,Etag,ExternalUrls,ParentId,ProviderIds,SortName,Taglines,RemoteTrailers';
    const result = await library.queryItems(new URLSearchParams({ fields,
      ids: target.entries.map(entry => entry.id).join(','), collapseBoxSetItems: 'false' }), {
      user: context.auth.User, embyClient: true, sessionQueue: target.entries, signal: context.signal,
    });
    const viewer = await users.getUser(context.auth.User.Id);
    if (!viewer || !isDeepStrictEqual(viewer.Policy, context.auth.User.Policy)) return empty;
    const latest = await readPlayerQueue(sessions, context.auth, id);
    if (!isDeepStrictEqual(latest, target)) return empty;
    if (result.TotalRecordCount !== target.entries.length) {
      return embyTextResponse(500, 'Object reference not set to an instance of an object.');
    }
    delete result.StartIndex;
    return embyLibraryPage(result);
  }, { abortOnDisconnect: true });
  add('POST', '/Sessions/Capabilities/Full', async context => {
    const currentId = await currentSession(context);
    const requestedId = query(context, 'id');
    await sessions.reportCapabilities(requestedId?.trim() ? requestedId : currentId, context.body, { controllingSessionId: currentId, embyClient: context.embyClient });
    return noContent();
  }, { body: true, bindBody: validateClientCapabilitiesDto });
  add('POST', '/Sessions/Capabilities', async context => {
    const currentId = await currentSession(context);
    const requestedId = query(context, 'id');
    const list = (name: string, names: readonly string[]) => context.embyClient ? query(context, name)?.split(',').filter(Boolean) ?? [] : commaEnums(context, name, names);
    await sessions.reportCapabilities(requestedId?.trim() ? requestedId : currentId, { PlayableMediaTypes: list('playableMediaTypes', mediaTypes),
      SupportedCommands: list('supportedCommands', generalCommands), SupportsMediaControl: boolean(context, 'supportsMediaControl', false),
      SupportsPersistentIdentifier: boolean(context, 'supportsPersistentIdentifier', true) }, { controllingSessionId: currentId, embyClient: context.embyClient });
    return noContent();
  });
  add('POST', '/Sessions/Logout', async context => { await authentication.logout(context.auth.Token); return noContent(); });
  const viewerPath = '/Sessions/{sessionId}/User/{userId}';
  add('GET', viewerPath, async context => {
    if (context.embyClient) return notFound();
    const snapshot = await sessions.getSessionUserSnapshot(context.params.sessionId, guid(context, 'userId', ''),
      { controllingSessionId: await currentSession(context) });
    return resourceSnapshot(context.request, 'session-viewer', snapshot.value, [context.auth.Token, snapshot.revision]);
  });
  for (const [method, action] of [['POST', 'addUser'], ['DELETE', 'removeUser']] as const) add(method, viewerPath, async context => {
    const { headers } = context.request;
    const reviewed = !context.embyClient && (headers['if-match'] !== undefined || headers['if-none-match'] !== undefined);
    await sessions[action](context.params.sessionId, guid(context, 'userId', ''), { controllingSessionId: await currentSession(context),
      check: reviewed ? revision => checkResourceRevision(context.request, 'session-viewer', [context.auth.Token, revision], false) : undefined });
    return noContent();
  });
  for (const [suffix, method] of [['', 'playbackStart'], ['/Progress', 'playbackProgress'], ['/Stopped', 'playbackStopped']] as const) {
    add('POST', `/Sessions/Playing${suffix}`, async context => {
      const playSessionId = member(context.body, 'PlaySessionId');
      if (method === 'playbackStopped' && typeof playSessionId === 'string' && playSessionId.trim()) {
        await hls?.stop(context.auth.DeviceId, playSessionId, playbackJobOwner(context));
      }
      if (context.embyClient && method !== 'playbackStopped') {
        const report = embyPlaybackReport(context.body);
        await sessions[method](await currentSession(context), report, {
          queuePosition: embyQueuePosition(context.body), reportedRunTimeTicks: embyPlaybackDuration(context.body),
        });
      } else await sessions[method](await currentSession(context), context.body);
      return noContent();
    }, { body: true });
  }
}
