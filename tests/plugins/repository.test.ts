import { testDouble } from '../helpers/test-double.ts';
import type { RouteAuthentication } from '../../src/http/route-contracts.js';
import { requireFixture } from '../helpers/required-fixture.ts';
import type { IncomingMessage } from 'node:http';
import type { WritableTestDouble } from '../helpers/test-double.ts';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import yazl from 'yazl';
import { ServerConfigurationStore } from '../../src/core/server-configuration-store.js';
import { defaultConfiguration, parseConfigurationXml } from '../../src/core/configuration-xml.js';
import { verifyRelease } from '../../src/plugins/package.js';
import { localRepositoryPath, PluginCatalog } from '../../src/plugins/repository.js';
import { createTestApplication } from '../helpers/application.ts';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import { pluginFixture } from './fixture.ts';

const manifest = { name: '@example/example', version: '1.2.3', type: 'module', description: 'Repository example',
  mediamanager: { id: 'example', name: 'Example', entry: 'index.js', imagePath: 'icon.png', targetAbi: '13.0.0.0' } };
const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
const entry = `export async function activate(context) {
  const page = { name: 'RepositorySettings', content: '<div data-role="page" data-plugin="' + context.guid + '">Example</div>', enableInMainMenu: true };
  await context.register('configurationPage', page);
  page.name = 'ChangedAfterRegistration';
}`;
const files = { 'package.json': Buffer.from(JSON.stringify(manifest)), 'index.js': Buffer.from(entry), 'icon.png': icon };

async function zipPackage() {
  const zip = new yazl.ZipFile(), body = buffer(zip.outputStream);
  for (const [name, value] of Object.entries(files)) zip.addBuffer(value, name);
  zip.end();
  return body;
}

test('an installed package without an optional image reports its verified state after restart', async t => {
  const fixture = await pluginFixture(t), source = path.join(fixture.root, 'no-icon');
  await mkdir(source);
  await writeFile(path.join(source, 'index.js'), files['index.js']);
  await writeFile(path.join(source, 'package.json'), files['package.json']);
  await fixture.host.install(source);
  await fixture.host.close();
  const host = await fixture.reopen(), [plugin] = host.nativeList();
  assert.deepEqual([plugin.Status,plugin.HasImage], ['Active',false]);
  assert.deepEqual(host.configurationPages().map(page => [page.owner, page.name]), [['example', 'RepositorySettings']]);
  await writeFile(path.join(source, 'index.js'), entry.replace(/}$/, "throw new Error('Rejected upgrade'); }"));
  await assert.rejects(host.update('example', source), /Rejected upgrade/u);
  assert.deepEqual(host.configurationPages().map(page => page.name), ['RepositorySettings']);
  assert.equal(host.manifest('example').imagePath, null);
  await assert.rejects(host.image('example', '1.2.3'), { status: 404 });
  const state = JSON.parse(await readFile(path.join(host.directory, 'state.json'), 'utf8'));
  const descriptor = state.plugins.example.package;
  assert.equal(descriptor.hasImage, false);
  delete descriptor.hasImage;
  await assert.rejects(verifyRelease(host.directory, descriptor), /does not match its persisted descriptor/u);
});

test('local repository URLs resolve host files without treating a remote share as a local directory', () => {
  const directory = path.resolve('plugin fixtures');
  const local = pathToFileURL(directory);
  assert.equal(localRepositoryPath(local), directory);
  assert.equal(localRepositoryPath(new URL(local.href.replace('file:///', 'file://localhost/'))), directory);
  for (const url of ['file://repository.example/packages', 'file:////repository.example/packages']) {
    assert.throws(() => localRepositoryPath(new URL(url)), /file URL on this host/u);
  }
});

test('Jellyfin repository and plugin HTTP actions persist, authenticate and operate on the selected Node release', async t => {
  const { root, host } = await pluginFixture(t), repository = path.join(root, 'repository');
  await mkdir(path.join(repository, 'example'), { recursive: true });
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(repository, 'example', name), bytes);
  const configuration = defaultConfiguration('server');
  configuration.IsStartupWizardCompleted = true;
  const storage = await localStateStorage(root);
  t.after(() => storage.close());
  const store = new ServerConfigurationStore(testDouble<NonNullable<ConstructorParameters<typeof ServerConfigurationStore>[0]>>({ configuration, configurationDirectoryPath: path.join(root, 'config'), metadataFileSystem: storage.fileSystem,
    applicationPaths: { programDataPath: root, defaultMetadataPath: path.join(root, 'metadata'),
      defaultCachePath: path.join(root, 'cache'), cachePath: path.join(root, 'cache') } }));
  await store.initialize();
  t.after(() => store.close());
  const authentication = {
    authenticate: async (request: IncomingMessage) => testDouble<RouteAuthentication>({ IsAuthenticated: Boolean(request.headers['x-role']), IsAdministrator: request.headers['x-role'] === 'admin' }),
    authorize(auth: RouteAuthentication, { policy }: { policy?: string | readonly string[] } = {}) {
      if (!auth.IsAuthenticated) throw Object.assign(new Error(), { status: 401 });
      if (policy === 'RequiresElevation' && !auth.IsAdministrator) throw Object.assign(new Error(), { status: 403 });
    },
  };
  const app = await createTestApplication(testDouble<NonNullable<import('../../src/http/application.js').ApplicationServices>>({ configuration, configurationStore: store, plugins: host, authentication }));
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    app.beginClose(); app.server.closeAllConnections(); await app.drainRequests();
    await new Promise<Error | undefined>(resolve => app.server.close(resolve));
  });
  const origin = 'http://127.0.0.1:' + listeningPort(app.server);
  const request = (method: string, route: string, body?: unknown, role = 'admin', headers?: Record<string, string>) => fetch(origin + route, {
    method, headers: { ...(role && { 'x-role': role }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const feeds = [{ Name: 'Test packages', Url: pathToFileURL(repository).href, Enabled: true }];
  assert.equal((await request('GET', '/Packages', undefined, '')).status, 401);
  assert.equal((await request('POST', '/Repositories', feeds, 'viewer')).status, 403);
  assert.equal((await request('POST', '/Repositories', feeds)).status, 204);
  assert.deepEqual(await (await request('GET', '/Repositories')).json(), feeds);
  assert.deepEqual(parseConfigurationXml(await readFile(store.filename), 'server')!.PluginRepositories, feeds);
  const reviewed = await request('GET', '/Repositories', undefined, 'admin', { Origin: 'https://player.example' });
  assert.deepEqual(await reviewed.json(), feeds);
  const tag = reviewed.headers.get('etag');
  assert.ok(tag);
  assert.match(tag, /^"[a-f0-9]{64}"$/u);
  assert.equal(reviewed.headers.get('access-control-expose-headers'), 'ETag');
  assert.equal((await request('GET', '/Repositories', undefined, 'viewer')).status, 403);
  assert.equal((await request('GET', '/Repositories', undefined, 'admin', { 'If-None-Match': 'W/' + tag })).status, 304);
  assert.equal((await request('POST', '/Repositories', [], 'admin', { 'If-Match': 'bad' })).status, 400);
  assert.equal((await request('POST', '/Repositories', [], 'admin', { 'If-Match': 'W/' + tag })).status, 412);
  const writes = await Promise.all(['One', 'Two'].map(Name => request('POST', '/Repositories', [{ ...feeds[0], Name }],
    'admin', { 'If-Match': '"older,tag", ' + tag })));
  assert.deepEqual(writes.map(r => r.status).sort(), [204, 412]);
  const winner = [{ ...feeds[0], Name: writes[0].status === 204 ? 'One' : 'Two' }];
  assert.deepEqual(await (await request('GET', '/Repositories')).json(), winner);
  assert.deepEqual(parseConfigurationXml(await readFile(store.filename), 'server')!.PluginRepositories, winner);
  assert.equal((await request('POST', '/Repositories', feeds)).status, 204);
  const [pkg] = await (await request('GET', '/Packages')).json();
  assert.equal(pkg.name, 'Example'); assert.match(pkg.guid, /^[0-9a-f]{32}$/u);
  assert.equal(pkg.versions[0].version, '1.2.3');
  assert.equal((await request('GET', '/Packages/other?assemblyGuid='+pkg.guid)).status, 200);
  assert.equal((await request('POST', '/Packages/Installed/Example?version=1.2.4')).status, 404);
  const select = '/Packages/Installed/Example?version=1.2.3&repositoryUrl=' + encodeURIComponent(feeds[0].Url) + '&checksum=';
  assert.equal((await request('POST', select + 'bad')).status, 400);
  assert.equal((await request('POST', select + '0'.repeat(64))).status, 409);
  assert.deepEqual(host.nativeList(), []);
  assert.equal((await request('POST', select + pkg.versions[0].checksum)).status, 204);
  const base = '/Plugins/' + pkg.guid;
  const namedClient = await (await request('GET', '/Plugins', undefined, 'admin', { 'x-emby-client': 'MediaManager CLI' })).json();
  assert.deepEqual(namedClient, await (await request('GET', '/Plugins')).json());
  const [installed] = await (await request('GET', '/Plugins')).json();
  assert.equal(Object.hasOwn(installed,'id'), false);
  assert.equal(Object.hasOwn(installed, 'NodePackage'), false);
  const [detail] = await (await request('GET', '/Plugins?includeNodeDetails=true')).json();
  assert.deepEqual(detail.NodePackage, { id: 'example', version: '1.2.3', digest: pkg.versions[0].checksum, enabled: true });
  assert.equal(Object.hasOwn(detail, 'configuration'), false);
  assert.deepEqual([installed.Id, installed.Name, installed.Version, installed.Status, installed.HasImage],
    [pkg.guid, 'Example', '1.2.3', 'Active', true]);
  const [page] = await (await request('GET', '/web/ConfigurationPages?enableInMainMenu=true')).json();
  assert.deepEqual([page.PluginId, page.Name, page.DisplayName], [installed.Id, 'RepositorySettings', 'Example']);
  const resource = '/web/ConfigurationPage?name=' + page.Name;
  assert.equal(await (await request('GET', resource, undefined, '')).text(), '<div data-role="page" data-plugin="' + installed.Id + '">Example</div>');
  assert.equal((await request('POST', base+'/1.2.4/Disable')).status, 404);
  assert.equal((await request('POST', base+'/1.2.3.0/Disable')).status, 404);
  assert.equal((await request('POST', base+'/1.2.3/Disable')).status, 204);
  assert.equal((await request('GET', resource, undefined, '')).status, 404);
  const info = await (await request('POST', base+'/Manifest')).json();
  assert.deepEqual(Object.keys(info).sort(), ['assemblies','autoUpdate','category','changelog','description','guid',
    'imagePath','name','overview','owner','status','targetAbi','timestamp','version']);
  assert.deepEqual([info.guid,info.status,info.targetAbi], [pkg.guid,'Disabled','13.0.0.0']);
  const image = await request('GET', base+'/1.2.3/Image', undefined, '');
  assert.equal(image.headers.get('content-disposition'), 'attachment');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), icon);
  assert.equal((await request('POST', base+'/1.2.3/Enable')).status, 204);
  assert.equal((await request('POST', base+'/Configuration', { retained: true })).status, 204);
  assert.deepEqual(await (await request('GET', base+'/Configuration')).json(), { retained: true });
  const editor = base + '/Configuration?includeRevision=true';
  assert.equal((await request('GET', editor, undefined, 'viewer')).status, 403);
  const snapshot = await (await request('GET', editor)).json();
  assert.deepEqual(snapshot.Configuration, { retained: true });
  assert.equal(snapshot.PackageDigest, detail.NodePackage.digest);
  assert.equal(snapshot.Enabled, true);
  assert.match(snapshot.Revision, /^[a-f0-9]{64}$/u);
  const save = (revision: string, value: object) => request('POST', base + '/Configuration?configurationRevision=' + revision, value);
  assert.equal((await save('bad', {})).status, 400);
  const edits = await Promise.all(['first', 'second'].map(entry => save(snapshot.Revision, { entry })));
  assert.deepEqual(edits.map(response => response.status).sort(), [204, 409]);
  const edited = await (await request('GET', editor)).json();
  assert.deepEqual(edited.Configuration, { entry: edits[0].status === 204 ? 'first' : 'second' });
  assert.equal((await save(edited.Revision, { retained: true })).status, 204);
  const selection = '?installedDigest=' + detail.NodePackage.digest + '&enabled=true';
  assert.equal((await request('POST', base + '/1.2.3/Disable?enabled=true')).status, 400);
  assert.equal((await request('POST', base + '/1.2.3/Disable' + selection)).status, 204);
  assert.equal((await save(snapshot.Revision, {})).status, 409);
  assert.equal((await request('DELETE', base + '/1.2.3' + selection)).status, 409);
  assert.equal((await request('POST', base + '/1.2.3/Enable?installedDigest=' + '0'.repeat(64) + '&enabled=false')).status, 409);
  assert.equal((await request('POST', base + '/1.2.3/Enable?installedDigest=' + detail.NodePackage.digest + '&enabled=false')).status, 204);
  assert.equal((await request('GET', '/Plugins/example/Configuration')).status, 400);
  assert.equal((await request('GET', '/Plugins/example')).status, 405);
  assert.equal((await request('DELETE', base+'/1.2.3')).status, 204);
  assert.deepEqual(await (await request('GET','/Plugins', undefined, 'admin', { accept: 'application/json' })).json(), []);
  assert.equal((await (await request('GET','/Plugins?includeUninstalled=true')).json())[0].id, 'example');
  assert.equal((await request('POST', base+'/Manifest')).status, 404);
  assert.equal((await request('DELETE', '/Packages/Installing/'+pkg.guid)).status, 204);
  const attempt = '1'.repeat(32);
  assert.equal((await request('DELETE', '/Packages/Installing/' + pkg.guid + '?installationId=bad')).status, 400);
  assert.equal((await request('DELETE', '/Packages/Installing/' + pkg.guid + '?installationId=' + attempt)).status, 409);
  assert.equal((await request('POST', '/Packages/Installed/Example?installationId=' + attempt)).status, 400);
  assert.equal((await request('POST', '/Repositories', [{ ...feeds[0], Enabled: false }])).status, 204);
  assert.deepEqual(await (await request('GET','/Packages')).json(), []);
  const source = { path: path.join(repository, 'example') };
  const inspect = () => request('POST', '/Plugins/Inspect', source);
  assert.equal((await request('POST', '/Plugins/Inspect', source, 'viewer')).status, 403);
  const review = await (await inspect()).json();
  assert.equal(review.compatible, true);
  assert.equal(review.digest, pkg.versions[0].checksum);
  assert.equal(review.guid, pkg.guid);
  assert.deepEqual(host.nativeList(), []);
  const localInstall = () => request('POST', '/Plugins/Install', { ...source, checksum: review.digest });
  await writeFile(path.join(source.path, 'index.js'), 'throw Error("Unreviewed module must not execute");');
  assert.equal((await localInstall()).status, 409);
  assert.deepEqual(host.nativeList(), []);
  await writeFile(path.join(source.path, 'index.js'), entry);
  assert.equal((await localInstall()).status, 204);
  assert.deepEqual(host.get('example').configuration, { retained: true });
  assert.equal(host.get('example').enabled, false);
  assert.equal((await request('POST', base + '/1.2.3/Enable')).status, 204);
  const cache = '/Plugins/example/Cache?installedDigest=' + review.digest + '&enabled=true';
  assert.equal((await request('DELETE', cache, undefined, 'viewer')).status, 403);
  assert.equal((await request('DELETE', cache)).status, 204);
  assert.equal((await request('POST', base + '/1.2.3/Disable')).status, 204);
  assert.equal((await request('DELETE', cache)).status, 409);
  const previous = await (await request('GET', editor)).json();
  const candidate = { ...manifest, version: '1.2.4', mediamanager: { ...manifest.mediamanager, targetAbi: '99.0.0' } };
  const replace = (checksum: string, enabled: boolean) => request('POST', '/Plugins/example/Update',
    { ...source, checksum, installedDigest: review.digest, enabled });
  await writeFile(path.join(source.path, 'package.json'), JSON.stringify(candidate));
  const incompatible = await (await inspect()).json();
  assert.equal(incompatible.compatible, false);
  assert.equal((await replace(incompatible.digest, false)).status, 400);
  candidate.mediamanager.targetAbi = '13.0.0';
  await writeFile(path.join(source.path, 'package.json'), JSON.stringify(candidate));
  const update = await (await inspect()).json();
  assert.equal((await replace(update.digest, true)).status, 409);
  assert.equal((await replace(update.digest, false)).status, 204);
  assert.equal((await replace(update.digest, false)).status, 409);
  assert.equal(host.get('example').version, '1.2.4');
  assert.equal((await save(previous.Revision, {})).status, 409);
  assert.equal((await request('DELETE', base + '/1.2.4?installedDigest=' + review.digest + '&enabled=false')).status, 409);
  assert.equal(host.get('example').enabled, false);
  assert.deepEqual(host.get('example').configuration, { retained: true });
});

test('an explicitly declared remote Node archive is verified, cancellable, and installed by its package identity', async t => {
  const { host } = await pluginFixture(t), bytes = await zipPackage();
  const repository = { Name: 'Remote', Url: 'https://plugins.example/catalog.json', Enabled: true };
  const release = { version: '1.2.3', sourceUrl: './example.zip', checksum: createHash('sha256').update(bytes).digest('hex') };
  const future = { ...release, version: '1.3.0', targetAbi: '13.0.0.1' };
  const pkg = { name: 'Example', mediamanager: { id: 'example' }, versions: [release, future] };
  let hold = false, lookup: { entered: PromiseWithResolvers<void>; proceed: PromiseWithResolvers<void> } | undefined;
  const started = Promise.withResolvers<void>();
  (host as WritableTestDouble<typeof host>).catalog = new PluginCatalog(host, { request: async (url, options) => {
    assert.deepEqual(options?.allowedOrigins, ['https://plugins.example']);
    if (url === repository.Url) {
      if (lookup) { lookup.entered.resolve(); await lookup.proceed.promise; }
      return Response.json([{ name: 'CLR only', versions: [release] }, pkg]);
    }
    assert.equal(url, 'https://plugins.example/example.zip');
    if (hold) {
      const signal = requireFixture(options?.signal, 'archive cancellation signal');
      started.resolve(); await once(signal, 'abort'); signal.throwIfAborted();
    }
    return new Response(bytes);
  } });
  const available = await host.catalog.list([repository]);
  assert.equal(available.length, 1); const guid = available[0].guid;
  assert.deepEqual(available[0].versions.map(version => version.version), ['1.2.3']);
  assert.deepEqual((await host.catalog.list([repository], undefined, '14.0.0'))[0].versions.map(version => version.version), ['1.3.0','1.2.3']);
  await assert.rejects(host.catalog.install([repository], { name: 'Example', version: '1.3.0' }), { status: 404 });
  lookup = { entered: Promise.withResolvers<void>(), proceed: Promise.withResolvers<void>() };
  const resolving = host.catalog.install([repository], { name: 'Example' });
  await lookup!.entered.promise;
  host.catalog.cancel(guid);
  lookup!.proceed.resolve();
  await assert.rejects(resolving, /cancelled/u);
  lookup = undefined;
  assert.deepEqual(host.list(), []);
  hold = true;
  const installationId = '2'.repeat(32);
  const cancelled = host.catalog.install([repository], { name: 'Example', guid, installationId });
  await started.promise;
  assert.throws(() => host.catalog.cancel(guid, '1'.repeat(32)), { status: 409 });
  await assert.rejects(host.catalog.install([repository], { name: 'Example', guid }), /already in progress/u);
  host.catalog.cancel(guid, installationId);
  await assert.rejects(cancelled, /cancelled/u);
  assert.throws(() => host.catalog.cancel(guid, installationId), { status: 409 });
  assert.deepEqual(host.list(), []);
  hold = false;
  const digest = release.checksum;
  release.checksum = '0'.repeat(64);
  await assert.rejects(host.catalog.install([repository], { name: 'Example' }), /checksum differs/u);
  assert.deepEqual(host.list(), []);
  release.checksum = digest;
  await host.catalog.install([repository], { name: 'Example' });
  assert.equal(host.get('example').status, 'active');
  assert.deepEqual(host.configurationPages().map(page => page.name), ['RepositorySettings']);
  assert.deepEqual(host.entries('route'), []);
});
