import { fixtureValue } from '../helpers/required-fixture.ts';
import type { BinaryLike } from 'node:crypto';
import { failureProperty } from '../../src/core/operation-failure.js';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { hlsManifestProjection } from './layout-projection.ts';

const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');
const packets = (probe: { format: { duration: unknown; start_time: unknown }; streams: Array<Record<string, unknown>>; packets: Array<Record<string, unknown>> }) => ({ format: { duration: probe.format.duration, start_time: probe.format.start_time }, streams: probe.streams.map((stream) => Object.fromEntries(
  ['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'sample_rate', 'channels'].filter(key => stream[key] != null).map(key => [key, stream[key]] as const))),
  packets: probe.packets.map((packet) => Object.fromEntries(['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'data_hash', 'flags']
    .filter(key => packet[key] != null).map(key => [key, packet[key]] as const))) });

async function probe(url: string) {
  // User-Agent is part of the real job identity. Match the existing HTTP
  // client's value so only manifest layout changes in this consumer probe.
  // Exercise the reader's normal concurrent segment requests as well as layout.
  const args = ['-v', 'error', '-protocol_whitelist', 'http,tcp', '-user_agent', 'node', '-http_multiple', '1',
    '-show_format', '-show_streams', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', url];
  const child = spawn(validationExecutable('ffprobe'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Uint8Array<ArrayBufferLike>[] = [], stderr: Uint8Array<ArrayBufferLike>[] = [];
  child.stdout.on('data', chunk => stdout.push(chunk)); child.stderr.on('data', chunk => stderr.push(chunk));
  const timer = setTimeout(() => child.kill(), 20000);
  let status, signal;
  try { [status, signal] = await once(child, 'close'); } finally { clearTimeout(timer); }
  const raw = { pid: child.pid, args, status, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  try { assert.equal(status, 0, raw.stderr); assert.equal(signal, null); }
  catch (error) { (error as { readerObservation: unknown }).readerObservation = raw; throw error; }
  return { raw, parsed: JSON.parse(raw.stdout) };
}

function absolute(text: string, base: string | URL | undefined) {
  return text.split(/\r\n|\n/u).map((line) => line.startsWith('#')
    ? line.replace(/URI="([^"]+)"/gu, (_, uri) => `URI="${new URL(uri, base)}"`)
    : line ? new URL(line, base).toString() : line).join('\n');
}

interface HlsLayoutDelivery {
  path: string;
  layout: string | null;
  text: string;
  bytes: string;
  length: number;
}

interface HlsLayoutResult {
  path: string;
  layout: string;
  jobProcesses: number | null;
  packetHash: string;
  packetCount: number;
  process: unknown;
}

interface HlsLayoutObservation {
  inputs: [string, string][];
  deliveries: HlsLayoutDelivery[];
  results: HlsLayoutResult[];
  reader: { filename: string; sha256: string };
  serverStopped: boolean;
  failure: { message: unknown; reader: unknown } | null;
}

export async function readDeliveredHlsLayouts(
  { masterText, masterUrl, mainText, mainUrl, processCount = () => null, onObservation }: {
    masterText: string;
    masterUrl: string | URL | undefined;
    mainText: string;
    mainUrl: string | URL | undefined;
    processCount?: () => number | null;
    onObservation?: (observation: HlsLayoutObservation) => unknown;
  },
) {
  const inputs = new Map([['/master.m3u8', absolute(masterText, masterUrl)], ['/main.m3u8', absolute(mainText, mainUrl)]]);
  const deliveries: HlsLayoutDelivery[] = [], results: HlsLayoutResult[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    let text = inputs.get(url.pathname); assert.ok(text);
    if (url.searchParams.get('layout') !== 'base') {
      text = text.replace(/^#EXTINF:(\d+(?:\.\d+)?),/gmu, (_, duration) => `#EXTINF:${duration.includes('.') ? duration + '000' : duration + '.000'},`)
        .split('\n').join('\n\n');
      if (url.searchParams.get('layout') === 'crlf') text = text.replaceAll('\n', '\r\n');
    }
    const bytes = Buffer.from(text);
    deliveries.push({ path: url.pathname, layout: url.searchParams.get('layout'), text, bytes: bytes.toString('base64'), length: bytes.length });
    response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': bytes.length }); response.end(bytes);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${listeningPort(server)}`;
  let failure;
  try {
    for (const pathname of inputs.keys()) {
      let reference, baseProcesses;
      for (const layout of ['base', 'lf', 'crlf']) {
        const url = origin + pathname + '?layout=' + layout;
        const delivered = await fetch(url), bytes = Buffer.from(await delivered.arrayBuffer());
        assert.equal(delivered.status, 200); assert.equal(Number(delivered.headers.get('content-length')), bytes.length);
        assert.deepEqual(hlsManifestProjection(bytes.toString()), hlsManifestProjection(inputs.get(pathname)!));
        const actual = await probe(url), semantic = packets(actual.parsed);
        assert.ok(semantic.streams.length); assert.ok(semantic.packets.length);
        reference ??= semantic;
        baseProcesses ??= processCount();
        assert.deepEqual(semantic, reference, pathname + '/' + layout + ' actual reader packets and stream values');
        assert.equal(processCount(), baseProcesses, pathname + '/' + layout + ' must reuse the baseline job/cache identities');
        results.push({ path: pathname, layout, jobProcesses: processCount(), packetHash: sha(JSON.stringify(semantic)), packetCount: semantic.packets.length, process: actual.raw });
      }
    }
  } catch (error) { failure = error; }
  finally { server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server.close(resolve)); }
  const filename = validationExecutable('ffprobe');
  const observed = { inputs: [...inputs], deliveries, results, reader: { filename, sha256: sha(await readFile(filename)) }, serverStopped: !server.listening,
    failure: failure ? { message: failureProperty(failure, 'message'), reader: fixtureValue(failure, "readerObservation") } : null };
  await onObservation?.(observed);
  if (failure) throw failure;
  return observed;
}
