import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthorizationInfo } from '../core/authorization.js';
import type { LosslessJsonValue } from '../core/json.js';
import type { RequestNetworkInfo } from '../network/http-request.js';
import type { RequestAuthentication } from '../users/authentication-service.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { ParsedRequestBody } from './binding.js';

export type RouteParameters = Readonly<Record<string, string | undefined>>;
export type EmptyRequestBody = Readonly<Record<string, undefined>>;
type PathParameterNames<Path extends string> = Path extends `${string}{${infer Name}}${infer Rest}`
  ? Name | PathParameterNames<Rest> : never;
export type PathParameters<Path extends string> = Path extends string
  ? RouteParameters & Readonly<Record<PathParameterNames<Path>, string>> : never;

export type RouteAuthentication = RequestAuthentication<UserSnapshot> | (AuthorizationInfo & {
  IsAuthenticated: false;
  User?: undefined;
  UserId?: undefined;
  IsApiKey?: undefined;
  IsAdministrator?: undefined;
});

export interface RoutePublicContext<Parameters extends RouteParameters = RouteParameters> {
  request: IncomingMessage;
  query: URLSearchParams;
  params: Parameters;
  hasToken?: boolean;
}

export interface RoutePolicyContext<Parameters extends RouteParameters = RouteParameters> {
  request: IncomingMessage;
  auth: RouteAuthentication;
  embyPath: boolean;
  embyClient: boolean;
  url: URL;
  params: Parameters;
}

export interface RouteContext<Body = unknown, QueryInput = unknown, Parameters extends RouteParameters = RouteParameters>
  extends RoutePublicContext<Parameters>, RoutePolicyContext<Parameters> {
  requestInfo: RequestNetworkInfo;
  remoteEndPoint: RequestNetworkInfo['remoteEndPoint'];
  body: Body;
  queryInput: QueryInput;
  signal: AbortSignal;
  /** Undo ownership granted by an action if the response never reaches the transport. */
  onDisconnect?(release: () => Promise<void>): void;
}

export type RoutePolicy = string | readonly string[];
export interface ApplicationAuthentication {
  read(request: IncomingMessage): AuthorizationInfo;
  authenticate(request: IncomingMessage, options?: { skipDeviceUpdate?: boolean }): RouteAuthentication | PromiseLike<RouteAuthentication>;
  authorize(auth: RouteAuthentication, options: { policy: RoutePolicy; remoteEndPoint: string | null; startupWizardCompleted: boolean }): unknown;
  isLocalNetwork(address: string | null): boolean;
}
export interface RouteBindingContext { embyClient: boolean; form?: boolean }
export type RouteBodyBinder<Body> = (body: LosslessJsonValue, source: string, context: RouteBindingContext) => Body;
export type RouteQueryBinder<QueryInput, Parameters extends RouteParameters = RouteParameters> = (query: URLSearchParams, params: Parameters) => QueryInput;
export type RouteHandler<Body = unknown, QueryInput = unknown, Parameters extends RouteParameters = RouteParameters> =
  (context: RouteContext<Body, QueryInput, Parameters>) => unknown;
export type HttpHandler = (request: IncomingMessage, response: ServerResponse) => unknown;

export interface RouteOptions<Body, QueryInput, Parameters extends RouteParameters = RouteParameters> {
  policy?: RoutePolicy | ((context: RoutePolicyContext<Parameters>) => RoutePolicy);
  public?: boolean | ((context: RoutePublicContext<Parameters>) => boolean);
  body?: boolean;
  allowForm?: boolean | 'emby';
  optionalBody?: boolean;
  bindBody?: RouteBodyBinder<Body>;
  bindQuery?: RouteQueryBinder<QueryInput, Parameters>;
  /** Bind a path to the authenticated caller before reading a body. */
  bindAuthorizedPath?: (params: Parameters, auth: RouteAuthentication) => QueryInput;
  bodyParameter?: string;
  bodyType?: string;
  bodyDocument?: boolean;
  constraints?: Readonly<Record<string, ((value: string) => boolean) | undefined>>;
  abortOnDisconnect?: boolean;
  corsExposeHeaders?: readonly string[];
  cachePublicImage?: boolean;
  isAdmitted?: () => boolean;
}

// Registration infers the action's body and query from their supplied binders.
// The optional-body branch can receive an empty parsed object before binding.
export interface RouteRegistrar {
  <const Path extends string, Body, QueryInput = undefined>(method: string, paths: Path | readonly Path[],
    run: RouteHandler<Awaited<NoInfer<Body>>, NoInfer<QueryInput>, PathParameters<Path>>,
    options: RouteOptions<Body, QueryInput, PathParameters<Path>> & { body: true; bindBody: RouteBodyBinder<Body>; optionalBody?: false }): void;
  <const Path extends string, Body, QueryInput = undefined>(method: string, paths: Path | readonly Path[],
    run: RouteHandler<Awaited<NoInfer<Body>> | EmptyRequestBody, NoInfer<QueryInput>, PathParameters<Path>>,
    options: RouteOptions<Body, QueryInput, PathParameters<Path>> & { body: true; bindBody: RouteBodyBinder<Body>; optionalBody: boolean }): void;
  <const Path extends string, QueryInput = undefined>(method: string, paths: Path | readonly Path[],
    run: RouteHandler<ParsedRequestBody, NoInfer<QueryInput>, PathParameters<Path>>,
    options: RouteOptions<never, QueryInput, PathParameters<Path>> & { body: true; bindBody?: undefined }): void;
  <const Path extends string, QueryInput = undefined>(method: string, paths: Path | readonly Path[],
    run: RouteHandler<undefined, NoInfer<QueryInput>, PathParameters<Path>>,
    options?: RouteOptions<never, QueryInput, PathParameters<Path>> & { body?: false; bindBody?: undefined }): void;
  <const Path extends string, Body, QueryInput = undefined>(method: string, paths: Path | readonly Path[],
    run: RouteHandler<Awaited<NoInfer<Body>> | ParsedRequestBody | undefined, NoInfer<QueryInput>, PathParameters<Path>>,
    options: RouteOptions<Body, QueryInput, PathParameters<Path>>): void;
}
