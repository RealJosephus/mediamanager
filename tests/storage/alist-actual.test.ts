import { observationVariants } from '../helpers/observation-variants.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import type { StorageReadHandle } from '../../src/storage/index.js';
import { testFileSystem } from './plugin-files.ts';
import { validationExecutable } from '../../tools/validation/paths.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StorageRegistry, VirtualFileSystem, ProbeReadBridge, probeRaw } from '../../src/storage/index.js';
import { AListAdapter } from '../../plugins/alist/adapter.js';
import { createNfoPlugin } from '../../plugins/nfo/plugin.js';
import { builtinRemoteAssetContract } from '../migration/helpers/builtin-remote-assets.ts';
import { startActualAList } from './helpers/actual-alist.ts';
import { remoteFileContract } from './remote-file-contract.ts';
import { verifyRemoteTvScan } from './helpers/remote-tv-scan.ts';
import { verifyRemoteMusicScan } from './helpers/remote-music-scan.ts';

const executable = process.env.MEDIAMANAGER_ALIST_EXECUTABLE;
const connectionString = process.env.MEDIAMANAGER_TEST_POSTGRES;
const evidenceDirectory = process.env.MEDIAMANAGER_ALIST_EVIDENCE;
async function read(handle: StorageReadHandle) {
  try { const chunks: Array<Uint8Array<ArrayBuffer | SharedArrayBuffer>> = []; for await (const chunk of handle.stream) chunks.push(chunk); return Buffer.concat(chunks); }
  finally { await handle.close(); }
}
function wave() {
  const result = Buffer.alloc(1644);
  result.write('RIFF'); result.writeUInt32LE(result.length - 8, 4); result.write('WAVEfmt ', 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(1, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(8000, 24); result.writeUInt32LE(16000, 28); result.writeUInt16LE(2, 32); result.writeUInt16LE(16, 34);
  result.write('data', 36); result.writeUInt32LE(1600, 40);
  return result;
}

test('actual current-source AList supports VFS byte access, network NFO and ffprobe', { skip: !executable || !connectionString ? 'Actual AList executable and isolated PostgreSQL are required.' : false }, async (t) => {
  const webOrigin = 'http://127.0.0.1:39171';
  const service = await startActualAList({ connectionString, evidenceDirectory, webOrigin });
  const requests: Array<{ method: undefined | string; path: string; apiCredential: boolean; password: boolean; cookie: boolean; range: null | string; lastModified: null | string; status: number; acceptRanges: null | string; contentRange: null | string; contentLength: null | string }> = [], checks: Array<{ operation: string; path?: string; sha256?: string; size?: number; cases?: number; passed?: boolean; consistency?: string; preserved?: boolean; identicalSaveSkipped?: boolean; codec?: unknown; duration?: unknown; sourceConsistency?: string; strongVersion?: boolean; restoredModificationTime?: string; rawRequests?: number }> = [];
  const registry = new StorageRegistry();
  registry.registerType('alist', (config: import('../../plugins/alist/adapter.js').AListConfiguration) => new AListAdapter(config, { authorization: async () => service.token,
    fetch: async (url, options: undefined | RequestInit) => {
      const requestUrl = new URL((url as string | URL)); const headers = new Headers(options!.headers);
      const response = await fetch(url, options);
      requests.push({ method: options!.method, path: requestUrl.pathname, apiCredential: headers.has('authorization'), password: headers.has('password'), cookie: headers.has('cookie'), range: headers.get('range'), lastModified: headers.get('last-modified'), status: response.status, acceptRanges: response.headers.get('accept-ranges'), contentRange: response.headers.get('content-range'), contentLength: response.headers.get('content-length') });
      return response;
    } }));
  await registry.createInstance('actual', 'alist', { baseUrl: service.baseUrl, pageSize: 2, capabilities: { create: true, replace: true, mkdir: true, rename: true, delete: true } });
  const vfs = new VirtualFileSystem(registry); vfs.mount({ path: '/network', instanceId: 'actual', root: '/Synthetic',
    capabilities: { create: true, replace: true, mkdir: true, rename: true, delete: true } });
  const bridge = new ProbeReadBridge(vfs);
  t.after(async () => {
    await bridge.close(); await registry.close(); await service.stop();
    if (evidenceDirectory) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(path.join(evidenceDirectory, 'actual-validation.json'), `${JSON.stringify({ service: 'current-source AList', database: 'postgres', driver: 'Local with synthetic-only root behind actual HTTP API', checks, requests, evidenceCredentials: 'redacted' }, null, 2)}\n`);
    }
  });
  await t.test('browser authorization preflight allows only the configured loopback origin', async () => {
    for (const origin of [webOrigin, 'http://127.0.0.1:39172']) {
      const preflight = await fetch(service.baseUrl + '/api/fs/list', { method: 'OPTIONS', headers: {
        Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type',
      } });
      await preflight.body?.cancel();
      if (origin === webOrigin) {
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
        assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /\bauthorization\b/iu);
      } else {
        assert.equal(preflight.status, 403);
        assert.equal(preflight.headers.has('access-control-allow-origin'), false);
      }
    }
  });
  const bytes = wave(); const mediaPath = '/network/中文 %2F # sample.wav';
  await t.test('remote copies retain exact bodies and directories require explicit recursive deletion',
    () => remoteFileContract(vfs, { checks }));
  await t.test('synchronous upload preserves names, byte length and modification time', async () => {
    await vfs.write(mediaPath, bytes, { overwrite: false, modified: '2026-09-25T01:02:03.456Z' });
    const info = await vfs.stat(mediaPath);
    assert.equal(info.size, BigInt(bytes.length)); assert.equal(info.kind, 'file');
    assert.equal(Date.parse((info.modified as string)), Date.parse('2026-09-25T01:02:03.456Z'));
    assert.equal(info.version, null);
    assert.deepEqual(await read(await vfs.openRead(mediaPath)), bytes);
    checks.push({ operation: 'write/stat/read', path: mediaPath, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
  });
  await t.test('actual raw endpoint honors bounded, suffix and open byte ranges', async () => {
    for (const [range, start, end] of [[{ start: 1n, end: 9n }, 1, 10], [{ suffix: 12n }, bytes.length - 12, bytes.length], [{ start: 1638n }, 1638, bytes.length]] satisfies [unknown, unknown, unknown][]) {
      const handle = await vfs.openRead(mediaPath, { range });
      assert.equal(handle.rangeHonored, true); assert.equal(handle.acceptRanges, 'bytes');
      assert.equal(handle.totalSize, BigInt(bytes.length)); assert.deepEqual(await read(handle), bytes.subarray(start, end));
    }
    await assert.rejects(vfs.openRead(mediaPath, { range: { start: BigInt(bytes.length) } }), error => failureProperty(error, 'code') === 'range-not-satisfiable' && (failureProperty(error, 'details') as Record<string, unknown>).totalSize === BigInt(bytes.length));
    const ignored = await vfs.openRead(mediaPath, { range: { start: 2n, end: 5n }, ifRange: '"different-version"' });
    assert.equal(ignored.rangeHonored, false); assert.deepEqual(await read(ignored), bytes);
    checks.push({ operation: 'Range', cases: 5, passed: true });
  });
  await t.test('multi-page enumeration, mkdir, rename and remove use actual driver operations', async () => {
    await vfs.mkdir('/network/folder');
    await vfs.write('/network/second.nfo', Buffer.from('<movie><title>synthetic</title></movie>'));
    await vfs.write('/network/third.srt', Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nSynthetic\n'));
    await assert.rejects(vfs.rename('/network/second.nfo', '/network/third.srt'), { code: 'already-exists' });
    const listing = await vfs.list('/network');
    assert.equal(listing.complete, true); assert.equal(listing.deletionSafe, false); assert.equal(listing.entries.length, 4);
    await vfs.rename('/network/second.nfo', '/network/renamed.nfo');
    assert.equal((await vfs.stat('/network/renamed.nfo')).kind, 'file');
    await vfs.delete('/network/renamed.nfo');
    await assert.rejects(vfs.stat('/network/renamed.nfo'), { code: 'not-found' });
    checks.push({ operation: 'list/mkdir/rename/delete', passed: true, consistency: listing.consistency });
  });
  await t.test('actual overwrite rejection retains the original object', async () => {
    await assert.rejects(vfs.write(mediaPath, Buffer.from('replace'), { overwrite: false }), { code: 'already-exists' });
    assert.deepEqual(await read(await vfs.openRead(mediaPath)), bytes);
    checks.push({ operation: 'overwrite:false', preserved: true });
  });
  await t.test('NFO plugin saves and reads sidecar metadata through actual service', async () => {
    const stateSpoolRoot = path.join(service.root, 'metadata-spool');
    await mkdir(stateSpoolRoot, { recursive: true });
    const plugin = createNfoPlugin({fileSystem: testFileSystem,  vfs, spoolRoot: stateSpoolRoot });
    const item = { Type: 'Video', Path: 'Z:\\identity\\中文 %2F # sample.wav', Name: '网络旁文件 %2F', DateCreated: '2026-01-01T00:00:00Z' };
    const saved = await plugin.save(item, { accessPath: mediaPath });
    assert.equal(saved.changed, true);
    assert.equal((observationVariants(await plugin.getMetadata(item, { accessPath: mediaPath }))).Item!.Name, item.Name);
    assert.equal((await plugin.save(item, { accessPath: mediaPath })).changed, false);
    assert.equal(item.Path, 'Z:\\identity\\中文 %2F # sample.wav');
    checks.push({ operation: 'network NFO', path: saved.path, identicalSaveSkipped: true });
  });
  await t.test('installed ffprobe reads actual AList bytes through the VFS lease', async () => {
    const result = await probeRaw(bridge, mediaPath, { executable: validationExecutable('ffprobe'), extractChapters: true });
    assert.equal(result!.exitCode, 0); assert.equal((fixtureValue(result!.raw.streams, 0) as Record<string, unknown>).codec_name, 'pcm_s16le');
    assert.equal((result!.raw.format as Record<string, unknown>).duration, '0.100000'); assert.equal(result!.sourceConsistency, 'unversioned');
    checks.push({ operation: 'ffprobe', codec: fixtureValue(result, "raw", "streams", 0, "codec_name"), duration: fixtureValue(result, "raw", "format", "duration"), sourceConsistency: result!.sourceConsistency });
  });
  await t.test('unversioned AList subtitles retain the original timestamp and cache fingerprint through restore', async t => {
    const modifiedAt = '2018-02-03T04:05:06.789Z';
    await builtinRemoteAssetContract(t, vfs, false, { modifiedAt });
    assert.equal(requests.filter(request => request.method === 'PUT' && request.lastModified === String(Date.parse(modifiedAt))).length, 2);
    checks.push({ operation: 'state package capture, generation verification and restore', strongVersion: false, restoredModificationTime: modifiedAt });
  });
  await t.test('actual download requests exclude API credentials', () => {
    const raw = requests.filter(request => !request.path.startsWith('/api/'));
    assert.ok(raw.length > 0);
    assert.ok(raw.every(request => !request.apiCredential && !request.password && !request.cookie));
    checks.push({ operation: 'credential isolation', rawRequests: raw.length, passed: true });
  });
  await t.test('weak AList listings safely add ordinary music tracks to PostgreSQL', t => verifyRemoteMusicScan(t, vfs));
  await t.test('an AList TV library exposes new episodes after an ordinary refresh', t => verifyRemoteTvScan(t, vfs, 'alist', service.baseUrl, service.token));
});
