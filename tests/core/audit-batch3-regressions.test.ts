import { fixtureValue } from '../helpers/required-fixture.ts';


import { testDouble } from '../helpers/test-double.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { SessionOptions, SessionStore } from '../../src/sessions/session-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { BackupRollback } from '../../src/system/backup-rollback.js';
import { validationExecutable } from '../../tools/validation/paths.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import { readXml } from '../../src/core/xml.js';
import { XmlTokenCursor } from '../../src/core/xml-stream.js';
import { descriptiveProbeInfo } from '../../src/storage/probe-tags.js';
import { probeRemoteRaw } from '../../src/storage/ffprobe.js';
import { saveLyricBytes } from '../../src/lyrics/mutations.js';
import { maximumLyricBytes } from '../../src/lyrics/parser.js';
import { registerLyricRoutes } from '../../src/lyrics/routes.js';
import { convertSubtitle } from '../../src/playback/subtitles.js';
import { hlsArguments, hlsPlan } from '../../src/playback/hls.js';
import { LiveStreamProbe } from '../../src/playback/live-stream-probe.js';
import { LiveStreamReadBridge } from '../../src/playback/live-stream-bridge.js';
import { requestNetworkInfo } from '../../src/network/http-request.js';
import { captureMediaProcess } from '../../src/media-execution/process.js';
import { SessionService } from '../../src/sessions/service.js';

test('readXml rejects comment+CDATA interleaved DOCTYPE bypasses while allowing inert DOCTYPE in comments or CDATA', () => {
  assert.throws(() => readXml('<!-- <![CDATA[ --><!DOCTYPE evil><root/><!-- ]]> -->'), /DTD declarations are prohibited/u);
  assert.throws(() => readXml('<root><![CDATA[<!--]]><!DOCTYPE evil><![CDATA[-->]]></root>'), /DTD declarations are prohibited/u);
  assert.equal(readXml('<root><!-- <!DOCTYPE benign> --><![CDATA[<!DOCTYPE benign>]]></root>').name, 'root');
});

test('XmlTokenCursor scans thousands of XML tags in linear time', () => {
  const xml = '<root>' + '<item/>'.repeat(15000) + '</root>';
  const start = performance.now();
  const cursor = new XmlTokenCursor(xml);
  let count = 0;
  while (cursor.readToken().type !== 'eof') count++;
  assert.ok(count > 15000);
  assert.ok(performance.now() - start < 2000);
});

test('descriptiveProbeInfo avoids ReDoS on pathological performer tags and preserves exact parsing', () => {
  const evil = ' ('.repeat(6000);
  const start = performance.now();
  const res = descriptiveProbeInfo({
    format: { tags: { performer: evil + '; Alice (vocals) (lead guitar)' } },
  }, { isAudio: true });
  assert.ok(performance.now() - start < 1000);
  assert.deepEqual(res.People, [{ Name: 'Alice (vocals)', Type: 'Actor', Role: 'Lead Guitar' }]);
});

test('subtitle converters handle thousands of tags in linear time', () => {
  const bigAss = '[Script Info]\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n'
    + 'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,' + '{\\i1}a'.repeat(5000) + '\r\n';
  const start = performance.now();
  const ttml = convertSubtitle(bigAss, 'ass', 'ttml');
  const vttFromAss = convertSubtitle(bigAss, 'ass', 'vtt');
  assert.ok(performance.now() - start < 2000);
  assert.ok(ttml!.includes('aaaaa'));
  assert.ok(vttFromAss!.includes('aaaaa'));

  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n' + '<c.red>x</c> '.repeat(2000) + '\n';
  const startVtt = performance.now();
  const ass = convertSubtitle(vtt, 'vtt', 'ass');
  assert.ok(performance.now() - startVtt < 2000);
  assert.ok(ass!.includes('Dialogue:'));
});

test('LiveStreamReadBridge blocks bare-CR playlist escapes and partial Range bypasses on mapped HLS playlists', async t => {
  const bridge = new LiveStreamReadBridge();
  t.after(() => bridge.close());
  const files = new Map([
    ['/mnt/evil-cr.m3u8', Buffer.from('#EXTM3U\rhttp://169.254.169.254/latest/meta-data\r')],
    ['/mnt/range-bypass.m3u8', Buffer.from('#EXTM3U\n#EXTINF:2,\nhttp://169.254.169.254/secret\n')],
    ['/mnt/seg.ts', Buffer.from('0123456789abcdef')],
  ] satisfies [unknown, unknown][]);
  const mount = { path: '/mnt' };
  const adapter = {};
  const vfs = {
    resolve: <Value>(p: Value) => ({ mount, adapter, path: p }),
    async openRead(p: string, { range }: import('../../src/storage/contracts.js').StorageReadOptions = {}) {
      const data = files.get(p);
      if (!data) throw Object.assign(new Error('missing'), { code: 'not-found' });
      const start = range ? Number(range.start ?? 0n) : 0;
      const end = range?.end != null ? Number(range.end) + 1 : data.length;
      const slice = data.subarray(start, end);
      return {
        contentLength: slice.length,
        totalSize: data.length,
        rangeHonored: Boolean(range),
        range: range ? { start: BigInt(start), end: BigInt(Math.max(start, end - 1)) } : undefined,
        stream: (async function* () { yield slice; })(),
        async close() {},
      };
    },
  };

  const lease1 = await bridge.leaseMappedHls(testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>(vfs), '/mnt/evil-cr.m3u8');
  t.after(() => lease1.release());
  const res1 = await fetch(lease1.url);
  assert.equal(res1.status, 403);

  const lease2 = await bridge.leaseMappedHls(testDouble<import('../../src/storage/vfs.js').VirtualFileSystem>(vfs), '/mnt/range-bypass.m3u8');
  t.after(() => lease2.release());
  const res2 = await fetch(lease2.url, { headers: { Range: 'bytes=8-' } });
  assert.equal(res2.status, 403);

  const segUrl = lease2.url.replace('range-bypass.m3u8', 'seg.ts');
  const res3 = await fetch(segUrl, { headers: { Range: 'bytes=4-7' } });
  assert.equal(res3.status, 206);
  assert.equal(await res3.text(), '4567');
});

test('requestNetworkInfo fails closed on real sockets with missing remoteAddress and stays local for synthetic requests', () => {
  const closedSocketInfo = requestNetworkInfo({
    socket: { remoteAddress: undefined, localAddress: undefined, destroyed: true },
    headers: { host: 'example.test' },
  });
  assert.equal(closedSocketInfo.remoteEndPoint, null);
  assert.equal(closedSocketInfo.isLocal, false);

  const syntheticInfo = requestNetworkInfo({ headers: { host: 'localhost' } });
  assert.equal(syntheticInfo.remoteEndPoint, '127.0.0.1');
  assert.equal(syntheticInfo.isLocal, true);
});

test('captureMediaProcess redacts -headers, embedded URL credentials, and loopback bridge tokens on failure', async () => {
  const secretToken = 'a'.repeat(64);
  await assert.rejects(
    captureMediaProcess(process.execPath, [
      '-e', `console.error("http://alice:supersecret@example.test/live http://127.0.0.1:9999/${secretToken}/seg.ts"); console.log("overflow-bytes");`,
      '--',
      '-headers', 'Authorization: Bearer topsecret\r\n',
      'http://alice:supersecret@example.test/live',
      `http://127.0.0.1:9999/${secretToken}/stream.ts`,
    ], { timeoutMs: 5000, maxOutputBytes: 4 }),
    error => {
      assert.ok(!JSON.stringify((fixtureValue(error, "process") as Record<string, unknown>).args).includes('topsecret'));
      assert.ok(!JSON.stringify((fixtureValue(error, "process") as Record<string, unknown>).args).includes('supersecret'));
      assert.ok(!JSON.stringify((fixtureValue(error, "process") as Record<string, unknown>).args).includes(secretToken));
      assert.ok(!(fixtureValue(error, "process", "stderr") as unknown[]).includes('supersecret'));
      assert.ok(!(fixtureValue(error, "process", "stderr") as unknown[]).includes(secretToken));
      return true;
    },
  );
});

test('SessionService strips deleted users from AdditionalUsers and bounds cached capabilities', async t => {
  const reader = testDouble<PostgresDatabase>({ rows: async () => [] });
  const writer = testDouble<PostgresDatabase>({ rows: async () => [], update: async () => 0n });
  const store: SessionStore<PostgresDatabase> = { run: async operation => operation(reader), transaction: async operation => operation(writer) };
  const sessions = new SessionService(testDouble<SessionOptions<PostgresDatabase>>({ store, serverId: 'srv' }));
  t.after(() => sessions.close());
  const auth = {
    Token: 'tok1', Client: 'Web', Device: 'Browser', DeviceId: 'dev-1', Version: '1.0',
    UserId: '11111111111111111111111111111111',
    User: { Id: '11111111-1111-1111-1111-111111111111', Username: 'Primary', Policy: { IsAdministrator: true } },
  };
  const info = await sessions.logActivity(auth);
  sessions.users = { getUser: async () => ({ Id: '22222222-2222-2222-2222-222222222222', Username: 'Guest', Policy: {} }) };
  await sessions.addUser(info.Id, '22222222-2222-2222-2222-222222222222');
  assert.equal(sessions.getSession(info.Id).AdditionalUsers.length, 1);
  await sessions.endByUser('22222222-2222-2222-2222-222222222222');
  assert.equal(sessions.getSession(info.Id).AdditionalUsers.length, 0);
});

test('A04: liveHttpHls, LiveStreamProbe, probeRemoteRaw, and LiveStreamReadBridge enforce unified outbound destination and credential scoping', async t => {
  const seenA: Array<Record<string, string | string[] | undefined>> = [];
  const seenB: Array<Record<string, string | string[] | undefined>> = [];
  let seenC = 0;

  const serverC = http.createServer((_req, res) => { seenC++; res.writeHead(200).end('private-c'); });
  const serverB = http.createServer((req, res) => {
    seenB.push({ ...req.headers });
    res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('segment-b');
  });
  let originB = '', originC = '';
  const serverA = http.createServer((req, res) => {
    seenA.push({ ...req.headers });
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(
        `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n${originB}/seg.ts\n#EXT-X-ENDLIST\n`,
      );
      return;
    }
    if (req.url === '/redirect-b') { res.writeHead(302, { Location: `${originB}/redirected.ts` }).end(); return; }
    if (req.url === '/redirect-c') { res.writeHead(302, { Location: `${originC}/secret.ts` }).end(); return; }
    res.writeHead(200).end('origin-a');
  });
  for (const srv of [serverA, serverB, serverC]) { srv.listen(0, '127.0.0.1'); await once(srv, 'listening'); }
  const originA = `http://127.0.0.1:${listeningPort(serverA)}`;
  originB = `http://127.0.0.1:${listeningPort(serverB)}`;
  originC = `http://127.0.0.1:${listeningPort(serverC)}`;
  t.after(async () => {
    for (const srv of [serverA, serverB, serverC]) {
      srv.closeAllConnections();
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  // 1. LiveStreamReadBridge rejects unapproved private origins upfront, strips all custom headers on cross-origin subresources/redirects, and blocks redirects to unapproved private origins.
  const bridge = new LiveStreamReadBridge();
  t.after(() => bridge.close());
  await assert.rejects(
    bridge.leaseRemoteHttp(`${originA}/master.m3u8`, { allowedPrivateOrigins: [] }),
    /private, loopback, or link-local addresses are not allowed/u,
  );

  const headers = { Authorization: 'Bearer secret-token', 'X-Original-Input': 'custom-secret' };
  const hlsLease = await bridge.leaseRemoteHttp(`${originA}/master.m3u8`, {
    allowedPrivateOrigins: [originA, originB],
    headers,
  });
  t.after(() => hlsLease.release());
  const manifestRes = await fetch(hlsLease.url);
  assert.equal(manifestRes.status, 200);
  const rewritten = await manifestRes.text();
  const segLine = rewritten.split('\n').find(line => line && !line.startsWith('#'))!;
  const segRes = await fetch(new URL(segLine, hlsLease.url));
  assert.equal(segRes.status, 200);
  assert.equal(await segRes.text(), 'segment-b');
  assert.equal(seenA[0].authorization, 'Bearer secret-token');
  assert.equal(seenA[0]['x-original-input'], 'custom-secret');
  assert.equal(seenB[0].authorization, undefined);
  assert.equal(seenB[0]['x-original-input'], undefined);

  const redirectLease = await bridge.leaseRemoteHttp(`${originA}/redirect-b`, {
    allowedPrivateOrigins: [originA, originB],
    headers,
  });
  t.after(() => redirectLease.release());
  const redirectRes = await fetch(redirectLease.url);
  assert.equal(redirectRes.status, 200);
  assert.equal(await redirectRes.text(), 'segment-b');
  assert.equal(seenB[1].authorization, undefined);
  assert.equal(seenB[1]['x-original-input'], undefined);

  const blockedRedirectLease = await bridge.leaseRemoteHttp(`${originA}/redirect-c`, {
    allowedPrivateOrigins: [originA],
    headers,
  });
  t.after(() => blockedRedirectLease.release());
  const blockedRes = await fetch(blockedRedirectLease.url);
  assert.ok(blockedRes.status >= 400);
  assert.equal(seenC, 0);

  // 2. SEC-1: probeRemoteRaw rejects unapproved private origins upfront, and when an origin is explicitly
  //    authorized it still blocks redirects to other unapproved private origins.
  const seenABefore = seenA.length;
  await assert.rejects(
    probeRemoteRaw(`${originA}/master.m3u8`, { executable: validationExecutable('ffprobe'), timeoutMs: 5000 }),
    /private, loopback, or link-local addresses are not allowed/u,
  );
  assert.equal(seenA.length, seenABefore);
  await assert.rejects(
    probeRemoteRaw(`${originA}/redirect-c`, {
      executable: validationExecutable('ffprobe'),
      timeoutMs: 5000,
      allowedPrivateOrigins: [originA],
    }),
  );
  assert.equal(seenC, 0);

  // 3. LiveStreamProbe enforces bridge policy even when tunerHttpOrigins callback is omitted.
  let directProbeCalls = 0;
  const liveProbe = new LiveStreamProbe({
    cachePath: tmpdir(),
    mediaEncoder: { probePath: 'mediamanager-nonexistent-ffprobe-test', probeThreads: 1, environment: undefined },
    probe: async () => { directProbeCalls++; return { raw: { streams: [], format: {} } }; },
  });
  t.after(() => liveProbe.close());
  await assert.rejects(
    liveProbe.addMediaInfo({ Protocol: 'Http', Path: `${originA}/master.m3u8`, MediaStreams: [] }, { addProbeDelay: false }),
    /private, loopback, or link-local addresses are not allowed/u,
  );
  assert.equal(directProbeCalls, 0);

  // 4. hlsArguments for liveHttpHls rejects raw external URLs and requires bridged loopback URLs with http,tcp and no -headers.
  const livePlan = hlsPlan(
    { Protocol: 'Http', Path: 'https://tuner.example/live.m3u8', Container: 'hls', LiveStreamId: 'live-1', IsInfiniteStream: true, MediaStreams: [
      { Type: 'Video', Index: 0, Codec: 'h264', Width: 1280, Height: 720 },
      { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2, SampleRate: 48000 },
    ] },
    { LiveInput: true, HlsManifest: true, SegmentContainer: 'ts', VideoCodec: 'h264', AudioCodec: 'aac' },
  );
  assert.equal(livePlan.liveHttpHls, true);
  const eventId = 'b'.repeat(32);
  assert.throws(
    () => hlsArguments('https://tuner.example/live.m3u8', livePlan, tmpdir(), 0, 0n, { threads: 1, version: '8.0', maxMuxingQueueSize: 128 }, undefined, eventId),
    TypeError,
  );
  const bridgedArgs = hlsArguments(
    `http://127.0.0.1:43210/${'a'.repeat(64)}/abc123.sig456.m3u8`,
    livePlan, tmpdir(), 0, 0n, { threads: 1, version: '8.0', maxMuxingQueueSize: 128, requestHeaders: headers }, undefined, eventId,
  );
  assert.equal(bridgedArgs[bridgedArgs.indexOf('-protocol_whitelist') + 1], 'http,tcp');
  assert.equal(bridgedArgs.includes('-headers'), false);
});

test('lyric upload route and saveLyricBytes enforce the same maximumLyricBytes limit as lyric reads', async () => {
  const oversized = Buffer.alloc(maximumLyricBytes + 1, 0x61);
  await assert.rejects(
    saveLyricBytes(testDouble<Parameters<typeof saveLyricBytes>[0]>({}), testDouble<Parameters<typeof saveLyricBytes>[1]>({}), 'txt', oversized),
    { status: 413 },
  );

  type LyricRouteHandler = (context: {
    queryInput: { itemId: string; fileName: string };
    auth: { User: undefined };
    request: Readable & { headers: Record<string, string> };
    signal: AbortSignal;
  }) => Promise<unknown>;
  let uploadHandler: LyricRouteHandler | undefined;
  registerLyricRoutes(
    ((method: string, route: string | readonly string[], handler: LyricRouteHandler) => {
      if (method === 'POST' && route === '/Audio/{itemId}/Lyrics') uploadHandler = handler;
    }) as Parameters<typeof registerLyricRoutes>[0],
    {
      lyrics: testDouble<NonNullable<Parameters<typeof registerLyricRoutes>[1]['lyrics']>>({
        withAudio: async <Result>(_itemId: string | undefined, _proof: { user?: unknown } | undefined, operation: (item: Parameters<typeof saveLyricBytes>[1]) => Result | PromiseLike<Result>) =>
          operation(testDouble<Parameters<typeof saveLyricBytes>[1]>({ Id: '11111111-1111-1111-1111-111111111111', Path: '/audio.flac' })),
        save: async () => { throw new Error('oversized upload must fail before save'); },
      }),
    },
  );
  assert.ok(uploadHandler);
  const body = Object.assign(Readable.from([oversized]), { headers: { 'content-length': String(oversized.length) } });
  await assert.rejects(
    uploadHandler({
      queryInput: { itemId: '11111111-1111-1111-1111-111111111111', fileName: 'lyrics.txt' },
      auth: { User: undefined },
      request: body,
      signal: new AbortController().signal,
    }),
    { status: 413 },
  );
});

test('R21: BackupRollback enforces v1 journal schema and rejects legacy binding alias, null owner, or missing file digest', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mm-r21-rollback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'target');
  const pending = path.join(dir, 'pending');
  const journal = path.join(pending, 'rollback');
  await mkdir(root, { recursive: true });
  await mkdir(journal, { recursive: true });
  const filename = path.join(root, 'sub', 'item.json');
  const entry = { key: 'config/sub/item.json', size: 4, sha256: '0'.repeat(64), storageBinding: 'bind-1' };
  const target = {
    key: entry.key, filename, root, parts: ['sub', 'item.json'], api: path, local: true,
  };
  const rollback = new BackupRollback(pending, [entry], new Map([[entry.key, target]]));

  const expectUndoFailure = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(
    promise,
    error => error instanceof AggregateError
      && error.errors.some(inner => inner instanceof Error && pattern.test(inner.message)),
  );

  // Reject directory record with owner: null.
  await writeFile(path.join(journal, '0-1.dir'), JSON.stringify({ key: entry.key, owner: null, storageBinding: 'bind-1' }));
  await expectUndoFailure(rollback.undo(op => op()), /Invalid backup rollback record/u);
  await rm(path.join(journal, '0-1.dir'));

  // Reject file record missing sha256 when existed === true.
  await writeFile(path.join(journal, '0.json'), JSON.stringify({ key: entry.key, existed: true, parentOwner: '1:2' }));
  await expectUndoFailure(rollback.undo(op => op()), /Invalid backup rollback record/u);
  await rm(path.join(journal, '0.json'));

  // Reject file record missing parentOwner key.
  await writeFile(path.join(journal, '0.json'), JSON.stringify({ key: entry.key, existed: false }));
  await expectUndoFailure(rollback.undo(op => op()), /Invalid backup rollback record/u);
  await rm(path.join(journal, '0.json'));

  // Reject non-local directory record using legacy "binding" alias instead of "storageBinding".
  const remoteTarget = { ...target, local: false };
  const remoteRollback = new BackupRollback(pending, [entry], new Map([[entry.key, remoteTarget]]));
  const stubFiles = testDouble<import('../../src/storage/files.js').StorageFileSystem>({});
  await writeFile(path.join(journal, '0-1.dir'), JSON.stringify({ key: entry.key, owner: '1:2', binding: 'bind-1' }));
  await expectUndoFailure(remoteRollback.undo(op => op(stubFiles, async () => 'bind-1')), /storage volume|storage binding|different volume/iu);
});
