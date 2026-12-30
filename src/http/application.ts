import { jsonProfile } from './json-profile.js';
import { createCoreLocalization } from '../core/i18n.js';
import { loadLocalizationData } from '../core/localization-data.js';
import { stringifyNativeJson } from '../core/json.js';
import { HttpResult, BindingError, readBody, queryValue } from './binding.js';
import { registerDomainRoutes, type DomainRouteServices } from './routes.js';
import { registerPlaybackRoutes } from './playback-routes.js';
import { registerMatroskaProxyRoute } from './matroska-proxy.js';
import { registerCrossSourceWatchRoutes } from './cross-source-watch-routes.js';
import { registerLegacyHlsCacheRoutes } from './legacy-hls-cache-routes.js';
import { registerSubtitleManagementRoutes } from './subtitle-management-routes.js';
import { registerVideoVersionRoutes } from './video-version-routes.js';
import { registerTrickplayRoutes } from './trickplay-routes.js';
import { registerThumbnailRoutes } from './thumbnail-routes.js';
import { BinaryResult } from './binary-result.js';
import { registerClientNetworkRoutes } from './client-network-routes.js';
import { registerClientDiscoveryRoutes } from './client-discovery-routes.js';
import { loadWebClient, webAsset } from './web-client.js';
import { registerClientConfigurationPages } from './client-configuration-pages.js';
import { embyTextResponse, isEmbyClient as detectEmbyClient } from './client-protocol.js';
import { registerUserDataCopyRoutes } from './user-data-copy-routes.js';
import { registerSearchHistoryRoutes } from './search-history-routes.js';
import { registerEmbyHomeSectionRoutes } from './emby-home-section-routes.js';
import { registerConfigurationRoutes } from './configuration-routes.js';
import { registerFallbackFontRoutes } from './fallback-font-routes.js';
import { registerLiveTvTimerRoutes } from './live-tv-timer-routes.js';
import { registerLiveTvRecordingRoutes } from './live-tv-recording-routes.js';
import { registerLiveTvSourceRoutes } from './live-tv-source-routes.js';
import { registerSessionControlRoutes } from './session-control-routes.js';
import { registerMetadataRoutes } from './metadata-routes.js';
import { registerImageRoutes } from './image-routes.js';
import { createWebSocketServer, type WebSocketOptions } from './websocket.js';
import { baseUrlRedirect, requestIsLocal, requestNetworkInfo, requestPath, requestUrl } from '../network/http-request.js';
import { registerSyncPlayRoutes } from './syncplay-routes.js';
import { registerScheduledTaskRoutes } from './scheduled-task-routes.js';
import { registerPlaylistRoutes } from './playlist-routes.js';
import { registerMetadataEditorRoutes } from './metadata-editor-routes.js';
import { registerItemDeletionRoutes } from './item-deletion-routes.js';
import { registerBrandingRoutes } from './branding-routes.js';
import { registerCollectionRoutes } from './collection-routes.js';
import { registerLibraryStructureRoutes } from './library-structure-routes.js';
import { registerQuickConnectRoutes } from './quick-connect-routes.js';
import { registerPasswordResetRoutes } from './password-reset-routes.js';
import { registerDisplayPreferencesRoutes } from './display-preferences-routes.js';
import { registerStartupRoutes } from './startup-routes.js';
import { registerApiKeyRoutes } from './api-key-routes.js';
import { registerActivityLogRoutes } from './activity-log-routes.js';
import { registerMediaSegmentRoutes } from './media-segment-routes.js';
import { registerLyricRoutes } from '../lyrics/routes.js';
import { registerSystemLifecycleRoutes } from './system-lifecycle-routes.js';
import { registerMigrationRoutes } from './migration-routes.js';
import { registerBackupRoutes } from './backup-routes.js';
import { registerSystemInformationRoutes } from './system-information-routes.js';
import { registerEnvironmentRoutes } from './environment-routes.js';
import { registerClientLogRoutes } from './client-log-routes.js';
import { registerPluginRoutes } from './plugin-routes.js';
import { serverFriendlyName } from '../configuration.js';
import { allowsAnyOrigin, applyCors } from './cors.js';
import { HttpMetrics } from './metrics.js';
import { apiDocument, apiReference } from './api-docs.js';
import { failureProperty } from '../core/operation-failure.js';
import type { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Localization } from '../core/i18n.js';
import type { EncodingPaths } from '../core/encoding-paths.js';
import type { ServerConfigurationValues } from '../core/server-configuration-store.js';
import type { NetworkHost } from '../network/host.js';
import type { NetworkConfiguration, NetworkService } from '../network/network-service.js';
import { isAuthorizationPolicy } from '../users/authentication-service.js';
import { pluginRouteInput } from '../plugins/extension-inputs.js';
import { pluginRouteMethods, type PluginRouteExtension } from '../plugins/extension-contracts.js';
import { pluginJson, pluginRouteReply } from './plugin-route-reply.js';
import type { ApplicationAuthentication, RouteAuthentication, RouteBodyBinder, RouteContext, RouteHandler, RouteOptions, RouteParameters,
  RoutePolicy, RoutePolicyContext, RoutePublicContext, RouteRegistrar } from './route-contracts.js';

type ApplicationRequestServices = DomainRouteServices & Parameters<typeof registerClientNetworkRoutes>[1]
  & Parameters<typeof registerClientConfigurationPages>[1]
  & Parameters<typeof registerQuickConnectRoutes>[1]
  & Parameters<typeof registerConfigurationRoutes>[1]
  & Parameters<typeof registerFallbackFontRoutes>[1]
  & Parameters<typeof registerLiveTvTimerRoutes>[1]
  & Parameters<typeof registerLiveTvRecordingRoutes>[1]
  & Parameters<typeof registerLiveTvSourceRoutes>[1]
  & Parameters<typeof registerPasswordResetRoutes>[1]
  & Parameters<typeof registerDisplayPreferencesRoutes>[1]
  & Parameters<typeof registerStartupRoutes>[1]
  & Parameters<typeof registerApiKeyRoutes>[1]
  & Parameters<typeof registerActivityLogRoutes>[1]
  & Parameters<typeof registerMediaSegmentRoutes>[1]
  & Parameters<typeof registerSystemLifecycleRoutes>[1]
  & Parameters<typeof registerMigrationRoutes>[1]
  & Parameters<typeof registerBackupRoutes>[1]
  & Parameters<typeof registerSystemInformationRoutes>[1]
  & Parameters<typeof registerClientLogRoutes>[1]
  & Parameters<typeof registerEnvironmentRoutes>[1]
  & Parameters<typeof registerUserDataCopyRoutes>[1]
  & Parameters<typeof registerSearchHistoryRoutes>[1]
  & Parameters<typeof registerEmbyHomeSectionRoutes>[1]
  & Parameters<typeof registerPluginRoutes>[1]
  & Parameters<typeof registerPlaybackRoutes>[1]
  & Parameters<typeof registerCrossSourceWatchRoutes>[1]
  & Parameters<typeof registerLegacyHlsCacheRoutes>[1]
  & Parameters<typeof registerSubtitleManagementRoutes>[1]
  & Parameters<typeof registerLyricRoutes>[1]
  & Parameters<typeof registerVideoVersionRoutes>[1]
  & Parameters<typeof registerTrickplayRoutes>[1]
  & Parameters<typeof registerThumbnailRoutes>[1]
  & Parameters<typeof registerSessionControlRoutes>[1]
  & Parameters<typeof registerMetadataRoutes>[1]
  & Parameters<typeof registerImageRoutes>[1]
  & Parameters<typeof registerBrandingRoutes>[1]
  & Parameters<typeof registerSyncPlayRoutes>[1]
  & Parameters<typeof registerScheduledTaskRoutes>[1]
  & Parameters<typeof registerPlaylistRoutes>[1]
  & Parameters<typeof registerCollectionRoutes>[1]
  & Parameters<typeof registerLibraryStructureRoutes>[1]
  & Parameters<typeof registerItemDeletionRoutes>[1]
  & Parameters<typeof registerMetadataEditorRoutes>[1];

export interface RouteExtension {
  method: string;
  path: string;
  handle: PluginRouteExtension['handle'];
  policy?: RoutePolicy | null;
  body?: unknown;
}
interface PluginAdmission { isAdmitted(): boolean }
interface ApplicationPluginRoutes {
  bind(kind: 'route', install: (extension: RouteExtension, id: string, admission?: PluginAdmission) => () => unknown): unknown;
}
export type ApplicationServices = Omit<ApplicationRequestServices, 'authentication' | 'configuration' | 'onError'>
  & Partial<Omit<WebSocketOptions, 'authentication' | 'configuration' | 'localization' | 'onError' | 'sessions'>> & {
  authentication: ApplicationAuthentication & DomainRouteServices['authentication'] & WebSocketOptions['authentication'];
  configuration: ServerConfigurationValues & NonNullable<WebSocketOptions['configuration']> & { CorsHosts?: unknown };
  sessions: WebSocketOptions['sessions'];
  serverId?: string;
  serverName?: string;
  serverVersion?: string;
  baseUrl?: string;
  publicAddress?: string | null;
  webClientUrl?: string | null;
  webClientDirectory?: string;
  network?: Pick<NetworkService, 'getRequestInfo' | 'isInLocalNetwork' | 'shouldAllowServerAccess'>;
  networkHost?: Pick<NetworkHost, 'hasPendingRestart' | 'httpPort' | 'coreStartupHasCompleted' | 'httpsRedirect'>
    & Partial<Pick<NetworkHost, 'httpsPort' | 'listeners'>>;
  encodingPaths?: Pick<EncodingPaths, 'getTranscodePath'>;
  localization?: Localization;
  plugins?: ApplicationPluginRoutes;
  getSmartApiUrl?(request: IncomingMessage): string;
  getNetworkConfiguration?(): Pick<NetworkConfiguration, 'BaseUrl'>;
  runWithContext?<Result>(operation: () => Result): Result | PromiseLike<Awaited<Result>>;
  onError?(error: unknown, context?: { request: IncomingMessage; phase: string }): unknown;
};

type PublicRule = boolean | { test(context: RoutePublicContext): boolean }['test'];
type PolicyRule = RoutePolicy | { resolve(context: RoutePolicyContext): RoutePolicy }['resolve'];
export interface RegisteredRoute {
  method: string;
  path: string;
  precedence: string;
  pattern: RegExp;
  names: string[];
  run(context: RouteContext): unknown;
  policy: PolicyRule;
  isPublic: PublicRule;
  body: boolean;
  allowForm: boolean | 'emby';
  optionalBody: boolean;
  bindBody?: RouteBodyBinder<unknown>;
  bindQuery?(query: URLSearchParams, params: RouteParameters): unknown;
  bindAuthorizedPath?(params: RouteParameters, auth: RouteAuthentication): unknown;
  bodyParameter?: string;
  bodyType?: string;
  bodyDocument: boolean;
  constraints: NonNullable<RouteOptions<unknown, unknown>['constraints']>;
  abortOnDisconnect: boolean;
  corsExposeHeaders?: readonly string[];
  cachePublicImage?: boolean;
  isAdmitted?: () => boolean;
}

export async function createApplication(services?: ApplicationServices) {
  if (!services?.configuration || !services.authentication) throw new TypeError('Configuration and authentication services are required.');
  const { authentication, serverId, serverName = 'MediaManager', serverVersion = '13.0.0', baseUrl = '', publicAddress, onError = () => {} } = services;
  const getNetworkConfiguration = services.getNetworkConfiguration ?? (() => ({ BaseUrl: baseUrl }));
  const localization = services.localization ?? await createCoreLocalization({ serverCulture: services.configuration.UICulture || 'en-US' });
  const data = await loadLocalizationData();
  const routes: RegisteredRoute[] = [];
  // Keep the action and its inferred binders together when storing different
  // body and query types in the same route table.
  function register<Body, QueryInput, Parameters extends RouteParameters>(method: string, paths: string | readonly string[],
    run: RouteHandler<Body, QueryInput, Parameters>,
    { policy = 'Default', public: isPublic = false, body = false, allowForm = false, optionalBody = false, bindBody,
      bindQuery, bindAuthorizedPath, bodyParameter, bodyType, bodyDocument = false, constraints = {}, abortOnDisconnect = false,
      corsExposeHeaders, cachePublicImage, isAdmitted }: RouteOptions<unknown, QueryInput, Parameters> = {}) {
    if (bindQuery && bindAuthorizedPath) throw new TypeError('Only one URL binder may supply the route input.');
    for (const path of typeof paths === 'string' ? [paths] : paths) {
      const names: string[] = [];
      const expression = path.split(/(\{\w+\})/).map(part => {
        if (/^\{\w+\}$/.test(part)) { names.push(part.slice(1, -1)); return '([^/]+)'; }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      // Compare paths from left to right, as ASP.NET does for inbound routes.
      // Literal segments precede constrained or compound segments, then ordinary parameters.
      const precedence = path.split('/').map(segment => {
        if (!/\{\w+\}/.test(segment)) return '0';
        const parameter = /^\{(\w+)\}$/.exec(segment);
        return parameter && !constraints[parameter[1]] ? '2' : '1';
      }).join('');
      routes.push({ method, path, precedence, pattern: new RegExp(`^${expression}/?$`, 'i'), names, run, policy, isPublic, body, allowForm, optionalBody, bindBody, bindQuery, bindAuthorizedPath, bodyParameter, bodyType, bodyDocument, constraints, abortOnDisconnect, corsExposeHeaders, cachePublicImage, isAdmitted });
    }
  }
  const add: RouteRegistrar = register;
  for (const method of ['GET', 'POST']) add(method, '/System/Ping', () => 'MediaManager', { public: true });
  const isEmbyClient = (context: Pick<RouteContext, 'request' | 'auth'> & { embyPath?: boolean }) => detectEmbyClient(authentication, context);
  const clientSystemVersion = (context: RouteContext) => isEmbyClient(context) ? '4.9.5.0' : serverVersion;
  const publicSystemInfo = (context: RouteContext) => ({ LocalAddress: services.getSmartApiUrl ? services.getSmartApiUrl(context.request) : publicAddress || `http://${context.request.headers.host}${baseUrl}`,
    ServerName: serverFriendlyName(services.configuration, serverName), Version: clientSystemVersion(context), ProductName: 'MediaManager', OperatingSystem: '', Id: serverId,
    StartupWizardCompleted: Boolean(services.configuration.IsStartupWizardCompleted) });
  add('GET', '/System/Info/Public', async context => {
    const info = publicSystemInfo(context);
    if (!info.StartupWizardCompleted && context.query.get('setup') === 'true' && services.startup?.setupProgress &&
        services.authentication.isLocalNetwork(context.remoteEndPoint)) {
      return { ...info, SetupProgress: await services.startup.setupProgress() };
    }
    return info;
  }, { public: true });
  registerClientNetworkRoutes(add, services);
  registerClientDiscoveryRoutes(add, { webClientUrl: services.webClientUrl, publicSystemInfo });
  const serveClient = services.webClientUrl ? undefined : await loadWebClient(services.webClientDirectory);
  registerClientConfigurationPages(add, services);
  // SystemController.GetSystemInfo permits session validation outside parental
  // schedules. Its SystemManager DTO reports the current application's state.
  const listenerPort = (scheme: 'http' | 'https') => services.networkHost?.listeners?.find(listener => listener.scheme === scheme)?.port
    ?? (scheme === 'http' ? services.networkHost?.httpPort ?? 8096 : services.networkHost?.httpsPort ?? 8920);
  add('GET', '/System/Info', async context => ({ ...publicSystemInfo(context),
    ...(context.embyClient && { HttpServerPortNumber: listenerPort('http'), HttpsPortNumber: listenerPort('https') }),
    // These legacy SystemInfo properties have fixed defaults in the native DTO.
    CanSelfRestart: true, SystemArchitecture: 'X64', OperatingSystem: '', OperatingSystemDisplayName: '',
    HasUpdateAvailable: false, EncoderLocation: 'System', CanLaunchWebBrowser: false,
    HasPendingRestart: services.networkHost?.hasPendingRestart ?? false, IsShuttingDown: closing, CompletedInstallations: [],
    WebSocketPortNumber: services.networkHost?.httpPort ?? 8096,
    SupportsLibraryMonitor: Boolean(services.libraryMonitor),
    CastReceiverApplications: services.configuration.CastReceiverApplications ?? [],
    ProgramDataPath: services.applicationPaths?.programDataPath ?? null,
    ItemsByNamePath: services.applicationPaths?.metadataPath ?? null,
    InternalMetadataPath: services.applicationPaths?.metadataPath ?? null,
    CachePath: services.applicationPaths?.cachePath ?? null,
    TranscodingTempPath: services.encodingPaths && services.applicationPaths?.cachePath
      ? await services.encodingPaths.getTranscodePath() : null,
    // Web files are supplied by a separate static server.
    WebPath: null, LogPath: services.applicationPaths?.logDirectoryPath ?? null, PackageName: null
  }), { policy: 'FirstTimeSetupOrIgnoreParentalControl' });
  for (const [name, run] of Object.entries({ Cultures: () => data.cultures(localization.context.culture), Countries: () => data.countries,
    ParentalRatings: () => data.parentalRatings(services.configuration.MetadataCountryCode || 'US'), Options: () => data.options })) {
    add('GET', `/Localization/${name}`, run, { policy: 'FirstTimeSetupOrDefault' });
  }
  registerQuickConnectRoutes(add, services);
  registerConfigurationRoutes(add, services);
  registerFallbackFontRoutes(add, services);
  registerLiveTvTimerRoutes(add, services);
  registerLiveTvRecordingRoutes(add, services);
  registerLiveTvSourceRoutes(add, services);
  registerPasswordResetRoutes(add, services);
  registerDisplayPreferencesRoutes(add, services);
  registerStartupRoutes(add, services);
  registerApiKeyRoutes(add, services);
  registerActivityLogRoutes(add, services);
  registerMediaSegmentRoutes(add, services);
  registerLyricRoutes(add, services);
  registerSystemLifecycleRoutes(add, services);
  registerMigrationRoutes(add, services);
  registerBackupRoutes(add, services);
  registerSystemInformationRoutes(add, services, localization);
  registerClientLogRoutes(add, services, localization);
  registerEnvironmentRoutes(add, { ...services, localization });
  registerUserDataCopyRoutes(add, services);
  registerSearchHistoryRoutes(add, services);
  registerEmbyHomeSectionRoutes(add, services);
  registerPluginRoutes(add, services);
  registerDomainRoutes(add, services);
  registerPlaybackRoutes(add, services);
  registerMatroskaProxyRoute(add, services.matroskaProxy);
  registerCrossSourceWatchRoutes(add, services);
  registerLegacyHlsCacheRoutes(add, services);
  registerSubtitleManagementRoutes(add, services);
  registerVideoVersionRoutes(add, services);
  registerTrickplayRoutes(add, services);
  registerSessionControlRoutes(add, services);
  registerMetadataRoutes(add, services);
  registerImageRoutes(add, services, registerThumbnailRoutes(add, services));
  registerBrandingRoutes(add, services);
  registerSyncPlayRoutes(add, services);
  registerScheduledTaskRoutes(add, services);
  registerPlaylistRoutes(add, services);
  registerCollectionRoutes(add, services);
  registerLibraryStructureRoutes(add, services);
  registerItemDeletionRoutes(add, services);
  registerMetadataEditorRoutes(add, services);
  if (services.plugins) await services.plugins.bind('route', (extension, id, admission) => {
    const declared = extension.policy ?? 'Default';
    const policy = Array.isArray(declared) ? Object.freeze([...declared]) : declared;
    if (!isAuthorizationPolicy(policy) && !(Array.isArray(policy) && policy.length && policy.every(isAuthorizationPolicy))) {
      throw new TypeError('Invalid plugin HTTP route authorization policy.');
    }
    const templateKey = (path: string) => path.replace(/\/$/u, '').toLowerCase().replace(/\{\w+\}/gu, '{}');
    if (!pluginRouteMethods.some(method => method === extension.method) || typeof extension.path !== 'string'
      || !extension.path.startsWith('/') || typeof extension.handle !== 'function'
      || routes.some(route => route.method === extension.method && templateKey(route.path) === templateKey(extension.path))) {
      throw new TypeError('Invalid or conflicting plugin HTTP route.');
    }
    const first = routes.length;
    add(extension.method, extension.path.replace(/\/$/u, '') || '/', async context => {
      context.signal.throwIfAborted();
      const result = await extension.handle(pluginRouteInput(context), pluginRouteReply(id, context));
      context.signal.throwIfAborted();
      if (admission?.isAdmitted() === false) return new HttpResult(503);
      return result instanceof HttpResult ? result : pluginJson(result);
    }, {
      // A plugin owns its JSON schema. The native object binder would
      // discard legal scalar, array and null documents before admission.
      policy, body: extension.body === true, bindBody: value => value,
      isAdmitted: admission?.isAdmitted, abortOnDisconnect: true,
    });
    const registered = routes.slice(first);
    return () => {
      for (const route of registered) { const index=routes.indexOf(route); if(index>=0)routes.splice(index,1); }
    };
  });
  const metrics = services.configuration.EnableMetrics === true ? new HttpMetrics() : undefined;
  let closing = false;
  let activeRequests = 0;
  let idle: PromiseWithResolvers<void> | undefined;
  const shutdown = new AbortController();
  const pendingResponses = new Set<ServerResponse>();
  let transportDeadline: ReturnType<typeof setTimeout> | undefined;
  const beginClose = () => {
    if (closing) return;
    closing = true;
    shutdown.abort();
    if (pendingResponses.size) {
      transportDeadline = setTimeout(() => {
        for (const response of pendingResponses) response.destroy();
      }, 5000);
      transportDeadline.unref();
    }
  };
  const drainRequests = async () => {
    while (activeRequests) { idle ??= Promise.withResolvers<void>(); await idle.promise; }
  };
  const runInContext = services.runWithContext ?? (<Result>(operation: () => Result) => operation());
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    const started = performance.now();
    const writeHead = response.writeHead.bind(response);
    type ResponseHeaders = OutgoingHttpHeaders | OutgoingHttpHeader[];
    // Both implicit headers (write/end) and streaming routes commit here.
    response.writeHead = function (status: number, messageOrHeaders?: string | ResponseHeaders, headers?: ResponseHeaders) {
      if (!response.headersSent) response.setHeader('X-Response-Time-ms', (performance.now() - started).toFixed(4));
      return typeof messageOrHeaders === 'string' || messageOrHeaders === undefined
        ? writeHead(status, messageOrHeaders, headers)
        : writeHead(status, messageOrHeaders);
    };
    let phase = 'admission';
    let disconnect: AbortController | undefined;
    let disconnectReleases: Array<() => Promise<void>> | undefined;
    if (closing) { response.writeHead(503); response.end(); return; }
    activeRequests++;
    const record = metrics?.begin(request.method);
    const written = Promise.withResolvers<void>();
    // At the transport boundary Node validates raw body bytes, status and
    // error values itself, including values supplied by plugin handlers.
    const transport: {
      write(body: unknown): boolean;
      destroy(error?: unknown): unknown;
      writeHead(status: unknown, headers: Readonly<Record<string, string>>): unknown;
    } = response;
    const bytes: { byteLength(body: unknown): number } = Buffer;
    const requestAborted = () => disconnect?.abort();
    const responseComplete = () => {
      response.off('finish', responseComplete);
      response.off('close', responseComplete);
      if (disconnect) request.off('aborted', requestAborted);
      pendingResponses.delete(response);
      if (!pendingResponses.size) clearTimeout(transportDeadline);
      if (!response.writableFinished) disconnect?.abort();
      record?.(response.writableFinished ? response.statusCode : 499);
      written.resolve();
    };
    if (response.writableFinished || response.destroyed) responseComplete();
    else {
      pendingResponses.add(response);
      response.once('finish', responseComplete);
      response.once('close', responseComplete);
    }
    try {
    await runInContext(async () => {
    const locale = localization.negotiate({ url: request.url, headers: request.headers });
    await localization.run(locale, async () => {
      response.setHeader('Content-Language', 'en-US');
      const send = (value: unknown) => {
        const result = value instanceof HttpResult ? value : new HttpResult(200, value);
        response.statusCode = result.status;
        if (result.headers) for (const [name, header] of Object.entries(result.headers)) response.setHeader(name, header);
        // A separately hosted Web client needs the same validator on a
        // snapshot and its 304. Only expose it on an admitted CORS response.
        if (result.headers?.ETag && response.hasHeader('Access-Control-Allow-Origin')) {
          const exposed = String(response.getHeader('Access-Control-Expose-Headers') ?? '').split(',');
          if (!exposed.some(name => name.trim().toLowerCase() === 'etag')) {
            response.appendHeader('Access-Control-Expose-Headers', 'ETag');
          }
        }
        if (result.body === undefined || result.status === 204) { response.end(); return; }
        const accept = request.headers.accept ?? '';
        const json = !result.text || accept.toLowerCase().includes('application/json');
        const profile = jsonProfile(accept);
        response.setHeader('Content-Type', json ? 'application/json' + (profile ? '; profile="' + profile + '"' : '') + '; charset=utf-8' : 'text/plain; charset=utf-8');
        const body = json ? stringifyNativeJson(result.body, { camel: profile === 'CamelCase' }) : result.body;
        if (!json) response.setHeader('Content-Length', bytes.byteLength(body));
        if (request.method !== 'HEAD') transport.write(body);
        response.end();
      };
      const requestInfo = services.network?.getRequestInfo(request) ?? requestNetworkInfo(request);
      try {
        phase = 'routing';
        const url = requestUrl(request);
        let path = requestPath(request);
        if (/%00/iu.test(url.pathname)) { send(new HttpResult(400)); return; }
        phase = 'base-url-redirect';
        const redirect = baseUrlRedirect(request, getNetworkConfiguration().BaseUrl);
        if (redirect !== null) { response.setHeader('Location', redirect); send(new HttpResult(302)); return; }
        phase = 'routing';
        const blocked = () => services.network && !requestIsLocal(requestInfo)
          && !services.network.shouldAllowServerAccess(requestInfo.remoteEndPoint);
        const prefix = baseUrl;
        if (prefix) {
          if (path.toLowerCase() !== prefix.toLowerCase() && !path.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) { send(new HttpResult(404)); return; }
          path = path.slice(prefix.length) || '/';
        }
        const applicationPath = path;
        const embyPath = /^\/(?:emby|mediabrowser)(?=\/|$)/iu.test(path);
        path = path.replace(/^\/(?:emby|mediabrowser)(?=\/|$)/iu, '') || '/';
        if (applyCors(request, response, services.configuration)) return;
        const httpsRedirect = services.networkHost?.httpsRedirect(request, requestInfo);
        if (httpsRedirect) { response.setHeader('Location', httpsRedirect); send(new HttpResult(307)); return; }
        const startupBlocked = () => {
          if (!services.networkHost || services.networkHost.coreStartupHasCompleted || applicationPath.toLowerCase() === '/system/ping') return false;
          response.writeHead(503, { 'Content-Type': 'text/html' });
          response.end(localization.text('StartupEmbyServerIsLoading'));
          return true;
        };
        const docs = /^\/api-docs\/(openapi\.json|(?:swagger|redoc)(?:\/index\.html|\/)?)$/iu.exec(applicationPath);
        if (docs || (metrics && /^\/metrics\/?$/iu.test(applicationPath))) {
          if (blocked()) { send(new HttpResult(503)); return; }
          if (startupBlocked()) return;
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.setHeader('Allow', 'GET, HEAD'); send(new HttpResult(405)); return;
          }
          if (docs) {
            const page = docs[1].toLowerCase();
            if (!page.includes('.')) {
              const relative = page.endsWith('/') ? 'index.html' : page + '/index.html';
              response.writeHead(302, { Location: relative }); response.end(); return;
            }
            const json = page === 'openapi.json';
            const document = apiDocument(routes, serverVersion, prefix, Boolean(metrics));
            const content = json ? JSON.stringify(document) : apiReference(document, page.startsWith('redoc/'));
            response.writeHead(200, { 'Content-Type': (json ? 'application/json' : 'text/html') + '; charset=utf-8',
              'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
              'Cache-Control': 'no-store' });
            response.end(request.method === 'HEAD' ? undefined : content);
            return;
          }
          response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(request.method === 'HEAD' ? undefined : metrics?.render());
          return;
        }
        if (/^\/health\/?$/iu.test(applicationPath)) {
          if (blocked()) { send(new HttpResult(503)); return; }
          if (startupBlocked()) return;
          let healthy = false;
          try {
            await services.store.run(database => database.client.query('SELECT 1'));
            healthy = true;
          } catch (error) { onError(error, { request, phase: 'database-health' }); }
          response.writeHead(healthy ? 200 : 503, {
            'Content-Type': 'text/plain', 'Cache-Control': 'no-store, no-cache',
            'Pragma': 'no-cache', 'Expires': 'Thu, 01 Jan 1970 00:00:00 GMT',
          });
          response.end(request.method === 'HEAD' ? undefined : healthy ? 'Healthy' : 'Unhealthy');
          return;
        }
        if (/^\/(?:System\/Info(?:\/Public)?|web)\/?$/iu.test(path)) {
          response.appendHeader('Vary', 'Authorization, X-Emby-Authorization, X-Emby-Client, X-Emby-Token, X-MediaBrowser-Token');
        }
        if (/^\/web\/?$/iu.test(path)) response.appendHeader('Vary', 'Accept, Sec-Fetch-Mode, Sec-Fetch-Dest');
        if (serveClient && !embyPath) {
          const asset = webAsset(path, request);
          if (asset !== undefined) {
            if (blocked()) { send(new HttpResult(503)); return; }
            if (startupBlocked()) return;
            await serveClient(asset, request, response);
            return;
          }
        }
        const matching = routes.filter(route => {
          if (route.isAdmitted?.() === false) return false;
          const match = route.pattern.exec(path);
          return match && route.names.every((name, index) => !route.constraints[name] || route.constraints[name](match[index + 1]));
        });
        let route: RegisteredRoute | undefined;
        for (const candidate of matching) {
          if (candidate.method === request.method && (!route || candidate.precedence < route.precedence)) route = candidate;
        }
        if (!route) {
          if (blocked()) { send(new HttpResult(503)); return; }
          if (startupBlocked()) return;
          if (matching.length) response.setHeader('Allow', [...new Set(matching.map(route => route.method))].join(', '));
          send(new HttpResult(matching.length ? 405 : 404)); return;
        }
        // A poster loaded by an ordinary <img> can populate the immutable
        // browser cache before Jellyfin Web asks for the same URL with CORS.
        // Keep the wildcard representation identical with and without Origin.
        // Restricted hosts already vary by Origin, including on a denial.
        if (route.cachePublicImage && request.headers.origin === undefined && allowsAnyOrigin(services.configuration)) {
          response.setHeader('Access-Control-Allow-Origin', '*');
        }
        if (route.corsExposeHeaders?.length && response.hasHeader('Access-Control-Allow-Origin')) {
          response.setHeader('Access-Control-Expose-Headers', route.corsExposeHeaders.join(', '));
        }
        const matched = route.pattern.exec(path);
        if (!matched) throw new TypeError('Expected the selected HTTP route to match.');
        const values = matched.slice(1);
        const params = Object.fromEntries(route.names.map((name, index) => [name, values[index]]));
        const remoteEndPoint = requestInfo.remoteEndPoint;
        let auth: RouteAuthentication;
        phase = 'authentication';
        try { auth = await authentication.authenticate(request, { skipDeviceUpdate: Boolean(blocked()) }); }
        catch (error) { if (failureProperty(error, 'status') !== 401) throw error; auth = { ...authentication.read(request), IsAuthenticated: false }; }
        const embyClient = isEmbyClient({ request, auth, embyPath });
        let isPublic = false;
        if (typeof route.isPublic === 'function') {
          try { isPublic = Boolean(route.isPublic({ request, query: url.searchParams, params, hasToken: Boolean(auth.Token) })); }
          catch (error) {
            if (!(error instanceof BindingError)) throw error;
            isPublic = false;
          }
        } else {
          isPublic = Boolean(route.isPublic);
        }
        if (!isPublic) {
          phase = 'authorization';
          try {
            const policy = typeof route.policy === 'function' ? route.policy({ request, auth, embyPath, embyClient, url, params }) : route.policy;
            authentication.authorize(auth, { policy, remoteEndPoint, startupWizardCompleted: Boolean(services.configuration.IsStartupWizardCompleted) });
          }
          catch (error) {
            const status = failureProperty(error, 'status');
            if (status !== 401 && status !== 403) throw error;
            if (embyClient && status === 401) await embyTextResponse(401, 'Access token is invalid or expired.').send(request, response);
            else send(new HttpResult(status));
            return;
          }
        }
        phase = 'network-access';
        if (blocked()) { send(new HttpResult(503)); return; }
        if (startupBlocked()) return;
        let body: unknown, queryInput: unknown, queryError: BindingError | undefined;
        if (route.bindQuery || route.bindAuthorizedPath) {
          phase = 'query-binding';
          try { queryInput = route.bindAuthorizedPath ? route.bindAuthorizedPath(params, auth) : route.bindQuery?.(url.searchParams, params); }
          catch (error) { if (!(error instanceof BindingError)) throw error; queryError = error; }
        }
        if (route.body) {
          phase = 'body-binding';
          const abortBody = () => request.destroy();
          shutdown.signal.addEventListener('abort', abortBody, { once:true });
          try {
            shutdown.signal.throwIfAborted();
            const bodyRoute = route;
            body = await readBody(request, { allowForm: route.allowForm === 'emby' ? embyClient : route.allowForm, optional: route.optionalBody,
              bind: bodyRoute.bindBody && ((body, source, form) => bodyRoute.bindBody?.(body, source, { embyClient, form })), objectType: route.bodyType,
              document: route.bodyDocument,
              allowTextJson: embyClient && /^json$/iu.test(queryValue(url.searchParams, 'reqformat') ?? '') });
          }
          catch (error) {
            if (route.bodyParameter && error instanceof BindingError && !error.modelValidated && !Object.hasOwn(error.errors, route.bodyParameter)) {
              error.errors[route.bodyParameter] = [`The ${route.bodyParameter} field is required.`];
            }
            if (queryError && error instanceof BindingError) error.errors = { ...queryError.errors, ...error.errors };
            throw error;
          }
          finally { shutdown.signal.removeEventListener('abort', abortBody); }
        }
        if (queryError) throw queryError;
        phase = 'action';
        let signal = shutdown.signal;
        if (route.abortOnDisconnect) {
          // Keep the original reason through every layer. A request can be
          // aborted before admission, or finish reading before its peer leaves.
          disconnect = new AbortController();
          if (request.aborted || ((response.destroyed || response.closed || request.socket.destroyed) && !response.writableFinished)) disconnect.abort();
          else if (!response.writableFinished) request.once('aborted', requestAborted);
          signal = AbortSignal.any([signal, disconnect.signal]);
        }
        const result = await route.run({ request, requestInfo, url, query: url.searchParams, queryInput, params, auth, embyPath, embyClient, remoteEndPoint, body, signal,
          onDisconnect: disconnect ? release => { (disconnectReleases ??= []).push(release); } : undefined });
        if (result instanceof BinaryResult) {
          phase = 'response-stream';
          const abortStream = () => response.destroy();
          shutdown.signal.addEventListener('abort', abortStream, { once:true });
          try {
            if (shutdown.signal.aborted) abortStream();
            else await result.send(request, response);
          } finally { shutdown.signal.removeEventListener('abort', abortStream); }
        }
        else send(result);
      } catch (error) {
        if (disconnect?.signal.aborted && error === disconnect.signal.reason) return;
        if (response.destroyed) { onError(error, { request, phase }); return; }
        if (error instanceof HttpResult) { send(error); return; }
        if (error instanceof BindingError) { send(new HttpResult(400, error.problem())); return; }
        onError(error, { request, phase });
        if (response.headersSent) { if (!response.writableEnded) transport.destroy(error); return; }
        if (phase === 'base-url-redirect') { response.writeHead(500); response.end(); return; }
        const body = 'Error processing request.';
        const declared = response.getHeader('Content-Length');
        const length = declared === undefined ? undefined : Number(declared);
        // A physical file result can already have selected its framing. An
        // incomplete body ends with the connection so it cannot consume the next response.
        if (request.method !== 'HEAD' && length !== undefined && length !== Buffer.byteLength(body)) response.shouldKeepAlive = false;
        transport.writeHead(failureProperty(error, 'status') ?? failureProperty(error, 'statusCode') ?? 500, { 'Content-Type': 'text/plain' });
        response.end(length !== undefined && length < Buffer.byteLength(body) ? undefined : body);
      }
    });
    });
    } catch (error) {
      onError(error, { request, phase });
      if (!response.headersSent) { response.writeHead(500); response.end('Error processing request.'); }
      else if (!response.writableEnded) transport.destroy(error);
    } finally {
      // end() can leave bytes queued in the transport after the route and its
      // resource scope finished. A disconnected client also ends ownership.
      await written.promise;
      // The action may finish granting a resource after the socket has closed.
      // Drain its own leases only after both the action and transport settle.
      if (disconnect?.signal.aborted && disconnectReleases) {
        for (const release of disconnectReleases) {
          try { await release(); }
          catch (error) { onError(error, { request, phase: 'disconnect' }); }
        }
      }
      if (--activeRequests === 0) { idle?.resolve(); idle = undefined; }
    }
  };
  const webSockets = services.sessions ? createWebSocketServer({ ...services, get configuration() { return services.configuration; }, localization }) : undefined;
  const outboundProxy = services.outboundProxy;
  const scoped: typeof handler = outboundProxy
    ? (request, response) => outboundProxy.runRequest(() => handler(request, response)) : handler;
  return { handler: scoped, localization, webSockets, beginClose, drainRequests,
    get implementedRoutes() { return routes.filter(route => route.isAdmitted?.() !== false).map(route => `${route.method} ${route.path}`); } };
}
