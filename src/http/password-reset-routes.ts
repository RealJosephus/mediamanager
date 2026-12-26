import { BindingError } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelSchema } from './json-model-binding.js';
import { requestIsLocal } from '../network/http-request.js';
import type { PasswordResetService } from '../users/password-reset-service.js';
import { PASSWORD_RESET_PROVIDER } from '../users/native.js';
import type { RouteRegistrar } from './route-contracts.js';

function bodyBinding(type: string, field: string) {
  const schema = { definitions: { [type]: { defaults: { [field]: null }, required: [field], nonEmpty: [field], jsonRequired: [field],
    fields: { [field]: { type: 'string', clrType: 'System.String', nullable: true } } } } } satisfies JsonModelSchema;
  const root = { type: 'object', reference: type, clrType: 'Jellyfin.Api.Models.UserDtos.' + type } satisfies JsonModelObjectRule;
  return { body: true as const, bodyType: root.clrType, public: true, allowForm: 'emby' as const, bindBody(body: unknown, source: string) {
    if (body == null) throw new BindingError('', 'A non-empty request body is required.');
    const result = bindJsonModel(body, { schema, root, source });
    try { validateJsonModel(result, { schema, root }); }
    catch (error) { if (error instanceof BindingError) error.modelValidated = true; throw error; }
    const value = result?.[field];
    if (typeof value !== 'string') throw new TypeError('Expected a bound password reset field.');
    return { [field]: value };
  } };
}

interface PasswordResetRouteServices {
  passwordResets?: Pick<PasswordResetService<{ Id: string; Username: string }>, 'start' | 'redeem'>
    & { available?: () => { Name: string; Id: string }[] };
  authentication: { isLocalNetwork(address: string | null): boolean };
}

export function registerPasswordResetRoutes(add: RouteRegistrar, { passwordResets, authentication }: PasswordResetRouteServices) {
  add('GET', '/Auth/PasswordResetProviders', () => [{ Name: 'Default Password Reset Provider', Id: PASSWORD_RESET_PROVIDER },
    ...passwordResets?.available?.() ?? []], { policy: 'RequiresElevation' });
  if (!passwordResets) return;
  add('POST', '/Users/ForgotPassword', context => {
    const local = context.requestInfo ? requestIsLocal(context.requestInfo) : false;
    return passwordResets.start(context.body.EnteredUsername, local || authentication.isLocalNetwork(context.remoteEndPoint), context.signal);
  }, { ...bodyBinding('ForgotPasswordDto', 'EnteredUsername'), bodyParameter: 'forgotPasswordRequest' });
  add('POST', '/Users/ForgotPassword/Pin', context => passwordResets.redeem(context.body.Pin, context.signal), {
    ...bodyBinding('ForgotPasswordPinDto', 'Pin'), bodyParameter: 'forgotPasswordPinRequest'
  });
}
