import { BindingError, booleanValue, httpError, noContent, notFound, queryValue } from './binding.js';
import { enumName } from '../sessions/binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import { bindLiveTvTimerBody, type LiveTvTimerKind } from './live-tv-timer-binding.js';
import { configurationCheck, resourceSnapshot } from './configuration-revision.js';
import type { LiveTvTimersService } from '../library/live-tv-timers-service.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

const timerId = (context: { params: RouteParameters }) => {
  const value = context.params.timerId;
  if (value === undefined || !clrTrim(value)) throw new BindingError('timerId', 'The timerId field is required.');
  return value;
};

type LiveTvTimerRouteService = Pick<LiveTvTimersService, 'getTimers' | 'getNewTimerDefaults' | 'getTimer' | 'getSeriesTimers'
  | 'getSeriesTimer' | 'cancelTimer' | 'cancelSeriesTimer' | 'createTimer' | 'updateTimer' | 'createSeriesTimer' | 'updateSeriesTimer'>
  & { dvr?: object | null };

function snapshot(context: RouteContext, kind: LiveTvTimerKind, value: unknown) {
  return context.embyClient || value == null ? value : resourceSnapshot(context.request, kind, value);
}

function condition(context: RouteContext, kind: LiveTvTimerKind, id: string) {
  const check = !context.embyClient && configurationCheck(context.request, kind, value => value);
  return check ? { id, check } : undefined;
}

export function registerLiveTvTimerRoutes(add: RouteRegistrar, { liveTvTimers }: { liveTvTimers?: LiveTvTimerRouteService }) {
  if (!liveTvTimers) return;
  const options = { policy: 'LiveTvAccess', abortOnDisconnect: true };
  const management = { policy: 'LiveTvManagement' };
  const body = (kind: LiveTvTimerKind, bodyParameter: string, bodyType: string) => ({ ...management, body: true as const, bodyParameter, bodyType,
    bindBody(value: unknown, source: string) { return bindLiveTvTimerBody(kind, value, source); } });
  const unavailable = (operation: string) => { throw httpError(409, `Live TV ${operation} requires a recording provider.`); };
  add('GET', '/LiveTv/Timers', context => liveTvTimers.getTimers({
    channelId: queryValue(context.query, 'channelId'), seriesTimerId: queryValue(context.query, 'seriesTimerId'),
    isActive: booleanValue(queryValue(context.query, 'isActive'), 'isActive'),
    isScheduled: booleanValue(queryValue(context.query, 'isScheduled'), 'isScheduled'),
  }, context.signal), options);
  add('GET', '/LiveTv/Timers/Defaults', context => liveTvTimers.getNewTimerDefaults(queryValue(context.query, 'programId'), context.signal), options);
  add('GET', '/LiveTv/Timers/{timerId}', async context =>
    snapshot(context, 'timer', await liveTvTimers.getTimer(timerId(context), context.signal)), options);
  add('GET', '/LiveTv/SeriesTimers', context => {
    let sortOrder: 'Ascending' | 'Descending' | number | undefined;
    try { sortOrder = enumName(queryValue(context.query, 'sortOrder'), ['Ascending', 'Descending'] as const); }
    catch { /* Nullable enum binding ignores unrecognized values. */ }
    return liveTvTimers.getSeriesTimers({ sortBy: queryValue(context.query, 'sortBy'), sortOrder: sortOrder ?? 'Ascending' }, context.signal);
  }, options);
  add('GET', '/LiveTv/SeriesTimers/{timerId}', async context =>
    snapshot(context, 'seriesTimer', await liveTvTimers.getSeriesTimer(timerId(context), context.signal)) ?? notFound(), options);
  add('DELETE', '/LiveTv/Timers/{timerId}', async context => {
    const id = timerId(context);
    if (!await liveTvTimers.cancelTimer(id, condition(context, 'timer', id))) throw httpError(404, 'The Live TV timer was not found.');
    return noContent();
  }, management);
  add('DELETE', '/LiveTv/SeriesTimers/{timerId}', async context => {
    const id = timerId(context);
    if (!await liveTvTimers.cancelSeriesTimer(id, condition(context, 'seriesTimer', id))) throw httpError(404, 'The Live TV series timer was not found.');
    return noContent();
  }, management);
  add('POST', '/LiveTv/Timers', async context => {
    if (!liveTvTimers.dvr) return unavailable('timer creation');
    await liveTvTimers.createTimer(context.body); return noContent();
  },
    body('timer', 'timerInfo', 'MediaBrowser.Model.LiveTv.TimerInfoDto'));
  add('POST', '/LiveTv/Timers/{timerId}', async context => {
    const id = timerId(context);
    if (!liveTvTimers.dvr) return unavailable('timer update');
    await liveTvTimers.updateTimer(context.body, condition(context, 'timer', id)); return noContent();
  },
    body('timer', 'timerInfo', 'MediaBrowser.Model.LiveTv.TimerInfoDto'));
  add('POST', '/LiveTv/SeriesTimers', async context => {
    if (!liveTvTimers.dvr) return unavailable('series timer creation');
    await liveTvTimers.createSeriesTimer(context.body); return noContent();
  },
    body('seriesTimer', 'seriesTimerInfo', 'MediaBrowser.Model.LiveTv.SeriesTimerInfoDto'));
  add('POST', '/LiveTv/SeriesTimers/{timerId}', async context => {
    const id = timerId(context);
    if (!liveTvTimers.dvr) return unavailable('series timer update');
    await liveTvTimers.updateSeriesTimer(context.body, condition(context, 'seriesTimer', id)); return noContent();
  },
    body('seriesTimer', 'seriesTimerInfo', 'MediaBrowser.Model.LiveTv.SeriesTimerInfoDto'));
}
