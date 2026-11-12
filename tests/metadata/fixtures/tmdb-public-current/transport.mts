import type { BinaryLike } from 'node:crypto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { errorObservation } from '../../../helpers/error-observation.ts';
import { requestShape } from './input.mts';

const hash = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (request: { origin: string; path: string; query: string[][]; }) => JSON.stringify([request.path, request.query]);

interface RequestRecord {
  request: ReturnType<typeof requestShape>;
  mode: string;
  startedAt: string;
  startedMs: number;
  controlled?: boolean;
  status?: number;
  retryAfter?: string | null;
  completedMs?: number;
  failure?: ReturnType<typeof errorObservation>;
}
interface PublicResponseRecord extends RequestRecord {
  publicResponse: true;
  status: number;
  contentType: string | null;
  filename: string;
  sha256: string;
  bytes: number;
}

export async function publicTmdbTransport({ output, apiKey, signal, report }: {
  output: string; apiKey: string; signal: AbortSignal; report: { requests: RequestRecord[] };
}) {
  const root = path.join(output, 'public-responses'); await mkdir(root);
  const responses = new Map<string, PublicResponseRecord>();
  let mode = 'live', cancellation: PromiseWithResolvers<void> | undefined, configurationResponse: PublicResponseRecord | undefined;
  const fetch = async (value: string | URL, settings: RequestInit = {}) => {
    const url = new URL(value), request = requestShape(url);
    assert.equal(url.origin, 'https://api.themoviedb.org');
    assert.ok(url.pathname.startsWith('/3/'));
    assert.ok(url.searchParams.get('api_key') === apiKey, 'The actual TMDB client must use the designated built-in credential.');
    const record: RequestRecord = { request, mode, startedAt: new Date().toISOString(), startedMs: performance.now() };
    report.requests.push(record);
    if (mode === 'blocked') throw new Error('A cold HTTP/PG read must not contact TMDB.');
    if (mode === 'limited' && url.pathname.includes('/movie/')) {
      record.controlled = true; record.status = 429; record.retryAfter = '0'; record.completedMs = performance.now();
      return Response.json({ status_code: 25, status_message: 'Controlled rate limit over an already verified public endpoint.' },
        { status: 429, headers: { 'retry-after': '0' } });
    }
    const combined = AbortSignal.any([signal, ...(settings.signal ? [settings.signal] : []), AbortSignal.timeout(20000)]);
    let response: Awaited<ReturnType<typeof globalThis.fetch>> | undefined;
    try {
      const pending = globalThis.fetch(url, { ...settings, signal: combined });
      if (cancellation && url.pathname.includes('/movie/')) {
        const entered = cancellation; cancellation = undefined; entered.resolve(undefined);
      }
      response = await pending;
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(!bytes.includes(Buffer.from(apiKey)), 'A public response containing a credential cannot be published.');
      const filename = path.join(root, String(report.requests.length).padStart(3, '0') + '.json');
      await writeFile(filename, bytes, { flag: 'wx' });
      const received = Object.assign(record, { publicResponse: true as const, status: response.status, contentType: response.headers.get('content-type'),
        retryAfter: response.headers.get('retry-after'), filename, bytes: bytes.length, sha256: hash(bytes), completedMs: performance.now() });
      if (response.ok) {
        responses.set(keyFor(request), received);
        if (url.pathname.endsWith('/configuration')) configurationResponse = received;
      }
      return new Response(bytes.length ? bytes : null, { status: response.status, headers: response.headers });
    } catch (error) {
      record.failure = errorObservation(error); record.completedMs = performance.now();
      try { await response?.body?.cancel(); } catch { /* The failed consumer already owns the original reason. */ }
      throw error;
    }
  };
  return {
    fetch,
    setMode(value: string) { assert.ok(['live', 'limited', 'blocked'].includes(value)); mode = value; },
    armCancellation() { assert.equal(cancellation, undefined); cancellation = Promise.withResolvers(); return cancellation.promise; },
    providerResponses(language: unknown) {
      const movie = [...responses.values()].findLast(record => record.request.path.includes('/movie/')
        && record.request.query.some(([key, value]) => key === 'language' && value === language));
      assert.ok(configurationResponse && movie, 'A nonempty provider result must bind its actual public response bytes.');
      return [configurationResponse, movie].map(({ request, status, contentType, filename, sha256, bytes }) => ({
        request, status, contentType, filename, sha256, bytes,
      }));
    },
  };
}
