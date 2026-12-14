import type { RegisteredRoute } from './application.js';
import { apiContract, ApiModels, apiResponses, type ApiSchema } from './api-models.js';

type Route = Pick<RegisteredRoute, 'method' | 'path' | 'names' | 'body' | 'bodyType' | 'optionalBody'
  | 'allowForm' | 'isPublic' | 'policy' | 'isAdmitted'>;

function operation(route: Route, models: ApiModels) {
  const contract = apiContract(route.method, route.path);
  const bodySchema = contract.body ? models.schema(contract.body) : {};
  const query = Object.entries(contract.query ?? {}).map(([name, type]) => {
    const schema = models.schema(type);
    return { name, in: 'query', required: contract.required?.includes(name) ?? false, schema,
      ...(schema.type === 'array' && { style: 'form', explode: false }) };
  });
  const anonymous = route.isPublic === true;
  const conditional = typeof route.isPublic === 'function';
  const media = route.path.endsWith('/PlaybackInfo')
    || (route.method === 'GET' || route.method === 'HEAD') && /^\/(?:Videos|Audio)\/\{[^}]+\}\//iu.test(route.path);
  const authentication = [{ MediaBrowser: [] }, ...(media ? [{ EmbyToken: [] }, { ApiKey: [] }, { EmbyApiKey: [] }, { EmbyQueryToken: [] }] : [])];
  const policies = typeof route.policy === 'function' ? ['Conditional'] : [route.policy].flat();
  const content = {
    'application/json': { schema: bodySchema },
    ...(route.allowForm ? { 'application/x-www-form-urlencoded': {
      schema: contract.body ? bodySchema : { type: 'object', additionalProperties: { type: 'string' } },
      ...(route.allowForm === 'emby' ? { 'x-client': 'Emby' } : {}),
    } } : {}),
  };
  return {
    tags: [route.path.split('/')[1] || 'System'],
    operationId: route.method.toLowerCase() + route.path.replace(/\{(\w+)\}/gu, 'by_$1').replace(/\W+/gu, '_'),
    summary: route.method + ' ' + route.path,
    parameters: [...route.names.map((name, index) => ({ name, in: 'path', required: true,
      schema: models.schema(contract.path?.[index] ?? 'string') })), ...query],
    security: anonymous ? [] : conditional ? [{}, ...authentication] : authentication,
    'x-authorization-policies': anonymous ? [] : policies,
    ...(route.body ? { requestBody: { required: !route.optionalBody, description: route.bodyType, content } } : {}),
    responses: apiResponses(contract, models, route.method === 'HEAD'),
  };
}

export function apiDocument(routes: readonly Route[], version: string, baseUrl: string, metrics: boolean) {
  const models = new ApiModels();
  const paths: Record<string, Record<string, ReturnType<typeof operation>>> = {};
  const append = (route: Route) => {
    if (route.isAdmitted?.() === false) return;
    const methods = paths[route.path] ??= {};
    methods[route.method.toLowerCase()] = operation(route, models);
  };
  for (const route of routes) append(route);
  for (const path of metrics ? ['/health', '/metrics'] : ['/health']) {
    for (const method of ['GET', 'HEAD']) append({ path, method, names: [], isPublic: true, policy: 'Default',
      body: false, optionalBody: false, allowForm: false });
  }
  return {
    openapi: '3.0.3',
    info: { title: 'MediaManager API', version, description: 'Live routes with Jellyfin query parameters and data models. Client extensions and plugin responses may include additional fields.' },
    servers: [{ url: baseUrl || '/' }],
    components: { schemas: models.schemas, securitySchemes: {
      MediaBrowser: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'MediaBrowser Token="your access token"' },
      EmbyToken: { type: 'apiKey', in: 'header', name: 'X-Emby-Token' },
      EmbyQueryToken: { type: 'apiKey', in: 'query', name: 'X-Emby-Token' },
      ApiKey: { type: 'apiKey', in: 'query', name: 'ApiKey', description: 'Jellyfin media URL access token.' },
      EmbyApiKey: { type: 'apiKey', in: 'query', name: 'api_key', description: 'Emby media URL access token.' },
    } },
    paths,
  };
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function typeName(schema: ApiSchema): string {
  if (schema.items) return typeName(schema.items) + '[]';
  return schema.$ref?.split('/').at(-1) ?? schema.format ?? schema.type ?? 'any';
}

// Both conventional entry points work offline without sending the server URL to a hosted renderer.
export function apiReference(document: ReturnType<typeof apiDocument>, expanded: boolean) {
  const groups = new Map<string, string[]>();
  for (const path of Object.keys(document.paths).sort()) {
    for (const item of Object.values(document.paths[path])) {
      const group = item.tags[0], rows = groups.get(group) ?? [];
      const access = item.security.length === 0 ? 'Public' : item.security.some(entry => !Object.keys(entry).length)
        ? 'Conditional' : item['x-authorization-policies'].join(', ');
      const body = item.requestBody;
      const formats = body ? Object.keys(body.content).join(', ') : '';
      const parameters = item.parameters.filter(field => field.in === 'query')
        .map(field => escapeHtml(field.name + (field.required ? '' : '?') + ' · ' + typeName(field.schema))).join(', ');
      const responses = Object.entries(item.responses).map(([code, value]) => {
        const content = Object.values(value.content ?? {})[0];
        return escapeHtml(code + (content ? ' · ' + typeName(content.schema) : ''));
      }).join(', ');
      rows.push(`<details${expanded ? ' open' : ''}><summary><code>${escapeHtml(item.summary)}</code></summary>
<p>Access · ${escapeHtml(access)}</p>${body ? `<p>${body.required ? 'Required' : 'Optional'} body · ${formats} ${escapeHtml(body.description ?? typeName(body.content['application/json'].schema))}</p>` : ''}
${parameters ? `<p>Query · ${parameters}</p>` : ''}<p>Responses · ${responses}</p></details>`);
      groups.set(group, rows);
    }
  }
  const entries = Array.from(groups);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MediaManager API</title><style>
body{max-width:65rem;margin:auto;padding:2rem;font:1rem/1.5 system-ui;color:#192539;background:#fafbfc}
nav{display:flex;flex-wrap:wrap;gap:.45rem 1rem}a{color:#14539e}summary{cursor:pointer;overflow-wrap:anywhere}
details{padding:.75rem 1rem;background:white;border-bottom:1px solid #dfe4ec}details p{margin:.5rem 1rem;color:#425368}
</style></head><body><h1>MediaManager API · ${escapeHtml(document.info.version)}</h1>
<p>${escapeHtml(document.info.description)}</p><p><a href="../openapi.json">OpenAPI JSON</a></p>
<nav>${entries.map(([key], i) => `<a href="#group-${i}">${escapeHtml(key)}</a>`).join('')}</nav>
${entries.map(([key, rows], i) => `<h2 id="group-${i}">${escapeHtml(key)}</h2>${rows.join('')}`).join('')}
</body></html>`;
}
