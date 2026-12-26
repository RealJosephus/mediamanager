import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web scans a single library and replaces its metadata from changed local files', {
  timeout: 180000,
}, async t => {
  let phase = 'prepare';
  const modes: string[] = [], globalScans: string[] = [];
  t.after(() => t.diagnostic(JSON.stringify({ phase, modes })));
  const { fixture, client, page, check } = await administrator(t, undefined, true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === fixture.origin && request.method() === 'POST'
      && (url.pathname === '/Library/Refresh' || url.pathname.startsWith('/ScheduledTasks/Running/'))) globalScans.push(url.pathname);
  });
  const media = fixture.media;
  assert.ok(media?.item?.Path);
  const movies = async () => {
    const response = await fixture.administratorRequest('/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Overview,Path');
    assert.equal(response.status, 200);
    return (await response.json()).Items as Array<{ Id: string; Name: string; Path: string; Overview?: string }>;
  };
  phase = 'open libraries';
  const [list] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && url.pathname === '/Library/VirtualFolders' && response.request().method() === 'GET';
    }),
    page.goto(client.origin + '/index.html#/dashboard/libraries'),
  ]);
  assert.equal(list.status(), 200);
  const folders: Array<{ ItemId: string; Name: string; Locations: string[]; LibraryOptions: { EnableRealtimeMonitor: boolean } }> = await list.json();
  const folder = folders.find(row => row.Name === media.libraryName);
  assert.ok(folder?.ItemId);
  const root = path.dirname(path.dirname(media.item.Path));
  assert.deepEqual(folder.Locations, [root]);
  assert.equal(folder.LibraryOptions.EnableRealtimeMonitor, false);
  const directory = path.join(root, 'Island crossing (2023)');
  const filename = path.join(directory, 'Island crossing (2023).mp4');
  const describeMovie = (plot: string) => writeFile(path.join(directory, 'movie.nfo'),
    '<movie><title>Island crossing</title><year>2023</year><plot>' + plot + '</plot><runtime>2</runtime></movie>');
  await mkdir(directory);
  await copyFile(media.item.Path, filename);
  await describeMovie('First cut');
  assert.deepEqual((await movies()).map(row => row.Id), [media.item.Id]);

  const library = page.locator('.MuiCardContent-root').filter({ has: page.getByText(folder.Name, { exact: true }) });
  const refresh = async (mode: 'scan' | 'all') => {
    phase = 'open ' + mode;
    await library.getByRole('button').click();
    await page.getByRole('menuitem', { name: 'Scan library' }).click();
    const selection = page.locator('#selectMetadataRefreshMode:visible');
    await selection.waitFor();
    assert.equal(await selection.inputValue(), 'scan');
    if (mode === 'all') await selection.selectOption('all');
    phase = 'submit ' + mode;
    const [submitted] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === fixture.origin && response.request().method() === 'POST'
          && url.pathname === '/Items/' + folder.ItemId + '/Refresh';
      }),
      page.locator('form').filter({ has: selection }).locator('button[type=submit]').click(),
    ]);
    assert.equal(submitted.status(), 204);
    const params = new URL(submitted.url()).searchParams;
    assert.equal(params.get('Recursive'), 'true');
    for (const key of ['MetadataRefreshMode', 'ImageRefreshMode']) {
      assert.equal(params.get(key), mode === 'all' ? 'FullRefresh' : 'Default');
    }
    assert.equal(params.get('ReplaceAllMetadata'), String(mode === 'all'));
    modes.push(mode);
    await fixture.application.metadata!.drain();
    await selection.waitFor({ state: 'hidden' });
    const items = await movies();
    assert.equal(items.length, 2);
    assert.equal(items.find(row => row.Id === media.item!.Id)?.Name, media.name);
    const discovered = items.find(row => row.Path === filename);
    assert.ok(discovered);
    assert.equal(discovered.Name, 'Island crossing');
    return discovered;
  };
  const added = await refresh('scan');
  assert.equal(added.Overview, 'First cut');
  await describeMovie('Restored edition with an alternate ending');
  const updated = await refresh('all');
  assert.equal(updated.Id, added.Id);
  assert.equal(updated.Overview, 'Restored edition with an alternate ending');
  assert.deepEqual(globalScans, []);
  check({ modes });
});
