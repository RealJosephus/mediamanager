import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { minimalToolEnv } from '../release/materials.ts';

// Use the same CLI and on-disk selector as a managed installation, including
// on Windows where terminating a child process cannot test a clean shutdown.
export async function verifyManagedInstall(temporary: string, otherSchema: string) {
  const root = await realpath(await mkdtemp(path.join(temporary, 'managed install-')));
  const selector = path.join(root, 'current.json'), instance = path.join(root, 'server');
  const listener = createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const env = minimalToolEnv(process.env, {
    MEDIAMANAGER_DATA_DIR: root, MEDIAMANAGER_HTTP_PORT: String(address.port),
    MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, JELLYFIN_FFMPEG: process.env.MEDIAMANAGER_FFMPEG,
  });
  const start = (args = ['src/main.js'], environment = env) => {
    const child = spawn(process.execPath, args, { env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-4096); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    const completed = once(child, 'close');
    return {
      async ready() {
        for (let attempt = 0; attempt < 240; attempt++) {
          if (child.exitCode !== null || child.signalCode) break;
          if (stdout.includes('MediaManager listening on http://')) return;
          await delay(250);
        }
        assert.fail('Managed startup failed. ' + stderr);
      },
      async finish(code: number, message?: RegExp) {
        const [exit, signal] = await completed;
        assert.equal(signal, null);
        assert.equal(exit, code, stderr);
        if (message) assert.match(stderr, message);
      },
      async dispose() {
        if (child.exitCode === null && !child.signalCode) child.kill();
        await completed;
      },
    };
  };
  try {
    await start(undefined, { ...env, MEDIAMANAGER_POSTGRES: '' }).finish(1, /Set MEDIAMANAGER_POSTGRES.*create a schema/u);
    assert.deepEqual(await readdir(root), []);
    await start().finish(1, /Cannot open HTTP port .*MEDIAMANAGER_HTTP_PORT.*No instance was created/u);
    assert.deepEqual(await readdir(root), []);
  } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
  const failedConnection = new URL(process.env.MEDIAMANAGER_TEST_POSTGRES!);
  failedConnection.pathname = '/missing_' + randomUUID().replaceAll('-', '');
  await start(undefined, { ...env, MEDIAMANAGER_POSTGRES: failedConnection.href })
    .finish(1, /Cannot connect to PostgreSQL.*MEDIAMANAGER_POSTGRES.*No instance was created/u);
  const readOnly = new URL(process.env.MEDIAMANAGER_TEST_POSTGRES!);
  readOnly.searchParams.set('options', '-c default_transaction_read_only=on');
  await start(undefined, { ...env, MEDIAMANAGER_POSTGRES: readOnly.href })
    .finish(1, /writable PostgreSQL database.*CREATE.*No instance was created/u);
  assert.deepEqual(await readdir(root), []);

  const Username = 'Release owner', Pw = randomUUID(), ServerName = 'Home media';
  async function visit(first: boolean) {
    const server = start();
    const client = 'MediaBrowser Client="Release", Device="Web", DeviceId="' + randomUUID() + '", Version="1"';
    const request = async (route: string, expected: number, body?: object, token?: string) => {
      const response = await fetch(base + route, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/json', Authorization: client + (token ? ', Token="' + token + '"' : '') },
      });
      assert.equal(response.status, expected, route + ' returned HTTP ' + response.status);
      return response.text();
    };
    try {
      await server.ready();
      assert.equal(await request('/health', 200), 'Healthy');
      assert.equal(await request('/web/index.html', 200), await readFile('web/index.html', 'utf8'));
      const info = async () => JSON.parse(await request('/System/Info/Public', 200));
      const before = await info();
      assert.equal(before.StartupWizardCompleted, !first);
      if (first) {
        await request('/Startup/User', 200);
        await request('/Startup/User', 204, { Name: Username, Password: Pw });
        await request('/Startup/Configuration', 204, { ServerName, UICulture: 'en-US', MetadataCountryCode: 'US',
          PreferredMetadataLanguage: 'en' });
        await request('/Startup/RemoteAccess', 204, { EnableRemoteAccess: false });
        await request('/Startup/Complete', 204, {});
      }
      const current = await info();
      assert.ok(current.Id && current.Id === before.Id);
      assert.equal(current.ServerName, ServerName);
      assert.equal(current.StartupWizardCompleted, true);
      await request('/Startup/Configuration', 401);
      const { User, AccessToken } = JSON.parse(await request('/Users/AuthenticateByName', 200, { Username, Pw }));
      assert.ok(User.Id && AccessToken);
      assert.equal(User.Policy.IsAdministrator, true);
      await request('/System/Shutdown', 204, {}, AccessToken);
      await server.finish(0);
      return { server: current.Id, user: User.Id };
    } finally { await server.dispose(); }
  }
  const identity = await visit(true);
  const contents = await readFile(selector, 'utf8');
  const target = JSON.parse(contents);
  assert.equal(target.instancePath, instance);
  assert.match(target.postgresSchema, /^media_[a-f0-9]{32}$/u);
  assert.equal(target.postgresUrlEnvironment, 'MEDIAMANAGER_POSTGRES');
  const device = path.join(instance, 'data/data/device.txt');
  assert.equal(await readFile(device, 'utf8'), identity.server);
  const saved = path.join(root, 'saved selection.json');
  await rename(selector, saved);
  await start().finish(1, /without current.json.*target:publish/u);
  assert.equal((await readdir(root)).includes('current.json'), false);
  assert.equal(await readFile(saved, 'utf8'), contents);
  assert.equal(await readFile(device, 'utf8'), identity.server);
  const publish = (source: string) => start(['tools/publish-target.ts', '--source', source, '--output', selector]);
  // A real, populated schema for a different server must fail verification.
  const foreign = path.join(root, 'other.json');
  await writeFile(foreign, JSON.stringify({ ...target, postgresSchema: otherSchema }), { flag: 'wx' });
  await publish(foreign).finish(1, /schema is not bound to this Jellyfin instance identity/u);
  assert.equal((await readdir(root)).includes('current.json'), false);
  await publish(saved).finish(0);
  assert.equal(await readFile(selector, 'utf8'), contents);
  assert.deepEqual(await visit(false), identity);
  assert.equal(await readFile(selector, 'utf8'), contents);
  return { missingConnectionRejected: true, missingDatabaseRejected: true, readOnlyDatabaseRejected: true,
    busyPortRejected: true, setupCompleted: true, lostSelectorDetected: true, foreignSchemaRejected: true,
    selectorRepublished: true, sameServerAndAdministrator: true, cleanShutdownCount: 2 };
}
