import { createHash } from 'node:crypto';
import { stringifyNativeJson } from '../core/json.js';
import { HttpResult } from './binding.js';
import { jsonProfile } from './json-profile.js';
import type { RouteContext } from './route-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';

type Request = { headers: Pick<RouteContext['request']['headers'], 'accept' | 'if-match' | 'if-none-match'> };

// Use the same projection on both sides of the write queue. Native DTOs
// include Int64 values that cannot safely pass through JSON.stringify.
export function entityTag(request: Request, scope: string, value: unknown) {
  const camel = jsonProfile(request.headers.accept ?? '') === 'CamelCase';
  return '"' + createHash('sha256').update(stringifyNativeJson([scope, value], { camel })!).digest('hex') + '"';
}

// Entity tags are quoted opaque values and may themselves contain commas.
function matches(header: string, tag: string, weak = false) {
  if (header.trim() === '*') return true;
  const token = /[ \t]*((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")[ \t]*(?:,|$)/y;
  let matched = false;
  if (!header) throw new HttpResult(400);
  while (token.lastIndex < header.length) {
    const item = token.exec(header);
    if (!item) throw new HttpResult(400);
    if (item[1] === tag || weak && item[1] === 'W/' + tag) matched = true;
  }
  return matched;
}

export function configurationSnapshot({ auth, request, embyClient }: Pick<RouteContext, 'auth' | 'request' | 'embyClient'>,
  scope: string, value: unknown, state: unknown = value) {
  if (embyClient || !(auth.IsAdministrator || auth.IsApiKey)) return value;
  return resourceSnapshot(request, scope, value, state);
}

/** Call only after the resource-specific access check has succeeded. */
export function resourceSnapshot(request: Request, scope: string, value: unknown, state: unknown = value) {
  const headers = { ETag: entityTag(request, scope, state), 'Cache-Control': 'private, no-cache' };
  const required = request.headers['if-match'], cached = request.headers['if-none-match'];
  if (required !== undefined && !matches(required, headers.ETag)) return new HttpResult(412);
  if (cached !== undefined && matches(cached, headers.ETag, true)) return new HttpResult(304, undefined, { headers });
  return new HttpResult(200, value, { headers });
}

export function configurationCheck<T>(request: Request, scope: string, project: (current: T) => unknown) {
  const expected = request.headers['if-match'];
  if (expected === undefined) return;
  return (current: T) => {
    if (!matches(expected, entityTag(request, scope, project(current)))) throw new HttpResult(412);
  };
}

/** Preconditions for a write to an existing resource. A matching
 * If-None-Match on an unsafe method fails the write instead of returning 304. */
export function checkResourceRevision(request: Request, scope: string, current: unknown, requireMatch: boolean) {
  const required = request.headers['if-match'], excluded = request.headers['if-none-match'];
  if (required === undefined && requireMatch) throw new HttpResult(428);
  if (required === undefined && excluded === undefined) return;
  const tag = entityTag(request, scope, current);
  if (required !== undefined && !matches(required, tag) || excluded !== undefined && matches(excluded, tag, true)) {
    throw new HttpResult(412);
  }
}

export function accountRevisionCheck(context: Pick<RouteContext, 'auth' | 'request'>, users: Pick<UserService, 'getUserDto'>,
  includeSubtitlePermissions = false) {
  return configurationCheck(context.request, 'user', (user: UserSnapshot) =>
    users.getUserDto(user, context.auth.IsAdministrator, includeSubtitlePermissions));
}
