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
import { builtinUrl, localRepositoryPath, PluginCatalog, repositoryIdentity, updateAddress, type PackageEvent } from '../../src/plugins/repository.js';
import { updatePlugins } from '../../src/tasks/plugin-update-task.js';
import { createTestApplication } from '../helpers/application.ts';
import { localStateStorage } from '../helpers/local-state-storage.ts';
import { fixturePackage, pluginFixture } from './fixture.ts';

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

async function pluginHttpFixture(t: import('node:test').TestContext, preinstalled: string | false = false) {
  const fixture = await pluginFixture(t, { preinstalled }), { root, host } = fixture;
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
  return { request, store, root, host, reopen: fixture.reopen };
}

test('a package can publish a typed editor without publishing settings values or overriding inherited defaults', async t => {
  const { root, host, request, reopen } = await pluginHttpFixture(t);
  const directory = path.join(root, 'preferences');
  await mkdir(directory);
  const options = [{ label: { 'en-US': 'East', 'en-GB': 'Eastern' }, value: 'e' }, { label: 'West', value: 'w' }];
  const fields = [
    { id: 'Active', label: 'Schedule downloads', kind: 'switch' },
    { id: 'Pass', label: 'Access code', kind: 'secret' },
    { id: 'Note', label: 'Details', kind: 'text', multiline: true, nullable: true },
    { id: 'Limit', label: 'Count', kind: 'number', min: 1, max: 6, integer: true },
    { id: 'Site', label: 'Default site', kind: 'select', options },
    { id: 'Sites', label: 'Sites', kind: 'multiselect', options },
    { id: 'Layout', label: 'Layout', kind: 'json', shape: 'object' },
    { id: 'Origins', label: 'Origins', kind: 'json', shape: 'array', editor: 'http-origins' },
    { id: 'Folders', label: { 'en-US': 'Folders', 'en-GB': 'Libraries' }, description: { 'en-US': 'Choose libraries' },
      kind: 'json', shape: 'array', editor: 'media-folders', nullable: true },
    { id: 'HistoryOwner', label: 'History owner', kind: 'text', editor: 'user', nullable: true },
  ];
  const defaults = { Active: true, Pass: 'initial-secret', Note: null, Limit: 2, Site: 'e', Sites: ['w'], Layout: { compact: false, Missing: null },
    Origins: [], Folders: null, HistoryOwner: null };
  const writeManifest = (settings: unknown) => writeFile(path.join(directory, 'package.json'), JSON.stringify({
    name: '@example/preferences', version: '1.0.0', type: 'module',
    mediamanager: { id: 'preferences', name: 'Preferences', entry: 'index.js', settings },
  }));
  const writeEntry = (configuration: object) => writeFile(path.join(directory, 'index.js'),
    'export function activate(context) { return { configuration: { ...' + JSON.stringify(configuration) +
    ', ...context.getConfiguration(), internal: "module-private" } }; }');
  await writeEntry(defaults);
  const inspect = () => request('POST', '/Plugins/Inspect', { path: directory });
  for (const invalid of [[], [fields[0], fields[0]], [{ ...fields[1], defaultValue: 'secret' }],
    [{ ...fields[1], id: '__proto__' }], [{ ...fields[1], id: 'constructor' }], [{ ...fields[2], multiline: 'yes' }],
    [{ ...fields[3], min: 7 }], [{ ...fields[4], options: [options[0], options[0]] }], [{ ...fields[6], shape: 'code' }],
    [{ ...fields[6], editor: 'media-folders' }], [{ ...fields[7], editor: 'remote' }],
    [{ ...fields[9], multiline: true }], [{ ...fields[7], editor: 'user' }], [{ ...fields[9], editor: 'remote' }],
    [{ ...fields[8], label: { 'en-GB': 'Folder' } }], [{ ...fields[8], description: { 'en-US': 'Title', en_us: 'Bad' } }],
    [{ ...fields[8], label: { 'en-US': 'Title', 'en-GB': '' } }]]) {
    await writeManifest(invalid);
    assert.equal((await inspect()).status, 400);
  }
  await writeManifest(fields);
  const firstReview = await (await inspect()).json();
  assert.equal(firstReview.installedDigest, null);
  assert.equal(firstReview.retained, false);
  await host.install(directory);
  assert.equal((await (await inspect()).json()).installedDigest, host.get(firstReview.id).digest);
  const details = '/Plugins?includeNodeDetails=true';
  const [ordinary] = await (await request('GET', '/Plugins')).json();
  assert.ok(!Object.hasOwn(ordinary, 'NodePackage'));
  const [row] = await (await request('GET', details)).json();
  assert.deepEqual(row.NodePackage.settings, fields);
  assert.deepEqual(row.NodePackage.overriddenSettings, []);
  assert.doesNotMatch(JSON.stringify(row), /initial-secret|module-private/);
  const endpoint = '/Plugins/' + ordinary.Id + '/Configuration';
  assert.equal((await request('GET', endpoint, undefined, 'viewer')).status, 403);
  const initial = await request('GET', endpoint);
  const etag = initial.headers.get('etag')!;
  assert.ok(etag);
  assert.deepEqual(await initial.json(), defaults);
  const save = (changes: object) => request('POST', endpoint, { ...defaults, ...changes }, 'admin', { 'If-Match': etag });
  for (const invalid of [{ Active: 1 }, { Limit: 1.5 }, { Limit: 0 }, { Limit: 7 }, { Site: 'x' },
    { Sites: ['e', 'e'] }, { Sites: ['x'] }, { Layout: [] }, { Pass: ['redacted-value'] }, { Note: false }, { Folders: [42] },
    { HistoryOwner: 'redacted-value' }, { HistoryOwner: 123 },
    ...[null, 1, 'http://user:redacted-value@local', 'https://local/path', 'https://local?', 'https://local#fragment',
      'http://[::1]:99999', 'file:///local', 'https://local/..'].map(value => ({ Origins: [value] }))]) {
    const response = await save(invalid);
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /redacted-value|initial-secret/);
  }
  assert.deepEqual(host.get('preferences').configuration, {});
  const overrides = { Active: false, Pass: 'replacement', Sites: ['e', 'w'], privateExtension: 3,
    Origins: ['https://local.example', 'http://[::1]:8000'], Folders: [null, 'unrecognized', 'f'.repeat(32)],
    HistoryOwner: 'd'.repeat(32) };
  assert.equal((await save(overrides)).status, 204);
  assert.deepEqual(host.get('preferences').configuration, overrides);
  assert.deepEqual(await (await request('GET', endpoint)).json(), { ...defaults, ...overrides });
  assert.doesNotMatch(await (await request('GET', details)).text(), /replacement|privateExtension/);
  const installed = async () => (await (await request('GET', details)).json())[0].NodePackage;
  assert.deepEqual((await installed()).overriddenSettings, ['Active', 'Pass', 'Sites', 'Origins', 'Folders', 'HistoryOwner']);
  assert.equal((await save({ Limit: 3 })).status, 412);
  await writeEntry({ Limit: 1 });
  await assert.rejects(host.install(directory, { update: true }), /Missing active plugin setting/);
  const restored = await request('GET', endpoint);
  assert.deepEqual(await restored.json(), { ...defaults, ...overrides });
  await writeEntry({ ...defaults, Limit: 5 });
  await host.install(directory, { update: true });
  assert.equal((await request('GET', endpoint, undefined, 'admin', { 'If-Match': restored.headers.get('etag')! })).status, 412);
  const updated = { ...defaults, ...overrides, Limit: 5 };
  assert.deepEqual(await (await request('GET', endpoint)).json(), updated);
  // An explicit value equal to today's default stays pinned until removed.
  const edit = (value: object, version: Response) => request('POST', endpoint, value, 'admin', { 'If-Match': version.headers.get('etag')! });
  const pinned = { ...updated, Pass: defaults.Pass };
  assert.equal((await edit(pinned, await request('GET', endpoint))).status, 204);
  const beforeReset = await request('GET', endpoint);
  assert.deepEqual(await beforeReset.json(), pinned);
  assert.ok((await installed()).overriddenSettings.includes('Pass'));
  const reset: Record<string, unknown> = { ...pinned };
  delete reset.Pass;
  assert.equal((await edit(reset, beforeReset)).status, 204);
  assert.deepEqual(await (await request('GET', endpoint)).json(), pinned);
  assert.equal((await edit(pinned, beforeReset)).status, 412);
  assert.deepEqual((await installed()).overriddenSettings, ['Active', 'Sites', 'Origins', 'Folders', 'HistoryOwner']);
  const retained: Record<string, unknown> = { ...overrides };
  delete retained.Pass;
  assert.deepEqual(host.get('preferences').configuration, retained);
  await writeEntry({ ...defaults, Limit: 5, Pass: 'new-default' });
  await host.install(directory, { update: true });
  const effective = { ...updated, Pass: 'new-default' };
  assert.deepEqual(await (await request('GET', endpoint)).json(), effective);
  await host.setEnabled('preferences', false);
  assert.ok(!Object.hasOwn(await installed(), 'overriddenSettings'));
  assert.deepEqual(await (await request('GET', endpoint)).json(), retained);
  await host.setEnabled('preferences', true);
  const restarted = await reopen();
  assert.deepEqual(restarted.configurationSnapshot('preferences').configuration, effective);
  assert.deepEqual(restarted.get('preferences').configuration, retained);
});

test('the effective repository list governs package identity, tied releases and the bundled update grant', async t => {
  const workspace = await pluginFixture(t);
  const bundled = path.join(workspace.root, 'bundled'), local = path.join(workspace.root, 'local');
  for (const [directory, author] of [[bundled, 'Bundled author'], [local, 'Other author']]) {
    const target = path.join(directory, 'example');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'package.json'), JSON.stringify({ ...manifest, author }));
    await writeFile(path.join(target, 'index.js'), entry);
    await writeFile(path.join(target, 'icon.png'), icon);
  }
  const { request, store } = await pluginHttpFixture(t, bundled);
  const effective = '/Repositories?includeNodeDetails=true';
  const defaults = { Name: 'MediaManager', Url: builtinUrl, Enabled: true };
  const other = { Name: 'Local', Url: pathToFileURL(local).href, Enabled: true };
  const rows = [other, { ...defaults, Name: 'Included' }];
  const native = await request('GET', '/Repositories');
  assert.deepEqual(await native.json(), []);
  const view = await request('GET', effective);
  assert.deepEqual(await view.json(), [defaults]);
  const tag = view.headers.get('etag');
  assert.ok(tag && tag !== native.headers.get('etag'));
  const save = (next: typeof rows) => request('POST', effective, next, 'admin', { 'If-Match': tag });
  assert.equal((await save(rows)).status, 204);
  assert.equal((await save([defaults])).status, 412);
  assert.deepEqual(await (await request('GET', '/Repositories')).json(), rows);
  assert.deepEqual(parseConfigurationXml(await readFile(store.filename), 'server')!.PluginRepositories, rows);
  const packages = async () => (await (await request('GET', '/Packages')).json())[0];
  const catalog = await packages();
  assert.equal(catalog.owner, 'Other author');
  assert.equal(catalog.imageUrl, 'data:image/png;base64,' + icon.toString('base64'));
  assert.deepEqual(catalog.versions.map((release: { repositoryName: string }) => release.repositoryName), ['Local', 'Included']);
  const grant = repositoryIdentity(builtinUrl);
  assert.equal(updateAddress(rows, grant), builtinUrl);
  for (const configured of [[{ ...defaults, Enabled: false }, other], [defaults, other, defaults]]) {
    assert.equal((await request('POST', '/Repositories', configured)).status, 204);
    assert.equal(updateAddress(configured, grant), null);
    const pkg = await packages();
    assert.equal(pkg.versions.length, 1);
    assert.equal(pkg.versions[0].repositoryUrl, other.Url);
  }
  assert.equal((await request('POST', '/Repositories', [other])).status, 204);
  assert.deepEqual(await (await request('GET', effective)).json(), [defaults, other]);
  assert.equal((await packages()).owner, 'Bundled author');
});

test('only the authorized release source can update an enabled plugin across restarts', async t => {
  const { root, request, store, host, reopen } = await pluginHttpFixture(t);
  const primary = path.join(root, 'primary'), secondary = path.join(root, 'secondary');
  const feeds = [primary, secondary].map((directory, i) => ({ Name: 'Source ' + i, Url: pathToFileURL(directory).href, Enabled: true }));
  const publish = async (directory: string, version: string, abi = '13.0.0.0', code = entry) => {
    const location = path.join(directory, version);
    await mkdir(location, { recursive: true });
    await writeFile(path.join(location, 'package.json'), JSON.stringify({ ...manifest, version,
      mediamanager: { ...manifest.mediamanager, targetAbi: abi } }));
    await writeFile(path.join(location, 'index.js'), code);
    await writeFile(path.join(location, 'icon.png'), icon);
  };
  await publish(primary, '1.2.3');
  await publish(secondary, '99.0.0');
  assert.equal((await request('POST', '/Repositories', feeds)).status, 204);
  const install = '/Packages/Installed/Example?version=1.2.3&repositoryUrl=' + encodeURIComponent(feeds[0].Url);
  assert.equal((await request('POST', install)).status, 204);
  const current = async () => (await (await request('GET', '/Plugins?includeNodeDetails=true')).json())[0];
  const initial = await current(), base = '/Plugins/' + initial.Id, policy = base + '/UpdatePolicy';
  const review = { installedDigest: initial.NodePackage.digest, source: initial.NodePackage.updates.source,
    enabled: true, autoUpdate: true };
  const manifestInfo = async () => (await request('POST', base + '/Manifest')).json();
  assert.equal((await manifestInfo()).autoUpdate, false);
  assert.equal((await request('POST', policy, review, 'viewer')).status, 403);
  assert.equal((await request('POST', policy, { ...review, autoUpdate: 1 })).status, 400);
  assert.equal((await request('POST', policy, { ...review, source: repositoryIdentity(feeds[1].Url) })).status, 409);
  assert.equal((await request('POST', policy, { ...review, installedDigest: 'a'.repeat(64) })).status, 409);
  const run = async (plugins = host, signal = t.signal) => {
    const changes: number[] = [];
    await updatePlugins({ plugins, repositories: () => store.configuration.PluginRepositories },
      { signal, reportProgress(value) { changes.push(value); return true; } });
    assert.equal(changes[0], 0);
    assert.equal(changes.at(-1), 100);
    assert.deepEqual(changes, [...changes].sort((a, b) => a - b));
  };
  await publish(primary, '1.10.0');
  await publish(primary, '5.0.0', '14.0.0.0');
  await run();
  assert.equal((await current()).Version, '1.2.3');
  const active = host.configurationPages()[0];
  assert.equal((await request('POST', policy, review)).status, 204);
  assert.equal(host.configurationPages()[0], active);
  assert.equal((await manifestInfo()).autoUpdate, true);
  assert.equal((await request('POST', policy, review)).status, 409);
  const disable = base + '/1.2.3/Disable?installedDigest=' + review.installedDigest + '&enabled=true&installedSource=';
  for (const duplicate of ['Enabled=false', 'INSTALLEDDIGEST=' + 'a'.repeat(64), 'InstalledSource=none', 'installedAutoUpdate=false']) {
    assert.equal((await request('POST', disable + review.source + '&installedAutoUpdate=true&' + duplicate)).status, 400);
  }
  assert.equal((await current()).NodePackage.enabled, true);
  assert.equal((await manifestInfo()).autoUpdate, true);
  assert.equal((await request('POST', disable + 'none')).status, 409);
  assert.equal((await request('POST', disable + review.source)).status, 400);
  assert.equal((await request('POST', disable + review.source + '&installedAutoUpdate=')).status, 400);
  assert.equal((await request('POST', disable + 'none&installedAutoUpdate=false')).status, 400);
  assert.equal((await request('POST', disable + review.source + '&installedAutoUpdate=false')).status, 409);
  assert.equal((await request('POST', disable + repositoryIdentity(feeds[1].Url) + '&installedAutoUpdate=true')).status, 409);
  const directory = { path: path.join(primary, '1.2.3'), checksum: review.installedDigest, installedDigest: review.installedDigest,
    enabled: true, installedSource: review.source, installedAutoUpdate: false };
  assert.equal((await request('POST', '/Plugins/example/Update', { ...directory, installedDigest: undefined })).status, 400);
  assert.equal((await request('POST', '/Plugins/example/Update', directory)).status, 409);
  assert.equal(host.configurationPages()[0], active);
  assert.equal((await manifestInfo()).autoUpdate, true);
  assert.equal((await request('POST', disable + review.source + '&installedAutoUpdate=true')).status, 204);
  await run();
  assert.equal((await current()).Version, '1.2.3');
  assert.equal((await request('POST', base + '/1.2.3/Enable')).status, 204);
  assert.equal((await request('POST', base + '/Configuration', { retained: 'yes' })).status, 204);
  assert.equal((await request('POST', '/Repositories', [{ ...feeds[0], Enabled: false }, feeds[1]])).status, 204);
  await run();
  assert.equal((await current()).NodePackage.updates.address, null);
  assert.equal((await current()).Version, '1.2.3');
  assert.equal((await request('POST', '/Repositories', feeds)).status, 204);
  const interrupt = new AbortController();
  const off = host.catalog.subscribe(event => {
    if (event.type === 'PackageInstalling') interrupt.abort();
  });
  try { await assert.rejects(run(host, interrupt.signal), { name: 'AbortError' }); }
  finally { off(); }
  assert.equal((await current()).Version, '1.2.3');
  const revoke = host.catalog.subscribe(async event => {
    if (event.type === 'PackageInstalling') {
      const result = await request('POST', policy, { ...review, autoUpdate: false });
      assert.equal(result.status, 204);
    }
  });
  try { await assert.rejects(run(), /could not be updated/); }
  finally { revoke(); }
  assert.equal((await current()).Version, '1.2.3');
  assert.equal((await manifestInfo()).autoUpdate, false);
  assert.equal((await request('POST', policy, review)).status, 204);
  const restarted = await reopen();
  assert.equal(restarted.manifest('example').autoUpdate, true);
  const notices: PackageEvent[] = [];
  restarted.catalog.subscribe(event => notices.push(event));
  await run(restarted);
  assert.deepEqual(notices.map(item => item.type), ['PackageInstalling', 'PluginUpdateInstalled']);
  assert.equal(restarted.get('example').version, '1.10.0');
  assert.equal(restarted.manifest('example').autoUpdate, true);
  assert.deepEqual(restarted.get('example').configuration, { retained: 'yes' });
  await run(restarted);
  assert.equal(notices.length, 2);
  await publish(primary, '1.11.0', '13.0.0.0', 'export function activate() { throw Error("Rejected"); }');
  await assert.rejects(run(restarted), /could not be updated/);
  assert.equal(restarted.get('example').version, '1.10.0');
  assert.equal(restarted.get('example').status, 'active');
  assert.equal(restarted.manifest('example').autoUpdate, true);
  await restarted.catalog.install(feeds, { name: 'Example', version: '99.0.0', repositoryUrl: feeds[1].Url }, t.signal);
  assert.equal(restarted.manifest('example').autoUpdate, false);
  const next = restarted.nativeList(true, feeds)[0].NodePackage!;
  assert.equal(next.updates?.source, repositoryIdentity(feeds[1].Url));
  await restarted.update('example', path.join(primary, '1.2.3'));
  assert.equal(restarted.nativeList(true, feeds)[0].NodePackage!.updates, undefined);
});

test('unattended catalog review hides signed credentials and rejects inactive or ambiguous addresses', () => {
  const Url = 'https://reader:password@example.org/list?key=private#hidden';
  const identity = repositoryIdentity(Url), feed = { Url, Enabled: true };
  assert.equal(updateAddress([feed], identity), 'https://example.org/list');
  assert.equal(updateAddress([{ ...feed, Enabled: false }], identity), null);
  assert.equal(updateAddress([feed, feed], identity), null);
  assert.equal(updateAddress([{ ...feed, Url: Url + 'changed' }], identity), null);
  const insecure = 'http://example.org/repository';
  assert.equal(updateAddress([{ Url: insecure, Enabled: true }], repositoryIdentity(insecure)), null);
});

test('Emby discovers, upgrades, cancels and removes catalog packages without changing the Jellyfin representation', async t => {
  const { root, request, host } = await pluginHttpFixture(t);
  const repository = path.join(root, 'catalog');
  async function publish(folder: string, version: string, changelog: string) {
    const directory = path.join(repository, folder);
    await mkdir(directory, { recursive: true });
    for (const [file, bytes] of Object.entries(files)) await writeFile(path.join(directory, file), bytes);
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ ...manifest, version,
      mediamanager: { ...manifest.mediamanager, changelog } }));
  }
  await publish('first', '1.2.3', 'First release');
  assert.equal((await request('POST', '/Repositories', [
    { Name: 'Releases', Url: pathToFileURL(repository).href, Enabled: true },
  ])).status, 204);
  const read = async (path: string) => {
    const response = await request('GET', path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const [native] = await read('/Packages');
  const [pkg] = await read('/emby/Packages?TargetSystems=Server&IsAdult=false&PackageType=UserInstalled');
  assert.equal(pkg.guid, native.guid);
  assert.equal(pkg.targetSystem, 'Server');
    assert.equal(pkg.owner, 'Unknown');
  assert.equal(pkg.shortDescription, manifest.description);
  assert.equal(pkg.versions[0].versionStr, '1.2.3');
  assert.equal(pkg.versions[0].classification, 'Release');
  assert.equal(pkg.versions[0].description, 'First release');
  assert.equal(Object.hasOwn(native, 'targetSystem'), false);
  assert.equal(Object.hasOwn(native.versions[0], 'versionStr'), false);
  const selector = 'AssemblyGuid=' + pkg.guid;
  assert.deepEqual(await read('/emby/Packages/Example?' + selector), pkg);
  assert.deepEqual(await read('/emby/Packages?TargetSystems=Client'), []);
  const updates = '/emby/Packages/Updates?PackageType=UserInstalled';
  assert.deepEqual(await read(updates), []);
  const install = '/emby/Packages/Installed/Example?' + selector + '&version=';
  const remove = '/Plugins/' + pkg.guid + '/Delete', cancel = '/Packages/Installing/' + pkg.guid + '/Delete';
  assert.equal((await request('POST', cancel)).status, 404);
  assert.equal((await request('POST', '/emby' + cancel, undefined, 'viewer')).status, 403);
  assert.equal((await request('POST', install + '1.2.3&updateClass=Beta')).status, 404);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const off = host.catalog.subscribe(async event => {
    if (event.type === 'PackageInstalling') { started.resolve(); await resume.promise; }
  });
  const first = request('POST', install + '1.2.3&updateClass=Release');
  try {
      await Promise.race([started.promise, first.then(result => assert.fail('Installation ended before admission: ' + result.status))]);
    assert.equal((await request('POST', '/emby' + cancel)).status, 204);
  } finally { off(); resume.resolve(); }
  assert.equal((await first).status, 409);
  assert.deepEqual(host.nativeList(), []);
  assert.equal((await request('POST', install + '1.2.3&updateClass=Release')).status, 204);
  await publish('second', '1.10.0', 'Updated editor');
  const [upgrade] = await read(updates);
  assert.equal(upgrade.assemblyGuid, pkg.guid);
  assert.equal(upgrade.versionStr, '1.10.0');
  assert.equal(upgrade.description, 'Updated editor');
  assert.equal((await request('POST', install + '1.10.0&updateClass=Release')).status, 204);
  assert.deepEqual(await read(updates), []);
  await publish('fork', '1.10.0', 'Conflicting build');
  assert.equal((await request('POST', install + '1.10.0&updateClass=Release')).status, 409);
  assert.equal((await request('POST', remove)).status, 404);
  assert.equal((await request('POST', '/emby' + remove, undefined, 'viewer')).status, 403);
  assert.equal(host.get('example').version, '1.10.0');
  assert.equal((await request('POST', '/emby' + remove)).status, 204);
  assert.deepEqual(host.nativeList(), []);
});

test('Jellyfin repository and plugin HTTP actions persist, authenticate and operate on the selected Node release', async t => {
  const { root, host, store, request } = await pluginHttpFixture(t), repository = path.join(root, 'repository');
  await mkdir(path.join(repository, 'example'), { recursive: true });
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(repository, 'example', name), bytes);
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
  assert.equal(Object.hasOwn(pkg, 'NodePackage'), false);
  assert.equal(Object.hasOwn(pkg.versions[0], 'owner'), false);
  assert.equal(Object.hasOwn(pkg.versions[0], 'source'), false);
  const [discovered] = await (await request('GET', '/Packages?includeNodeDetails=true')).json();
  assert.deepEqual(discovered.NodePackage, { id: 'example', retained: false });
  assert.equal(discovered.versions[0].name, pkg.name);
  assert.equal(discovered.versions[0].owner, pkg.owner);
  assert.equal(discovered.versions[0].source, repositoryIdentity(feeds[0].Url));
  assert.equal((await request('GET', '/Packages?includeNodeDetails=true', undefined, 'viewer')).status, 403);
  assert.equal((await request('GET', '/Packages/other?assemblyGuid='+pkg.guid)).status, 200);
  assert.equal((await request('POST', '/Packages/Installed/Example?version=1.2.4')).status, 404);
  const select = '/Packages/Installed/Example?version=1.2.3&repositoryUrl=' + encodeURIComponent(feeds[0].Url) + '&checksum=';
  assert.equal((await request('POST', select + 'bad')).status, 400);
  assert.equal((await request('POST', select + '0'.repeat(64))).status, 409);
  assert.deepEqual(host.nativeList(), []);
  const pinned = select + pkg.versions[0].checksum + '&assemblyGuid=' + pkg.guid;
  const pinnedUpdate = pinned + '&installedDigest=' + pkg.versions[0].checksum + '&enabled=true';
  assert.equal((await request('POST', select + pkg.versions[0].checksum + '&installOnly=true')).status, 400);
  assert.equal((await request('POST', pinnedUpdate + '&installOnly=true')).status, 400);
  assert.equal((await request('POST', pinnedUpdate + '&retained=false')).status, 400);
  assert.equal((await request('POST', pinned + '&retained=false')).status, 400);
  assert.equal((await request('POST', pinned + '&installOnly=true&retained=bad')).status, 400);
  assert.equal((await request('POST', pinned + '&installOnly=true&retained=')).status, 400);
  assert.equal((await request('POST', pinned + '&installOnly=true&catalogOwner=Another')).status, 409);
  assert.equal((await request('POST', pinned + '&installOnly=true&retained=true')).status, 409);
  assert.equal((await request('POST', pinnedUpdate)).status, 409);
  assert.equal((await request('POST', pinned + '&installOnly=true&includeNodeDetails=bad')).status, 400);
  const reviewedInstall = pinned + '&installOnly=true&retained=false&catalogOwner=&includeNodeDetails=true';
  for (const duplicate of ['CHECKSUM=' + 'a'.repeat(64), 'AssemblyGuid=' + pkg.guid, 'Version=1.2.4', 'repositoryURL=',
    'InstallOnly=false', 'retained=true', 'CatalogOwner=Another', 'includeNodeDetails=false',
    'installationId=' + pkg.guid + '&InstallationId=' + pkg.guid]) {
    assert.equal((await request('POST', reviewedInstall + '&' + duplicate)).status, 400, duplicate);
  }
  assert.deepEqual(host.nativeList(), []);
  const first = await request('POST', reviewedInstall);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { id: 'example', guid: pkg.guid, version: manifest.version,
    digest: pkg.versions[0].checksum, enabled: true });
  assert.equal((await request('POST', pinned + '&installOnly=true')).status, 409);
  assert.equal((await request('POST', pinned + '&installedDigest=' + '0'.repeat(64) + '&enabled=true')).status, 409);
  assert.equal((await request('POST', pinnedUpdate)).status, 204);
  assert.equal((await request('POST', select + pkg.versions[0].checksum)).status, 204);
  const base = '/Plugins/' + pkg.guid;
  const namedClient = await (await request('GET', '/Plugins', undefined, 'admin', { 'x-emby-client': 'MediaManager CLI' })).json();
  assert.deepEqual(namedClient, await (await request('GET', '/Plugins')).json());
  const [installed] = await (await request('GET', '/Plugins')).json();
  assert.equal(Object.hasOwn(installed,'id'), false);
  assert.equal(Object.hasOwn(installed, 'NodePackage'), false);
  const [detail] = await (await request('GET', '/Plugins?includeNodeDetails=true')).json();
  assert.deepEqual(detail.NodePackage, { id: 'example', version: '1.2.3', digest: pkg.versions[0].checksum, enabled: true,
    updates: { source: repositoryIdentity(feeds[0].Url), address: feeds[0].Url, enabled: false },
    extensions: ['configurationPage'] });
  const activeKinds = async () => (await (await request('GET', '/Plugins?includeNodeDetails=true')).json())[0].NodePackage.extensions;
  assert.equal(Object.hasOwn(detail, 'configuration'), false);
  assert.deepEqual([installed.Id, installed.Name, installed.Version, installed.Status, installed.HasImage],
    [pkg.guid, 'Example', '1.2.3', 'Active', true]);
  const [page] = await (await request('GET', '/web/ConfigurationPages?enableInMainMenu=true')).json();
  assert.deepEqual([page.PluginId, page.Name, page.DisplayName], [installed.Id, 'RepositorySettings', 'Example']);
  const resource = '/web/ConfigurationPage?name=' + page.Name;
  assert.equal(await (await request('GET', resource, undefined, '')).text(), '<div data-role="page" data-plugin="' + installed.Id + '">Example</div>');
  const pageSelection = '?installedDigest=' + detail.NodePackage.digest + '&enabled=true';
  const index = base + '/ConfigurationPages';
  const asset = base + '/ConfigurationPage' + pageSelection + '&name=' + page.Name;
  assert.equal((await request('GET', index)).status, 400);
  assert.equal((await request('GET', index + pageSelection, undefined, '')).status, 401);
  assert.equal((await request('GET', asset, undefined, '')).status, 401);
  assert.equal((await request('GET', asset, undefined, 'reader')).status, 403);
  const pages = await request('GET', index + pageSelection);
  assert.equal(pages.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await pages.json(), [{ Name: page.Name, DisplayName: page.Name, ContentType: 'text/html', ResourceOnly: false }]);
  const dashboard = await request('GET', asset);
  assert.equal(dashboard.headers.get('cache-control'), 'private, no-store');
  assert.equal(dashboard.headers.get('content-disposition'), 'attachment');
  assert.equal(await dashboard.text(), '<div data-role="page" data-plugin="' + installed.Id + '">Example</div>');
  assert.equal((await request('GET', asset + 'Other')).status, 404);
  assert.equal((await request('GET', asset.replace(detail.NodePackage.digest, '0'.repeat(64)))).status, 409);
  assert.equal((await request('POST', base+'/1.2.4/Disable')).status, 404);
  assert.equal((await request('POST', base+'/1.2.3.0/Disable')).status, 404);
  assert.equal((await request('POST', base+'/1.2.3/Disable')).status, 204);
  assert.equal((await request('GET', resource, undefined, '')).status, 404);
  assert.equal((await request('GET', asset)).status, 409);
  assert.deepEqual(await (await request('GET', index + pageSelection.replace('enabled=true', 'enabled=false'))).json(), []);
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
  const editor = base + '/Configuration';
  assert.equal((await request('GET', editor, undefined, 'viewer')).status, 403);
  const snapshot = await request('GET', editor);
  assert.deepEqual(await snapshot.json(), { retained: true });
  const settingsTag = snapshot.headers.get('etag')!;
  assert.ok(settingsTag);
  assert.equal((await request('GET', editor, undefined, 'admin', { 'If-None-Match': settingsTag })).status, 304);
  const save = (expected: string, value: object) => request('POST', editor, value, 'admin', { 'If-Match': expected });
  assert.equal((await save('bad', {})).status, 400);
  assert.equal((await save('W/' + settingsTag, {})).status, 412);
  const edits = await Promise.all(['first', 'second'].map(entry => save(settingsTag, { entry })));
  assert.deepEqual(edits.map(response => response.status).sort(), [204, 412]);
  const edited = await request('GET', editor);
  assert.deepEqual(await edited.json(), { entry: edits[0].status === 204 ? 'first' : 'second' });
  assert.equal((await save(edited.headers.get('etag')!, { retained: true })).status, 204);
  const selection = '?installedDigest=' + detail.NodePackage.digest + '&enabled=true';
  assert.equal((await request('POST', pinnedUpdate + '&installedSource=none')).status, 409);
  assert.equal((await request('POST', pinnedUpdate + '&installedSource=' + detail.NodePackage.updates.source
    + '&installedAutoUpdate=true')).status, 409);
  assert.deepEqual(await activeKinds(), ['configurationPage']);
  assert.equal((await request('POST', base + '/1.2.3/Disable?enabled=true')).status, 400);
  assert.equal((await request('POST', base + '/1.2.3/Disable' + selection)).status, 204);
  assert.deepEqual(await activeKinds(), []);
  assert.equal((await request('POST', pinnedUpdate)).status, 409);
  assert.equal((await save(settingsTag, {})).status, 412);
  assert.equal((await request('DELETE', base + '/1.2.3' + selection)).status, 409);
  assert.equal((await request('POST', base + '/1.2.3/Enable?installedDigest=' + '0'.repeat(64) + '&enabled=false')).status, 409);
  assert.equal((await request('POST', base + '/1.2.3/Enable?installedDigest=' + detail.NodePackage.digest + '&enabled=false')).status, 204);
  assert.deepEqual(await activeKinds(), ['configurationPage']);
  assert.equal((await request('GET', '/Plugins/example/Configuration')).status, 400);
  assert.equal((await request('GET', '/Plugins/example')).status, 405);
  assert.equal((await request('DELETE', base+'/1.2.3')).status, 204);
  const retained = await (await request('POST', '/Plugins/Inspect', { path: path.join(repository, 'example') })).json();
  assert.equal(retained.installedDigest, null);
  assert.equal(retained.retained, true);
  assert.equal(retained.enabled, false);
  assert.deepEqual(await (await request('GET','/Plugins', undefined, 'admin', { accept: 'application/json' })).json(), []);
  assert.equal((await request('POST', base+'/Manifest')).status, 404);
  assert.equal((await request('POST', pinnedUpdate)).status, 409);
  assert.deepEqual(host.nativeList(), []);
  assert.equal((await request('DELETE', '/Packages/Installing/'+pkg.guid)).status, 204);
  const attempt = '1'.repeat(32);
  assert.equal((await request('DELETE', '/Packages/Installing/' + pkg.guid + '?installationId=bad')).status, 400);
  assert.equal((await request('DELETE', '/Packages/Installing/' + pkg.guid + '?installationId=' + attempt)).status, 409);
  assert.equal((await request('POST', '/Packages/Installed/Example?installationId=' + attempt)).status, 400);
  const absent = await (await request('GET', '/Packages/Example?includeNodeDetails=true')).json();
  assert.deepEqual(absent.NodePackage, { id: 'example', retained: true });
  assert.equal((await request('POST', pinned + '&installOnly=true&retained=false')).status, 409);
  assert.deepEqual(host.nativeList(), []);
  const restored = await request('POST', pinned + '&installOnly=true&retained=true&includeNodeDetails=true');
  assert.equal(restored.status, 200);
  assert.deepEqual(await restored.json(), { id: 'example', guid: pkg.guid, version: manifest.version,
    digest: pkg.versions[0].checksum, enabled: false });
  assert.equal((await request('DELETE', base + '/1.2.3')).status, 204);
  assert.equal((await request('POST', '/Repositories', [{ ...feeds[0], Enabled: false }])).status, 204);
  assert.deepEqual(await (await request('GET','/Packages')).json(), []);
  const source = { path: path.join(repository, 'example') };
  const inspect = () => request('POST', '/Plugins/Inspect', source);
  assert.equal((await request('POST', '/Plugins/Inspect', source, 'viewer')).status, 403);
  const review = await (await inspect()).json();
  assert.equal(review.compatible, true);
  assert.equal(review.digest, pkg.versions[0].checksum);
  assert.equal(review.guid, pkg.guid);
  assert.equal(review.packageName, manifest.name);
  assert.equal(review.sameOwner, true);
  assert.equal(review.retained, true);
  assert.equal(review.installedDigest, null);
  assert.equal(review.enabled, false);
  assert.equal(Object.hasOwn(review, 'configuration'), false);
  assert.deepEqual(host.nativeList(), []);
  assert.equal((await request('POST', '/Plugins/Install', { ...source, retained: false })).status, 400);
  const localInstall = (retained: unknown = review.retained) =>
    request('POST', '/Plugins/Install', { ...source, checksum: review.digest, retained });
  assert.equal((await localInstall('true')).status, 400);
  assert.equal((await localInstall(false)).status, 409);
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
  const previous = await request('GET', editor);
  const candidate = { ...manifest, version: '1.2.4', mediamanager: { ...manifest.mediamanager, targetAbi: '99.0.0' } };
  const replace = (checksum: string, enabled: boolean) => request('POST', '/Plugins/example/Update',
    { ...source, checksum, installedDigest: review.digest, enabled, installedSource: 'none' });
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
  assert.equal((await save(previous.headers.get('etag')!, {})).status, 412);
  assert.equal((await request('DELETE', base + '/1.2.4?installedDigest=' + review.digest + '&enabled=false')).status, 409);
  assert.equal(host.get('example').enabled, false);
  assert.deepEqual(host.get('example').configuration, { retained: true });
});

test('a reviewed catalog installation pins the release publisher and checks retained settings after download', async t => {
  const { host, root } = await pluginFixture(t), bytes = await zipPackage();
  const repositories = ['first', 'second'].map(name => ({ Name: name, Url: 'https://' + name + '.example/list', Enabled: true }));
  const release = { version: manifest.version, sourceUrl: './example.zip', checksum: createHash('sha256').update(bytes).digest('hex') };
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const catalog = new PluginCatalog(host, { request: async url => {
    const repository = repositories.find(entry => entry.Url === url);
    if (repository) return Response.json([{ name: 'Example ' + repository.Name, owner: repository.Name, mediamanager: { id: 'example' },
      versions: [{ ...release, version: repository === repositories[0] ? '1.0.0' : manifest.version }] }]);
    assert.equal(url, 'https://second.example/example.zip');
    started.resolve();
    await finish.promise;
    return new Response(bytes);
  } });
  const [pkg] = await catalog.list(repositories, t.signal, undefined, undefined, true);
  assert.deepEqual(pkg.NodePackage, { id: 'example', retained: false });
  assert.deepEqual(pkg.versions.map(row => [row.version, row.name, row.owner]), [
    ['1.2.3', 'Example second', 'second'], ['1.0.0', 'Example first', 'first'],
  ]);
  const selection = { name: 'Example second', catalogOwner: 'second', guid: pkg.guid, version: release.version, repositoryUrl: repositories[1].Url,
    checksum: release.checksum, installed: null, retained: false };
  await assert.rejects(catalog.install(repositories, { ...selection, name: pkg.name }), { status: 409 });
  await assert.rejects(catalog.install(repositories, { ...selection, catalogOwner: pkg.owner }), { status: 409 });
  const pending = catalog.install(repositories, selection, t.signal);
  await Promise.race([started.promise, pending.then(() => assert.fail('Expected a pending download'))]);
  const source = path.join(root, 'local');
  try {
    await mkdir(source);
    for (const [file, contents] of Object.entries(files)) await writeFile(path.join(source, file), contents);
    await host.install(source);
    await host.configure('example', { saved: 'operator' });
    await host.uninstall('example');
  } finally { finish.resolve(); }
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual(host.nativeList(), []);
  assert.deepEqual(host.configurationPages(), []);
  const receipt = await catalog.install(repositories, { ...selection, retained: true }, t.signal);
  assert.equal(receipt.enabled, false);
  assert.deepEqual(host.get('example').configuration, { saved: 'operator' });
});

test('an explicitly declared remote Node archive is verified, cancellable, and installed by its package identity', async t => {
  const { host } = await pluginFixture(t), bytes = await zipPackage();
  const repository = { Name: 'Remote', Url: 'https://plugins.example/catalog.json', Enabled: true };
  const release = { version: '1.2.3', sourceUrl: './example.zip', checksum: createHash('sha256').update(bytes).digest('hex') };
  const future = { ...release, version: '1.3.0', targetAbi: '13.0.0.1' };
  const pkg = { name: 'Example', mediamanager: { id: 'example' }, imageUrl: 'images/example.png', versions: [release, future] };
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
  assert.equal(available[0].imageUrl, 'https://plugins.example/images/example.png');
  for (const address of ['https://elsewhere.example/icon.png', 'http://plugins.example/icon.png', 'icon.png?token=private',
    'https://me:password@plugins.example/icon.png', '//other.example/icon.png', 'data:image/png;base64,AAAA',
    'file:///local.png', 'image#fragment', 'https://[']) {
    pkg.imageUrl = address;
    const [item] = await host.catalog.list([repository]);
    assert.equal(item.imageUrl, null);
    assert.equal(item.versions[0].version, release.version);
  }
  pkg.imageUrl = 'https://plugins.example/catalog/icon.png';
  assert.equal((await host.catalog.list([repository]))[0].imageUrl, pkg.imageUrl);
  const events: PackageEvent[] = [];
  const mutate = host.catalog.subscribe(event => { event.data.Name = 'Changed by an observer'; });
  const stop = host.catalog.subscribe(event => events.push(event));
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
  assert.deepEqual(events.map(event => event.type), []);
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
  const receipt = await host.catalog.install([repository], { name: 'Example' });
  assert.notEqual(receipt.digest, release.checksum);
  assert.deepEqual(receipt, { id: 'example', guid, version: manifest.version,
    digest: host.get('example').digest, enabled: true });
  assert.equal(host.get('example').status, 'active');
  assert.deepEqual(host.configurationPages().map(page => page.name), ['RepositorySettings']);
  assert.deepEqual(host.entries('route'), []);
  assert.deepEqual(events.map(event => event.type), [
    'PackageInstalling', 'PackageInstallationCancelled', 'PackageInstalling', 'PackageInstallationFailed',
    'PackageInstalling', 'PackageInstallationCompleted',
  ]);
  for (const [index, event] of events.entries()) {
    if (event.type === 'PackageUninstalled') assert.fail('Unexpected plugin removal');
    assert.equal(event.data.Guid, guid);
    assert.equal(event.data.Name, 'Example');
    assert.equal(event.data.Version, release.version);
    assert.equal(event.data.Checksum, index === 2 || index === 3 ? '0'.repeat(64) : digest);
    assert.doesNotMatch(JSON.stringify(event), /plugins\.example|example\.zip|installationId/u);
  }
  mutate();
  stop();
  await host.uninstall('example');
  assert.equal(events.length, 6);
});

for (const stage of ['activate', 'ready', 'connect', 'shutdown'] as const) {
  test('a cancelled candidate releases the plugin queue during ' + stage, { timeout: 30000 }, async t => {
    const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
    const events: string[] = [], changes: string[] = [];
    const fixture = await pluginFixture(t, { options: { fixture: {
      record: (name: string) => events.push(name),
      async wait(signal: AbortSignal) {
        entered.resolve(signal);
        // Keep a release path so even a failed cancellation assertion drains
        // the fixture instead of leaving the process stuck in teardown.
        await Promise.race([once(signal, 'abort'), release.promise]);
      },
    } } });
    const { host, root } = fixture;
    await host.connect({});
    const initial = await host.install(await fixturePackage(root));
    await host.configure('fixture', { message: 'Preserved' });
    const feed = path.join(root, 'catalog');
    await mkdir(feed);
    const candidate = await fixturePackage(feed, { version: '2.0.0' });
    await writeFile(path.join(candidate, 'index.js'), `
export async function activate(context) {
  const stage = ${JSON.stringify(stage)};
  const { wait, record } = context.options;
  context.own(() => record('dispose'));
  if (stage === 'activate' || stage === 'shutdown') await wait(context.signal);
  else {
    context.onReady(async () => { if (stage === 'ready') await wait(context.signal); });
    context.onReady(() => record('ready'));
  }
  return {
    async connect() {
      record('connect');
      if (stage === 'connect') await wait(context.signal);
    },
    close() { record('close'); },
  };
}
`);
    const repositories = [{ Name: 'Test packages', Enabled: true, Url: pathToFileURL(feed).href }];
    const [{ guid }] = await host.catalog.list(repositories);
    const installationId = 'c'.repeat(32);
    host.catalog.subscribe(event => changes.push(event.type));
    const operation = stage === 'shutdown' ? host.update('fixture', candidate)
      : host.catalog.install(repositories, { guid, installationId });
    const result = assert.rejects(operation, stage === 'shutdown' ? /host is closing/u : /installation was cancelled/u);
    try {
      const signal = await Promise.race([entered.promise, result.then(() => assert.fail('The candidate never started.'))]);
      assert.equal(signal.aborted, false);
      const closing = stage === 'shutdown' ? host.close() : host.catalog.cancel(guid, installationId);
      assert.equal(signal.aborted, true);
      await Promise.all([result, closing]);
    } finally {
      release.resolve();
      await Promise.allSettled([operation, result]);
    }
    assert.equal(events.filter(item => item === 'dispose').length, 1);
    assert.equal(events.filter(item => item === 'close').length, 1);
    assert.deepEqual(events.filter(item => !['dispose', 'close'].includes(item)), stage === 'connect' ? ['ready', 'connect'] : []);
    if (stage !== 'shutdown') {
      assert.deepEqual(changes, ['PackageInstalling', 'PackageInstallationCancelled']);
      assert.equal(host.get('fixture').status, 'active');
      assert.equal(host.get('fixture').digest, initial.digest);
    }
    const restored = await fixture.reopen();
    assert.equal(restored.get('fixture').status, 'active');
    assert.equal(restored.get('fixture').digest, initial.digest);
    assert.deepEqual(restored.get('fixture').configuration, { message: 'Preserved' });
  });
}

test('retiring the initiating request cannot close an admitted plugin', async t => {
  const startup = Promise.withResolvers<AbortSignal>();
  const { host, root } = await pluginFixture(t, { options: { fixture: { report: startup.resolve } } });
  const feed = path.join(root, 'feed');
  await mkdir(feed);
  const source = await fixturePackage(feed);
  await writeFile(path.join(source, 'index.js'), 'export function activate(context) { context.options.report(context.signal); }');
  const repositories = [{ Name: 'Feed', Url: pathToFileURL(feed).href, Enabled: true }];
  const [{ guid }] = await host.catalog.list(repositories);
  const request = new AbortController();
  await host.catalog.install(repositories, { guid }, request.signal);
  const active = await startup.promise;
  request.abort();
  assert.equal(active.aborted, false);
  assert.equal(host.get('fixture').status, 'active');
  await host.setEnabled('fixture', false);
  assert.equal(active.aborted, true);
});
