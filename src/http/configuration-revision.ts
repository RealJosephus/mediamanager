import { createHash } from 'node:crypto';
import { stringifyNativeJson } from '../core/json.js';
import { booleanValue, httpError, queryValue, type QueryValues } from './binding.js';
import type { RouteContext } from './route-contracts.js';

// Use the same projection on both sides of the write queue. Native DTOs
// include Int64 values that cannot safely pass through JSON.stringify.
function revision(scope: string, value: unknown) {
  return createHash('sha256').update(stringifyNativeJson([scope, value])!).digest('hex');
}

export function configurationSnapshot({ auth, query, embyClient }: Pick<RouteContext, 'auth' | 'query' | 'embyClient'>,
  scope: string, value: unknown) {
  if (!booleanValue(queryValue(query, 'includeRevision'), 'includeRevision', false)) return value;
  if (!(auth.IsAdministrator || auth.IsApiKey)) throw httpError(403, 'Administrator access is required.');
  if (embyClient) throw httpError(400, 'Configuration revisions require the native representation.');
  return { Configuration: value, Revision: revision(scope, value) };
}

export function configurationCheck<T>(query: QueryValues, scope: string, project: (current: T) => unknown) {
  const expected = queryValue(query, 'configurationRevision');
  if (expected === undefined) return;
  if (!/^[a-f0-9]{64}$/u.test(expected)) throw httpError(400, 'A valid configuration revision is required.');
  return (current: T) => {
    if (revision(scope, project(current)) !== expected) throw httpError(409, 'Configuration has changed.');
  };
}
