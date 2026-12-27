import { listeningPort } from '../helpers/listening-port.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createTestApplication } from '../helpers/application.ts';
import { recordOracle } from '../../tools/validation/oracle.ts';
import { validationOutputRoot } from '../../tools/validation/paths.ts';

test('approved Web origins can read conditional editing tags on fresh and revalidated resources', async t => {
  const allowed = 'https://player.example', id = '1'.repeat(32);
  const user = { Id: id, Policy: { IsAdministrator: true } };
  const snapshot = async () => ({ value: { Name: 'Opening night' }, revision: ['edition', 1] });
  const app = await createTestApplication({
    configuration: { IsStartupWizardCompleted: true, CorsHosts: [allowed] },
    authentication: {
      async authenticate() { return { IsAuthenticated: true, IsAdministrator: true, UserId: id, User: user }; },
      authorize() {},
    },
    users: { async getUser() { return user; } },
    playlists: { getSnapshot: snapshot },
    metadataEditor: { getSnapshot: snapshot },
    library: { async getDeletionItem() { return { item: { Type: 'Playlist' }, canDelete: true, revision: [1] }; } },
    images: { infoSnapshot: snapshot },
    liveTvTimers: { getTimer: () => ({ Id: 'once' }), getSeriesTimer: () => ({ Id: 'series' }) },
  });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => app.server.close(() => resolve())));
  const origin = 'http://127.0.0.1:' + listeningPort(app.server);
  const read = async (path: string, headers: Record<string, string>) => {
    const response = await fetch(origin + path, { headers });
    await response.arrayBuffer();
    return response;
  };
  for (const path of ['/Playlists/' + id, '/Items/' + id + '/MetadataEditor', '/Items/' + id + '/DeleteInfo',
    '/Items/' + id + '/Images?EnableImageRevision=true', '/LiveTv/Timers/once', '/LiveTv/SeriesTimers/series']) {
    const fresh = await read(path, { Origin: allowed });
    assert.equal(fresh.status, 200, path);
    const tag = fresh.headers.get('etag');
    assert.ok(tag, path);
    const cached = await read(path, { Origin: allowed, 'If-None-Match': tag });
    assert.equal(cached.status, 304, path);
    for (const response of [fresh, cached]) {
      assert.equal(response.headers.get('access-control-allow-origin'), allowed, path);
      assert.equal(response.headers.get('access-control-expose-headers'), 'ETag', path);
      assert.equal(response.headers.get('etag'), tag, path);
    }
    for (const other of ['', 'https://elsewhere.example']) {
      const response = await read(path, other ? { Origin: other } : {});
      assert.equal(response.headers.has('access-control-allow-origin'), false, path);
      assert.equal(response.headers.has('access-control-expose-headers'), false, path);
    }
  }
  const plain = await read('/emby/Playlists/' + id, { Origin: allowed });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.has('etag'), false);
  assert.equal(plain.headers.has('access-control-expose-headers'), false);
});

test('HTTP CORS matches the supplied native policy and middleware before authentication', async t => {
  const inputFile = new URL('./fixtures/cors/input.json', import.meta.url);
  const bytes = await readFile(inputFile), inputs: typeof import('./fixtures/cors/input.json') = JSON.parse(bytes.toString('utf8'));
  const output = path.join(validationOutputRoot(), 'http-cors-' + randomUUID());
  const receipt = await recordOracle({ project: 'tests/http/fixtures/cors/Oracle.csproj', output,
    args: [fileURLToPath(inputFile), '{output}/native.json'] });
  const native = JSON.parse(await readFile(path.join(output, 'native.json'), 'utf8'));
  assert.equal(receipt.passed, true); assert.equal(native.actualExecution, true);
  assert.equal(native.inputSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(native.assemblies.find((value: { name: string }) => value.name === 'jellyfin').sha256, receipt.jellyfinDll!.sha256);
  const initialConfiguration = { IsStartupWizardCompleted: true };
  const configuration: typeof initialConfiguration & { CorsHosts?: string[] } = initialConfiguration;
  let authentications = 0;
  const application = await createTestApplication({ configuration, baseUrl: '/media', tasks: { list: () => [] },
    // The oracle mounts the CORS branch directly, without network redirection.
    getNetworkConfiguration: () => ({ BaseUrl: '' }),
    authentication: {
      async authenticate() { authentications++; return { IsAuthenticated: false }; },
      authorize() { throw Object.assign(new Error('Unauthorized'), { status: 401 }); }
    } });
  await new Promise<void>(resolve => application.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<Error | undefined>(resolve => application.server.close(resolve)));
  const origin = `http://127.0.0.1:${listeningPort(application.server)}`, actual: Array<{ name: string; status: number; headers: { [k: string]: string; } }> = [] as { name: string; status: number; headers: { [k: string]: string; }; }[];
  for (const row of inputs) {
    configuration.CorsHosts = row.hosts ?? ['*'];
    const before = authentications;
    const requestHeaders = Object.fromEntries(Object.entries(row.headers).map(([name, value]) => [name, String(value)]));
    const response = await fetch(origin + row.path, { method: row.method, headers: requestHeaders });
    await response.arrayBuffer();
    const headers = Object.fromEntries([...response.headers].filter(([name]) => name.startsWith('access-control-') || name === 'vary'));
    actual.push({ name: row.name, status: response.status, headers });
    if (row.method === 'OPTIONS') assert.equal(authentications, before, row.name);
  }
  await writeFile(path.join(output, 'candidate.json'), JSON.stringify(actual, null, 2) + '\n');
  // Compare header token lists without treating optional comma whitespace as a
  // protocol difference. Origin and credentials remain exact opaque values.
  const project = (rows: Array<{ name: string; status: number; headers: { [k: string]: string; }; }>) => rows.map((row) => ({ ...row, headers: Object.fromEntries(Object.entries(row.headers).map(([name, value]) =>
    [name, ['access-control-allow-methods', 'access-control-allow-headers', 'vary'].includes(name)
      ? value.split(',').map((value) => value.trim()) : value] as const)) }));
  // Origin-specific responses carry Vary even on a denial so a shared cache
  // cannot serve that response to another origin. Authorization and all
  // Access-Control headers still match the native result.
  const expected = native.results.map((row: { name: string; headers: { vary: string } }) => {
    const hosts = inputs.find(input => input.name === row.name)!.hosts;
    return hosts?.length && (hosts.length !== 1 || hosts[0] !== '*')
      ? { ...row, headers: { ...row.headers, vary: row.headers.vary ?? 'Origin' } } : row;
  });
  assert.deepEqual(project(actual), project(expected));
});
