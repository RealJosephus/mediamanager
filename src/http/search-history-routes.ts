import { BindingError, guidValue, HttpResult, noContent } from './binding.js';
import { accountRevisionCheck } from './configuration-revision.js';
import { bindJsonModel, type JsonModelObjectRule, type JsonModelSchema } from './json-model-binding.js';
import { embyTextResponse } from './client-protocol.js';
import { clearSearchHistory, markSearchedItems } from '../sessions/search-history.js';
import { failureProperty } from '../core/operation-failure.js';
import type { PostgresDatabase } from '../database/postgres.js';
import type { UserDataItem } from '../sessions/user-data-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { ApplicationAuthentication, RouteContext, RouteRegistrar } from './route-contracts.js';

const maxSearchedItemsBatch = 500;
const schema = { definitions: { SearchedItems: { defaults: { Ids: null }, fields: { Ids: {
  type: 'array', nullable: true, clrType: 'System.String[]', item: { type: 'string', nullable: true, clrType: 'System.String' },
} } } } } satisfies JsonModelSchema;
const root = { type: 'object', reference: 'SearchedItems', clrType: 'SearchedItems' } satisfies JsonModelObjectRule;

type SearchHistoryServices = Parameters<typeof markSearchedItems<UserSnapshot, UserDataItem, PostgresDatabase>>[0]
  & Parameters<typeof clearSearchHistory<PostgresDatabase>>[0] & {
    users: Parameters<typeof accountRevisionCheck>[1];
    authentication: Pick<ApplicationAuthentication, 'authenticate' | 'authorize'>;
    configuration: { IsStartupWizardCompleted?: boolean };
  };

function bindSearchBody(body: unknown, source: string) {
  const dto = bindJsonModel(body, { schema, root, source });
  const Ids = dto?.Ids;
  if (Ids === null) return { Ids };
  if (!Array.isArray(Ids) || !Ids.every((entry: unknown): entry is string | null => entry === null || typeof entry === 'string')) {
    throw new TypeError('Expected a bound searched item list.');
  }
  return { Ids };
}

export function registerSearchHistoryRoutes(add: RouteRegistrar, services: SearchHistoryServices) {
  const handle = (clear: boolean) => async (context: RouteContext<ReturnType<typeof bindSearchBody> | undefined, undefined>) => {
    try {
      const requested = guidValue(context.params.userId, 'userId', '');
      if (clear && requested !== context.auth.UserId && !context.auth.IsAdministrator) {
        const user = context.auth.User;
        if (!user) throw new TypeError('Expected an authenticated user.');
        return embyTextResponse(403, `User ${user.Username} does not have access to ManageServer feature.`);
      }
      const owner = clear || context.auth.IsAdministrator ? requested : context.auth.UserId ?? '';
      if (clear) {
        const check = accountRevisionCheck(context, services.users);
        await clearSearchHistory(services, owner, check && (async user => {
          // A queued clear can outlive the caller's grant or the reviewed account.
          // Reentrant authentication reads the writer's snapshot without touching the device.
          const current = await services.authentication.authenticate(context.request, { skipDeviceUpdate: true });
          services.authentication.authorize(current, { policy: 'Default', remoteEndPoint: context.remoteEndPoint,
            startupWizardCompleted: Boolean(services.configuration.IsStartupWizardCompleted) });
          if (current.UserId !== context.auth.UserId || current.IsAdministrator !== context.auth.IsAdministrator ||
              !current.IsAdministrator && current.UserId !== owner) throw new HttpResult(403);
          if (!user) throw new HttpResult(404);
          if (!current.IsAdministrator && !user.EnableUserPreferenceAccess) throw new HttpResult(403);
          check(user);
        }));
      } else {
        if (!context.body) throw new TypeError('Expected a searched item request body.');
        if (context.body.Ids === null) return embyTextResponse(500, 'Object reference not set to an instance of an object.');
        if (context.body.Ids.length > maxSearchedItemsBatch) return embyTextResponse(400, 'Too many searched item ids.');
        const ids = context.body.Ids.map(id => guidValue(id, 'id', ''));
        await markSearchedItems(services, owner, ids);
      }
      return noContent();
    } catch (error) {
      if (error instanceof BindingError) return embyTextResponse(500, 'Unrecognized Guid format.');
      const message = failureProperty(error, 'message');
      if (failureProperty(error, 'status') === 500 && typeof message === 'string') return embyTextResponse(500, message);
      throw error;
    }
  };
  add('POST', '/Users/{userId}/SearchedItems', handle(false), { body: true, bindBody: bindSearchBody });
  add('POST', '/Users/{userId}/RecentlySearched/Delete', handle(true));
}
