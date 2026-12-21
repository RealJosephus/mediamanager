import { BinaryResult, vfsStreamResult } from '../http/binary-result.js';

interface StaticStreamOptions {
  headers?: {
    get?(name: string): string | null | undefined;
    'User-Agent'?: string | string[];
    'user-agent'?: string | string[];
  } | null;
  serverVersion?: string;
  contentType?: string | null;
  filename?: string | null;
  includeEntityTag?: boolean;
  includeSourceDate?: boolean;
}

export function remoteStaticRequestHeaders(headers: StaticStreamOptions['headers'], serverVersion = '13.0.0') {
  const userAgent = headers?.get?.('User-Agent') ?? headers?.['User-Agent'] ?? headers?.['user-agent'];
  return { 'User-Agent': userAgent || `Jellyfin-Server/${serverVersion}` };
}

/** HTTP media delivery uses the same owned storage response as raw subtitles. */
export function remoteStaticStreamResult(vfs: Parameters<typeof vfsStreamResult>[0], accessPath: string,
  { headers, serverVersion, contentType = 'application/octet-stream', filename, includeEntityTag, includeSourceDate }: StaticStreamOptions = {}) {
  const result = vfsStreamResult(vfs, accessPath, { contentType, filename, includeEntityTag, includeSourceDate, preserveErrorHeaders: ['accept-ranges'],
    requestHeaders: remoteStaticRequestHeaders(headers, serverVersion) });
  return new BinaryResult(async (request, response) => {
    try { await result.send(request, response); }
    catch (error) {
      const failure = (error !== null && (typeof error === 'object' || typeof error === 'function'))
        ? error : new Error('Remote media delivery failed.', { cause: error });
      throw Object.assign(failure, { status: 500 });
    }
  });
}
