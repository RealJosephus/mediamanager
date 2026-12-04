import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compileNativeIgnoreRegex } from '../../src/core/native-ignore-regex.js';
import { ServerIdentity } from '../../src/core/server-identity.js';
import { NetworkService } from '../../src/network/network-service.js';
import { NetworkHost } from '../../src/network/host.js';
import { defaultConfiguration } from '../../src/core/configuration-xml.js';
import { getServerLogs, findServerLog } from '../../src/system/server-logs.js';
import { backupDestination } from '../../src/system/backup-files.js';
import { ActivityLogManager } from '../../src/activity/manager.js';
import { ScheduledTaskFileStore } from '../../src/tasks/scheduled-task-store.js';

test('compileNativeIgnoreRegex bounds character class subtraction nesting and compiled size', () => {
  const deep = '['.repeat(20) + 'a' + ']-['.repeat(18) + 'b' + ']'.repeat(20);
  assert.throws(() => compileNativeIgnoreRegex(deep), /nesting depth|SyntaxError|RangeError/iu);
  const amplified = '\\b'.repeat(200);
  assert.throws(() => compileNativeIgnoreRegex(amplified), /maximum length/iu);
});

test('ServerIdentity clears failed promise and atomically replaces corrupt device.txt', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-id-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'device.txt'), 'not-a-guid');
  const identity = new ServerIdentity({ dataPath: dir });
  const value = await identity.getValue();
  assert.match(value, /^[0-9a-f]{32}$/u);
  const saved = await fs.readFile(path.join(dir, 'device.txt'), 'utf8');
  assert.equal(saved.replace(/^\uFEFF/u, ''), value);
});

test('NetworkService ignores empty virtual interface prefix, continues past malformed bind override, and restricts forwarded scheme', async () => {
  const config = {
    ...defaultConfiguration('network'),
    KnownProxies: ['127.0.0.1'],
    IgnoreVirtualInterfaces: true,
    VirtualInterfaceNames: ['*', 'veth*'],
    PublishedServerUriBySubnet: ['malformed-entry', 'all=https://ok.example:8443/base?x=1'],
    EnableIPv4: true,
    EnableIPv6: false,
  };
  const service = new NetworkService({
    getNetworkConfiguration: () => config,
    getInterfaces: () => [
      { address: '192.168.1.10', prefixLength: 24, name: 'eth0', index: 0 },
      { address: '172.18.0.2', prefixLength: 16, name: 'veth0', index: 1 },
    ],
  });
  await service.initialize();
  try {
    assert.deepEqual(service.getAllBindInterfaces(true), ['192.168.1.10']);
    assert.equal(service.getPublishedApiUrl('192.168.1.50'), 'https://ok.example:8443/base?x=1');
    const badProto = service.getRequestInfo({
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1', encrypted: false },
      headers: { host: 'example.test', 'x-forwarded-proto': 'javascript' },
    });
    assert.equal(badProto.scheme, 'http');
  } finally {
    await service.close();
  }
});

test('IPv6-only HTTP binds a wildcard socket without accepting IPv4 connections', async t => {
  const config = { ...defaultConfiguration('network'), EnableIPv4: false, EnableIPv6: true, InternalHttpPort: 0 };
  const getNetworkConfiguration = () => config;
  const network = new NetworkService({ getNetworkConfiguration, getInterfaces: () => [] });
  const host = new NetworkHost({ network, getNetworkConfiguration, getSystemConfiguration: () => ({}) });
  t.after(() => network.close()); t.after(() => host.close());
  await network.initialize();
  let endpoint;
  try { [endpoint] = await host.start({ handler: (_request, response) => response.end('IPv6') }); }
  catch (error) {
    if (error.code !== 'EAFNOSUPPORT') throw error;
    t.skip('The system does not support IPv6 sockets.'); return;
  }
  assert.equal(endpoint.address, '::');
  assert.equal(host.getListeningApiUrl('127.0.0.1'), `http://[::1]:${endpoint.port}`);
  const ipv6 = await fetch(host.getListeningApiUrl('127.0.0.1'), { signal: AbortSignal.timeout(2000) });
  assert.equal(await ipv6.text(), 'IPv6');
  await assert.rejects(fetch(`http://127.0.0.1:${endpoint.port}/`, { signal: AbortSignal.timeout(2000) }),
    error => error.cause?.code === 'ECONNREFUSED');
});

test('server-logs falls back on invalid culture and ignores symlinks escaping log directory', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-logs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'logs');
  await fs.mkdir(logDir);
  await fs.writeFile(path.join(logDir, 'app.log'), 'hello');
  const outside = path.join(root, 'secret.log');
  await fs.writeFile(outside, 'secret');
  let linked = false;
  try {
    await fs.symlink(outside, path.join(logDir, 'escape.log'));
    linked = true;
  } catch { /* symlink privilege unavailable */ }
  const logs = await getServerLogs(logDir, 'invalid_$$_culture');
  assert.deepEqual(logs.map(l => l.Name), ['app.log']);
  if (linked) {
    assert.equal(await findServerLog(logDir, 'escape.log'), null);
  }
});

test('backupDestination rejects Windows reserved device names and trailing dots/spaces', () => {
  const roots = [{ prefix: 'Config', root: '/cfg', local: true, topOnly: false, api: path.posix }];
  for (const bad of ['Config/CON.xml', 'Config/nul', 'Config/COM1.json', 'Config/trailing.', 'Config/trailing ']) {
    assert.throws(() => backupDestination(roots, bad), /outside|selected/iu);
  }
  assert.equal(backupDestination(roots, 'Config/system.xml').filename, '/cfg/system.xml');
});

test('ActivityLogManager tracks cleanThrough during close and rejects after close', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const store = {
    runDetached: fn => fn(),
    transaction: async fn => {
      await gate;
      return fn({ schemaName: 's', client: { query: async () => ({ rowCount: 0 }) } });
    },
  };
  const manager = new ActivityLogManager({ store, localization: { format: x => x } });
  const clean = manager.cleanThrough(new Date());
  let closed = false;
  const closing = manager.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(closed, false);
  await assert.rejects(() => manager.cleanThrough(new Date()), { code: 'closed' });
  release();
  await Promise.all([clean, closing]);
  assert.equal(closed, true);
});

test('ScheduledTaskFileStore close drains in-flight reads', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-task-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new ScheduledTaskFileStore({
    taskId: '11111111111111111111111111111111',
    programDataPath: path.join(root, 'data'),
    configurationDirectoryPath: path.join(root, 'config'),
    dataPath: path.join(root, 'data'),
  });
  const read = store.loadHistory();
  await Promise.resolve();
  await store.close();
  assert.equal(await read, null);
});
