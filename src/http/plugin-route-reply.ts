import { withNativeNulls } from '../core/json.js';
import type { PluginRouteReply } from '../plugins/extension-contracts.js';
import { HttpResult, noContent } from './binding.js';
import { checkResourceRevision, resourceSnapshot } from './configuration-revision.js';
import type { RouteContext } from './route-contracts.js';

/** Native DTOs omit null properties by default. A plugin's explicit null
 * belongs to its JSON schema and must also participate in its validators. */
export function pluginJson(value: unknown): unknown {
  const copy: unknown = structuredClone(value);
  const seen = new WeakSet<object>();
  const visit = (item: unknown) => {
    if (!item || typeof item !== 'object' || seen.has(item)) return;
    seen.add(item);
    if (item instanceof Map || Array.isArray(item)) {
      for (const entry of item.values()) visit(entry);
      return;
    }
    const fields: string[] = [];
    for (const [key, entry] of Object.entries(item)) {
      if (entry === null) fields.push(key);
      else visit(entry);
    }
    if (fields.length) withNativeNulls(item, fields);
  };
  visit(copy);
  return copy;
}

/** Keep the socket and credentials out of the reply functions. An ETag
 * identifies one plugin resource and one viewer's projection of it. */
export function pluginRouteReply(id: string, { auth, request }: Pick<RouteContext, 'auth' | 'request'>): PluginRouteReply {
  const { accept, 'if-match': required, 'if-none-match': excluded } = request.headers;
  const conditions = { headers: { accept, 'if-match': required, 'if-none-match': excluded } };
  const read = request.method === 'GET' || request.method === 'HEAD';
  const identity = [id, auth.UserId, auth.IsApiKey === true, auth.IsAdministrator === true];
  const scope = (key: string) => {
    if (typeof key !== 'string' || !key.trim()) throw new TypeError('Expected a plugin resource key.');
    return 'plugin-route:' + JSON.stringify([...identity, key]);
  };
  return Object.freeze<PluginRouteReply>({
    json(status, body) {
      if (!Number.isInteger(status) || !([200, 201, 202].includes(status) || status >= 400 && status <= 599)
        || body === undefined) throw new TypeError('Expected a JSON body and a valid plugin response status.');
      return Object.freeze(new HttpResult(status, pluginJson(body)));
    },
    noContent() { return Object.freeze(noContent()); },
    snapshot(resource, body, revision) {
      if (!read || body === undefined) throw new TypeError('A plugin snapshot requires a GET or HEAD representation.');
      const result = resourceSnapshot(conditions, scope(resource), pluginJson(body), pluginJson(revision));
      if (result.headers) Object.freeze(result.headers);
      return Object.freeze(result);
    },
    checkRevision(resource, current, options) {
      if (read) throw new TypeError('A plugin revision check requires a write request.');
      checkResourceRevision(conditions, scope(resource), pluginJson(current), options?.requireMatch === true);
    },
  });
}
