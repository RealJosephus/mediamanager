import type { RegisteredRoute } from './application.js';

type Route = Pick<RegisteredRoute, 'method' | 'path' | 'names' | 'body' | 'bodyType' | 'optionalBody'
  | 'allowForm' | 'isPublic' | 'policy' | 'isAdmitted'>;

function operation(route: Route) {
  const anonymous = route.isPublic === true;
  const conditional = typeof route.isPublic === 'function';
  const policies = typeof route.policy === 'function' ? ['Conditional'] : [route.policy].flat();
  const content = {
    'application/json': { schema: {} },
    ...(route.allowForm ? { 'application/x-www-form-urlencoded': {
      schema: { type: 'object', additionalProperties: { type: 'string' } },
      ...(route.allowForm === 'emby' ? { 'x-client': 'Emby' } : {}),
    } } : {}),
  };
  return {
    tags: [route.path.split('/')[1] || 'System'],
    summary: route.method + ' ' + route.path,
    parameters: route.names.map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
    security: anonymous ? [] : conditional ? [{}, { MediaBrowser: [] }] : [{ MediaBrowser: [] }],
    'x-authorization-policies': anonymous ? [] : policies,
    ...(route.body ? { requestBody: { required: !route.optionalBody, description: route.bodyType, content } } : {}),
    responses: { default: { description: 'HTTP response from the server.' } },
  };
}

export function apiDocument(routes: readonly Route[], version: string, baseUrl: string, metrics: boolean) {
  const paths: Record<string, Record<string, ReturnType<typeof operation>>> = {};
  const append = (route: Route) => {
    if (route.isAdmitted?.() === false) return;
    const methods = paths[route.path] ??= {};
    methods[route.method.toLowerCase()] = operation(route);
  };
  for (const route of routes) append(route);
  for (const path of metrics ? ['/health', '/metrics'] : ['/health']) {
    for (const method of ['GET', 'HEAD']) append({ path, method, names: [], isPublic: true, policy: 'Default',
      body: false, optionalBody: false, allowForm: false });
  }
  return {
    openapi: '3.0.3',
    info: { title: 'MediaManager API', version, description: 'Registered routes, path parameters, request formats and access policies. Query and response models are not included.' },
    servers: [{ url: baseUrl || '/' }],
    components: { securitySchemes: { MediaBrowser: { type: 'apiKey', in: 'header', name: 'Authorization',
      description: 'MediaBrowser Token="your access token"' } } },
    paths,
  };
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// Both conventional entry points work offline without sending the server URL to a hosted renderer.
export function apiReference(document: ReturnType<typeof apiDocument>, expanded: boolean) {
  const groups = new Map<string, string[]>();
  for (const path of Object.keys(document.paths).sort()) {
    for (const item of Object.values(document.paths[path])) {
      const group = item.tags[0], rows = groups.get(group) ?? [];
      const access = item.security.length === 0 ? 'Public' : item.security.length > 1 ? 'Conditional' : item['x-authorization-policies'].join(', ');
      const body = item.requestBody;
      const formats = body ? Object.keys(body.content).join(', ') : '';
      rows.push(`<details${expanded ? ' open' : ''}><summary><code>${escapeHtml(item.summary)}</code></summary>
<p>Access · ${escapeHtml(access)}</p>${body ? `<p>${body.required ? 'Required' : 'Optional'} body · ${formats} ${escapeHtml(body.description ?? '')}</p>` : ''}</details>`);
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
