import { BindingError, HttpResult, booleanValue, guidValue, httpError, integerValue, noContent, notFound, queryValue } from './binding.js';
import { enumName } from '../sessions/binding.js';
import { itemImageTypes } from '../library/dto.js';
import { clrTrim } from '../metadata/whitespace.js';
import { controllerItemFields } from './item-fields.js';
import { failureProperty } from '../core/operation-failure.js';
import type { LiveTvDvr } from '../library/live-tv-dvr.js';
import type { UserService } from '../users/user-service.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { QueryValues } from './binding.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

const statuses = ['New', 'InProgress', 'Completed', 'Cancelled', 'ConflictedOk', 'ConflictedNotOk', 'Error'];
const emptyId = (value: string | null | undefined) => !value || /^0{32}$/u.test(value.replaceAll('-', ''));
const emptyResult = () => ({ Items: [], TotalRecordCount: 0, StartIndex: 0 });

function commaEnums(query: QueryValues, name: string, names: readonly string[]) {
  const values = [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
  const entries = values.length > 1 ? values : values[0]?.split(',').filter(Boolean) ?? [];
  return entries.flatMap(value => {
    try { return [enumName(value.trim(), names)]; }
    catch { return []; }
  });
}

function bindQuery(context: { query: QueryValues }, { series = false } = {}) {
  const query = (name: string) => queryValue(context.query, name);
  const errors: Record<string, string[]> = {};
  const bind = <Result>(name: string, reader: (value: string | undefined, name: string) => Result) => {
    try { return reader(query(name), name); }
    catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
  };
  let status: string | number | undefined;
  try { if (query('status')) status = enumName(query('status'), statuses); }
  catch { /* Nullable enum binding discards an unrecognized value. */ }
  const fields = commaEnums(context.query, 'fields', controllerItemFields).filter(value => typeof value === 'string');
  const imageTypes = commaEnums(context.query, 'enableImageTypes', itemImageTypes).map(String);
  const result = { channelid: query('channelId'), userid: bind<string | undefined>('userId', guidValue),
    startindex: bind<number | undefined>('startIndex', integerValue), limit: bind<number | undefined>('limit', integerValue), status,
    isinprogress: bind<boolean | undefined>('isInProgress', booleanValue), seriestimerid: query('seriesTimerId'),
    enableimages: bind<boolean | undefined>('enableImages', booleanValue), imagetypelimit: bind<number | undefined>('imageTypeLimit', integerValue),
    enableimagetypes: imageTypes.length ? imageTypes : undefined, fields,
    enableuserdata: bind<boolean | undefined>('enableUserData', booleanValue),
    enabletotalrecordcount: bind('enableTotalRecordCount', (value, name) => booleanValue(value, name, true)) };
  const filters: Record<string, boolean | undefined> = {};
  if (!series) for (const name of ['isMovie', 'isSeries', 'isKids', 'isSports', 'isNews', 'isLibraryItem']) {
    filters[name.toLowerCase()] = bind<boolean | undefined>(name, booleanValue);
  }
  if (Object.keys(errors).length) { const error = new BindingError('', ''); error.errors = errors; throw error; }
  return { ...result, ...filters };
}

interface LiveTvRecordingRouteServices {
  liveTvRecordings?: {
    getRecordings(input: ReturnType<typeof bindQuery> & { activeTimerId?: string }, options?: { user?: UserSnapshot | null; signal?: AbortSignal }): unknown;
    getFolders(options?: { user?: UserSnapshot | null; signal?: AbortSignal }): unknown;
    getRecording(id: string, options?: { user?: UserSnapshot | null; signal?: AbortSignal }): unknown;
    deleteRecording(id: string, options?: { user?: UserSnapshot | null }): unknown;
  };
  liveTvDvr?: Pick<LiveTvDvr, 'streamFile'>;
  users?: Pick<UserService, 'getUser'>;
}

export function registerLiveTvRecordingRoutes(add: RouteRegistrar, { liveTvRecordings, liveTvDvr, users }: LiveTvRecordingRouteServices) {
  if (!liveTvRecordings) return;
  add('GET', '/LiveTv/LiveRecordings/{recordingId}/stream', context => {
    if (!clrTrim(context.params.recordingId)) throw new BindingError('recordingId', 'The recordingId field is required.');
    return liveTvDvr?.streamFile(context.params.recordingId) ?? notFound();
  }, { public: true });
  const options = { policy: 'LiveTvAccess', abortOnDisconnect: true };
  const userById = (id: string | undefined) => {
    if (!users) throw httpError(501, 'Recording access requires the authoritative user service.');
    return users.getUser(id);
  };
  const requestUser = async (context: Pick<RouteContext, 'auth'>, supplied: string | undefined) => {
    const id = emptyId(supplied) ? context.auth.UserId : supplied;
    if (!emptyId(id) && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return emptyId(id) ? null : userById(id);
  };
  const recordingId = (context: { params: RouteParameters }) => {
    const id = guidValue(context.params.recordingId, 'recordingId');
    if (id === undefined) throw new BindingError('recordingId', 'The recordingId field is required.');
    return id;
  };
  add('GET', '/LiveTv/Recordings', async context => {
    const input = bindQuery(context);
    const user = await requestUser(context, input.userid);
    // Emby Web's live playback menu asks for the writer of one reservation.
    // Native Jellyfin does not bind TimerId on the recordings endpoint.
    const timerId = context.embyClient && input.isinprogress ? queryValue(context.query, 'timerId') : undefined;
    return liveTvRecordings.getRecordings(timerId ? { ...input, activeTimerId: timerId } : input, { user, signal: context.signal });
  }, options);
  add('GET', '/LiveTv/Recordings/Series', context => { bindQuery(context, { series: true }); return emptyResult(); }, options);
  add('GET', '/LiveTv/Recordings/Groups', context => {
    guidValue(queryValue(context.query, 'userId'), 'userId'); return emptyResult();
  }, options);
  add('GET', '/LiveTv/Recordings/Folders', async context => liveTvRecordings.getFolders({
    signal: context.signal, user: await requestUser(context, guidValue(queryValue(context.query, 'userId'), 'userId')),
  }), options);
  add('GET', '/LiveTv/Recordings/{recordingId}', async context => {
    const id = recordingId(context);
    const user = await requestUser(context, guidValue(queryValue(context.query, 'userId'), 'userId'));
    try { return await liveTvRecordings.getRecording(id, { user, signal: context.signal }); }
    catch (error) { if ((failureProperty(error, 'status') ?? failureProperty(error, 'statusCode')) === 404) return notFound(); throw error; }
  }, options);
  add('DELETE', '/LiveTv/Recordings/{recordingId}', async context => {
    const id = recordingId(context);
    const user = emptyId(context.auth.UserId) ? null : await userById(context.auth.UserId);
    if (!user && !context.auth.IsApiKey) throw new HttpResult(404);
    return await liveTvRecordings.deleteRecording(id, { user }) ? noContent() : notFound();
  }, { policy: 'LiveTvManagement' });
}
