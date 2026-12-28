import { lstat, open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { singleRange } from '../storage/range.js';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8', '.wgsl': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/vnd.microsoft.icon',
};
const installation = fileURLToPath(new URL('../../', import.meta.url));
const missing = (reason: unknown) => ['ENOENT', 'ENOTDIR'].includes((reason as NodeJS.ErrnoException)?.code ?? '');

export function webAsset(url: string, request: IncomingMessage) {
  if (!/^\/web(?:\/|$)/i.test(url)) return;
  if (/^\/web\/?$/i.test(url)) {
    const { accept, 'sec-fetch-mode': mode, 'sec-fetch-dest': destination } = request.headers;
    if (accept?.split(',')[0].split(';')[0].trim().toLowerCase() !== 'text/html' ||
      mode && mode !== 'navigate' || destination && destination !== 'document') return;
    return url.endsWith('/') ? 'index.html' : '';
  }
  // These two discovery resources belong to the media server API.
  if (/^\/web\/(?:manifest\.json|strings\/en-US\.json)\/?$/i.test(url)) return;
  return url.slice(5);
}

function isolate(request: IncomingMessage, response: ServerResponse) {
  const agent = request.headers['user-agent'] ?? '';
  const chrome = Number(/\b(?:Chrome|HeadlessChrome|Chromium)\/(\d+)/.exec(agent)?.[1]);
  const firefox = Number(/\bFirefox\/(\d+)/.exec(agent)?.[1]);
  const credentialless = chrome >= 96 && !/Android.*\bOPR\//.test(agent) || firefox >= 119 && !/Android/.test(agent);
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', credentialless ? 'credentialless' : 'require-corp');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cache-Control', 'no-cache');
  response.appendHeader('Vary', 'User-Agent');
}

// Only a dedicated static distribution can be served. Never resolve a
// request against the working directory, instance data or a storage root.
export async function loadWebClient(configured?: string, installRoot = installation) {
  const directory = configured || path.join(installRoot, 'web');
  if (!path.isAbsolute(directory)) throw new TypeError('MEDIAMANAGER_WEB_DIR must be absolute.');
  let root: string;
  try {
    const entry = await lstat(directory);
    if (!entry.isDirectory()) throw new TypeError('Expected a MediaManager Web Client directory.');
    root = await realpath(directory);
  }
  catch (error) {
    if (configured || !missing(error)) throw error;
    // An API-only source checkout has no delivery manifest. Installed
    // servers must never fall back to a blank discovery page.
    try { await lstat(path.join(installRoot, 'release.json')); }
    catch (reason) { if (missing(reason)) return; throw reason; }
    throw new Error('The bundled Web Client is missing. Restore the web directory or configure MEDIAMANAGER_WEB_DIR.');
  }
  for (const required of ['index.html', 'sw.js', 'manifest.webmanifest']) {
    const file = await lstat(path.join(root, required));
    if (!file.isFile() || !file.size) throw new TypeError('Invalid MediaManager Web Client distribution.');
  }
  return async (asset: string, request: IncomingMessage, response: ServerResponse) => {
    isolate(request, response);
    const end = (status: number) => { response.writeHead(status); response.end(); };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD'); return end(405);
    }
    if (!asset) { response.setHeader('Location', 'web/'); return end(302); }
    const parts = asset.split('/');
    if (parts.some(s => !s || s.startsWith('.') || /[\\:\x00-\x1f\x7f%]|[. ]$/u.test(s)) ||
      !(parts.length === 1 ? /^(?:index\.html|sw\.js|manifest\.webmanifest|LICENSE|THIRD-PARTY-NOTICES\.md|[\w.-]+\.(?:png|svg|ico))$/.test(asset) :
        /^(?:assets|plugins|readers|engine|spatial-depth)$/.test(parts[0]))) return end(404);
    const file = path.join(root, ...parts);
    try {
      if (await realpath(file) !== file) return end(404);
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n) return end(404);
      const handle = await open(file, 'r');
      try {
        const stat = await handle.stat({ bigint: true });
        if (info.dev !== stat.dev || info.ino !== stat.ino || !stat.isFile()) return end(404);
        const size = Number(stat.size);
        const tag = 'W/"' + stat.size + '-' + stat.mtimeNs + '"';
        response.setHeader('ETag', tag);
        response.setHeader('Accept-Ranges', 'bytes');
        response.setHeader('Content-Type', types[path.extname(asset)] ?? (asset.endsWith('LICENSE') ?
          'text/plain; charset=utf-8' : 'application/octet-stream'));
        if (request.headers['if-none-match']?.split(',').some(t => t.trim() === tag || t.trim() === '*')) return end(304);
        let start = 0, last = size - 1, partial = false;
        if (request.headers.range && !request.headers['if-range'] && request.method === 'GET') {
          try {
            const range = singleRange(request.headers.range)!;
            start = range.suffix !== undefined ? Math.max(0, size - Number(range.suffix)) : Number(range.start);
            if (range.end != null) last = Math.min(last, Number(range.end));
            if (start > last) throw new RangeError();
          } catch {
            response.setHeader('Content-Range', 'bytes */' + size);
            return end(416);
          }
          partial = true;
          response.setHeader('Content-Range', 'bytes ' + start + '-' + last + '/' + size);
        }
        response.setHeader('Content-Length', last - start + 1);
        if (request.method === 'HEAD' || !size) return end(200);
        response.writeHead(partial ? 206 : 200);
        await pipeline(handle.createReadStream({ start, end: last }), response);
      } finally { await handle.close(); }
    } catch (error) {
      if (response.destroyed) return;
      if (!response.headersSent && missing(error)) return end(404);
      throw error;
    }
  };
}
