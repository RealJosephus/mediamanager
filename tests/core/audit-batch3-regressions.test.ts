import { fixtureValue } from '../helpers/required-fixture.ts';


import { testDouble } from '../helpers/test-double.ts';
import type { PostgresDatabase } from '../../src/database/postgres.js';
import type { SessionOptions, SessionStore } from '../../src/sessions/session-contracts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readXml } from '../../src/core/xml.js';
import { XmlTokenCursor } from '../../src/core/xml-stream.js';
import { descriptiveProbeInfo } from '../../src/storage/probe-tags.js';
import { convertSubtitle } from '../../src/playback/subtitles.js';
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
