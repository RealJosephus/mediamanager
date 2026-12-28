import { HttpResult, BindingError, booleanValue, guidValue, queryValue } from './binding.js';
import { BinaryResult } from './binary-result.js';
import { configurationCheck } from './configuration-revision.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelSchema } from './json-model-binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import { failureProperty } from '../core/operation-failure.js';
import type { QuickConnectService } from '../users/quick-connect-service.js';
import type { QueryValues } from './binding.js';
import type { RouteRegistrar } from './route-contracts.js';

const schema = { definitions: { QuickConnectDto: {
  defaults: { Secret: null }, required: ['Secret'], nonEmpty: ['Secret'],
  fields: { Secret: { type: 'string', clrType: 'System.String', nullable: true } }
} } } satisfies JsonModelSchema;
const root = { type: 'object', reference: 'QuickConnectDto', clrType: 'Jellyfin.Api.Models.UserDtos.QuickConnectDto' } satisfies JsonModelObjectRule;

function bindRequest(body: unknown, source: string) {
  if (body == null) throw new BindingError('', 'A non-empty request body is required.');
  const result = bindJsonModel(body, { schema, root, source });
  try { validateJsonModel(result, { schema, root }); }
  catch (error) { if (error instanceof BindingError) error.modelValidated = true; throw error; }
  const secret = result?.Secret;
  if (typeof secret !== 'string') throw new TypeError('Expected a bound Quick Connect secret.');
  return { Secret: secret };
}

function requiredQuery(query: QueryValues, name: string) {
  const value = queryValue(query, name);
  if (value === undefined || clrTrim(value) === '') throw new BindingError(name, `The ${name} field is required.`);
  return value;
}

const bindSecret = (query: QueryValues) => requiredQuery(query, 'secret');

function bindAuthorize(query: QueryValues) {
  const errors: Record<string, string[]> = {};
  let code: string | undefined, userId: string | undefined;
  try { code = requiredQuery(query, 'code'); } catch (error) { Object.assign(errors, failureProperty(error, 'errors')); }
  try {
    const value = queryValue(query, 'userId');
    userId = value === undefined || clrTrim(value) === '' ? undefined : guidValue(value, 'userId');
  } catch (error) { Object.assign(errors, failureProperty(error, 'errors')); }
  if (Object.keys(errors).length) {
    const error = new BindingError('', 'One or more validation errors occurred.'); error.errors = errors; throw error;
  }
  if (code === undefined) throw new TypeError('Expected a bound Quick Connect code.');
  return { code, userId };
}

function disabled(error: unknown) {
  if (failureProperty(error, 'status') === 401) return new HttpResult(401, 'Quick connect is disabled');
  throw error;
}

type QuickConnectRouteService = Pick<QuickConnectService<unknown>, 'enabled' | 'initiate' | 'connect' | 'authorize' | 'authenticate'>;

export function registerQuickConnectRoutes(add: RouteRegistrar, { quickConnect }: { quickConnect?: QuickConnectRouteService }) {
  if (!quickConnect) return;
  add('GET', '/QuickConnect/Enabled', () => quickConnect.enabled, { public: true });
  add('POST', '/QuickConnect/Initiate', context => {
    try { return quickConnect.initiate(context.auth); } catch (error) { return disabled(error); }
  }, { public: true });
  add('GET', '/QuickConnect/Connect', context => {
    try { return quickConnect.connect(context.queryInput); }
    catch (error) { return failureProperty(error, 'status') === 404 ? new HttpResult(404, 'Unknown secret') : disabled(error); }
  }, { public: true, bindQuery: bindSecret });
  add('POST', '/QuickConnect/Authorize', async context => {
    const { code, userId } = context.queryInput;
    const principal = context.auth.UserId || '00000000000000000000000000000000';
    const target = userId && !/^0{32}$/u.test(userId) ? userId : principal;
    if (target !== principal && !context.auth.IsAdministrator) throw Object.assign(new Error('Forbidden'), { status: 403 });
    const check = context.embyClient ? undefined : configurationCheck(context.request, 'user', value => value);
    const extended = check && !!context.auth.IsAdministrator &&
      booleanValue(queryValue(context.query, 'includeSubtitlePermissions'), 'includeSubtitlePermissions', false);
    try { return await quickConnect.authorize(target, code, check && {
      administration: !!context.auth.IsAdministrator, includeSubtitlePermissions: extended, check,
    }); }
    catch (error) { return disabled(error); }
  }, { bindQuery: bindAuthorize });
  add('POST', '/Users/AuthenticateWithQuickConnect', context => {
    try { return quickConnect.authenticate(context.body.Secret); }
    catch (error) {
      if (failureProperty(error, 'status') !== 404) throw error;
      // Missing, expired and signed-out secrets are ordinary negative
      // lookups. Preserve Jellyfin's non-negotiated text response without
      // reporting the client's failed redemption as a runtime fault.
      return new BinaryResult((_request, response) => {
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('Error processing request.');
      });
    }
  }, {
    public: true, body: true, bindBody: bindRequest, bodyParameter: 'request', bodyType: root.clrType
  });
}
