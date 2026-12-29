import { failureProperty } from '../../src/core/operation-failure.js';
import { recordingDestinations } from '../../src/http/emby-recording-folders.js';
import { pluginGuid } from '../../src/plugins/repository.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createTestRuntime } from '../helpers/runtime.ts';
import { createPostgresTestDatabase, dropPostgresTestDatabase, postgresTestConnectionString } from '../database/postgres-fixture.ts';

test('recording locations distinguish identical folder names and omit ambiguous physical identities', () => {
  const locations = ['/north/media/TV', '/south/media/TV', '/west/Films', '/unscanned', '/overlap'];
  const ids = ['1', '2', '3', '4', '5', '6'].map(value => value.repeat(32));
  const options = recordingDestinations([
    { Name: 'Shows', CollectionType: 'tvshows', Locations: locations.slice(0, 2) },
    { Name: 'Cinema', CollectionType: 'movies', Locations: locations.slice(2) },
    { Name: 'Mixed', CollectionType: null, Locations: ['/other', '/alternative'] },
  ], [
    ...locations.slice(0, 3).map((path, i) => ({ id: ids[i]!, path })),
    { id: ids[3]!, path: '/overlap' }, { id: ids[4]!, path: '/overlap' },
    { id: ids[5]!, path: '/other' }, { id: ids[5]!, path: '/alternative' },
  ]);
  assert.deepEqual(options.SeriesRecording.map(({ id, name }) => [id, name]),
    [[ids[0], 'Shows - north/media/TV'], [ids[1], 'Shows - south/media/TV']]);
  assert.deepEqual(options.MovieRecording.map(({ id, name }) => [id, name]), [[ids[2], 'Cinema - Films']]);
  assert.deepEqual(options.Recording, []);
});

test('actual route plugins publish configuration pages with client permissions and activation lifetime', {
  skip: !postgresTestConnectionString, timeout: 60000,
}, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mediamanager-client-pages-')));
  let database: Awaited<ReturnType<typeof createPostgresTestDatabase>>, runtime: Awaited<ReturnType<typeof createTestRuntime>>;
  const errors = [], pluginOptions = {} as { afterRegister?: () => Promise<void> };
  t.after(async () => {
    const failures = [];
    for (const action of [() => runtime?.close(), () => dropPostgresTestDatabase(database), async () => {
      assert.equal(path.dirname(root), await realpath(os.tmpdir()));
      assert.ok(path.basename(root).startsWith('mediamanager-client-pages-'));
      await rm(root, { recursive: true, force: true });
    }]) try { await action(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Configuration page cleanup failed.');
  });
  database = await createPostgresTestDatabase(null, 'client_pages');
  runtime = await createTestRuntime({ database, programDataPath: path.join(root, 'data'),
    configurationDirectoryPath: path.join(root, 'config'),
    serverId: randomUUID().replaceAll('-', ''),
    configuration: { IsStartupWizardCompleted: true }, pluginOptions: { options: { 'client-pages': pluginOptions } },
    onError: error => errors.push(failureProperty(error, 'message')) });
  const origin = `http://127.0.0.1:${runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port}`;
  const adminToken = (await runtime.apiKeys.create('Configuration pages')).AccessToken;
  const user = await runtime.users.createUser({ Name: 'Page reader' });
  const other = await runtime.users.createUser({ Name: 'Other page reader' });
  const login = await runtime.authentication.login({ Username: user.Name, Pw: '' }, {
    Client: 'Jellyfin Web', Device: 'Browser', DeviceId: 'page-reader', Version: '13.0.0',
  });
  const auth = (token: string, client = 'Jellyfin Web') => ({ Authorization: `MediaBrowser Client="${client}", Token="${token}"` });
  const admin = auth(adminToken), reader = auth(login.AccessToken), emby = auth(login.AccessToken, 'Emby Web');
  const request = async (route: string, headers?: HeadersInit, method = 'GET') => {
    const response = await fetch(origin + route, { headers, method });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text,
      body: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined };
  };
  assert.equal((await request('/web/ConfigurationPages')).status, 401);
  assert.equal((await request('/web/ConfigurationPages', reader)).status, 403);
  assert.equal((await request('/web/ConfigurationPages', emby)).status, 403);
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body, []);
  assert.deepEqual((await request('/emby/web/ConfigurationPages?EnableInUserMenu=true', emby)).body, []);
  const wizard = '/emby/LiveTv/ListingProviders/Available?Country=US';
  const liveConfiguration = '/emby/System/Configuration/LiveTv';
  const operator = auth(adminToken, 'Emby Web');
  assert.equal((await request(liveConfiguration, reader)).status, 200);
  assert.equal((await request(liveConfiguration, emby)).status, 403);
  assert.equal((await request(liveConfiguration, operator)).status, 200);
  const defaults = '/emby/LiveTv/TunerHosts/Default/m3u';
  const destinations = '/emby/LiveTv/AvailableRecordingOptions';
  assert.equal((await request(destinations, admin)).status, 404);
  assert.deepEqual((await request(destinations, operator)).body,
    { RecordingFolders: [], MovieRecordingFolders: [], SeriesRecordingFolders: [] });
  for (const route of [wizard, defaults, destinations]) {
    assert.equal((await request(route)).status, 401);
    assert.equal((await request(route, emby)).status, 403);
  }
  const tuner = (await request(defaults, operator)).body;
  assert.equal(tuner.Type, 'm3u');
  assert.equal(tuner.TunerCount, 0);
  assert.equal(tuner.AllowHWTranscoding, true);
  const xml = { Id: 'xmltv', Name: 'XmlTV', SetupUrl: 'configurationpage?name=xmltv' };
  const schedules = { Id: 'SchedulesDirect', Name: 'Schedules Direct', SetupUrl: 'configurationpage?name=schedules-direct' };
  const available = new Set([xml, schedules]);
  assert.deepEqual(new Set((await request(wizard, operator)).body), available);
  const account = '/emby/web/ConfigurationPage?name=schedules-direct';
  const setupScript = account + '-setup.js';
  assert.match((await request(account)).text, /__plugin\/schedules-direct-setup\.js/u);
  assert.equal((await request(setupScript)).headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.equal((await request('/emby/web/ConfigurationPages?Name=schedules-direct', operator)).body[0].PluginId,
    pluginGuid('schedules-direct'));
  await runtime.plugins.setEnabled('schedules-direct', false);
  assert.deepEqual((await request(wizard, operator)).body, [xml]);
  assert.equal((await request(account)).status, 404);
  assert.equal((await request(setupScript)).status, 404);
  await runtime.plugins.setEnabled('schedules-direct', true);
  assert.deepEqual((await request('/emby/web/ConfigurationPages', operator)).body, []);
  const owner = pluginGuid('xmltv');
  assert.equal((await request('/emby/web/ConfigurationPages?Name=XMLTV', operator)).body[0].PluginId, owner);
  const xmltv = '/emby/web/ConfigurationPage?name=xmltv';
  const controller = '/emby/web/ConfigurationPage?name=xmltv-setup.js';
  assert.match((await request(xmltv)).text, /__plugin\/xmltv-setup\.js/u);
  assert.equal((await request(controller)).headers.get('content-type'), 'application/javascript; charset=utf-8');
  await runtime.plugins.setEnabled('xmltv', false);
  assert.deepEqual((await request(wizard, operator)).body, [schedules]);
  assert.equal((await request(xmltv)).status, 404);
  assert.equal((await request(controller)).status, 404);
  await runtime.plugins.setEnabled('xmltv', true);
  assert.deepEqual(new Set((await request(wizard, operator)).body), available);
  const initialPublicPage = { name: 'ReaderPage', displayName: 'Reader settings', enableInUserMenu: true, isMainConfigPage: true,
    menuIcon: 'settings', content: '<!doctype html><title>Reader 設定</title><main>Actual plugin page</main>' };
  const publicPage: typeof initialPublicPage & { contentType?: never } = initialPublicPage;
  const adminPage = { name: 'AdminPage', enableInMainMenu: true, menuSection: 'server',
    content: 'export const page = "actual configuration script";', contentType: 'application/javascript' };
  const packageDirectory = async (id: string, pages: unknown, fail = false, withRoute = false) => {
    const directory = path.join(root, id);
    await mkdir(directory);
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: '@test/' + id, version: '0.1.0',
      type: 'module', mediamanager: { id, name: 'Controlled client pages', entry: 'index.js' } }));
    await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
      for (const [index, configurationPage] of ${JSON.stringify(pages)}.entries()) {
        await context.register('configurationPage', configurationPage);
        if (${withRoute}) await context.register('route', { method: 'GET', path: '/PagePlugin/${id}/' + index,
          handle: () => ({ active: true }) });
      }
      await context.register('metadata', { id: context.id, name: 'Controlled metadata', providers: [] });
      await context.options.afterRegister?.();
      ${fail ? 'throw new Error("Controlled page activation failure.");' : ''}
    }`);
    return directory;
  };
  await runtime.plugins.install(await packageDirectory('client-pages', [publicPage, adminPage], false, true));
  const expected = (page: { name: string; enableInMainMenu?: boolean; menuSection?: string; menuIcon?: string; displayName?: string }) => ({ Name: page.name, EnableInMainMenu: page.enableInMainMenu ?? false,
    ...(page.menuSection && { MenuSection: page.menuSection }), ...(page.menuIcon && { MenuIcon: page.menuIcon }),
    DisplayName: page.displayName ?? 'Controlled client pages', PluginId: pluginGuid('client-pages') });
  const embyPage = (page: { name: string; displayName: string; enableInUserMenu: boolean; isMainConfigPage: boolean; menuIcon: string; content: string; }) => ({ ...expected(page), EnableInUserMenu: page.enableInUserMenu ?? false,
    ConfigurationPageType: page.isMainConfigPage ? 'PluginConfiguration' : 'None' });
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body, [publicPage, adminPage].map(expected));
  assert.deepEqual((await request('/web/ConfigurationPages?EnableInMainMenu=true', admin)).body, [expected(adminPage)]);
  assert.equal((await request('/web/ConfigurationPages?EnableInMainMenu=invalid', admin)).status, 400);
  assert.deepEqual((await request('/web/ConfigurationPages?EnableInUserMenu=invalid', admin)).body,
    [publicPage, adminPage].map(expected), 'The native controller does not bind the Emby-only argument.');
  assert.equal((await request('/emby/web/ConfigurationPages', reader)).status, 403,
    'An explicit Jellyfin client retains elevation on an Emby path.');
  const userMenu = `/emby/web/ConfigurationPages?EnableInUserMenu=true&UserId=${user.Id}`;
  assert.deepEqual((await request(userMenu, emby)).body, [embyPage(publicPage)]);
  assert.deepEqual((await request('/emby/web/ConfigurationPages', emby)).body,
    ([publicPage, adminPage] as Array<{ name: string; displayName: string; enableInUserMenu: boolean; isMainConfigPage: boolean; menuIcon: string; content: string; }>).map(embyPage));
  assert.deepEqual((await request(userMenu.replace(user.Id, other.Id), emby)).body, [embyPage(publicPage)]);
  const invalidUser = await request(userMenu.replace(user.Id, 'invalid'), { ...emby, Accept: 'application/json' });
  assert.equal(invalidUser.status, 500); assert.equal(invalidUser.text, 'Unrecognized Guid format.');
  assert.equal(invalidUser.headers.get('content-type'), 'text/plain');
  const invalidFlag = await request('/emby/web/ConfigurationPages?EnableInUserMenu=invalid', { ...emby, Accept: 'application/json' });
  assert.equal(invalidFlag.status, 500); assert.equal(invalidFlag.text, "String 'invalid' was not recognized as a valid Boolean.");
  assert.equal(invalidFlag.headers.get('content-type'), 'text/plain');
  assert.deepEqual((await request(userMenu.replace(user.Id, other.Id), auth(adminToken, 'Emby Web'))).body,
    [embyPage(publicPage)]);
  for (const page of [publicPage, adminPage]) {
    const route = '/web/ConfigurationPage?name=' + page.name.toLowerCase();
    const response = await request(route);
    assert.equal(response.status, 200); assert.equal(response.text, page.content);
    assert.equal(response.headers.get('content-type'), (page.contentType ?? 'text/html') + '; charset=utf-8');
    const head = await request(route, undefined, 'HEAD');
    assert.equal(head.status, 200); assert.equal(head.text, '');
    assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(page.content));
  }
  assert.equal((await request('/web/ConfigurationPage')).status, 404);
  assert.equal((await request('/web/ConfigurationPage?name=missing')).status, 404);
  await runtime.plugins.setEnabled('client-pages', false);
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body, []);
  assert.equal((await request('/web/ConfigurationPage?name=ReaderPage')).status, 404);
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  pluginOptions.afterRegister = async () => { entered.resolve(); await proceed.promise; };
  const enabling = runtime.plugins.setEnabled('client-pages', true);
  const pluginRoute = '/PagePlugin/client-pages/0';
  try {
    await Promise.race([entered.promise, enabling]);
    assert.equal((await request(pluginRoute, admin)).status, 404);
    assert.equal(runtime.implementedRoutes.includes('GET ' + pluginRoute), false);
    assert.equal(runtime.metadata!.registry.plugins().some((plugin: { id: string; }) => plugin.id === 'client-pages'), false);
    assert.equal((await request('/web/ConfigurationPage?name=ReaderPage')).status, 404);
  } finally { proceed.resolve(); await enabling; delete pluginOptions.afterRegister; }
  assert.equal((await request(pluginRoute, admin)).status, 200);
  assert.equal(runtime.implementedRoutes.includes('GET ' + pluginRoute), true);
  assert.equal(runtime.metadata!.registry.plugins().some((plugin: { id: string; }) => plugin.id === 'client-pages'), true);
  assert.equal((await request('/web/ConfigurationPage?name=ReaderPage')).text, publicPage.content);
  await assert.rejects(runtime.plugins.install(await packageDirectory('duplicate-pages', [{ ...publicPage, name: 'readerpage' }])),
    /conflicting plugin configuration page/);
  await assert.rejects(runtime.plugins.install(await packageDirectory('failed-pages', [{ ...publicPage, name: 'UncommittedPage' }], true)),
    /Controlled page activation failure/);
  assert.equal((await request('/web/ConfigurationPage?name=UncommittedPage')).status, 404);
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body, [publicPage, adminPage].map(expected));
  await runtime.plugins.uninstall('client-pages');
  assert.equal((await request('/web/ConfigurationPage?name=ReaderPage')).status, 404);
  await assert.rejects(runtime.plugins.install(await packageDirectory('wrong-resource',
    [{ ...publicPage, contentType: 'application/octet-stream' }])), /Invalid or conflicting/);
  await assert.rejects(runtime.plugins.install(await packageDirectory('conflicting-visibility',
    [{ ...publicPage, resourceOnly: true }])), /Invalid or conflicting/);
  await assert.rejects(runtime.plugins.install(await packageDirectory('broken-settings', [publicPage], true)),
    /Controlled page activation failure/);
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body, []);
  await runtime.plugins.install(await packageDirectory('settings-only', [publicPage, adminPage]));
  const settingsId = pluginGuid('settings-only');
  const resource = '/web/ConfigurationPage?name=AdminPage';
  assert.deepEqual((await request('/web/ConfigurationPages', admin)).body,
    [publicPage, adminPage].map(page => ({ ...expected(page), PluginId: settingsId })));
  assert.equal((await request('/PagePlugin/settings-only/0', admin)).status, 404);
  assert.equal((await request(resource)).text, adminPage.content);
  assert.equal((await request(resource, undefined, 'HEAD')).headers.get('content-type'), 'application/javascript; charset=utf-8');
  await assert.rejects(runtime.plugins.install(await packageDirectory('page-name-conflict', [adminPage])), /conflicting/);
  const configuration = '/Plugins/' + settingsId + '/Configuration';
  assert.equal((await request(configuration, reader)).status, 403);
  assert.equal((await fetch(origin + configuration, { method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: 24 }) })).status, 204);
  assert.deepEqual((await request(configuration, admin)).body, { limit: 24 });
  assert.equal((await request(resource)).text, adminPage.content);
  await runtime.plugins.setEnabled('settings-only', false);
  assert.equal((await request(resource)).status, 404);
  await runtime.plugins.setEnabled('settings-only', true);
  assert.equal((await request(resource)).text, adminPage.content);
  await runtime.plugins.uninstall('settings-only');
  assert.equal((await request(resource)).status, 404);
});
