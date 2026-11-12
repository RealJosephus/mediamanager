import { fixtureValue } from '../../../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../../../src/core/operation-failure.js';
import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';

const sockets = new Set(), requests: unknown[] = [];
const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const proxyTarget = (filename: string) => {
  const normalized = filename.replaceAll('\\', '/'), escaped = normalized.split('/').map(encodeURIComponent).join('/');
  return '/d' + (escaped.startsWith('/') ? escaped : '/' + escaped);
};
const targets = new Map(workerData.map((file: { http: unknown; identity: string | URL; filename: string }) => [file.http ? new URL(file.identity).pathname : proxyTarget(file.filename), file] as const));
const server = http.createServer(async (request, response) => {
  const file = (targets.get(request.url) as { sourceStatus?: number | null | undefined; filename: unknown; contentType?: string | null | undefined }), receipt = { target: request.url, method: request.method,
    status: file?.sourceStatus ?? (file ? 200 : 404) };
  requests.push(receipt);
  try {
    const bytes = file ? await readFile((file.filename as Parameters<typeof readFile>[0])) : Buffer.from('Private lyric input was not found.');
    (receipt as typeof receipt & { sha256: string }).sha256 = hash(bytes); (receipt as typeof receipt & { contentType: string }).contentType = file?.contentType ?? 'text/plain';
    response.writeHead(receipt.status, { 'Content-Type': (fixtureValue(receipt, "contentType") as undefined | string | number | string[]), 'Content-Length': bytes.length, Connection: 'close' });
    response.end(bytes);
  } catch (error) { (receipt as typeof receipt & { error: { name: unknown; message: unknown; code: unknown; } }).error = { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), code: failureProperty(error, 'code') }; response.destroy((error as undefined | Error)); }
});
server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
server.listen(5244, '127.0.0.1'); await once(server, 'listening');
parentPort!.postMessage({ type: 'ready' });
parentPort!.once('message', async message => {
  if (message !== 'close') throw new Error('Unknown lyric source control message.');
  for (const socket of sockets) (socket as { destroy: () => unknown }).destroy();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  parentPort!.postMessage({ type: 'closed', requests }); parentPort!.close();
});
