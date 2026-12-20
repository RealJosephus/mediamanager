import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

const html = '<div id="readingListSettings" class="page type-interior pluginConfigurationPage" data-role="page" ' +
  'data-controller="__plugin/ReadingList.js" data-plugin="{{pluginGuid}}">' +
  '<div class="content-primary"><label>List title<input disabled></label>' +
  '<button type="button" disabled>Save list title</button><output></output></div></div>';

const controller = `export default class ReadingList {
  constructor(view) {
    const id = view.dataset.plugin;
    const field = view.querySelector('input'), save = view.querySelector('button');
    let configuration;
    view.addEventListener('viewshow', async () => {
      configuration = await ApiClient.getPluginConfiguration(id);
      field.value = configuration.title ?? '';
      field.disabled = save.disabled = false;
    });
    save.addEventListener('click', async () => {
      await ApiClient.updatePluginConfiguration(id, { ...configuration, title: field.value });
      view.querySelector('output').textContent = 'List title saved';
    });
  }
}`;

const entry = `export async function activate(context) {
  await context.register('configurationPage', {
    name: 'ReadingList', displayName: 'Reading list settings', isMainConfigPage: true,
    content: ${JSON.stringify(html)}.replace('{{pluginGuid}}', context.guid)
  });
  await context.register('configurationPage', {
    name: 'ReadingList.js', contentType: 'application/javascript', content: ${JSON.stringify(controller)}
  });
}`;

test('Jellyfin Web installs a third-party Node package and saves its own controller-backed settings', { timeout: 240000 }, async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'dashboard-repository-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const source = path.join(repository, 'reading-list');
  await mkdir(source);
  const name = 'ReadingList', version = '1.2.3', repositoryUrl = pathToFileURL(repository).href;
  await writeFile(path.join(source, 'package.json'), JSON.stringify({
    name: '@example/reading-list', version, type: 'module', description: 'Organize reading lists',
    mediamanager: { id: 'reading-list', name, entry: 'index.js' },
  }));
  await writeFile(path.join(source, 'index.js'), entry);
  const { fixture, client, page, check } = await administrator(t, async server => {
    const result = await server.administratorRequest('/Repositories', {
      method: 'POST', body: [{ Name: 'Reading catalog', Url: repositoryUrl, Enabled: true }],
    });
    assert.equal(result.status, 204);
  });
  const catalog = await fixture.administratorRequest('/Packages');
  assert.equal(catalog.status, 200);
  const packages: Array<{ name: string; guid: string; versions: Array<{ version: string; repositoryUrl: string }> }> =
    await catalog.json();
  const matches = packages.filter(pkg => pkg.name === name
    && pkg.versions.some(release => release.version === version && release.repositoryUrl === repositoryUrl));
  assert.equal(matches.length, 1);
  const pluginId = matches[0].guid;
  assert.ok(pluginId);
  const responseFor = (method: string, pathname: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === pathname.toLowerCase()
      && response.request().method() === method;
  });
  const settings = '/Plugins/' + pluginId + '/Configuration';
  await page.goto(client.origin + '/index.html#/dashboard/plugins/' + pluginId + '?name=' + name);
  const details = page.locator('#addPluginPage');
  await details.getByRole('heading', { name, exact: true }).waitFor();
  const install = details.getByRole('button', { name: 'Install', exact: true });
  await install.first().click();
  const confirm = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: 'Confirm Plugin Installation' });
  await confirm.waitFor();
  assert.equal(fixture.application.plugins.list().some(item => item.id === 'reading-list'), false);
  const [installed] = await Promise.all([
    responseFor('POST', '/Packages/Installed/' + name), confirm.getByRole('button', { name: 'Install', exact: true }).click(),
  ]);
  assert.equal(installed.status(), 204);
  const selection = new URL(installed.url()).searchParams;
  assert.equal(selection.get('version'), version);
  assert.equal(selection.get('assemblyGuid'), pluginId);
  assert.equal(selection.get('repositoryUrl'), repositoryUrl);
  const seeded = await fixture.administratorRequest(settings, { method: 'POST', body: { title: 'Weekend', retained: 17 } });
  assert.equal(seeded.status, 204);
  const [opened] = await Promise.all([
    responseFor('GET', settings), details.getByRole('link', { name: 'Settings', exact: true }).click(),
  ]);
  assert.equal(opened.status(), 200);
  const field = page.getByLabel('List title', { exact: true });
  await page.locator('#readingListSettings input:enabled').waitFor();
  assert.equal(await field.inputValue(), 'Weekend');
  await field.fill('Winter reading');
  const [updated] = await Promise.all([
    responseFor('POST', settings), page.getByRole('button', { name: 'Save list title', exact: true }).click(),
  ]);
  assert.equal(updated.status(), 204);
  await page.getByText('List title saved', { exact: true }).waitFor();
  assert.deepEqual(await (await fixture.administratorRequest(settings)).json(), { title: 'Winter reading', retained: 17 });
  check({ pluginId, version });
});
