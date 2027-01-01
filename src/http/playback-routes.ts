import { HttpResult, BindingError, member, queryValue, singleQueryValue, booleanValue, integerValue, guidValue, httpError } from './binding.js';
import { validatePlaybackBody } from './playback-binding.js';
import { embyPlaybackSources } from './emby-dto.js';
import type { LyricService } from '../lyrics/service.js';
import { bindOpenLiveStreamBody, bindOpenLiveStreamQuery, openLiveStreamOptions, bindCloseLiveStreamQuery,
  bindLiveStreamFileContainer, bindLiveStreamMediaInfoBody } from './live-stream-binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { UserService } from '../users/user-service.js';
import type { QueryValues } from './binding.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';
import type { PlaybackAccess, PlaybackService } from '../playback/service.js';
import { bindStreamDeliveryQuery, deliveryResponseHeaders } from '../playback/stream-delivery.js';
import { matroskaRelayPath } from '../playback/matroska-relay.js';
import { canReceiveMatroskaProxy } from './matroska-proxy.js';

export function longValue(value: unknown, name: string): bigint | undefined;
export function longValue<Default>(value: unknown, name: string, fallback: Default): bigint | Default;
export function longValue(value: unknown, name: string, fallback?: unknown): unknown {
  if (value == null || value === '') return fallback;
  if ((typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') || !/^[+-]?\d+$/.test(String(value).trim())) {
    throw new BindingError(name, `The value '${value}' is not valid.`);
  }
  const result = BigInt(value);
  if (result < -9223372036854775808n || result > 9223372036854775807n) throw new BindingError(name, `The value '${value}' is not valid.`);
  return result;
}

type PlaybackQueryContext = { query: QueryValues; params: RouteParameters };
interface PlaybackInfoOptions extends Record<string, unknown> { UserId?: string }
export function bindPlayback(context: { query: QueryValues; body?: object | null }): PlaybackInfoOptions {
  const body = context.body ?? {};
  const result: PlaybackInfoOptions = {};
  const types = { UserId: 'guid', MaxStreamingBitrate: 'int', StartTimeTicks: 'long', AudioStreamIndex: 'int', SubtitleStreamIndex: 'int', MaxAudioChannels: 'int',
    MediaSourceId: 'string', LiveStreamId: 'string', AutoOpenLiveStream: 'bool', EnableDirectPlay: 'bool', EnableDirectStream: 'bool', EnableTranscoding: 'bool',
    AllowVideoStreamCopy: 'bool', AllowAudioStreamCopy: 'bool', AlwaysBurnInSubtitleWhenTranscoding: 'bool' };
  for (const [name, type] of Object.entries(types)) {
    const fromBody = member(body, name);
    const queryInput = name === 'AlwaysBurnInSubtitleWhenTranscoding' ? undefined : queryValue(context.query, name);
    const value = (queryInput?.trim() ? queryInput : undefined) ?? fromBody;
    if (value == null) continue;
    const parameter = name[0].toLowerCase() + name.slice(1);
    if (type === 'guid') result.UserId = guidValue(String(value), parameter);
    else if (type === 'int') result[name] = integerValue(String(value), parameter);
    else if (type === 'long') result[name] = longValue(value, parameter);
    else if (type === 'bool') result[name] = booleanValue(String(value), parameter);
    else result[name] = String(value);
  }
  const profile = member(body, 'DeviceProfile');
  if (profile != null) result.DeviceProfile = profile;
  return result;
}

const subtitleMethods = ['Encode', 'Embed', 'External', 'Hls', 'Drop'];
const codecName = /^[a-zA-Z0-9._,|\-]{0,40}$/u;
const packedCodec = (value: string) => codecName.test(value) ? value : undefined;
const packedBoolean = (value: string) => value.toLowerCase() === 'true';
function packedFramerate(value: string, name: string) {
  const text = value.trim();
  if (!/^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)) throw new BindingError(name, `The value '${value}' is not valid.`);
  return Math.fround(Number(text.replaceAll(',', '')));
}
function packedSubtitleMethod(value: string) {
  const name = value.trim();
  if (subtitleMethods.includes(name)) return name;
  if (/^[+-]?\d+$/u.test(name)) {
    const number = Number(name);
    if (number >= -2147483648 && number <= 2147483647) return subtitleMethods[number] ?? number;
  }
}

// StreamingHelpers.ParseParams applies these positional fields to the bound
// request. Reserved positions and blanks keep the separately supplied value.
const packedStreamingFields: readonly (readonly [string, ((value: string, name: string) => unknown)?, boolean?] | null)[] = [
  null, ['DeviceId'], ['MediaSourceId'], ['Static', packedBoolean],
  ['VideoCodec', packedCodec, true], ['AudioCodec', packedCodec], ['AudioStreamIndex', integerValue, true],
  ['SubtitleStreamIndex', integerValue, true], ['VideoBitRate', integerValue, true], ['AudioBitRate', integerValue],
  ['MaxAudioChannels', integerValue], ['MaxFramerate', packedFramerate, true], ['MaxWidth', integerValue, true],
  ['MaxHeight', integerValue, true], ['StartTimeTicks', longValue],
  ['Level', value => /-?[0-9]+(?:\.[0-9]+)?/u.test(value) ? value : undefined, true],
  ['MaxRefFrames', integerValue, true], ['MaxVideoBitDepth', integerValue, true], ['Profile', packedCodec, true],
  null, ['PlaySessionId'], null, ['LiveStreamId'], null, ['CopyTimestamps', packedBoolean, true],
  ['SubtitleMethod', packedSubtitleMethod, true], ['TranscodingMaxAudioChannels', integerValue],
  ['EnableSubtitlesInManifest', packedBoolean, true], ['Tag'], ['RequireAvc', packedBoolean, true],
  ['SubtitleCodec', packedCodec], ['RequireNonAnamorphic', packedBoolean, true], ['DeInterlace', packedBoolean, true], ['TranscodeReasons'],
];

interface StreamingOptions extends Record<string, unknown> {
  MediaType: 'Audio' | 'Video';
  Container?: string;
  MediaSourceId?: string;
  SubtitleMethod?: string | number;
  Static?: boolean;
}
export function bindStreaming(context: PlaybackQueryContext, kind: 'Audio' | 'Videos') {
  const query = (context: { query: QueryValues }, name: string) => queryValue(context.query, name);
  const options: StreamingOptions = { MediaType: kind === 'Audio' ? 'Audio' : 'Video', Container: context.params.container ?? query(context, 'container'), MediaSourceId: query(context, 'mediaSourceId') };
  for (const name of ['VideoCodec', 'AudioCodec', 'SubtitleCodec', 'SubtitleMethod', 'Profile', 'Level', 'DeviceId', 'PlaySessionId', 'SegmentContainer', 'TranscodeReasons', 'LiveStreamId', 'Tag']) options[name] = query(context, name);
  for (const name of ['AudioStreamIndex', 'VideoStreamIndex', 'SubtitleStreamIndex', 'AudioSampleRate', 'AudioChannels', 'MaxAudioChannels', 'TranscodingMaxAudioChannels', 'Width', 'Height', 'MaxWidth', 'MaxHeight', 'VideoBitRate', 'AudioBitRate', 'MaxVideoBitDepth', 'MaxAudioBitDepth', 'MaxRefFrames', 'SegmentLength', 'MinSegments', 'CpuCoreLimit']) options[name] = integerValue(query(context, name), name[0].toLowerCase() + name.slice(1));
  for (const name of ['AllowVideoStreamCopy', 'AllowAudioStreamCopy', 'EnableAutoStreamCopy', 'CopyTimestamps', 'DeInterlace', 'RequireAvc', 'RequireNonAnamorphic', 'EnableMpegtsM2TsMode', 'AlwaysBurnInSubtitleWhenTranscoding', 'EnableSubtitlesInManifest', 'EnableAudioVbrEncoding']) options[name] = booleanValue(query(context, name), name[0].toLowerCase() + name.slice(1));
  options.StreamOptions = Object.fromEntries([...context.query].filter(([name]) => /^[a-z0-9_]+-(?:profile|level|audiochannels|videobitdepth|audiobitdepth|maxrefframes|deinterlace|rangetype|rotation|codectag)$/i.test(name)).map(([name, value]) => [name.toLowerCase(), value]));
  const subtitleMethod = options.SubtitleMethod;
  if (typeof subtitleMethod === 'string') {
    options.SubtitleMethod = subtitleMethods.find(value => value.toLowerCase() === subtitleMethod.toLowerCase()) ?? subtitleMethods[integerValue(subtitleMethod, 'subtitleMethod') ?? -1];
    if (!options.SubtitleMethod) throw new BindingError('subtitleMethod', `The value '${query(context, 'SubtitleMethod')}' is invalid.`);
  }
  for (const name of ['Framerate', 'MaxFramerate']) if (query(context, name) != null) {
    const value = Number(query(context, name));
    if (!Number.isFinite(value)) throw new BindingError(name[0].toLowerCase() + name.slice(1), `The value '${query(context, name)}' is not valid.`);
    options[name] = value;
  }
  options.StartTimeTicks = longValue(query(context, 'startTimeTicks'), 'startTimeTicks', 0n);
  options.Static = booleanValue(query(context, 'static'), 'static', false);
  const values = query(context, 'params')?.split(';', packedStreamingFields.length) ?? [];
  for (const [index, value] of values.entries()) {
    const field = packedStreamingFields[index];
    if (!field || !clrTrim(value)) continue;
    const [name, convert, videoOnly] = field;
    if (videoOnly && kind === 'Audio') continue;
    const parsed = convert ? convert(value, name[0].toLowerCase() + name.slice(1)) : value;
    if (parsed !== undefined) options[name] = parsed;
  }
  return Object.assign(options, { Static: options.Static });
}

interface UniversalAudioOptions extends Record<string, unknown> { UserId?: string; Containers: string[] }
function bindUniversalAudioQuery(query: QueryValues) {
  const containers = [...query].filter(([name]) => name.toLowerCase() === 'container').map(([, value]) => value);
  const options: UniversalAudioOptions = { Containers: (containers.length > 1 ? containers : containers[0]?.split(',').filter(Boolean) ?? []).map(clrTrim) };
  const errors: Record<string, string[]> = {};
  const bind = (name: string, convert: (value: string, name: string) => unknown) => {
    const values = [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
    if (!values.length) return;
    const parameter = name[0].toLowerCase() + name.slice(1);
    try { options[name] = convert(clrTrim(values[0]), parameter); }
    catch (error) {
      if (!(error instanceof BindingError)) throw error;
      errors[parameter] = [`The value '${values.join(',')}' is ${clrTrim(values[0]) ? 'not valid' : 'invalid'}.`];
    }
  };
  for (const name of ['MaxAudioChannels', 'TranscodingAudioChannels', 'MaxStreamingBitrate', 'AudioBitRate', 'MaxAudioSampleRate', 'MaxAudioBitDepth']) bind(name, integerValue);
  for (const name of ['AudioCodec', 'TranscodingContainer']) {
    const value = queryValue(query, name);
    if (value != null && clrTrim(value) !== '') {
      const parameter = name[0].toLowerCase() + name.slice(1);
      if (!codecName.test(value)) {
        errors[parameter] = [`The field ${parameter} must match the regular expression '^[a-zA-Z0-9\\-\\._,|]{0,40}$'.`];
      } else options[name] = value;
    }
  }
  bind('UserId', guidValue);
  bind('StartTimeTicks', longValue);
  bind('EnableRemoteMedia', booleanValue);
  for (const name of ['EnableRedirection', 'EnableAudioVbrEncoding']) {
    bind(name, (value, parameter) => {
      if (!value) throw new BindingError(parameter, 'A boolean value is required.');
      return booleanValue(value, parameter);
    });
  }
  bind('TranscodingProtocol', (value, parameter) => {
    if (!value) return undefined;
    if (/^(http|[+-]?0)$/iu.test(value)) return 'http';
    if (/^(hls|\+?1)$/iu.test(value)) return 'hls';
    throw new BindingError(parameter, 'Invalid streaming protocol.');
  });
  if (Object.keys(errors).length) {
    const error = new BindingError('', 'One or more validation errors occurred.');
    error.errors = errors;
    throw error;
  }
  options.MediaSourceId = queryValue(query, 'mediaSourceId');
  options.DeviceId = queryValue(query, 'deviceId');
  options.PlaySessionId = queryValue(query, 'playSessionId');
  return options;
}

// The native controller binds every route and query parameter before
// selecting a source. The same query key can be nullable on just one route.
function subtitleParameters(query: QueryValues) {
  const errors: Record<string, string[]> = {};
  const route = <T>(convert: () => T) => {
    try { return convert(); }
    catch (error) {
      if (!(error instanceof BindingError)) throw error;
      Object.assign(errors, error.errors);
    }
  };
  const scalar = <T>(key: string, convert: (raw: string, name: string) => T | undefined, nullable = false) => {
    const values = [...query].filter(([name]) => name.toLowerCase() === key.toLowerCase()).map(([, value]) => value);
    if (!values.length) return;
    const value = clrTrim(values[0]);
    if (!value && nullable) return;
    try {
      if (value) return convert(value, key);
    } catch (error) {
      if (!(error instanceof BindingError)) throw error;
    }
    errors[key] = [`The value '${values.join(',')}' is ${value ? 'not valid' : 'invalid'}.`];
  };
  const check = (required?: string) => {
    if (required && queryValue(query, required) === undefined) errors[required] = [`The ${required} field is required.`];
    if (!Object.keys(errors).length) return;
    const error = new BindingError('', 'Invalid subtitle parameters.');
    error.errors = errors;
    throw error;
  };
  return { route, scalar, check };
}

function bindSubtitleSelection({ params, query }: PlaybackQueryContext) {
  const { route, scalar, check } = subtitleParameters(query);
  const item = route(() => guidValue(params.itemId, 'routeItemId'));
  const index = route(() => integerValue(params.index, 'routeIndex'));
  const start = route(() => longValue(params.startPositionTicks, 'routeStartPositionTicks', 0n));
  const source = queryValue(query, 'mediaSourceId');
  const selection = {
    itemId: scalar<string>('itemId', guidValue, true) ?? item,
    mediaSourceId: source && clrTrim(source) ? source : params.mediaSourceId,
    index: scalar<number>('index', integerValue, true) ?? index,
    // An explicitly empty format is also used to request the raw sidecar.
    format: queryValue(query, 'format') ?? params.format,
    timing: {
      startPositionTicks: scalar<bigint>('startPositionTicks', longValue, params.startPositionTicks !== undefined) ?? start,
      endPositionTicks: scalar<bigint>('endPositionTicks', longValue, true) ?? 0n,
      copyTimestamps: scalar<boolean>('copyTimestamps', booleanValue) ?? false,
      addVttTimeMap: scalar<boolean>('addVttTimeMap', booleanValue) ?? false,
      vttTimestampMapMpegts: scalar<bigint>('vttTimestampMapMpegts', longValue),
    },
  };
  check();
  return selection;
}

type PlaybackRouteService = Pick<PlaybackService, 'info' | 'universalAudio' | 'openLiveStream' | 'liveStreamMediaInfo' | 'closeLiveStream' | 'liveStreamFile' | 'attachment'
  | 'file' | 'matroskaWindow' | 'download' | 'remuxStream' | 'stopHls' | 'hlsStream' | 'externalAudio' | 'subtitleHlsPlaylist' | 'subtitle'>;

export function registerPlaybackRoutes(add: RouteRegistrar, { playback, users, lyrics }: {
  playback?: PlaybackRouteService; users: Pick<UserService, 'getUser'>; lyrics?: Pick<LyricService, 'read' | 'readSidecar'>;
}) {
  if (!playback) return;
  const query = (context: { query: QueryValues }, name: string) => queryValue(context.query, name);
  const itemId = (context: Pick<RouteContext, 'params'>) => guidValue(context.params.itemId, 'itemId');
  async function user(context: Pick<RouteContext, 'query' | 'auth' | 'embyClient'>, requested?: unknown) {
    if (requested != null && typeof requested !== 'string') throw new TypeError('Expected a bound playback user identifier.');
    let id: string | null | undefined = requested ?? guidValue(query(context, 'userId'), 'userId', context.auth.UserId);
    if (/^0{32}$/.test(id ?? '')) id = context.auth.UserId;
    if (/^0{32}$/.test(id ?? '')) id = null;
    if (id && id !== context.auth.UserId && !context.auth.IsAdministrator) throw httpError(403, 'Forbidden');
    return id ? users.getUser(id, { embyPlayback: context.embyClient }) : null;
  }
  for (const method of ['GET', 'POST']) add(method, '/Items/{itemId}/PlaybackInfo', async context => {
    const options = method === 'POST' || context.embyClient ? bindPlayback(context) : {};
    const id = itemId(context), viewer = await user(context, options.UserId);
    const info = await playback.info(id, { ...options, auth: context.auth, user: viewer,
      posted: method === 'POST', embyClient: context.embyClient, remoteEndPoint: context.remoteEndPoint, request: context.request,
      signal: context.signal, onDisconnect: context.onDisconnect });
    const access = context.embyClient && id && viewer?.Policy.EnableMediaPlayback && !context.auth.IsApiKey && context.auth.Token
      ? { item: id, token: context.auth.Token } : undefined;
    const result = context.embyClient ? embyPlaybackSources(info, options.SubtitleStreamIndex, viewer, access) : info;
    return new HttpResult(200, result, { headers: { 'Cache-Control': 'private, no-store' } });
  }, { body: method === 'POST', optionalBody: true, bindBody: validatePlaybackBody, abortOnDisconnect: true });
  for (const method of ['GET', 'HEAD']) add(method, '/Audio/{itemId}/universal', async context => {
    const id = itemId(context), options = context.queryInput;
    return playback.universalAudio(id, { ...options, auth: context.auth, embyClient: context.embyClient, user: await user(context, options.UserId),
      remoteEndPoint: context.remoteEndPoint, signal: context.signal });
  }, { bindQuery: bindUniversalAudioQuery, abortOnDisconnect: true });
  add('POST', '/LiveStreams/Open', async context => {
    const options = openLiveStreamOptions(context);
    return playback.openLiveStream(options, { user: await user(context, options.UserId), auth: context.auth, embyClient: context.embyClient,
      remoteEndPoint: context.remoteEndPoint, request: context.request, signal: context.signal, onDisconnect: context.onDisconnect });
  }, { body: true, optionalBody: true, bindBody: bindOpenLiveStreamBody, bindQuery: bindOpenLiveStreamQuery,
    bodyType: 'Jellyfin.Api.Models.MediaInfoDtos.OpenLiveStreamDto', abortOnDisconnect: true });
  add('POST', '/LiveStreams/MediaInfo', async context => {
    const source = await playback.liveStreamMediaInfo(context.body, {
      auth: context.auth, request: context.request, signal: context.signal,
    });
    return new HttpResult(200, source, { headers: { 'Cache-Control': 'private, no-store' } });
  }, { body: true, bindBody: bindLiveStreamMediaInfoBody, abortOnDisconnect: true });
  add('POST', '/LiveStreams/Close', async context => {
    await playback.closeLiveStream(context.queryInput, {
      userId: context.auth.UserId ?? null,
      isAdmin: Boolean(context.auth.IsApiKey || context.auth.IsAdministrator),
      closeDeviceId: context.auth.IsApiKey ? undefined : context.auth.DeviceId,
    });
    return new HttpResult(204);
  }, { bindQuery: bindCloseLiveStreamQuery });
  add('GET', '/LiveTv/LiveStreamFiles/{streamId}/stream.{container}', context => playback.liveStreamFile(context.params.streamId,
    bindLiveStreamFileContainer(context.params.container)), { public: true });
  add('GET', '/Videos/{videoId}/{mediaSourceId}/Attachments/{index}', context => playback.attachment(guidValue(context.params.videoId,'videoId'),
    context.params.mediaSourceId, integerValue(context.params.index,'index'), { user: context.auth.User, signal: context.signal }),
    { public: true, abortOnDisconnect: true });
  add('GET', '/Videos/{videoId}/{mediaSourceId}/Attachments/{index}/Stream', context => {
    const user = context.auth.User;
    if (context.auth.IsApiKey || !user?.Policy.EnableMediaPlayback) throw httpError(403, 'Forbidden');
    return playback.attachment(guidValue(context.params.videoId, 'videoId'), context.params.mediaSourceId,
      integerValue(context.params.index, 'index'), { user, signal: context.signal });
  }, { abortOnDisconnect: true });
  // A cross-origin reader needs Date to assess a Last-Modified validator.
  // Expose transformation markers even on routes that only serve originals.
  const fileResponseHeaders = ['Content-Range', 'Accept-Ranges', 'Content-Length', 'ETag',
    'Content-Encoding', 'Last-Modified', 'Date', ...deliveryResponseHeaders,
    'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks'];
  const delivery = (context: Pick<RouteContext, 'query' | 'request' | 'auth'>) => {
    const selection = bindStreamDeliveryQuery(context.query, context.request.headers.range);
    if (selection?.window) {
      if (!canReceiveMatroskaProxy(context.auth)) throw httpError(403, 'A playback account is required.');
      if ([...context.query].filter(([key]) => key.toLowerCase() === 'mediasourceid').length > 1) {
        throw new BindingError('mediaSourceId', 'Only one Matroska source can be selected.');
      }
    }
    return selection;
  };
  for (const method of ['GET', 'HEAD']) {
    // A one-use header sealed for the selected external proxy authorizes
    // this exact original range. Never accept a session token instead.
    add(method, matroskaRelayPath, context => {
      if (context.query.size) throw httpError(404, 'Window unavailable.');
      return playback.matroskaWindow(context.request);
    }, { public: true, abortOnDisconnect: true });
    // Emby 4.9 also supplies /original[.ext] without a Static parameter.
    // It is an authenticated playback request, including for alternate versions.
    add(method, ['/Videos/{itemId}/original', '/Videos/{itemId}/original.{container}'], async context =>
      playback.file(itemId(context), { user: await user(context), authenticated: context.auth.IsAuthenticated, playback: true,
        mediaSourceId: query(context, 'mediaSourceId'), streamOptions: { MediaType: 'Video', Container: context.params.container },
        signal: context.signal, delivery: delivery(context) }), { corsExposeHeaders: fileResponseHeaders, abortOnDisconnect: true });
    add(method, '/Items/{itemId}/File', context => playback.file(itemId(context), { user: context.auth.User,
      signal: context.signal, delivery: delivery(context) }), { corsExposeHeaders: fileResponseHeaders, abortOnDisconnect: true });
    add(method, '/Items/{itemId}/Download', context => {
      const mediaSourceId = context.embyClient ? singleQueryValue(context.query, 'mediaSourceId') : undefined;
      if (mediaSourceId !== undefined && !mediaSourceId.trim()) throw httpError(400, 'A download source cannot be empty.');
      return playback.download(itemId(context), { user: context.auth.User, auth: context.auth,
        recordActivity: method === 'GET', mediaSourceId, signal: context.signal });
    }, { policy: 'Download', corsExposeHeaders: fileResponseHeaders, abortOnDisconnect: true });
  }
  for (const kind of ['Videos', 'Audio'] as const) for (const method of ['GET', 'HEAD']) {
    add(method, [`/${kind}/{itemId}/stream`, `/${kind}/{itemId}/stream.{container}`], async context => {
      const selected = await user(context);
      const authenticated = Boolean(context.auth?.IsAuthenticated);
      const options = { ...bindStreaming(context, kind), user: selected, authenticated, signal: context.signal };
      // VideosController branches on its action argument. AudioHelper uses
      // the request's Static flag after positional parameters are applied.
      if (kind === 'Audio' ? options.Static : booleanValue(query(context, 'static'), 'static', false)) {
        return playback.file(itemId(context), { user: selected, authenticated, mediaSourceId: options.MediaSourceId, playback: true,
          streamOptions: options, signal: context.signal, delivery: delivery(context) });
      }
      if (query(context, 'mkvWindow') !== undefined) throw new BindingError('mkvWindow', 'Matroska windows require static playback.');
      return playback.remuxStream(itemId(context), options);
    // Keep anonymous static reads compatible, but never downgrade a rejected
    // playback credential to an anonymous request for the original file.
    }, { public: context => !context.hasToken && query(context, 'streamDelivery') === undefined
      && (kind === 'Audio' ? bindStreaming(context, kind).Static : booleanValue(query(context, 'static'), 'static', false)),
    corsExposeHeaders: fileResponseHeaders, abortOnDisconnect: true });
  }
  const stopEncodings = async (context: RouteContext) => {
    const deviceId = query(context, 'deviceId'), playSessionId = query(context, 'playSessionId');
    const required = context.request.method === 'POST' ? { deviceId } : { deviceId, playSessionId };
    const missing = Object.entries(required).filter(([, value]) => !value?.trim());
    if (missing.length) { const error = new BindingError(missing[0][0], `The ${missing[0][0]} field is required.`); error.errors = Object.fromEntries(missing.map(([name]) => [name, [`The ${name} field is required.`]])); throw error; }
    await playback.stopHls(deviceId, playSessionId, {
      userId: context.auth.UserId ?? null,
      isAdmin: Boolean(context.auth.IsApiKey || context.auth.IsAdministrator),
    });
    return new HttpResult(204);
  };
  add('DELETE', '/Videos/ActiveEncodings', stopEncodings);
  add('POST', '/Videos/ActiveEncodings/Delete', stopEncodings);
  add('GET', '/Videos/{itemId}/live.m3u8', context => playback.hlsStream(itemId(context), 'event', {
    ...bindStreaming(context, 'Videos'), user: context.auth.User, AccessToken: context.auth.Token, signal: context.signal,
    UserAgent: context.request.headers['user-agent'], QueryString: context.url.search.slice(1),
  }), { abortOnDisconnect: true });
  for (const kind of ['Videos', 'Audio'] as const) for (const method of ['GET', 'HEAD']) {
    for (const playlist of method === 'HEAD' ? ['master'] as const : ['master', 'main'] as const) add(method, `/${kind}/{itemId}/${playlist}.m3u8`, async context => {
      if (kind === 'Audio' && playlist === 'master' && !query(context, 'mediaSourceId')?.trim()) throw new BindingError('mediaSourceId', 'The mediaSourceId field is required.');
      const options = bindStreaming(context, kind);
      if (playlist === 'master') {
        options.EnableAdaptiveBitrateStreaming = booleanValue(query(context, 'enableAdaptiveBitrateStreaming'), 'enableAdaptiveBitrateStreaming', false);
        if (kind === 'Videos') options.EnableTrickplay = booleanValue(query(context, 'enableTrickplay'), 'enableTrickplay', true);
      }
      return playback.hlsStream(itemId(context), playlist, { ...options, embyClient: context.embyClient, user: context.auth.User, remoteEndPoint: context.remoteEndPoint,
        AccessToken: context.auth.Token, UserAgent: context.request.headers['user-agent'], QueryString: context.url.search.slice(1), signal: context.signal });
    }, { abortOnDisconnect: true });
    if (method === 'HEAD') continue;
    add(method, `/${kind}/{itemId}/hls1/{playlistId}/{segmentId}.{container}`, async context => {
      const options: StreamingOptions & PlaybackAccess = { ...bindStreaming(context, kind), user: context.auth.User, SegmentIndex: integerValue(context.params.segmentId, 'segmentId'), SegmentContainer: query(context, 'segmentContainer') ?? context.params.container };
      const errors: Record<string, string[]> = {};
      for (const [queryName, optionName] of [['runtimeTicks', 'CurrentRuntimeTicks'], ['actualSegmentLengthTicks', 'ActualSegmentLengthTicks']] as const) {
        try { if (!query(context, queryName)?.trim()) throw new BindingError(queryName, `The ${queryName} field is required.`); options[optionName] = longValue(query(context, queryName), queryName); }
        catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
      }
      if (Object.keys(errors).length) { const error = new BindingError('', 'Invalid HLS parameters.'); error.errors = errors; throw error; }
      return playback.hlsStream(itemId(context), 'segment', { ...options, signal: context.signal });
    }, { abortOnDisconnect: true });
  }
  add('GET', '/Videos/{routeItemId}/{routeMediaSourceId}/Audios/{routeIndex}/Stream.{routeFormat}', context => {
    const { routeItemId, routeMediaSourceId, routeIndex } = context.params;
    return playback.externalAudio(guidValue(routeItemId, 'routeItemId'), routeMediaSourceId,
      integerValue(routeIndex, 'routeIndex'), { user: context.auth.User, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Videos/{itemId}/{mediaSourceId}/Subtitles/{index}/subtitles.m3u8', context => {
    const { route, scalar, check } = subtitleParameters(context.query);
    const id = route(() => itemId(context));
    route(() => integerValue(context.params.index, 'index'));
    const segmentLength = scalar<number>('segmentLength', integerValue);
    const vttTimestampMapMpegts = scalar<bigint>('vttTimestampMapMpegts', longValue);
    check('segmentLength');
    return playback.subtitleHlsPlaylist(id, context.params.mediaSourceId, segmentLength!, {
      user: context.auth.User, embyClient: context.embyClient, accessToken: context.auth.Token, signal: context.signal,
      vttTimestampMapMpegts,
    });
  }, { abortOnDisconnect: true });
  for (const route of ['/Videos/{itemId}/{mediaSourceId}/Subtitles/{index}/Stream.{format}', '/Videos/{itemId}/{mediaSourceId}/Subtitles/{index}/{startPositionTicks}/Stream.{format}',
    '/Items/{itemId}/{mediaSourceId}/Subtitles/{index}/Stream.{format}', '/Items/{itemId}/{mediaSourceId}/Subtitles/{index}/{startPositionTicks}/Stream.{format}'] as const) {
    add('GET', route, async context => {
      const selection = bindSubtitleSelection(context);
      return playback.subtitle(selection.itemId, selection.mediaSourceId, selection.index, selection.format, {
        user: context.auth.User, signal: context.signal,
        readLyrics: context.embyClient && lyrics ? (id, streamIndex) =>
          lyrics.read(id, { user: context.auth.User, streamIndex, signal: context.signal }) : undefined,
        readLyricFile: context.embyClient && lyrics ? async (id, index, format) => {
          const attach = booleanValue(query(context, 'setFilename'), 'setFilename', false);
          if (attach && !context.auth.IsAdministrator
            && !context.auth.User?.Policy.EnableContentDownloading) throw httpError(403, 'Forbidden');
          const file = await lyrics.readSidecar(id, index, format, { user: context.auth.User, signal: context.signal });
          return file && { ...file, attach };
        } : undefined,
        ...selection.timing });
    }, { abortOnDisconnect: true, corsExposeHeaders: fileResponseHeaders });
  }
}
