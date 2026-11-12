interface MetadataRequestOptions {
  method?: string;
  token?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
  accept?: string;
  signal?: AbortSignal;
}

export function metadataHttpRequest(baseUrl: string, admin: string, testSignal: AbortSignal) {
  return async (route: string, { method = 'GET', token = admin, body, accept = 'application/json', headers, signal }: MetadataRequestOptions = {}) => {
    const response = await fetch(baseUrl + route, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Accept: accept, Connection: 'close', ...headers, ...(token ? { Authorization: `MediaBrowser Token="${token}"` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      signal: AbortSignal.any([testSignal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]) });
    const bytes = Buffer.from(await response.arrayBuffer()), contentType = response.headers.get('content-type');
    return { status: response.status, bytes, contentType, headers: response.headers,
      body: bytes.length && /^application\/(?:problem\+)?json/.test(contentType ?? '') ? JSON.parse(bytes.toString('utf8')) : undefined };
  };
}
