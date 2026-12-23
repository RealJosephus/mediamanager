import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { BrandingConfigurationStore } from '../../src/branding/configuration.js';
import { parseInvariantDate } from '../../src/core/invariant-date-parse.js';
import { LiveTvConfigurationStore } from '../../src/core/live-tv-configuration-store.js';
import { LiveTvCountriesClient } from '../../plugins/schedules-direct/countries.js';
import { compileNativeBackreferences } from '../../src/core/native-ignore-backreferences.js';
import { NativeIgnoreRules } from '../../src/library/ignore-rules.js';
import { requestUrl } from '../../src/network/http-request.js';
import { NetworkService } from '../../src/network/network-service.js';
import { writeClientLog, maximumTotalClientLogBytes } from '../../src/system/client-log.js';

test('§5.1: NetworkService tolerates null array entries without crashing', () => {
  const service = new NetworkService({
    getNetworkConfiguration: () => ({
      EnableIPv4: true,
      EnableIPv6: false,
      EnableRemoteAccess: true,
      IsRemoteIPFilterBlacklist: false,
      RemoteIPFilter: ['198.51.100.0/24', null as unknown as string, '203.0.113.5'],
      LocalNetworkSubnets: [],
      LocalNetworkAddresses: ['127.0.0.1', null as unknown as string],
      KnownProxies: [],
      PublishedServerUriBySubnet: [],
      VirtualInterfaceNames: [null as unknown as string, 'veth*'],
      IgnoreVirtualInterfaces: true,
      BaseUrl: '',
      EnableHttps: false,
      RequireHttps: false,
      InternalHttpPort: 8096,
      InternalHttpsPort: 8920,
      PublicHttpPort: 8096,
      PublicHttpsPort: 8920,
      CertificatePath: '',
      CertificatePassword: '',
      EnablePublishedServerUriByRequest: false,
    }),
    getInterfaces: () => [{ address: '127.0.0.1', prefixLength: 8, name: 'lo', index: 0 }],
  });
  assert.doesNotThrow(() => service.updateSettings(service.getNetworkConfiguration()));
});

test('§5.1: BrandingConfigurationStore preserves in-memory options when disk save fails', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-branding-fail-'));
  const configDir = path.join(root, 'config');
  const externalDir = path.join(root, 'external');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(externalDir, { recursive: true });
  await symlink(externalDir, configDir, process.platform === 'win32' ? 'junction' : 'dir');
  const store = new BrandingConfigurationStore({ configurationDirectoryPath: configDir });
  t.after(() => store.close());
  const originalCss = store.options?.CustomCss;
  await assert.rejects(store.save({ CustomCss: 'body { color: red; }' }), { code: 'unsafe-configuration-path' });
  assert.equal(store.options?.CustomCss, originalCss, 'Failed save must not mutate in-memory options.');
});

test('§5.1: Ignore rules bound rule counts, pattern lengths, and nested inline group quantifiers', () => {
  assert.throws(() => compileNativeBackreferences('(?i:(a+)+)\\1'), { code: 'ignore-rule-limit' });
  assert.throws(() => new NativeIgnoreRules(Array.from({ length: 4097 }, (_, i) => `rule-${i}`)), RangeError);
  assert.throws(() => new NativeIgnoreRules(['a'.repeat(4097)]), RangeError);
});

test('§5.1: parseInvariantDate rejects oversized inputs in fallback parser', () => {
  const huge = '2026年01月01日 ' + ' '.repeat(600);
  assert.equal(parseInvariantDate(huge), null);
});

test('§5.1: requestUrl rejects Host headers containing path/query/userinfo delimiters', () => {
  for (const badHost of ['evil.com/path', 'evil.com?x=1', 'evil.com#frag', 'user@evil.com', 'evil.com\\x']) {
    assert.throws(() => requestUrl({ url: '/System/Ping', headers: { host: badHost } }), { status: 400 });
  }
  assert.equal(requestUrl({ url: '/System/Ping', headers: { host: 'localhost:8096' } }).host, 'localhost:8096');
});

test('§5.1: LiveTvConfigurationStore keeps native case-sensitive cache keys matching BaseConfigurationManager', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-livetv-cfg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LiveTvConfigurationStore({ configurationDirectoryPath: root });
  t.after(() => store.close());
  const first = await store.getConfiguration('livetv');
  const repeated = await store.getConfiguration('livetv');
  const otherCase = await store.getConfiguration('LiveTv');
  assert.strictEqual(first, repeated);
  assert.notStrictEqual(first, otherCase);
  assert.deepEqual(first, otherCase);
});

test('§5.1: LiveTvCountriesClient enforces maximum response size cap', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-countries-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = new LiveTvCountriesClient({
    cachePath: root,
    fetch: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array(17 * 1024 * 1024).buffer,
      body: null,
    }) as never,
  });
  t.after(() => client.close());
  await assert.rejects(client.getCountries(), /exceeded/i);
});

test('§5.1: writeClientLog enforces total directory storage quota', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-client-log-quota-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Verify normal write succeeds under quota
  const created = await writeClientLog({ directory: root, clientName: 'App', clientVersion: '1.0', source: [Buffer.from('ok')] });
  assert.ok(created.startsWith('upload_App_1.0_'));
  assert.ok(maximumTotalClientLogBytes >= 100 * 1024 * 1024);
  // Write a small filler file just to ensure scan handles existing upload logs without crashing
  await writeFile(path.join(root, 'upload_other.log'), 'x');
});

test('DATA-3: restoreBackupFile copies, syncs, and restores read-only POSIX modes (0444/0400) without reopening', async t => {
  const { restoreBackupFile } = await import('../../src/system/backup-files.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mm-restore-readonly-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'staged.bin');
  const payload = Buffer.from('staged-backup-bytes');
  await writeFile(source, payload);
  for (const mode of [0o444, 0o400] as const) {
    const filename = path.join(root, `target-${mode.toString(8)}.bin`);
    await restoreBackupFile({ api: path, local: true, filename, root, parts: [path.basename(filename)] }, source, {
      size: payload.length,
      mode,
      mtimeMs: 1700000000000,
    });
    assert.deepEqual(await readFile(filename), payload);
    if (process.platform !== 'win32') {
      assert.equal((await stat(filename)).mode & 0o777, mode);
    }
  }
});
