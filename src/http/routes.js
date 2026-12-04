import { HttpResult, BindingError, noContent, notFound, badRequest, httpError, member, requireMember,
  queryValue, booleanValue, integerValue, guidValue } from './binding.js';
import { validateUserBody } from './user-binding.js';
import { parsePlayedDate } from './date-binding.js';
import { parseInvariantDate } from '../core/invariant-date-parse.js';
import { validateClientCapabilitiesDto } from './client-capabilities-binding.js';
import { bindSessionsQuery } from './session-management-binding.js';
import { bindDevicesUserId, requiredDeviceId, deviceIds, validateDeviceOptionsBody } from './device-binding.js';
import { bindUserDataBody } from './user-data-binding.js';
import { bindUserViewPresets } from './user-view-binding.js';
import { programsBodyBinding } from './live-tv-binding.js';
import { refreshItemDetail } from './item-detail-refresh.js';
import { enumName, generalCommands, mediaTypes, itemKinds } from '../sessions/binding.js';
import { AUTHENTICATION_PROVIDER, PASSWORD_RESET_PROVIDER } from '../users/native.js';
import { clrTrim } from '../metadata/whitespace.js';
import { itemFields, itemImageTypes } from '../library/dto.js';
import { parseQuery } from '../library/query.js';
import { embyTextResponse } from './client-protocol.js';
import { controllerItemFields } from './item-fields.js';
import { registerChannelItemRoutes } from './channel-item-routes.js';
import { registerYearRoutes } from './year-routes.js';
import { registerTrailerRoutes } from './trailer-routes.js';
import { registerSuggestionsRoutes } from './suggestions-routes.js';
import { publicItemQueryEntries } from './item-query-parameters.js';

const itemSortNames = ['Default', 'AiredEpisodeOrder', 'Album', 'AlbumArtist', 'Artist', 'DateCreated',
  'OfficialRating', 'DatePlayed', 'PremiereDate', 'StartDate', 'SortName', 'Name', 'Random', 'Runtime',
  'CommunityRating', 'ProductionYear', 'PlayCount', 'CriticRating', 'IsFolder', 'IsUnplayed', 'IsPlayed',
  'SeriesSortName', 'VideoBitRate', 'AirTime', 'Studio', 'IsFavoriteOrLiked', 'DateLastContentAdded',
  'SeriesDatePlayed', 'ParentIndexNumber', 'IndexNumber'];
const itemFilterNames = ['', 'IsFolder', 'IsNotFolder', 'IsUnplayed', 'IsPlayed', 'IsFavorite', '',
  'IsResumable', 'Likes', 'Dislikes', 'IsFavoriteOrLikes'];
export function registerDomainRoutes(add, services) {
  const { authentication, users, devices, library, channels, liveTv, playlists, sessions, userData, hls, metadata, onError } = services;
  const query = (context, name) => queryValue(context.query, name);
  const boolean = (context, name, fallback) => booleanValue(query(context, name), name, fallback);
  const integer = (context, name, fallback) => integerValue(query(context, name), name, fallback);
  const guid = (context, name, fallback) => guidValue(context.params[name] ?? query(context, name), name, fallback);
  const commaValues = (context, name) => {
    const values = [...context.query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
    return values.length > 1 ? values : values[0]?.split(',').filter(Boolean) ?? [];
  };
  const commaEnums = (context, name, names) => commaValues(context, name).flatMap(value => {
    try { return [enumName(value.trim(), names)]; }
    catch { return []; }
  });
  const commaGuids = (context, name) => commaValues(context, name).flatMap(value => {
    try { return [guidValue(value.trim(), name)]; }
    catch { return []; }
  });
  const namedDetailName = (context, parameterName) => {
    const name = context.params.name;
    if (name == null || !clrTrim(name)) throw new BindingError(parameterName, `The ${parameterName} field is required.`);
    return name;
  };
  const privateItemQueryNames = new Set([
    'hasnoaudiotrackwithlanguage', 'hasnosubtitletrackwithlanguage',
    'hasnointernalsubtitletrackwithlanguage', 'hasnoexternalsubtitletrackwithlanguage',
    'haschapterimages',
  ]);
  const bindItemFields = (context, input) => {
    // CommaDelimitedCollectionModelBinder drops unknown enum names. The DTO
    // layer must only see fields the controller actually bound.
    const result = new URLSearchParams([...input].filter(([name]) => name.toLowerCase() !== 'fields'));
    const fields = commaEnums(context, 'fields', controllerItemFields).filter(value => typeof value === 'string');
    if (fields.length) result.set('fields', fields.join(','));
    return result;
  };
  const itemQuery = context => bindItemFields(context, publicItemQueryEntries(context.query, {
    userScoped: Boolean(context.params.userId), embyClient: context.embyClient,
  }).filter(([name]) => {
    const key = name.toLowerCase();
    // These are InternalItemsQuery-only properties and are not controller
    // parameters, so ASP.NET ignores them instead of exposing a public filter.
    if (privateItemQueryNames.has(key)) return false;
    if (!context.embyClient && key === 'wassearched') return false;
    // The obsolete user-scoped action predates the two language parameters.
    return !context.params.userId || !['audiolanguages', 'subtitlelanguages'].includes(key);
  }));
  async function requestUser(context, { required = true, currentEmbyUser = false } = {}) {
    let id = guid(context, 'userId', context.auth.UserId);
    if (currentEmbyUser && context.embyClient && !context.auth.IsAdministrator) id = context.auth.UserId;
    if (/^0{32}$/.test(id ?? '')) id = context.auth.UserId;
    if (id && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    const user = id && !/^0{32}$/.test(id) ? await users.getUser(id) : null;
    if (!user && (required || id && !/^0{32}$/.test(id))) throw new HttpResult(404);
    return user;
  }
  function optionalRequestUserId(context, id = guid(context, 'userId', context.auth.UserId)) {
    if (/^0{32}$/.test(id ?? '')) id = context.auth.UserId;
    if (id && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return id;
  }
  async function optionalRequestUser(context, requestedId) {
    const id = optionalRequestUserId(context, requestedId);
    return id && !/^0{32}$/.test(id) ? await users.getUser(id) : null;
  }
  registerYearRoutes(add, services, { optionalRequestUserId, sortNames: itemSortNames });
  registerTrailerRoutes(add);
  registerSuggestionsRoutes(add, services, { optionalRequestUser });
  const controllerDtoOptions = (context, { userData = true } = {}) => {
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
  const requireSupportedDtoFields = (options, controller = 'Shows', additionalFields = []) => {
    const supported = new Set([...itemFields, ...additionalFields].map(value => value.toLowerCase()));
    const missing = options.fields.find(value => !supported.has(value.toLowerCase()));
    if (missing) throw httpError(501, `${controller} item field '${missing}' is not implemented.`);
  };
  const nullableEnum = (context, name, names) => {
    const value = query(context, name);
    if (value === undefined || value === '') return undefined;
    try { return enumName(value, names); }
    catch { return undefined; }
  };
  const dateTime = (context, name, { repositoryUtc = false } = {}) => {
    const value = query(context, name);
    if (value === undefined || value.trim() === '') return undefined;
    // Preserve wall ticks for controller consumers that use them directly.
    // Programs additionally applies the repository's UTC value conversion.
    const parsed = parseInvariantDate(value, repositoryUtc ? {} : { offsetMinutes: () => 0 });
    if (parsed == null) throw new BindingError(name, `The value '${value}' is not valid.`);
    return parsed;
  };
  async function updateTarget(context, message) {
    const user = await users.getUser(guid(context, 'userId', context.auth.UserId));
    if (!user) throw new HttpResult(404);
    if (!context.auth.IsAdministrator && (guidValue(user.Id, 'userId') !== context.auth.UserId || !user.EnableUserPreferenceAccess)) throw new HttpResult(403, message);
    return user;
  }
  async function currentSession(context) {
    const session = await sessions.logActivity(context.auth, { remoteEndPoint: context.remoteEndPoint });
    if (!session) throw httpError(404, 'Session not found.');
    return session.Id;
  }

  add('GET', '/Users/Public', context => users.listUsers({ publicOnly: true, startupWizardCompleted: Boolean(services.configuration.IsStartupWizardCompleted),
    deviceId: context.auth.IsAuthenticated ? context.auth.DeviceId : undefined, remoteEndPoint: context.remoteEndPoint }), { public: true });
  add('POST', '/Users/AuthenticateByName', context => {
    return authentication.login(validateUserBody('login', context.body), context.auth, { remoteEndPoint: context.remoteEndPoint });
  }, { public: true, body: true, allowForm: true });
  add('POST', '/Users/{userId}/Authenticate', async context => {
    const user = await users.getUser(guid(context, 'userId'));
    if (!user) return new HttpResult(404, 'User not found');
    const pw = query(context, 'pw');
    if (!pw) throw new BindingError('pw', 'The pw field is required.');
    return authentication.login({ Username: user.Username, Pw: pw }, context.auth, { remoteEndPoint: context.remoteEndPoint });
  }, { public: true });
  add('GET', '/Users/Me', context => context.auth.User ? users.getUserDto(context.auth.User) : new HttpResult(400));
  add('GET', '/Users', context => users.listUsers({ isHidden: boolean(context, 'isHidden'), isDisabled: boolean(context, 'isDisabled'), remoteEndPoint: context.remoteEndPoint }));
  add('POST', '/Users/New', async context => {
    const body = validateUserBody('create', context.body);
    requireMember(body, 'Name');
    return users.createUser(body);
  }, { policy: 'RequiresElevation', body: true });
  add('POST', '/Users/{userId}/Policy', async context => {
    const body = validateUserBody('policy', context.body);
    await users.updatePolicy(guid(context, 'userId'), body, { currentToken: context.auth.Token });
    return noContent();
  }, { policy: 'RequiresElevation', body: true });
  add('POST', ['/Users/Configuration', '/Users/{userId}/Configuration'], async context => {
    const body = validateUserBody('configuration', context.body);
    await users.updateConfiguration((await updateTarget(context, 'User configuration update not allowed')).Id, body);
    return noContent();
  }, { body: true });
  add('POST', ['/Users/Password', '/Users/{userId}/Password'], async context => {
    const body = validateUserBody('password', context.body);
    const user = await updateTarget(context, 'User is not allowed to update the password.');
    const selfChange = context.auth.UserId && guidValue(user.Id, 'userId') === context.auth.UserId;
    const exceptToken = selfChange ? context.auth.Token : undefined;
    if (member(body, 'ResetPassword') === true) {
      await users.changePassword(user.Id, '');
      await authentication.revokeUserTokens(user.Id, exceptToken);
    } else {
      const explicitId = context.params.userId ?? query(context, 'userId');
      if (!context.auth.IsAdministrator || explicitId && guidValue(explicitId, 'userId') === context.auth.UserId) {
        const verified = await users.authenticateUser(user.Username, member(body, 'CurrentPw') ?? '', { remoteEndPoint: context.remoteEndPoint, isUserSession: false });
        if (!verified) return new HttpResult(403, 'Invalid user or password entered.');
      }
      await users.changePassword(user.Id, member(body, 'NewPw') ?? '');
      await authentication.revokeUserTokens(user.Id, exceptToken);
    }
    return noContent();
  }, { body: true });
  add('POST', ['/Users', '/Users/{userId}'], async context => {
    const body = validateUserBody('update', context.body);
    await users.updateUser((await updateTarget(context, 'User update not allowed.')).Id, body);
    return noContent();
  }, { body: true });
  add('GET', '/Users/{userId}', async context => {
    const user = await users.getUser(guid(context, 'userId'));
    return user ? users.getUserDto(user) : new HttpResult(404, 'User not found');
  }, { policy: 'IgnoreParentalControl' });
  add('DELETE', '/Users/{userId}', async context => {
    const id = guid(context, 'userId');
    const deleted = await users.deleteUser(id, { allowMissing: true, beforeDelete: async user => {
      await authentication.revokeUserTokens(id);
      if (playlists) await playlists.removeForDeletedUser(user);
    } });
    return deleted ? noContent() : new HttpResult(404);
  }, { policy: 'RequiresElevation' });
  add('GET', '/Auth/Providers', () => [{ Name: 'Default', Id: AUTHENTICATION_PROVIDER }], { policy: 'RequiresElevation' });
  add('GET', '/Auth/PasswordResetProviders', () => [{ Name: 'Default Password Reset Provider', Id: PASSWORD_RESET_PROVIDER }], { policy: 'RequiresElevation' });

  add('GET', '/Devices', context => {
    let userId = bindDevicesUserId(context);
    if (!userId || /^0{32}$/.test(userId)) userId = context.auth.UserId;
    return devices.list(userId);
  }, { policy: 'RequiresElevation' });
  add('GET', '/Devices/Info', async context => await devices.info(requiredDeviceId(context)) ?? notFound(), { policy: 'RequiresElevation' });
  add('GET', '/Devices/Options', async context => await devices.options(requiredDeviceId(context)) ?? notFound(), { policy: 'RequiresElevation' });
  add('POST', '/Devices/Options', async context => {
    await devices.updateOptions(requiredDeviceId(context), context.body.CustomName);
    return noContent();
  }, { policy: 'RequiresElevation', body: true, bindBody: validateDeviceOptionsBody, bodyParameter: 'deviceOptions' });
  add('DELETE', '/Devices', async context => {
    const ids = deviceIds(context);
    if (ids.includes('')) throw httpError(400, 'Invalid device id.');
    return await devices.delete(ids) ? noContent() : badRequest();
  }, { policy: 'RequiresElevation' });

  add('GET', ['/Items', '/Users/{userId}/Items'], async context => {
    try {
      const result = await library.queryItems(itemQuery(context), {
        user: await requestUser(context, { required: false, currentEmbyUser: true }), isApiKey: context.auth.IsApiKey,
        embyClient: context.embyClient, signal: context.signal,
      });
      if (context.embyClient) {
        delete result.StartIndex;
        if (boolean(context, 'enableTotalRecordCount') === false) result.TotalRecordCount = 0;
      }
      return result;
    } catch (error) {
      if (context.embyClient && error instanceof BindingError && Object.hasOwn(error.errors, 'wassearched')) {
        return embyTextResponse(500, `String '${query(context, 'wasSearched')}' was not recognized as a valid Boolean.`);
      }
      if (error.status === 401 && error.message.includes(' is not permitted to access Library ')) return new HttpResult(401, error.message);
      throw error;
    }
  }, { abortOnDisconnect: true });
  add('GET', '/LiveTv/Info', () => liveTv.getInfo(), { policy: 'LiveTvAccess' });
  add('GET', '/LiveTv/GuideInfo', () => liveTv.getGuideInfo(), { policy: 'LiveTvAccess' });
  add('GET', '/LiveTv/Programs/Recommended', async context => {
    const input = {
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
    return library.queryRecommendedPrograms(input, { user });
  }, { policy: 'LiveTvAccess' });
  add('GET', '/Channels', async context => {
    const input = {}, errors = {}; let failure;
    for (const [name, read] of [['UserId', () => guid(context, 'userId', context.auth.UserId)],
      ['StartIndex', () => integer(context, 'startIndex')], ['Limit', () => integer(context, 'limit')],
      ['SupportsLatestItems', () => boolean(context, 'supportsLatestItems')], ['SupportsMediaDeletion', () => boolean(context, 'supportsMediaDeletion')],
      ['IsFavorite', () => boolean(context, 'isFavorite')]]) {
      try { input[name] = read(); }
      catch (error) { if (!(error instanceof BindingError)) throw error; failure ??= error; Object.assign(errors, error.errors); }
    }
    if (failure) { failure.errors = errors; throw failure; }
    let userId = input.UserId;
    if (/^0{32}$/u.test(userId ?? '')) userId = context.auth.UserId;
    if (userId && userId !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return channels.getChannels({ ...input, UserId: userId ?? '0'.repeat(32) });
  });
  add('GET', '/Channels/Features', () => channels.getAllChannelFeatures());
  add('GET', '/Channels/{channelId}/Features', context => channels.getChannelFeatures(guid(context, 'channelId')));
  registerChannelItemRoutes(add, { channels, users }, { sortNames: itemSortNames });

  add('GET', '/LiveTv/Channels', async context => {
    // These two values are bound by the controller but not forwarded by the native manager.
    nullableEnum(context, 'type', ['TV', 'Radio']); boolean(context, 'isDisliked');
    const input = { ...controllerDtoOptions(context), startindex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      sortby: commaEnums(context, 'sortBy', itemSortNames).map(String),
      sortorder: [String(nullableEnum(context, 'sortOrder', ['Ascending', 'Descending']) ?? 'Ascending')],
      isfavorite: boolean(context, 'isFavorite'), likes: boolean(context, 'isLiked'),
      enablefavoritesorting: boolean(context, 'enableFavoriteSorting', false), addcurrentprogram: boolean(context, 'addCurrentProgram', true) };
    for (const name of ['isMovie', 'isSeries', 'isNews', 'isKids', 'isSports']) input[name.toLowerCase()] = boolean(context, name);
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Live TV');
    return library.queryLiveTvChannels(input, { user });
  }, { policy: 'LiveTvAccess' });
  add('GET', '/LiveTv/Channels/{channelId}', async context => {
    const id = guid(context, 'channelId');
    try { return await library.getItem(id, { user: await optionalRequestUser(context) }); }
    catch (error) { if (error.status === 404) return notFound(); throw error; }
  }, { policy: 'LiveTvAccess' });
  add('GET', '/LiveTv/Programs', async context => {
    const input = { ...controllerDtoOptions(context), channelids: commaGuids(context, 'channelIds'),
      genreids: commaGuids(context, 'genreIds'), genres: (query(context, 'genres') ?? '').split('|').filter(Boolean),
      startindex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      sortby: commaEnums(context, 'sortBy', itemSortNames).map(String),
      sortorder: commaEnums(context, 'sortOrder', ['Ascending', 'Descending']).map(String),
      seriestimerid: query(context, 'seriesTimerId'), libraryseriesid: guid(context, 'librarySeriesId'),
      enabletotalrecordcount: boolean(context, 'enableTotalRecordCount', true) };
    for (const name of ['isAiring', 'hasAired', 'isSeries', 'isMovie', 'isNews', 'isKids', 'isSports']) input[name.toLowerCase()] = boolean(context, name);
    for (const name of ['minStartDate', 'maxStartDate', 'minEndDate', 'maxEndDate']) input[name.toLowerCase()] = dateTime(context, name, { repositoryUtc: true });
    requireSupportedDtoFields(input, 'Live TV');
    return library.queryLiveTvPrograms(input, { user: await optionalRequestUser(context) });
  }, { policy: 'LiveTvAccess' });
  add('POST', '/LiveTv/Programs', async context => {
    const input = context.body;
    if (input.userid && !context.auth.IsAdministrator && !context.auth.IsApiKey
      && input.userid.replaceAll('-', '').toLowerCase() !== context.auth.UserId?.replaceAll('-', '').toLowerCase()) {
      throw httpError(403, 'Forbidden');
    }
    const effectiveUserId = input.userid ?? (!context.auth.IsAdministrator && !context.auth.IsApiKey ? context.auth.UserId : null);
    requireSupportedDtoFields({ fields: input.fields ?? [] }, 'Live TV');
    return library.queryLiveTvPrograms(input, { user: effectiveUserId ? await users.getUser(effectiveUserId) : null });
  }, { policy: 'LiveTvAccess', ...programsBodyBinding({ sortNames: itemSortNames, fields: controllerItemFields, imageTypes: itemImageTypes }) });
  add('GET', '/LiveTv/Programs/{programId}', async context => {
    if (!clrTrim(context.params.programId)) throw new BindingError('programId', 'The programId field is required.');
    return await library.getLiveTvProgram(context.params.programId, { user: await optionalRequestUser(context) }) ?? notFound();
  }, { policy: 'LiveTvAccess' });
  add('GET', '/Shows/Upcoming', async context => {
    const input = {
      ...controllerDtoOptions(context),
      parentid: guid(context, 'parentId'),
      startindex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'),
    };
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input);
    return library.queryUpcomingEpisodes(input, { user });
  });
  add('GET', '/Shows/NextUp', async context => {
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
    return library.queryNextUpEpisodes(input, { user });
  });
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
      return await library.querySeriesEpisodes(input, { user, isApiKey: context.auth.IsApiKey });
    } catch (error) {
      if (error.showsNotFound) return new HttpResult(404, error.message);
      throw error;
    }
  });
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
      return await library.querySeriesSeasons(input, { user,
        beforeProjection: () => requireSupportedDtoFields(input) });
    } catch (error) {
      if (error.showsNotFound) return new HttpResult(404);
      throw error;
    }
  });
  add('GET', ['/Artists/{itemId}/Similar', '/Items/{itemId}/Similar', '/Albums/{itemId}/Similar',
    '/Shows/{itemId}/Similar', '/Movies/{itemId}/Similar', '/Trailers/{itemId}/Similar'], async context => {
    const input = {
      ...controllerDtoOptions(context),
      itemId: guid(context, 'itemId'),
      excludeArtistIds: commaGuids(context, 'excludeArtistIds'),
      limit: integer(context, 'limit'),
    };
    const controller = new AbortController();
    const abort = () => controller.abort();
    context.request.once('aborted', abort);
    context.signal?.addEventListener('abort', abort, {once:true});
    try {
      if (context.request.aborted || context.signal?.aborted) abort();
      controller.signal.throwIfAborted();
      const user = await optionalRequestUser(context);
      controller.signal.throwIfAborted();
      return await library.querySimilarItems(input, { user,
        signal: controller.signal,
        beforeProjection: () => requireSupportedDtoFields(input) });
    } catch (error) {
      if (error.showsNotFound) return new HttpResult(404);
      throw error;
    } finally { context.request.removeListener('aborted', abort); context.signal?.removeEventListener('abort', abort); }
  });
  const instantMix = async (context, { genreName, queryId = false, playlistOnly = false } = {}) => {
    if (queryId && query(context, 'id') === '') throw new BindingError('id', "The value '' is invalid.");
    const input = {
      ...controllerDtoOptions(context), limit: integer(context, 'limit'),
      ...(genreName === undefined ? { itemId: guid(context, queryId ? 'id' : 'itemId') } : { genreName }),
    };
    if (queryId && input.itemId === undefined) throw new BindingError('id', 'The id field is required.');
    const user = await optionalRequestUser(context);
    try { return await library.queryInstantMix(input, { user, playlistOnly,
      beforeProjection: () => requireSupportedDtoFields(input, 'InstantMix') }); }
    catch (error) { if (error.instantMixNotFound) return notFound(); throw error; }
  };
  add('GET', ['/Songs/{itemId}/InstantMix', '/Albums/{itemId}/InstantMix',
    '/Artists/{itemId}/InstantMix', '/Items/{itemId}/InstantMix'], context => instantMix(context));
  add('GET', '/Playlists/{itemId}/InstantMix', context => instantMix(context, { playlistOnly: true }));
  add('GET', '/MusicGenres/{name}/InstantMix', context => instantMix(context, {
    genreName: requireMember(context.params, 'name'),
  }));
  add('GET', ['/Artists/InstantMix', '/MusicGenres/InstantMix'], context => instantMix(context, { queryId: true }));
  add('GET', '/Items/Filters', async context => {
    const input = {
      parentId: guid(context, 'parentId'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      mediaTypes: commaEnums(context, 'mediaTypes', mediaTypes).map(String),
    };
    return library.queryItemFilters(input, { user: await optionalRequestUser(context), legacy: true });
  });
  add('GET', '/Items/Filters2', async context => {
    const input = {
      parentId: guid(context, 'parentId'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      recursive: boolean(context, 'recursive'),
    };
    for (const name of ['isAiring', 'isMovie', 'isSports', 'isKids', 'isNews', 'isSeries']) {
      input[name] = boolean(context, name);
    }
    return library.queryItemFilters(input, { user: await optionalRequestUser(context) });
  });
  add('GET', '/Studios', async context => {
    const input = {
      ...controllerDtoOptions(context),
      parentId: guid(context, 'parentId'),
      startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds).map(String),
      isFavorite: boolean(context, 'isFavorite'), searchTerm: query(context, 'searchTerm'),
      nameStartsWith: query(context, 'nameStartsWith'),
      nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'), nameLessThan: query(context, 'nameLessThan'),
      enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true),
    };
    if (input.includeItemTypes.length && !input.fields.includes('ItemCounts')) input.fields.push('ItemCounts');
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Studios', ['ItemCounts']);
    return library.queryNamedItems('Studio', input, { user });
  });
  add('GET', '/Studios/{name}', async context => library.getStudioDto(namedDetailName(context, 'name'),
    { user: await optionalRequestUser(context) }));
  add('GET', '/Persons', async context => {
    const input = {
      ...controllerDtoOptions(context), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      searchTerm: query(context, 'searchTerm'), nameStartsWith: query(context, 'nameStartsWith'),
      nameLessThan: query(context, 'nameLessThan'), nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'),
      personTypes: commaValues(context, 'personTypes').map(clrTrim), excludePersonTypes: commaValues(context, 'excludePersonTypes').map(clrTrim),
      parentId: guid(context, 'parentId'), appearsInItemId: guid(context, 'appearsInItemId'),
    };
    const favorite = commaEnums(context, 'filters', itemFilterNames).includes('IsFavorite');
    input.isFavorite = boolean(context, 'isFavorite', favorite ? true : undefined);
    requireSupportedDtoFields(input, 'Persons', ['ItemCounts']);
    return library.queryPeople(input, { user: await optionalRequestUser(context), signal: context.signal });
  });
  add('GET', '/Persons/{name}', async context => await library.getNamedItemDto('Person', namedDetailName(context, 'name'),
    { user: await optionalRequestUser(context) }) ?? notFound());
  const namedList = async (context, kind, { artist = false, albumArtists = false, autoMusicGenre = false } = {}) => {
    const input = {
      ...controllerDtoOptions(context, { userData: artist }),
      parentId: guid(context, 'parentId'), startIndex: integer(context, 'startIndex'), limit: integer(context, 'limit'),
      includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds).map(String),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds).map(String),
      isFavorite: boolean(context, 'isFavorite'), searchTerm: query(context, 'searchTerm'),
      nameStartsWith: query(context, 'nameStartsWith'), nameStartsWithOrGreater: query(context, 'nameStartsWithOrGreater'),
      nameLessThan: query(context, 'nameLessThan'), enableTotalRecordCount: boolean(context, 'enableTotalRecordCount', true),
    };
    const allowed = new Set(['sortby', 'sortorder', ...(artist ? ['mincommunityrating', 'genres', 'genreids',
      'officialratings', 'tags', 'person', 'personids', 'persontypes', 'studios', 'studioids'] : [])]);
    try {
      input.namedQuery = parseQuery(new URLSearchParams([...context.query].filter(([key]) => allowed.has(key.toLowerCase()))),
        { allowNegativePaging: true });
      if (artist) {
        const filterNames = ['None', 'IsFolder', 'IsNotFolder', 'IsUnplayed', 'IsPlayed', 'IsFavorite', 'Unused',
          'IsResumable', 'Likes', 'Dislikes', 'IsFavoriteOrLikes'];
        const filters = commaEnums(context, 'filters', filterNames).map(String)
          .filter(name => !['None', 'Unused'].includes(name) && filterNames.includes(name));
        Object.assign(input.namedQuery, parseQuery({ filters }, { allowNegativePaging: true }));
        input.namedQuery.mediatypes = commaEnums(context, 'mediaTypes', mediaTypes).map(String);
        const values = [...context.query].filter(([key]) => key.toLowerCase() === 'years').map(([, value]) => value);
        input.namedQuery.years = (values.length > 1 ? values : values[0]?.split(',').filter(Boolean) ?? []).map(value => {
          try {
            const year = integerValue(value, 'years');
            if (year !== undefined) return year;
          } catch { /* Int32Converter wraps invalid values outside the binder's FormatException catch. */ }
          throw httpError(400, 'Error processing request.');
        });
      }
    } catch (error) {
      if (error instanceof BindingError) throw error;
      if (error.status === 400) throw httpError(400, 'Error processing request.');
      throw error;
    }
    if (input.includeItemTypes.length && !input.fields.includes('ItemCounts')) input.fields.push('ItemCounts');
    const user = await optionalRequestUser(context);
    requireSupportedDtoFields(input, 'Named items', ['ItemCounts']);
    return library.queryNamedItems(kind, input, { user, autoMusicGenre,
      ...(artist ? { itemValueTypes: albumArtists ? [1] : [0] } : {}) });
  };
  add('GET', '/Genres', context => namedList(context, 'Genre', { autoMusicGenre: true }));
  add('GET', '/MusicGenres', context => namedList(context, 'MusicGenre'));
  add('GET', '/Artists', context => namedList(context, 'MusicArtist', { artist: true }));
  add('GET', '/Artists/AlbumArtists', context => namedList(context, 'MusicArtist', { artist: true, albumArtists: true }));
  for (const [route, kind] of [['Genres', 'Genre'], ['MusicGenres', 'MusicGenre'], ['Artists', 'MusicArtist']]) {
    add('GET', `/${route}/{name}`, async context => await library.getNamedItemDto(kind, namedDetailName(context, ['Genre', 'MusicGenre'].includes(kind) ? 'genreName' : 'name'),
      { user: await optionalRequestUser(context) }) ?? notFound());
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
    return library.queryLatestItems(input, { user });
  });
  add('GET', ['/UserItems/Resume', '/Users/{userId}/Items/Resume'], async context => {
    const user = await requestUser(context);
    const excludeActiveSessions = boolean(context, 'excludeActiveSessions', false);
    let activeItemIds = [];
    if (excludeActiveSessions) {
      const target = String(user.Id).replaceAll('-', '').toLowerCase();
      activeItemIds = (await sessions.getSessions(context.auth))
        .filter(session => String(session.UserId ?? '').replaceAll('-', '').toLowerCase() === target)
        .map(session => session.NowPlayingItem?.Id).filter(Boolean);
    }
    const resumeQuery = bindItemFields(context, publicItemQueryEntries(context.query, { resumeItems: true }));
    return library.queryResumeItems(resumeQuery, { user, activeItemIds });
  });
  add('GET', ['/UserViews', '/Users/{userId}/Views'], async context => library.getViews({ includeHidden: boolean(context, 'includeHidden', false),
    includeExternalContent: boolean(context, 'includeExternalContent'), presetViews: bindUserViewPresets(context.query) }, { user: await requestUser(context) }));
  add('GET', ['/UserViews/GroupingOptions', '/Users/{userId}/GroupingOptions'], async context => {
    const userId = optionalRequestUserId(context);
    if (!userId || /^0{32}$/.test(userId)) throw httpError(400, 'Error processing request.');
    const user = await users.getUser(userId);
    return user ? library.getViewGroupingOptions(user) : notFound();
  });
  add('GET', ['/Items/Root', '/Users/{userId}/Items/Root'], async context => library.getRoot({ user: await requestUser(context) }));
  add('GET', '/Items/{itemId}/Ancestors', async context => {
    try { return await library.getAncestors(guid(context, 'itemId'), { user: await optionalRequestUser(context) }); }
    catch (error) { if (error.status === 404) return notFound(); throw error; }
  });
  add('GET', '/Items/Counts', async context => {
    const isFavorite = boolean(context, 'isFavorite');
    return library.queryItemCounts({ isFavorite }, { user: await optionalRequestUser(context) });
  });
  add('GET', '/Search/Hints', async context => {
    const searchTerm = query(context, 'searchTerm');
    if (!searchTerm || !clrTrim(searchTerm)) throw new BindingError('searchTerm', 'The searchTerm field is required.');
    const input = { searchTerm, parentId: guid(context, 'parentId'), startIndex: integer(context, 'startIndex'),
      limit: integer(context, 'limit'), includeItemTypes: commaEnums(context, 'includeItemTypes', itemKinds),
      excludeItemTypes: commaEnums(context, 'excludeItemTypes', itemKinds), mediaTypes: commaEnums(context, 'mediaTypes', mediaTypes) };
    for (const flag of ['isMovie', 'isSeries', 'isNews', 'isKids', 'isSports']) input[flag] = boolean(context, flag);
    for (const flag of ['includePeople', 'includeMedia', 'includeGenres', 'includeStudios', 'includeArtists']) {
      if (query(context, flag) === '') throw new BindingError(flag, "The value '' is invalid.");
      input[flag] = boolean(context, flag, true);
    }
    return library.querySearchHints(input, { user: await optionalRequestUser(context), signal: context.signal });
  });
  add('GET', '/Movies/Recommendations', async context => {
    const input = {
      fields: commaEnums(context, 'fields', controllerItemFields).filter(value => typeof value === 'string'),
      parentId: guid(context, 'parentId'), categoryLimit: integer(context, 'categoryLimit', 5), itemLimit: integer(context, 'itemLimit', 8),
    };
    requireSupportedDtoFields(input, 'Movie recommendations');
    return library.queryMovieRecommendations(input, { user: await optionalRequestUser(context), signal: context.signal });
  });
  add('GET', ['/Items/{itemId}', '/Users/{userId}/Items/{itemId}'], async context => {
    try {
      const itemId = guid(context, 'itemId'), user = await requestUser(context, { required: false });
      if (!user) throw httpError(400, 'Error processing request.');
        if (/^0{32}$/.test(itemId)) return await library.getRoot({ user });
        const cancelled = new AbortController();
        const abort = () => cancelled.abort();
        context.request.once('aborted', abort);
        context.request.socket.once('close', abort);
        context.signal?.addEventListener('abort', abort, { once: true });
        try {
          if (context.request.aborted || context.request.socket.destroyed || context.signal?.aborted) abort();
          const item = await library.getItemRecord(itemId, { user });
          await refreshItemDetail(item, { metadata, signal: cancelled.signal, clock: library.clock, onError });
          return await library.getItem(itemId, { user });
        } finally {
          context.request.removeListener('aborted', abort);
          context.request.socket.removeListener('close', abort);
          context.signal?.removeEventListener('abort', abort);
        }
    } catch (error) { if (error.status === 404) return notFound(); throw error; }
  });
  add('GET', ['/Items/{itemId}/Intros', '/Users/{userId}/Items/{itemId}/Intros'], async context => {
    try {
      const itemId = guid(context, 'itemId');
      const user = await requestUser(context, { required: false });
      if (!user) throw httpError(400, 'Error processing request.');
      return await library.getIntros(itemId, { user });
    }
    catch (error) { if (error.status === 404) return notFound(); throw error; }
  });
  add('GET', '/Videos/{itemId}/AdditionalParts', async context => {
    const itemId = guid(context, 'itemId');
    let userId = guid(context, 'userId', context.auth.UserId);
    if (/^0{32}$/.test(userId ?? '')) userId = context.auth.UserId;
    const user = await optionalRequestUser(context);
    try { return await library.getAdditionalParts(itemId, { user, userRoot: Boolean(userId && !/^0{32}$/.test(userId)) }); }
    catch (error) { if (error.status === 404) return notFound(); throw error; }
  });
  for (const [endpoint, method] of [['LocalTrailers', 'getLocalTrailers'], ['SpecialFeatures', 'getSpecialFeatures']]) {
    add('GET', [`/Items/{itemId}/${endpoint}`, `/Users/{userId}/Items/{itemId}/${endpoint}`], async context => {
      const itemId = guid(context, 'itemId');
      const userId = optionalRequestUserId(context);
      // Both actions require a real user selector even for an API key.
      if (!userId || /^0{32}$/.test(userId)) throw httpError(400, 'Error processing request.');
      const user = await users.getUser(userId);
      try { return await library[method](itemId, { user }); }
      catch (error) { if (error.status === 404) return notFound(); throw error; }
    });
  }
  for (const [endpoint, kind] of [['ThemeSongs', 'songs'], ['ThemeVideos', 'videos'], ['ThemeMedia', 'all']]) {
    add('GET', `/Items/{itemId}/${endpoint}`, async context => {
      const itemId = guid(context, 'itemId');
      let userId = guid(context, 'userId', context.auth.UserId);
      if (/^0{32}$/.test(userId ?? '')) userId = context.auth.UserId;
      const user = await optionalRequestUser(context);
      try {
        return await library.getThemeMedia(itemId, { kind, user, userRoot: Boolean(userId && !/^0{32}$/.test(userId)),
          inheritFromParent: boolean(context, 'inheritFromParent', false),
          sortBy: commaEnums(context, 'sortBy', itemSortNames).map(String),
          sortOrder: commaEnums(context, 'sortOrder', ['Ascending', 'Descending']).map(String) });
      } catch (error) { if (error.status === 404) return notFound(); throw error; }
    });
  }
  for (const method of ['GET', 'POST']) add(method, ['/UserItems/{itemId}/UserData', '/Users/{userId}/Items/{itemId}/UserData'], async context => {
    try {
      const user = await requestUser(context);
      if (!context.auth.IsAdministrator && !user.EnableUserPreferenceAccess) throw new HttpResult(403,
        `User is not allowed to ${method === 'GET' ? 'view' : 'update'} this item user data.`);
      return await (method === 'GET' ? userData.get(user.Id, guid(context, 'itemId')) : userData.update(user.Id, guid(context, 'itemId'), context.body));
    } catch (error) { if (error.status === 404) return notFound(); throw error; }
  }, { body: method === 'POST', bindBody: bindUserDataBody, bodyParameter: 'userDataDto' });
  for (const method of ['POST', 'DELETE']) {
    add(method, ['/UserFavoriteItems/{itemId}', '/Users/{userId}/FavoriteItems/{itemId}'], async context => userData.setFavorite((await requestUser(context)).Id, guid(context, 'itemId'), method === 'POST'));
    add(method, ['/UserPlayedItems/{itemId}', '/Users/{userId}/PlayedItems/{itemId}'], async context => {
      const datePlayed = method === 'POST' ? parsePlayedDate(context.query) : undefined;
      const user = await requestUser(context);
      const itemId = guid(context, 'itemId');
      await library.getItemRecord(itemId, { user });
      const session = await sessions.logActivity({ ...context.auth, User: user, UserId: guidValue(user.Id, 'userId') }, { remoteEndPoint: context.remoteEndPoint });
      const dto = await userData.setPlayed(user.Id, itemId, method === 'POST', { datePlayed });
      for (const additional of session.AdditionalUsers) await userData.setPlayed(additional.UserId, itemId, method === 'POST', { datePlayed });
      return dto;
    });
    add(method, ['/UserItems/{itemId}/Rating', '/Users/{userId}/Items/{itemId}/Rating'], async context => userData.setLikes((await requestUser(context)).Id, guid(context, 'itemId'), method === 'DELETE' ? null : boolean(context, 'likes', null)));
  }

  add('GET', '/Sessions', context => {
    const options = bindSessionsQuery(context);
    let { controllableByUserId } = options;
    if (controllableByUserId && /^0{32}$/.test(controllableByUserId)) controllableByUserId = context.auth.UserId;
    if (controllableByUserId && controllableByUserId !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return sessions.getSessions(context.auth, { ...options, controllableByUserId });
  });
  add('POST', '/Sessions/Capabilities/Full', async context => {
    const currentId = await currentSession(context);
    const requestedId = query(context, 'id');
    await sessions.reportCapabilities(requestedId?.trim() ? requestedId : currentId, context.body, { controllingSessionId: currentId, embyClient: context.embyClient });
    return noContent();
  }, { body: true, bindBody: validateClientCapabilitiesDto });
  add('POST', '/Sessions/Capabilities', async context => {
    const currentId = await currentSession(context);
    const requestedId = query(context, 'id');
    const list = (name, names) => context.embyClient ? query(context, name)?.split(',').filter(Boolean) ?? [] : commaEnums(context, name, names);
    await sessions.reportCapabilities(requestedId?.trim() ? requestedId : currentId, { PlayableMediaTypes: list('playableMediaTypes', mediaTypes),
      SupportedCommands: list('supportedCommands', generalCommands), SupportsMediaControl: boolean(context, 'supportsMediaControl', false),
      SupportsPersistentIdentifier: boolean(context, 'supportsPersistentIdentifier', true) }, { controllingSessionId: currentId, embyClient: context.embyClient });
    return noContent();
  });
  add('POST', '/Sessions/Logout', async context => { await authentication.logout(context.auth.Token); return noContent(); });
  for (const [method, action] of [['POST', 'addUser'], ['DELETE', 'removeUser']]) add(method, '/Sessions/{sessionId}/User/{userId}', async context => {
    await sessions[action](context.params.sessionId, guid(context, 'userId'), { controllingSessionId: await currentSession(context) });
    return noContent();
  });
  for (const [suffix, method] of [['', 'playbackStart'], ['/Progress', 'playbackProgress'], ['/Stopped', 'playbackStopped']]) {
    add('POST', `/Sessions/Playing${suffix}`, async context => {
      const playSessionId = member(context.body, 'PlaySessionId');
      if (method === 'playbackStopped' && typeof playSessionId === 'string' && playSessionId.trim()) await hls?.stop(context.auth.DeviceId, playSessionId);
      await sessions[method](await currentSession(context), context.body); return noContent();
    }, { body: true });
  }
}
