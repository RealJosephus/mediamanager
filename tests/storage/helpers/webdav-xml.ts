function escapeXml(value: unknown) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function resource(href: string, { directory = false, size = 10, etag = '"v1"', modified = 'Sun, 04 Oct 2026 01:02:03 GMT',
  created = '2026-10-04T01:02:03Z', contentType = 'application/octet-stream', prefix = 'd', missingProperty = true }: { directory?: boolean; size?: string | number; etag?: string | null; modified?: string; created?: string; contentType?: string; prefix?: string; missingProperty?: boolean } = {}) {
  return `<${prefix}:response><${prefix}:href>${escapeXml(href)}</${prefix}:href><${prefix}:propstat><${prefix}:prop>`
    + `<${prefix}:resourcetype>${directory ? `<${prefix}:collection/>` : ''}</${prefix}:resourcetype>`
    + `${directory || size === null ? '' : `<${prefix}:getcontentlength>${size}</${prefix}:getcontentlength>`}`
    + `${modified === null ? '' : `<${prefix}:getlastmodified>${modified}</${prefix}:getlastmodified>`}`
    + `${created === null ? '' : `<${prefix}:creationdate>${created}</${prefix}:creationdate>`}`
    + `${etag === null ? '' : `<${prefix}:getetag>${escapeXml(etag)}</${prefix}:getetag>`}`
    + `${contentType === null ? '' : `<${prefix}:getcontenttype>${contentType}</${prefix}:getcontenttype>`}`
    + `</${prefix}:prop><${prefix}:status>HTTP/1.1 200 OK</${prefix}:status></${prefix}:propstat>`
    + `${missingProperty ? `<${prefix}:propstat><${prefix}:prop><${prefix}:displayname/></${prefix}:prop><${prefix}:status>HTTP/1.1 404 Not Found</${prefix}:status></${prefix}:propstat>` : ''}`
    + `</${prefix}:response>`;
}

export function multistatus(resources: { join: (arg: string) => unknown }, prefix = 'd') {
  return `<?xml version="1.0" encoding="utf-8"?><${prefix}:multistatus xmlns:${prefix}="DAV:">${resources.join('')}</${prefix}:multistatus>`;
}

export function sendXml(response: import('node:http').ServerResponse, resources: string[], prefix = 'd') {
  response.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
  response.end(multistatus(resources, prefix));
}
