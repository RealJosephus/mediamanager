import { listeningPort } from '../helpers/listening-port.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import { createTestMediaEncoder } from '../helpers/media-encoder.ts';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HlsService } from '../../src/playback/hls.js';
import { canThrottleHls, HlsThrottle } from '../../src/media-execution/hls-throttle.js';
import { extractionFixture } from './extraction-fixture.ts';
import media from './fixtures/hls-reference.json' with { type: 'json' };
import reference from './fixtures/hls-long-reference.json' with { type: 'json' };
import switches from './fixtures/hls-switch-reference.json' with { type: 'json' };

test('long HLS encodings stop ahead of client demand and resume on requests and shutdown', async () => {
  const second = 10000000n;
  assert.ok(canThrottleHls({ Protocol: 'File' }, { video: {}, runtime: 300n * second }));
  assert.equal(Boolean(canThrottleHls({ Protocol: 'Http' }, { video: {}, runtime: 300n * second })), false);
  assert.equal(Boolean(canThrottleHls({ Protocol: 'File' }, { video: {}, runtime: 299n * second })), false);
  for (const [platform, version, help, pause, resume] of [
    ['linux', '8.0', '', 'SIGSTOP', 'SIGCONT'], ['win32', '6.0', '', 'c', '\n'],
    ['win32', '7.1', 'p      pause transcoding', 'p', 'u'], ['win32', '8.0', '', null, null],
  ] as const) {
    const actions: Array<string> = [], options = { EnableThrottling: false, ThrottleDelaySeconds: 30 };
    const child = { exitCode: null, signalCode: null, kill(value?: NodeJS.Signals | number) { actions.push(String(value)); return true; },
      stdin: new Writable({ write(chunk: Buffer, _encoding, done) {
        const value = chunk.toString();
        if (value !== '?') actions.push(value);
        done();
      } }) };
    const throttle = new HlsThrottle(() => options, version, platform);
    try {
      throttle.attach(child); throttle.requested(6n * second); throttle.encoded(66n * second);
      assert.deepEqual(actions, []);
      options.EnableThrottling = true;
      throttle.encoded(65n * second); throttle.inspectKeys(help!);
      assert.deepEqual(actions, []);
      throttle.encoded(66n * second); throttle.encoded(70n * second);
      assert.deepEqual(actions, pause ? [pause] : []);
      if (!pause) {
        const signal = AbortSignal.abort();
        await assert.rejects(throttle.beforeRead(signal), { name: 'AbortError' });
      }
      throttle.requested(18n * second);
      await throttle.beforeRead();
      assert.deepEqual(actions, pause ? [pause, resume] : []);
      throttle.encoded(90n * second);
      options.EnableThrottling = false; throttle.encoded(91n * second);
      assert.deepEqual(actions, pause ? [pause, resume, pause, resume] : []);
      options.EnableThrottling = true; throttle.encoded(92n * second);
    } finally { throttle.close(); }
    assert.deepEqual(actions, pause ? [pause, resume, pause, resume, pause, resume] : []);
  }
});

test('native long HLS segment cleanup, copy seek and regeneration through a slow VFS input', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mediamanager-hls-long-')), cache = path.join(directory, 'cache');
  let fixture: Awaited<ReturnType<typeof extractionFixture>> | undefined, hls: InstanceType<typeof HlsService> | undefined, server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse> | undefined, observeProgress: (arg: bigint) => unknown; const errors: unknown[] = [], processes: Array<{ pid: number | undefined; args: string[]; }> = [];
  let source = reference.source;
  let encoding: ReturnType<HlsService['getEncodingOptions']> = { ...defaultConfiguration('encoding'), EnableSegmentDeletion: false, SegmentKeepSeconds: 20 };
  try {
    await writeFile(path.join(directory, 'source.mkv'), Buffer.from(media.media, 'base64'));
    const creation = spawnSync(validationExecutable('ffmpeg'), ['-v', 'error', '-y', '-stream_loop', '20', '-i', path.join(directory, 'source.mkv'), '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-t', '600', '-map_metadata', '-1', '-map_chapters', '-1', path.join(directory, 'long.mkv')], { windowsHide: true, encoding: 'utf8' });
    assert.equal(creation.status, 0, creation.stderr);
    fixture = await extractionFixture({ '/long.mkv': await readFile(path.join(directory, 'long.mkv')) }, { chunkBytes: 32768, chunkDelayMs: 50 });
    hls = new HlsService({ vfs: fixture.vfs, mediaEncoder: await createTestMediaEncoder(t), getCacheDirectory: async () => cache,
      getEncodingOptions: () => encoding, onError: error => errors.push(error), onProcess: value => processes.push(value),
      onProgress: event => { if (event.TranscodingPositionTicks != null) observeProgress?.(event.TranscodingPositionTicks); } });
    server = http.createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://localhost'), index = Number(url.pathname.slice(1)), controller = new AbortController(), abort = () => { if (!response.writableFinished) controller.abort(); };
      request.once('aborted', abort); response.once('close', abort);
      try { await hls!.segment(source, '/long.mkv', { DeviceId: 'long-hls', PlaySessionId: 'long-session', VideoCodec: 'copy', AudioCodec: 'copy', SegmentContainer: url.searchParams.get('container') ?? 'ts', SegmentLength: 6, CurrentRuntimeTicks: BigInt(Math.max(index, 0)) * 60000000n, ActualSegmentLengthTicks: 60000000n }, index, request, response, { signal: controller.signal }); }
      catch (error) { errors.push(error); if (!response.headersSent) { response.statusCode = 503; response.end(); } else response.destroy(); }
      finally { request.removeListener('aborted', abort); response.removeListener('close', abort); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${listeningPort(server)}`;
    const get = async (expected: { index: number; status: number; size: number; sha256: string; elapsedMs: number; }, agent?: string | undefined, container = 'ts') => {
      const response = await fetch(origin + '/' + expected.index + '?container=' + container, { headers: agent ? { 'User-Agent': agent } : {} }), bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, expected.status);
      assert.equal(Number(response.headers.get('content-length')), bytes.length);
      if (expected.index !== -1) {
        assert.equal(bytes.length, expected.size); assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
      } else assert.equal(response.headers.get('content-type'), 'video/mp4');
      return bytes;
    };
    await get(reference.first); await get(reference.sought);
    const jobs = await readdir(cache); assert.equal(jobs.length, 1); const output = path.join(cache, jobs[0]);
    assert.ok((await readdir(output)).includes('segment0.ts'));
    encoding = { ...defaultConfiguration('encoding'), EnableSegmentDeletion: true, SegmentKeepSeconds: 20 };
    const deadline = Date.now() + 27000;
    while ((await readdir(output)).includes('segment0.ts') && Date.now() < deadline) await delay(100);
    assert.ok(!(await readdir(output)).includes('segment0.ts'), 'The native 20-second cleanup cycle deletes old downloaded segments.');
    assert.ok((await readdir(output)).some(file => /^segment3\d\.ts$/.test(file)), 'Current segments remain available.');
    await get(reference.back); assert.ok((await readdir(output)).includes('segment0.ts')); assert.equal(processes.length, 3);
    await get(switches.other, 'different-agent'); await get(switches.cached);
    assert.equal(processes.length, 4, 'Replacing a task leaves complete cached segments readable.');
    const init = await get(switches.init, undefined, 'mp4'), fragment = await get(switches.changed, undefined, 'mp4');
    // Init muxer tags can change with FFmpeg versions. Bind the actual HTTP
    // length and decode it with the byte-exact native fragment, then compare
    // the frozen native streams, timestamps and packet payload hashes.
    const joined = path.join(directory, 'delivered.mp4'); await writeFile(joined, Buffer.concat([init, fragment]));
    const probe = spawnSync(validationExecutable('ffprobe'), ['-v', 'error', '-show_streams', '-show_packets', '-show_data_hash', 'sha256', '-of', 'json', joined],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(probe.status, 0, probe.stderr);
    const parsed = JSON.parse(probe.stdout), native = media.records.find(record => record.name === 'mp4')!.segments[1];
    const projection = { streams: parsed.streams.map((value: Record<string, unknown>) => Object.fromEntries(['codec_name', 'profile', 'width', 'height', 'pix_fmt', 'sample_rate', 'channels']
      .filter(key => value[key] != null).map(key => [key, value[key]] as const))),
      packets: parsed.packets.map((value: Record<string, unknown>) => Object.fromEntries(['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'data_hash', 'flags']
        .filter(key => value[key] != null).map(key => [key, value[key]] as const))) };
    assert.equal(parsed.packets.length, native.packetCount);
    assert.equal(createHash('sha256').update(JSON.stringify(projection)).digest('hex'), native.packetHash);
    assert.equal(processes.length, 5, 'A different container starts immediately instead of waiting for the old process.');
    await hls.stop('long-hls', 'long-session'); assert.deepEqual(await readdir(cache), []); assert.deepEqual(errors, []);
    if (process.platform !== 'win32') {
      source = { ...reference.source, Protocol: 'File', Path: '/long.mkv' };
      encoding = { ...encoding, EnableThrottling: true, ThrottleDelaySeconds: 60 };
      const progressAfter = (position: bigint) => {
        const reached = Promise.withResolvers<bigint>();
        observeProgress = (value) => { if (value >= position) reached.resolve(value); };
        return Promise.race([reached.promise, delay(25000, undefined, { ref: false }).then(() => { throw new Error('FFmpeg progress timed out.'); })]);
      };
      const paused = progressAfter(660000000n);
      await get(reference.first);
      const position = await paused;
      const [job] = await readdir(cache), count = async () => (await readdir(path.join(cache, job))).length;
      await delay(150);
      const retained = await count();
      await delay(1000);
      assert.equal(await count(), retained, 'The paused FFmpeg process must stop producing new segments.');
      const resumed = progressAfter(position + 60000000n);
      const later = await fetch(origin + '/' + Math.max(1, Number(position / 60000000n) - 2));
      assert.equal(later.status, 200); await later.arrayBuffer();
      await resumed;
      assert.equal(processes.length, 6, 'The same FFmpeg process resumes as the player advances.');
      await hls.stop('long-hls', 'long-session');
    }
  } finally {
    await hls?.close(); if (server) { server.closeAllConnections(); await new Promise<Error | undefined>(resolve => server!.close(resolve)); } await fixture?.close();
    assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true });
  }
});
