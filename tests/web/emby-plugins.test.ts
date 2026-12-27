import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

test('Emby Web discovers and confirms a server package, then removes it from My Plugins', { timeout: 240000 }, async t => {
  const repository = await mkdtemp(path.join(tmpdir(), 'emby-web-repository-'));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const directory = path.join(repository, 'harbour-reader');
  await mkdir(directory);
  const name = 'HarbourReader', version = '1.2.3', settings = 'HarbourReaderSettings';
  await writeFile(path.join(directory, 'package.json'), JSON.stringify({
    name: '@example/harbour-reader', version, type: 'module', description: 'Harbour reading lists',
    mediamanager: { id: 'harbour-reader', name, entry: 'index.js', category: 'General', changelog: 'Add lists' },
  }));
  await writeFile(path.join(directory, 'index.js'), `export async function activate(context) {
    await context.register('configurationPage', {
      name: '${settings}', displayName: 'Harbour lists', isMainConfigPage: true,
      content: '<div data-role="page" data-plugin="' + context.guid + '">Harbour lists</div>'
    });
  }`);
  const { fixture, page, settled, progress, reply, administratorRequest, inspectOnFailure, check } =
    await embyDashboard(t, { hasTouch: false });
  inspectOnFailure(async () => {
    t.diagnostic(JSON.stringify({ controls: await page.locator('.btnOption:visible, .actionSheetMenuItem:visible, ' +
      '.btnInstall:visible, .pluginName:visible, .selectVersion:visible, .developer:visible').allTextContents(),
    cards: await page.locator('.card:visible, .listItem:visible').filter({ hasText: name }).count(),
    rows: await page.locator('.verticalSection:visible').evaluateAll(rows => rows.map(row => ({
      title: row.querySelector('.sectionTitle')?.textContent,
      titles: Array.from(row.querySelectorAll('.card')).map(node => node.textContent?.trim().slice(0, 60)),
      forward: row.querySelector('.scrollbuttoncontainer-forwards')?.className,
    }))) }));
  });
  const navigate = async (tab: string) => {
    const url = new URL(page.url());
    url.hash = '!/plugins?tab=' + tab + '&serverId=' + fixture.source.serverId;
    await page.goto(url.href);
  };
  const record = () => fixture.application.plugins.list().find(item => item.id === 'harbour-reader');
  const ok = page.locator('.btnOption[data-id="ok"]:visible');
  progress.phase = 'publish catalog';
  const repositoryUrl = pathToFileURL(repository).href;
  const save = await administratorRequest('/Repositories', { method: 'POST',
    body: [{ Name: 'Harbour', Url: repositoryUrl, Enabled: true }] });
  assert.equal(save.status, 204);
  await settled();
  progress.phase = 'browse server catalog';
  const [inventory] = await Promise.all([reply('/Packages'), navigate('catalog')]);
  assert.equal(inventory.status(), 200);
  const packages: Array<{ name: string; guid: string; targetSystem: string;
    versions: Array<{ versionStr: string; classification: string; repositoryUrl: string }> }> = await inventory.json();
  const matches = packages.filter(pkg => pkg.name === name && pkg.versions.some(release =>
    release.versionStr === version && release.classification === 'Release' && release.repositoryUrl === repositoryUrl));
  assert.equal(matches.length, 1);
  const pkg = matches[0]!;
  assert.equal(pkg.targetSystem, 'Server');
  const card = page.locator('.card:visible').filter({ hasText: name }).first();
  // The hosted catalog virtualizes rows. Browse the category with the same
  // forward button as a user when the package is outside its initial window.
  await page.locator('.card:visible').first().waitFor();
  await settled();
  if (!await card.isVisible()) {
    const category = page.locator('.verticalSection:visible').filter({
      has: page.locator('.sectionTitle').filter({ hasText: /^General$/iu }),
    }).first();
    const forward = category.locator('.scrollbuttoncontainer-forwards button:visible').first();
    await category.scrollIntoViewIfNeeded();
    for (let i = 0; i < packages.length && !await card.isVisible(); i++) {
      await category.hover();
      if (!await forward.isVisible()) break;
      await forward.click();
      await settled();
    }
  }
  await card.waitFor();
  await settled();
  progress.phase = 'inspect release';
  const [detail] = await Promise.all([reply('/Packages/' + name), card.click()]);
  assert.equal(detail.status(), 200);
  assert.equal((await detail.json()).guid, pkg.guid);
  const form = page.locator('.addPluginForm:visible');
  await form.locator('.btnInstall:visible').waitFor();
  assert.equal(await form.locator('.selectVersion').inputValue(), version + '|Release');
  progress.phase = 'confirm third party installation';
  await form.locator('.btnInstall').click();
  await page.locator('.btnOption[data-id="cancel"]:visible').waitFor();
  assert.equal(record(), undefined);
  const [install] = await Promise.all([reply('/Packages/Installed/' + name, 'POST'), ok.click()]);
  assert.equal(install.status(), 204);
  const selected = new URL(install.url()).searchParams;
  assert.equal(selected.get('version'), version);
  assert.equal(selected.get('AssemblyGuid'), pkg.guid);
  assert.equal(selected.get('updateClass'), 'Release');
  assert.equal(record()?.installed, true);
  assert.equal(record()?.enabled, true);
  assert.deepEqual(record()?.extensions, ['configurationPage']);
  await ok.click();
  await settled();
  progress.phase = 'check installed plugin and its active configuration page';
  const [installed, pages] = await Promise.all([
    reply('/Plugins'), reply('/web/ConfigurationPages'), navigate('installedplugins'),
  ]);
  assert.equal(installed.status(), 200);
  assert.equal(pages.status(), 200);
  assert.ok((await installed.json()).some((row: { Id: string; Version: string }) =>
    row.Id === pkg.guid && row.Version === version));
  assert.ok((await pages.json()).some((row: { PluginId: string; Name: string }) =>
    row.PluginId === pkg.guid && row.Name === settings));
  const plugin = page.locator('.card:visible, .listItem:visible').filter({ hasText: name }).first();
  await plugin.waitFor();
  await settled();
  progress.phase = 'uninstall through plugin menu';
  await plugin.click({ button: 'right' });
  await page.getByText('Uninstall', { exact: true }).filter({ visible: true }).first().click();
  const [remove, refreshed] = await Promise.all([reply('/Plugins/' + pkg.guid + '/Delete', 'POST'), reply('/Plugins'), ok.click()]);
  assert.equal(remove.status(), 204);
  assert.equal(refreshed.status(), 200);
  assert.equal((await refreshed.json()).some((row: { Id: string }) => row.Id === pkg.guid), false);
  await plugin.waitFor({ state: 'hidden' });
  // The host retains the id and configuration for reinstallation, without an
  // executable package, admitted entries or a visible configuration page.
  const removed = record();
  assert.ok(removed);
  assert.equal(removed.installed, false);
  assert.equal(removed.enabled, false);
  assert.equal(removed.version, null);
  assert.equal(removed.digest, null);
  assert.deepEqual(removed.extensions, []);
  const remaining = await administratorRequest('/web/ConfigurationPages');
  assert.equal(remaining.status, 200);
  assert.equal((await remaining.json()).some((row: { PluginId: string }) => row.PluginId === pkg.guid), false);
  await settled();
  await check();
});
