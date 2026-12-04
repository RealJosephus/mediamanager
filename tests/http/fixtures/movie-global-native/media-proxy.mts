import { fixtureValue } from '../../../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import { listeningPort } from '../../../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const escapeSegment = (value: string | number | boolean) => encodeURIComponent(value).replace(/[!'()*]/gu,
  character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
const proxyPath = (filename: string) => {
  const escaped = filename.replaceAll('\\', '/').split('/').map(escapeSegment).join('/');
  return '/d' + (escaped.startsWith('/') ? escaped : '/' + escaped);
};

interface ProxyRequest {
  method: string | undefined;
  url: string | undefined;
  range: string | null;
  completed: boolean;
  closed: boolean;
  status?: number;
  filename?: string;
  fileBytes?: number;
  fileSha256?: ReturnType<typeof sha>;
  start?: number;
  end?: number;
  contentLength?: number;
  bodyBytes?: number;
  bodySha256?: ReturnType<typeof sha>;
  error?: { name: unknown; code: unknown; message: unknown };
}

// The designated Native workspace routes local files through this fixed port.
// Read only the four exact business copies, never a caller-supplied filesystem
// path or the common frozen input in place of a missing/deleted business file.
export async function startMovieMediaProxy({ root, specification, media }: { root: string; specification: { movies: unknown[] ; root?: string; }; media: { bytes: unknown; sha256: unknown } }) {
  const targets = new Map(['first', 'repeat'].flatMap(label => specification.movies.map((name: unknown) => {
    const filename = path.join(root, 'native-' + label, 'case', 'media', name + '.mkv');
    return [proxyPath(filename), filename];
  })));
  const report = { host: '127.0.0.1', port: 5244, targets: Object.fromEntries(targets),
    requests: [] as ProxyRequest[], errors: [] as NonNullable<ProxyRequest['error']>[], closed: false };
  const server = http.createServer((request, response) => {
    const entry: ProxyRequest = { method: request.method, url: request.url, range: request.headers.range ?? null,
      completed: false, closed: false };
    report.requests.push(entry);
    response.on('finish', () => { entry.completed = true; });
    response.on('close', () => { entry.closed = true; });
    response.setHeader('Connection', 'close');
    const respond = (status: number | 200 | 206 | 404 | 500, bytes?: undefined | Buffer<ArrayBuffer>, headers = {}) => {
      entry.status = status;
      response.writeHead(status, { 'Content-Length': bytes?.length ?? 0, ...headers });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    };
    (async () => {
      const filename = targets.get(request.url!);
      if (!filename) return respond(404);
      if (!['GET', 'HEAD'].includes(request.method!)) return respond(405, undefined, { Allow: 'GET, HEAD' });
      const info = await lstat(filename);
      assert.equal(info.isFile(), true); assert.equal(info.isSymbolicLink(), false);
      assert.equal(info.size, media.bytes);
      const bytes = await readFile(filename);
      assert.equal(bytes.length, media.bytes); assert.equal(sha(bytes), media.sha256);
      entry.filename = filename; entry.fileBytes = bytes.length; entry.fileSha256 = sha(bytes);
      let start = 0, end = bytes.length - 1;
      if (entry.range !== null) {
        const match = /^bytes=(\d*)-(\d*)$/u.exec(entry.range);
        if (!match || !match[1] && !match[2]) return respond(416, undefined, { 'Content-Range': `bytes */${bytes.length}` });
        if (!match[1]) start = Math.max(0, bytes.length - Number(match[2]));
        else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= bytes.length)
          return respond(416, undefined, { 'Content-Range': `bytes */${bytes.length}` });
      }
      const body = bytes.subarray(start, end + 1);
      entry.start = start; entry.end = end; entry.contentLength = body.length;
      entry.bodyBytes = request.method === 'HEAD' ? 0 : body.length;
      entry.bodySha256 = sha(request.method === 'HEAD' ? Buffer.alloc(0) : body);
      respond(entry.range === null ? 200 : 206, body, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes',
        ...(entry.range === null ? {} : { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` }) });
    })().catch(error => {
      entry.error = { name: error.name, code: error.code, message: error.message };
      report.errors.push(entry.error);
      if (!response.headersSent) respond(error.code === 'ENOENT' ? 404 : 500);
      else response.destroy(error);
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 30000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(5244, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  server.on('error', error => { report.errors.push({ name: error.name, code: failureProperty(error, 'code'), message: error.message }); });
  assert.equal(fixtureValue(server.address(), "address"), report.host); assert.equal(listeningPort(server), report.port);
  let closing;
  return { report, close: () => closing ??= new Promise<void>((resolve, reject) => {
    server.close(error => {
      report.closed = !server.listening;
      if (error) reject(error); else resolve();
    });
    server.closeIdleConnections();
  }) };
}
