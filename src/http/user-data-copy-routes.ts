import { BindingError, HttpResult, guidValue, noContent } from './binding.js';
import { bindJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { copyUserData, userDataCopyOptions } from '../users/user-data-copy.js';
import { embyTextResponse } from './client-protocol.js';
import { failureProperty } from '../core/operation-failure.js';
import { configurationCheck } from './configuration-revision.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { RouteRegistrar } from './route-contracts.js';

const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const array = { type: 'array', clrType: 'System.String[]', nullable: false, item: string } satisfies JsonModelRule;
const schema = { definitions: { UserDataCopy: {
  defaults: { ToUserIds: [], CopyOptions: [] }, fields: { ToUserIds: array, CopyOptions: array },
} } } satisfies JsonModelSchema;
const root = { type: 'object', reference: 'UserDataCopy', clrType: 'UserDataCopy' } satisfies JsonModelObjectRule;

function nullableTextArray(value: unknown): value is (string | null)[] {
  return Array.isArray(value) && value.every((entry: unknown) => entry === null || typeof entry === 'string');
}

function bindCopyBody(body: unknown, source: string) {
  const dto = bindJsonModel(body, { schema, root, source });
  const { ToUserIds, CopyOptions } = dto ?? {};
  if (!nullableTextArray(ToUserIds) || !nullableTextArray(CopyOptions)) throw new TypeError('Expected bound user data copy arrays.');
  return { ToUserIds, CopyOptions };
}

function guid(value: string | null | undefined) {
  try { return guidValue(value, 'userId'); }
  catch (error) {
    if (!(error instanceof BindingError)) throw error;
    throw new HttpResult(500, 'Unrecognized Guid format.', { text: true });
  }
}

export function registerUserDataCopyRoutes(add: RouteRegistrar, services: Parameters<typeof copyUserData>[0]) {
  add('GET', '/Users/CopyDataOptions', () => ({ DataOptions: userDataCopyOptions }), { policy: 'RequiresElevation' });
  add('POST', '/Users/{userId}/CopyData', async context => {
    const body = context.body;
    const check = context.embyClient ? undefined : configurationCheck(context.request, 'user', (account: UserSnapshot) =>
      services.users.getUserDto(account, context.auth.IsAdministrator));
    try {
      await copyUserData(services, guid(context.params.userId), body.ToUserIds.map(guid),
        body.CopyOptions.filter(option => option !== null), check);
    } catch (error) {
      if (error instanceof HttpResult && typeof error.body === 'string') return embyTextResponse(error.status, error.body);
      const message = failureProperty(error, 'message');
      if (failureProperty(error, 'status') === 500 && typeof message === 'string') return embyTextResponse(500, message);
      throw error;
    }
    return noContent();
  }, { policy: 'RequiresElevation', body: true, bindBody: bindCopyBody });
}
