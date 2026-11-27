import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
export function rawHttp(url: string | URL, { method = 'GET', headers = {}, body, signal }: { method?: string; headers?: OutgoingHttpHeaders; body?: string; signal?: AbortSignal } = {}) {
  return new Promise<{ status: undefined | number; headers: IncomingHttpHeaders; bytes: Buffer<ArrayBuffer> }>((resolve, reject) => {
    const req = request(url, { method, headers, signal }, response => {
      const chunks: Uint8Array<ArrayBufferLike>[] = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
      response.on('error', reject);
    }); req.on('error', reject); req.end(body);
  });
}
