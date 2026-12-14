import { BindingError, noContent, queryValue } from './binding.js';
import { apiKeyDto } from '../users/api-key-service.js';
import type { ApiKeyService } from '../users/api-key-service.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { RouteQueryBinder, RouteRegistrar } from './route-contracts.js';

function required(value: string | undefined, name: string) {
  if (value === undefined || clrTrim(value) === '') throw new BindingError(name, `The ${name} field is required.`);
  return value;
}

const bindApplication: RouteQueryBinder<string> = query => required(queryValue(query, 'app'), 'app');
const bindKey: RouteQueryBinder<string> = (_query, params) => required(params.key, 'key');

export function registerApiKeyRoutes(add: RouteRegistrar, { apiKeys }: { apiKeys?: Pick<ApiKeyService, 'list' | 'create' | 'revoke'> }) {
  if (!apiKeys) return;
  const policy = 'RequiresElevation';
  add('GET', '/Auth/Keys', () => apiKeys.list(), { policy });
  add('POST', '/Auth/Keys', async context => apiKeyDto(await apiKeys.create(context.queryInput)), { policy, bindQuery: bindApplication });
  for (const [method, path] of [['DELETE', '/Auth/Keys/{key}'], ['POST', '/Auth/Keys/{key}/Delete']] as const) add(method, path, async context => {
    await apiKeys.revoke(context.queryInput);
    return noContent();
  }, { policy, bindQuery: bindKey });
}
