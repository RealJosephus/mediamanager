import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntime } from '../../src/runtime.js';
import { readInstanceConfiguration } from '../../src/configuration.js';
import { PostgresDatabase } from '../../src/database/postgres.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

const serverId = 'e5300000000000000000000000000001';

export async function freshInstance(t: import('node:test').TestContext, { discovery = false, webClientUrl }: {
  discovery?: boolean; webClientUrl?: string;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mediamanager-startup-runtime-'));
  await fs.mkdir(path.join(root, 'config')); await fs.mkdir(path.join(root, 'data/data'), { recursive: true });
  await fs.writeFile(path.join(root, 'data/data/device.txt'), serverId);
  await fs.writeFile(path.join(root, 'config/system.xml'), '<?xml version="1.0" encoding="utf-8"?><ServerConfiguration><IsStartupWizardCompleted>false</IsStartupWizardCompleted><ServerName>Initial</ServerName><UICulture>en-US</UICulture><MetadataCountryCode>US</MetadataCountryCode><PreferredMetadataLanguage>en</PreferredMetadataLanguage><ContentTypes/><Future xmlns:p="urn:future">keep<p:Mixed>值</p:Mixed><![CDATA[<value>]]></Future></ServerConfiguration>');
  await fs.writeFile(path.join(root, 'config/network.xml'), '<NetworkConfiguration><BaseUrl>/media</BaseUrl><EnableRemoteAccess>true</EnableRemoteAccess><InternalHttpPort>0</InternalHttpPort><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><EnablePublishedServerUriByRequest>true</EnablePublishedServerUriByRequest><AutoDiscovery>' + discovery + '</AutoDiscovery><FutureNetwork>keep</FutureNetwork></NetworkConfiguration>');
  const initialState = { root, errors: [] as Array<unknown>, releases: [] as Array<(() => void)>, database: await createPostgresTestDatabase(null, 'startup_runtime') };
  const state: typeof initialState & {
    runtime?: Awaited<ReturnType<typeof createRuntime>>;
    origin?: string;
    request?: (url: string, { token, method, body }?: { token?: unknown; method?: string; body?: unknown; }) => Promise<{ status: number; body: { Name: string; ServerName: string; ProductName: string; StartupWizardCompleted: boolean }; language: string | null; }>;
    login?: (arg1: string, arg2: string) => unknown;
    reopen?: () => Promise<void>;
  } = initialState;
  t.after(async () => {
    const failures: unknown[] = [], attempt = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    for (const release of state.releases.reverse()) await attempt(release);
    await attempt(() => state.runtime?.close()); await attempt(() => dropPostgresTestDatabase(state.database));
    await attempt(async () => {
      for (const name of ['system.xml', 'network.xml']) await fs.chmod(path.join(root, 'config', name), 0o666);
      assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('mediamanager-startup-runtime-'));
      assert.equal(path.relative(path.toNamespacedPath(root), path.toNamespacedPath(await fs.realpath(root))), '');
      await fs.rm(root, { recursive: true, force: true });
    });
    if (failures.length) throw new AggregateError(failures, 'Startup runtime cleanup failed.');
  });
  async function open() {
    state.runtime = await createRuntime({ database: state.database, ...await readInstanceConfiguration(root),
      ...(webClientUrl && { environment: { MEDIAMANAGER_WEB_CLIENT_URL: webClientUrl } }),
      ...(discovery && { autoDiscoveryOptions: { host: '127.0.0.1', port: 0 } }), onError: error => state.errors.push(error) });
    await state.runtime.start();
    state.origin = `http://127.0.0.1:${state.runtime.networkHost.listeners.find((listener) => listener.scheme === 'http')!.port}`;
  }
  state.request = async (url, { token, method = 'GET', body } = {}) => {
    const response = await fetch(state.origin + '/media' + url, { method,
      headers: { Accept: 'application/json', ...((token && { Authorization: `MediaBrowser Token="${token}"` }) as object), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    const text = await response.text(); let value; try { value = JSON.parse(text); } catch { value = text; }
    return { status: response.status, body: value, language: response.headers.get('content-language') };
  };
  state.login = async (name, password) => {
    const response = await fetch(state.origin + '/media/Users/AuthenticateByName', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Startup test", Device="Isolated", DeviceId="startup-device", Version="1.0"' },
      body: JSON.stringify({ Username: name, Pw: password }) });
    assert.equal(response.status, 200); return (await response.json()).AccessToken;
  };
  state.reopen = async () => {
    await state.runtime!.close();
    state.database = await PostgresDatabase.open({ connectionString: postgresTestConnectionString, schema: state.database.schemaName });
    await open();
  };
  await open(); return state;
}
