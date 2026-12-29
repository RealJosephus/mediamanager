import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Page, WebSocket } from 'playwright';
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

test('Jellyfin Web manages a repository and installs, configures, upgrades, disables, enables and removes a third-party Node package', { timeout: 240000 }, async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'dashboard-repository-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const source = path.join(repository, 'reading-list');
  await mkdir(source);
  const icon = await readFile(new URL('../images/fixtures/processor/single.png', import.meta.url));
  await writeFile(path.join(source, 'icon.png'), icon);
  const name = 'ReadingList', version = '1.2.3', repositoryUrl = pathToFileURL(repository).href;
  async function publish(release: string, label: string) {
    await writeFile(path.join(source, 'package.json'), JSON.stringify({
      name: '@example/reading-list', version: release, type: 'module', description: 'Organize reading lists',
      mediamanager: { id: 'reading-list', name, entry: 'index.js', imagePath: 'icon.png' },
    }));
    await writeFile(path.join(source, 'index.js'), entry.replace('List title<input', label + '<input'));
  }
  await publish(version, 'List title');
  const archived = { Name: 'Archived catalog', Url: pathToFileURL(source).href, Enabled: false };
  const feed = { Name: 'Reading catalog', Url: repositoryUrl, Enabled: true };
  type Notice = { MessageType: string; Data: { Guid?: string; Id?: string; Name: string; Version: string; Status?: string } };
  const sockets = new Map<Page, WebSocket>();
  const events = new Map<Page, Notice[]>();
  const changed = new EventEmitter();
  async function notices(tab: Page, count: number) {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)]);
    while (!sockets.has(tab) || events.get(tab)!.length < count) await once(changed, 'received', { signal });
    assert.equal(sockets.get(tab)!.isClosed(), false);
    return events.get(tab)!;
  }
  const { fixture, client, page, signIn, check } = await administrator(t, async server => {
    const result = await server.administratorRequest('/Repositories', {
      method: 'POST', body: [archived],
    });
    assert.equal(result.status, 204);
  }, false, tab => {
    const updates: Notice[] = [];
    events.set(tab, updates);
    tab.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('"MessageType"')) return;
      const notice = JSON.parse(payload) as Notice;
      if (notice.MessageType === 'ForceKeepAlive') sockets.set(tab, socket);
      else if (notice.MessageType.startsWith('Package')) updates.push(notice);
      else return;
      changed.emit('received');
    }));
  });
  const password = 'package-viewer-' + version;
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: 'Package viewer', Password: password } });
  assert.equal(created.status, 200);
  const viewer = await created.json();
  const guest = await signIn(viewer.Name, password, viewer.Id);
  await Promise.all([notices(page, 0), notices(guest.page, 0)]);
  const responsesOn = (tab: typeof page) => (method: string, pathname: string) => tab.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === fixture.origin && url.pathname.toLowerCase() === pathname.toLowerCase()
      && response.request().method() === method;
  });
  const responseFor = responsesOn(page);
  const repositories = client.origin + '/index.html#/dashboard/plugins/repositories';
  const readRepositories = async () => {
    const response = await fixture.administratorRequest('/Repositories');
    assert.equal(response.status, 200);
    return response.json();
  };
  await page.goto(repositories);
  const directory = page.locator('#repositories');
  await directory.getByText(archived.Name, { exact: true }).waitFor();
  await directory.getByRole('button', { name: 'New Repository', exact: true }).click();
  const form = page.getByRole('dialog').filter({ hasText: 'New Repository' });
  await form.locator('input[name="Name"]').fill(feed.Name);
  await form.locator('input[name="Url"]').fill(feed.Url);
  assert.deepEqual(await readRepositories(), [archived]);
  const [added] = await Promise.all([
    responseFor('POST', '/Repositories'), form.getByRole('button', { name: 'Add', exact: true }).click(),
  ]);
  assert.equal(added.status(), 204);
  assert.deepEqual(added.request().postDataJSON(), [archived, feed]);
  await directory.getByText(feed.Name, { exact: true }).waitFor();
  assert.deepEqual(await readRepositories(), [archived, feed]);
  const catalog = await fixture.administratorRequest('/Packages');
  assert.equal(catalog.status, 200);
  const packages: Array<{ name: string; guid: string; imageUrl?: string; versions: Array<{ version: string; repositoryUrl: string }> }> =
    await catalog.json();
  const matches = packages.filter(pkg => pkg.name === name
    && pkg.versions.some(release => release.version === version && release.repositoryUrl === repositoryUrl));
  assert.equal(matches.length, 1);
  const pluginId = matches[0].guid;
  assert.ok(pluginId);
  assert.equal(matches[0].imageUrl, 'data:image/png;base64,' + icon.toString('base64'));
  const settings = '/Plugins/' + pluginId + '/Configuration';
  const dashboard = client.origin + '/index.html#/dashboard/plugins/' + pluginId + '?name=' + name;
  await page.goto(client.origin + '/index.html#/dashboard/plugins');
  const plugins = page.locator('#pluginsPage');
  await plugins.getByRole('button', { name: 'Available', exact: true }).click();
  await plugins.getByLabel('Search', { exact: true }).fill(name);
  await plugins.locator('a[href*="' + pluginId + '"]').click();
  const details = page.locator('#addPluginPage');
  await details.getByRole('heading', { name, exact: true }).waitFor();
  const decoded = (selector: string) => details.locator(selector).evaluate(async node => {
    if (!(node instanceof HTMLImageElement)) return false;
    await node.decode();
    return node.naturalWidth > 0 && node.naturalHeight > 0;
  });
  assert.ok(await decoded('img[src^="data:image/png;base64,"]'));
  const install = details.getByRole('button', { name: 'Install', exact: true });
  assert.equal(await page.evaluate(() => Notification.permission), 'granted');
  await install.first().click();
  const confirm = page.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: 'Confirm Plugin Installation' });
  await confirm.waitFor();
  assert.equal(fixture.application.plugins.list().some(item => item.id === 'reading-list'), false);
  const [installed] = await Promise.all([
    responseFor('POST', '/Packages/Installed/' + name), confirm.getByRole('button', { name: 'Install', exact: true }).click(),
  ]);
  assert.equal(installed.status(), 204);
  const noticesAfterInstall = await notices(page, 2);
  assert.deepEqual(noticesAfterInstall.map(event => [event.MessageType, event.Data.Guid, event.Data.Name, event.Data.Version]), [
    ['PackageInstalling', pluginId, name, version], ['PackageInstallationCompleted', pluginId, name, version],
  ]);
  assert.equal(JSON.stringify(noticesAfterInstall).includes(repositoryUrl), false);
  assert.equal(JSON.stringify(noticesAfterInstall).includes('data:image/'), false);
  assert.ok(await decoded('img[src*="/Plugins/"][src*="/' + version + '/Image"]'));
  async function activity(type: string, title: string, revision?: string) {
    const result = await fixture.administratorRequest('/System/ActivityLog/Entries?type=' + type);
    assert.equal(result.status, 200);
    const rows: Array<{ Name: string; Type: string; ShortOverview?: string }> = (await result.json()).Items;
    assert.deepEqual(rows.filter(row => row.Name === title).map(row => [row.Type, row.ShortOverview ?? null]),
      [[type, revision ? 'Version ' + revision : null]]);
  }
  await activity('PluginInstalled', name + ' was installed', version);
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
  const release = '1.3.0';
  const selected = '/Plugins/' + pluginId + '/' + release;
  async function review(status: 'Active' | 'Disabled' | 'Removed') {
    const response = await fixture.administratorRequest('/Plugins');
    assert.equal(response.status, 200);
    const rows: Array<{ Id: string; Status: string; Version: string }> = await response.json();
    const plugin = rows.filter(row => row.Id === pluginId);
    assert.deepEqual(plugin.map(row => [row.Status, row.Version]), status === 'Removed' ? [] : [[status, release]]);
    const pages = await fixture.administratorRequest('/web/ConfigurationPages');
    assert.equal(pages.status, 200);
    const registered: Array<{ Name: string; PluginId: string }> = await pages.json();
    assert.equal(registered.some(row => row.Name === name && row.PluginId === pluginId), status === 'Active');
  }
  async function openFromAnotherDevice() {
    // The catalog stays fresh for 15 minutes in Jellyfin Web's IndexedDB
    // query cache, including across reloads. Sign in from a new profile.
    const { page: device } = await signIn(fixture.username, fixture.password, fixture.userId, true);
    const observed = responsesOn(device);
    const panel = device.locator('#addPluginPage');
    const toggle = panel.getByLabel('Enable plugin', { exact: true });
    const link = panel.getByRole('link', { name: 'Settings', exact: true });
    const [revisions] = await Promise.all([observed('GET', '/Packages'), device.goto(dashboard)]);
    assert.equal(revisions.status(), 200);
    const refreshed: typeof packages = await revisions.json();
    assert.deepEqual(refreshed.find(pkg => pkg.guid === pluginId)?.versions.map(row => row.version), [release]);
    await toggle.waitFor();
    return { device, panel, observed, toggle, link };
  }
  await publish(release, 'Reading list title');
  const next = await openFromAnotherDevice();
  // The MUI disclosure can include a localised date and an expand icon in its
  // accessible name. Identify the version by the text inside the disclosure.
  const revision = next.panel.locator('[aria-expanded]').filter({ hasText: release });
  await revision.waitFor().catch(async error => {
    throw new Error('Missing published version in ' + await next.panel.ariaSnapshot(), { cause: error });
  });
  if (await revision.getAttribute('aria-expanded') === 'false') await revision.click();
  assert.equal(await revision.getAttribute('aria-expanded'), 'true');
  await next.panel.getByRole('button', { name: 'Install', exact: true }).click();
  const consent = next.device.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: 'Confirm Plugin Installation' });
  await consent.waitFor();
  assert.equal(fixture.application.plugins.list().find(row => row.id === 'reading-list')?.version, version);
  const [upgrade] = await Promise.all([
    next.observed('POST', '/Packages/Installed/' + name), consent.getByRole('button', { name: 'Install', exact: true }).click(),
  ]);
  assert.equal(upgrade.status(), 204);
  await activity('PluginUpdateInstalled', name + ' was updated', release);
  assert.equal((await notices(page, 3))[2]!.Data.Version, release);
  const choice = new URL(upgrade.url()).searchParams;
  assert.equal(choice.get('version'), release);
  assert.equal(choice.get('assemblyGuid'), pluginId);
  assert.equal(choice.get('repositoryUrl'), repositoryUrl);
  await review('Active');
  for (const enabled of [false, true]) {
    const { toggle, link, observed } = await openFromAnotherDevice();
    assert.equal(await toggle.isChecked(), !enabled);
    assert.equal(await link.count(), enabled ? 0 : 1);
    const [changed] = await Promise.all([
      observed('POST', selected + (enabled ? '/Enable' : '/Disable')), toggle.click(),
    ]);
    assert.equal(changed.status(), 204);
    await review(enabled ? 'Active' : 'Disabled');
  }
  const restored = await openFromAnotherDevice();
  assert.equal(await restored.toggle.isChecked(), true);
  const [reloaded] = await Promise.all([restored.observed('GET', settings), restored.link.click()]);
  assert.equal(reloaded.status(), 200);
  await restored.device.locator('#readingListSettings input:enabled').waitFor();
  assert.equal(await restored.device.getByLabel('Reading list title', { exact: true }).inputValue(), 'Winter reading');
  assert.deepEqual(await reloaded.json(), { title: 'Winter reading', retained: 17 });
  const last = await openFromAnotherDevice();
  await last.panel.getByRole('button', { name: 'Uninstall', exact: true }).click();
  const removal = last.device.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: 'Uninstall Plugin' });
  await removal.waitFor();
  await review('Active');
  const [removed] = await Promise.all([
    last.observed('DELETE', selected), removal.getByRole('button', { name: 'Uninstall', exact: true }).click(),
  ]);
  assert.equal(removed.status(), 204);
  await review('Removed');
  await activity('PluginUninstalled', name + ' was uninstalled');
  const received = await notices(page, 4);
  assert.deepEqual(received.map(notice => notice.MessageType), [
    'PackageInstalling', 'PackageInstallationCompleted', 'PackageInstalling', 'PackageUninstalled',
  ]);
  assert.deepEqual(received.map(notice => notice.Data.Guid ?? notice.Data.Id), Array(4).fill(pluginId));
  assert.equal(received[3]!.Data.Status, 'Deleted');
  assert.equal(received[3]!.Data.Version, release);
  assert.deepEqual(await notices(guest.page, 0), []);
  const { page: manager } = await signIn(fixture.username, fixture.password, fixture.userId, true);
  await manager.goto(repositories);
  const row = manager.locator('#repositories li').filter({ hasText: feed.Name });
  await row.getByText(feed.Url, { exact: true }).waitFor();
  const remove = row.getByRole('button', { name: 'Remove', exact: true });
  const prompt = manager.locator('[role="dialog"],[role="alertdialog"]').filter({ hasText: 'Delete repository?' });
  await remove.click();
  await prompt.getByRole('button', { name: 'Cancel', exact: true }).click();
  await prompt.waitFor({ state: 'hidden' });
  assert.deepEqual(await readRepositories(), [archived, feed]);
  await remove.click();
  const [deleted] = await Promise.all([
    responsesOn(manager)('POST', '/Repositories'), prompt.getByRole('button', { name: 'Delete', exact: true }).click(),
  ]);
  assert.equal(deleted.status(), 204);
  assert.deepEqual(deleted.request().postDataJSON(), [archived]);
  await row.waitFor({ state: 'hidden' });
  await manager.locator('#repositories').getByText(archived.Name, { exact: true }).waitFor();
  assert.deepEqual(await readRepositories(), [archived]);
  const after = await fixture.administratorRequest('/Packages');
  assert.equal(after.status, 200);
  const remaining: typeof packages = await after.json();
  assert.ok(!remaining.some(pkg => pkg.guid === pluginId));
  check({ pluginId, version, release });
});
