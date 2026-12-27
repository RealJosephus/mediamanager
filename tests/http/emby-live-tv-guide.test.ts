import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sectionItems } from '../../src/http/emby-section-items.js';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { createPostgresTestDatabase, dropPostgresTestDatabase } from '../database/postgres-fixture.ts';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { requireFixture } from '../helpers/required-fixture.ts';
import { createTestRuntime } from '../helpers/runtime.ts';

export const requiredValidationServices = ['postgres'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001', { enabled: Boolean(process.env.MEDIAMANAGER_TEST_POSTGRES) });
interface Channel { Id: string; Name: string; Number: string; UserData?: unknown; CurrentProgram?: unknown }
interface Program { Id: string; ChannelId: string; Name: string; StartDate: string; EndDate: string; UserData?: unknown; Overview?: string;
  IsNew?: boolean; IsRepeat?: boolean; IsPremiere?: boolean }
interface Guide { Items: { Channel: Channel; Programs: Program[] }[]; TotalRecordCount: number }

// Native envelope and restricted-user captures 51871506246 and 51871506392.
// Exercise the actual guide, not just the native reference's empty tuner result.
test('Emby guide groups visible XMLTV programs by paged M3U channel and keeps Jellyfin policies distinct', {
  skip: !process.env.MEDIAMANAGER_TEST_POSTGRES, timeout: 180000,
}, async t => discovery.run(async () => {
  const temp = await realpath(os.tmpdir()), home = await mkdtemp(path.join(temp, 'mm-emby-epg-'));
  let runtime: Awaited<ReturnType<typeof createTestRuntime>> | undefined;
  const database = await createPostgresTestDatabase(null, 'emby_epg');
  t.after(async () => {
    try { await runtime?.close(); }
    finally {
      try { await dropPostgresTestDatabase(database); }
      finally {
        assert.equal(path.dirname(home), temp);
        assert.ok(path.basename(home).startsWith('mm-emby-epg-'));
        await rm(home, { recursive: true, force: true });
      }
    }
  });
  const cache = path.join(home, 'cache'), playlist = path.join(home, 'channels.m3u'), guide = path.join(home, 'guide.xml');
  await mkdir(cache);
  await writeFile(path.join(cache, 'sd-countries.json'), '{"Controlled":[]}\n');
  const channels = [['2', 'Zinc'], ['10', 'Arrow'], ['11', 'Harbour']];
  await writeFile(playlist, '#EXTM3U\n' + channels.map(([id, name]) =>
    `#EXTINF:-1 tvg-id="c${id}" tvg-chno="${id}",${name}\nhttp://127.0.0.1:1/${id}.ts\n`).join(''));
  const now = Math.floor(Date.now() / 1000) * 1000;
  const date = (minutes: number) => new Date(now + minutes * 60000).toISOString();
  const stamp = (minutes: number) => date(minutes).replace(/\D/gu, '').slice(0, 14) + ' +0000';
  const program = (id: number, start: number, title: string, category: string, flags: string) =>
    `<programme channel="c${id}" start="${stamp(start)}" stop="${stamp(start + 60)}">` +
    `<title>${title}</title><desc>About ${title}</desc><category>${category}</category>${flags}</programme>`;
  await writeFile(guide, '<tv>' + channels.map(([id, name]) => `<channel id="c${id}"><display-name>${name}</display-name></channel>`).join('')
    + program(2, 30, 'Later', 'kids', '<episode-num system="xmltv_ns">0.1.</episode-num><new/>')
    + program(2, -30, 'Early', 'kids', '<episode-num system="xmltv_ns">0.0.</episode-num><previously-shown/>')
    + program(10, -10, 'Scores', 'sports', '<premiere>Opening</premiere>') + '</tv>');
  runtime = await createTestRuntime({ database, programDataPath: home, configurationDirectoryPath: path.join(home, 'config'),
    serverId: randomUUID().replaceAll('-', ''), configuration: { IsStartupWizardCompleted: true } });
  const password = randomUUID();
  const admin = await runtime.users.createUser({ Name: 'Guide manager', Password: password });
  const reader = await runtime.users.createUser({ Name: 'Guide viewer', Password: password });
  const policy = async (id: string) => requireFixture(await runtime!.users.getUser(id), 'Guide user').Policy;
  await runtime.users.updatePolicy(admin.Id, { ...await policy(admin.Id), IsAdministrator: true });
  await runtime.users.updatePolicy(reader.Id, { ...await policy(reader.Id), IsAdministrator: false, EnableLiveTvAccess: true });
  const login = async (user: typeof reader) => (await runtime!.authentication.login({ Username: user.Name, Pw: password },
    { Client: 'Emby Web', Device: 'Browser', Version: '1', DeviceId: user.Id })).AccessToken;
  const owner = await login(admin), viewer = await login(reader);
  const origin = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http')!.port;
  const request = (route: string, { token = viewer, body, emby = true, post = false }:
    { token?: string; body?: object; emby?: boolean; post?: boolean } = {}) =>
    fetch(origin + (emby ? '/emby' : '') + (route.startsWith('/') ? route : '/LiveTv/' + route), {
      method: body || post ? 'POST' : 'GET', signal: t.signal,
      headers: { Authorization: (emby ? 'Emby Client="Emby Web"' : 'MediaBrowser Client="Jellyfin Web"') + (token ? ', Token="' + token + '"' : ''),
        ...(body && !(body instanceof URLSearchParams) && { 'Content-Type': 'application/json' }) },
      body: body instanceof URLSearchParams ? body : body && JSON.stringify(body),
    });
  const json = async (route: string, options?: Parameters<typeof request>[1]) => {
    const response = await request(route, options), text = await response.text();
    assert.equal(response.status, 200, route + ' ' + text.slice(0, 500));
    return JSON.parse(text);
  };
  const provider = await json('ListingProviders?ValidateListings=true', { token: owner,
    body: { Type: 'xmltv', Path: guide, EnableAllTuners: true, KidsCategories: ['kids'], SportsCategories: ['sports'] } });
  await json('TunerHosts', { token: owner, body: { Type: 'm3u', Url: playlist } });
  const deadline = Date.now() + 60000;
  for (;;) {
    const task = await runtime.tasks.get(refreshGuideTaskId);
    if (task?.State === 'Idle' && task.LastExecutionResult?.Status === 'Completed'
      && (await json('Programs', { emby: false })).Items.length === 3) break;
    assert.ok(Date.now() < deadline, JSON.stringify(task?.LastExecutionResult));
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  for (const route of ['EPG', 'Folder', 'ChannelTags', 'ChannelTags/Prefixes']) {
    assert.equal((await request(route, { token: '' })).status, 401);
    assert.equal((await request(route, { emby: false })).status, 404);
  }
  const folder = await json('Folder');
  assert.equal(folder.Type, 'UserView'); assert.equal(folder.CollectionType, 'livetv');
  assert.deepEqual(folder.Subviews, ['tags', 'folders']); assert.equal(folder.IsFolder, true);
  const params = 'EnableUserData=false&Fields=PrimaryImageAspectRatio&ProgramFields=Overview,IsHD,Width&AddCurrentProgram=false'
    + '&EnableImageTypes=Primary&MinEndDate=' + date(0) + '&MaxStartDate=' + date(120);
  const read = (suffix = ''): Promise<Guide> => json('EPG?' + params + suffix);
  const page = await read('&SortBy=DefaultChannelOrder&Limit=2');
  assert.deepEqual(Object.keys(page).sort(), ['Items', 'TotalRecordCount']);
  assert.equal(page.TotalRecordCount, 3);
  assert.deepEqual(page.Items.map(row => row.Channel.Name), ['Zinc', 'Arrow']);
  const [first, second] = page.Items;
  assert.deepEqual(first.Programs.map(item => item.Name), ['Early', 'Later']);
  assert.equal(first.Programs[0].Overview, 'About Early');
  assert.equal(first.Programs[0].IsRepeat, true);
  assert.equal(first.Programs[0].IsNew, undefined);
  assert.equal(first.Programs[1].IsNew, true);
  assert.deepEqual(second.Programs.map(item => item.Name), ['Scores']);
  assert.equal(second.Programs[0].IsPremiere, true);
  const onNow = '/Users/' + reader.Id + '/Sections/onnow/Items?Limit=10&EnableUserData=false';
  const broadcasting = await json(onNow);
  assert.equal(broadcasting.TotalRecordCount, 2);
  assert.deepEqual(broadcasting.Items.map((item: Program) => item.Name).sort(), ['Early', 'Scores']);
  for (const program of broadcasting.Items) assert.equal(program.UserData, undefined);
  const user = requireFixture(await runtime.users.getUser(reader.Id), 'viewer');
  const noDvr = { library: runtime.library };
  assert.deepEqual(await sectionItems(noDvr, user, { SectionType: 'activerecordings' }, new URLSearchParams(), t.signal),
    { Items: [], TotalRecordCount: 0 });
  const shelf = '/Users/' + reader.Id + '/Items?IncludeItemTypes=Program&HasAired=false&Recursive=true'
    + '&Fields=PrimaryImageAspectRatio,ChannelImageIfNoImage&GroupProgramsBySeries=true&SortBy=StartDate,SortName';
  const premieres = await json(shelf + '&IsNewOrPremiere=true');
  assert.deepEqual(premieres.Items.map((item: Program) => item.Name), ['Scores', 'Later']);
  assert.equal(premieres.Items[1].IsNew, true);
  assert.equal(premieres.Items[1].ChannelName, 'Zinc');
  const series = await json(shelf + '&IsNewOrPremiere=true&IsSeries=true&Limit=1');
  assert.deepEqual(series.Items.map((item: Program) => item.Name), ['Later']);
  assert.equal(series.TotalRecordCount, 1);
  const repeats = await json(shelf + '&IsNewOrPremiere=false');
  assert.deepEqual(repeats.Items.map((item: Program) => item.Name), ['Early']);
  const search = (type: string, term: string, extra = '') => json('/Items?Recursive=true&UserId=' + reader.Id
    + '&IncludeItemTypes=' + type + '&SearchTerm=' + term + '&Fields=ChannelInfo,Overview' + extra, { emby: false });
  const future = await search('LiveTvProgram', 'lat');
  assert.equal(future.TotalRecordCount, 1);
  assert.equal(future.Items[0].Id, first.Programs[1].Id);
  assert.equal(future.Items[0].Type, 'Program');
  assert.equal(future.Items[0].ChannelName, 'Zinc');
  assert.equal(future.Items[0].ChannelId, first.Channel.Id);
  assert.equal((await search('TvProgram', 'lat', '&IsKids=true')).TotalRecordCount, 1);
  assert.equal((await search('LiveTvProgram', 'lat', '&IsKids=false')).TotalRecordCount, 0);
  const explicit = await search('LiveTvProgram,Movie', 'lat', '&ExcludeItemTypes=TvProgram');
  assert.deepEqual(explicit.Items.map((item: Program) => item.Id), [first.Programs[1].Id]);
  assert.equal(explicit.TotalRecordCount, 1);
  const stations = await search('TvChannel', 'zin');
  assert.equal(stations.TotalRecordCount, 1);
  assert.equal(stations.Items[0].Id, first.Channel.Id);
  assert.equal(stations.Items[0].Type, 'TvChannel');
  const checkMixed = async (visible: boolean) => {
    for (const [term, type, id] of [['zin', 'TvChannel', first.Channel.Id], ['lat', 'TvProgram', first.Programs[1].Id]]) {
      const expected = visible ? [id] : [];
      const items = await json('/Users/' + reader.Id + '/Items?Recursive=true&Limit=1&SearchTerm=' + term
        + '&ExcludeItemTypes=Season,Episode', { emby: false });
      assert.deepEqual(items.Items.map((item: Channel) => item.Id), expected);
      assert.equal(items.TotalRecordCount, expected.length);
      const filtered = await json('/Users/' + reader.Id + '/Items?Recursive=true&Limit=1&SearchTerm=' + term
        + '&ExcludeItemTypes=' + type, { emby: false });
      assert.deepEqual(filtered.Items, []);
      assert.equal(filtered.TotalRecordCount, 0);
      const hints = await json('/Search/Hints?SearchTerm=' + term + '&IncludeItemTypes=' + type + '&Limit=1', { emby: false });
      // LiveTvProgram sets IsVirtualItem. SqlSearchProvider excludes virtual
      // items, and SearchManager returns immediately on an empty candidate set.
      // The Items endpoint above also has the repository search fallback.
      const suggestions = type === 'TvChannel' ? expected : [];
      assert.deepEqual(hints.SearchHints.map((item: Channel) => item.Id), suggestions, type + ' search hints');
      assert.equal(hints.TotalRecordCount, suggestions.length);
    }
  };
  await checkMixed(true);
  const labels = await json('ChannelTags?SortBy=SortName&Limit=1');
  assert.equal(labels.TotalRecordCount, 1);
  assert.equal(labels.Items[0].Name, 'Kids');
  assert.deepEqual(await json('ChannelTags/Prefixes'), [{ Name: 'K' }]);
  assert.deepEqual(await json('ChannelTags/Prefixes?SearchTerm=missing'), []);
  assert.equal((await json('ChannelTags?SearchTerm=missing')).Items.length, 0);
  assert.equal((await request('ChannelTags?TagIds=missing')).status, 500);
  assert.deepEqual((await read('&TagIds=' + labels.Items[0].Id)).Items.map(row => row.Channel.Name), ['Zinc']);
  for (const row of page.Items) {
    assert.equal(row.Channel.UserData, undefined); assert.equal(row.Channel.CurrentProgram, undefined);
    for (const item of row.Programs) {
      assert.equal(item.ChannelId, row.Channel.Id); assert.equal(item.UserData, undefined);
    }
  }
  const tail = await read('&StartIndex=2&Limit=1');
  assert.equal(tail.Items[0].Channel.Name, 'Harbour'); assert.deepEqual(tail.Items[0].Programs, []);
  assert.deepEqual(await read('&StartIndex=3&Limit=1'), { Items: [], TotalRecordCount: 3 });
  assert.equal((await read('&SortBy=SortName&Limit=1')).Items[0].Channel.Name, 'Arrow');
  assert.equal((await read('&IsKids=true')).TotalRecordCount, 1);
  assert.equal((await read('&IsKids=true&IsSports=true')).TotalRecordCount, 2);
  assert.equal((await read('&TagIds=' + randomUUID())).TotalRecordCount, 0);
  assert.equal((await request('EPG?TagIds=missing')).status, 500);
  assert.equal((await read('&UserId=' + admin.Id)).TotalRecordCount, 3);
  const scroll = { ChannelIds: [first, second].map(row => row.Channel.Id).join(','), SortBy: 'StartDate',
    Fields: 'IsHD,Width', EnableTotalRecordCount: false, EnableUserData: false, MinEndDate: date(31), MaxStartDate: date(70) };
  const next = await json('Programs', { body: scroll });
  assert.deepEqual(next.Items.map((item: Program) => item.Name), ['Scores', 'Later']);
  assert.equal((await request('Programs', { body: { ...scroll, UserId: admin.Id } })).status, 403);
  const later: Guide = await json('EPG?MinEndDate=' + date(51) + '&MaxStartDate=' + date(80));
  assert.deepEqual(later.Items.map(row => row.Programs.map(item => item.Name)), [['Later'], [], []]);
  const manage = 'Manage/Channels';
  const inventory = (suffix = '') => json(manage + suffix, { token: owner });
  assert.equal((await request(manage, { token: '' })).status, 401);
  assert.equal((await request(manage)).status, 403);
  assert.equal((await request(manage, { token: owner, emby: false })).status, 404);
  const initial = await inventory('?SortBy=DefaultChannelOrder');
  assert.equal(initial.TotalRecordCount, 3);
  assert.deepEqual(initial.Items.map((item: Channel) => item.Name), ['Zinc', 'Arrow', 'Harbour']);
  const [zinc, arrow, harbour] = initial.Items;
  assert.equal(zinc.Type, 'ChannelManagementInfo');
  assert.equal(zinc.Id, first.Channel.Id);
  assert.ok(zinc.ManagementId && zinc.ManagementId !== zinc.Id);
  assert.equal(zinc.ListingsProviderId, provider.Id);
  assert.equal(zinc.ListingsChannelId, 'c2');
  assert.equal(zinc.Disabled, false);
  assert.equal(zinc.CanMoveUp, false);
  assert.equal(harbour.CanMoveDown, false);
  assert.equal((await inventory('?ChannelMappingStatus=AutoMapped&StartIndex=1&Limit=1')).Items[0].Id, arrow.Id);
  assert.deepEqual(await inventory('?StartIndex=9'), { Items: [], TotalRecordCount: 3 });
  assert.equal((await inventory('?SearchTerm=ARR')).TotalRecordCount, 1);
  assert.ok(!JSON.stringify(initial).includes('127.0.0.1'));
  const editRoute = '/Users/' + admin.Id + '/Items/' + zinc.Id;
  assert.equal((await json(editRoute, { token: owner })).ManagementId, undefined);
  const editable = await json(editRoute + '?Fields=ChannelMappingInfo', { token: owner });
  assert.equal(editable.ManagementId, zinc.ManagementId);
  assert.equal(editable.ListingsChannelId, zinc.ListingsChannelId);
  assert.equal((await json('/Users/' + reader.Id + '/Items/' + zinc.Id + '?Fields=ChannelMappingInfo')).ManagementId, undefined);
  const choices = await json('ListingProviders?ChannelId=' + zinc.Id, { token: owner });
  assert.deepEqual(choices.map((row: Channel) => row.Id), [provider.Id]);
  assert.equal(choices[0].Path, undefined);
  const change = (item: { Id: string; ManagementId: string }, action: string, query: string) =>
    manage + '/' + item.Id + '/' + action + '?ManagementId=' + item.ManagementId + '&' + query;
  const move = (position: number) => request(change(harbour, 'SortIndex', 'NewIndex=' + position), { token: owner, post: true });
  assert.equal((await move(3)).status, 400);
  assert.equal((await move(0)).status, 204);
  assert.deepEqual((await inventory()).Items.map((item: Channel) => item.Name), ['Harbour', 'Zinc', 'Arrow']);
  assert.equal((await read('&Limit=1')).Items[0].Channel.Id, harbour.Id);
  assert.equal((await read('&SortBy=ChannelNumber&Limit=1')).Items[0].Channel.Id, zinc.Id);
  const disable = change(zinc, 'Disabled', 'Disabled=true');
  assert.equal((await request(disable, { post: true })).status, 403);
  assert.equal((await request(disable.replace(zinc.ManagementId, arrow.ManagementId), { post: true, token: owner })).status, 409);
  assert.equal((await json(disable, { token: owner, post: true })).Disabled, true);
  assert.equal((await inventory()).Items[1].Disabled, true);
  assert.equal((await read('&StartIndex=1&Limit=1')).Items[0].Channel.Id, arrow.Id);
  assert.equal((await json('Channels', { emby: false })).TotalRecordCount, 2);
  await checkMixed(false);
  assert.equal((await search('LiveTvProgram', 'lat')).TotalRecordCount, 0);
  assert.equal((await search('TvChannel', 'zin')).TotalRecordCount, 0);
  assert.equal((await request(editRoute, { token: owner })).status, 404);
  assert.equal((await request('Programs/' + first.Programs[0].Id)).status, 404);
  assert.deepEqual((await json('Programs')).Items.map((item: Program) => item.Name), ['Scores']);
  assert.equal((await json(shelf + '&IsNewOrPremiere=false')).TotalRecordCount, 0);
  assert.equal((await json('ChannelTags')).TotalRecordCount, 0);
  assert.deepEqual(await json('ChannelTags/Prefixes'), []);
  assert.deepEqual((await json('Folder')).Subviews, ['folders']);
  const mapping = (providerId: string, providerChannelId: string, token = owner) =>
    request('ChannelMappings', { token, body: new URLSearchParams({ providerId, tunerChannelId: zinc.ManagementId, providerChannelId }) });
  assert.equal((await mapping(provider.Id, 'c10')).status, 409);
  assert.equal((await json(change(zinc, 'Disabled', 'Disabled=false'), { token: owner, post: true })).Disabled, false);
  assert.equal((await mapping(provider.Id, 'c10', viewer)).status, 403);
  assert.equal((await mapping(provider.Id, 'missing')).status, 404);
  async function remap(id: string, channel: string, status: string, expected: string[]) {
    const response = await mapping(id, channel);
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 360));
    assert.equal(JSON.parse(text).ChannelMappingStatus, status);
    const until = Date.now() + 30000;
    for (;;) {
      const task = await runtime!.tasks.get(refreshGuideTaskId);
      const guide = await read();
      const names = guide.Items.find(row => row.Channel.Id === zinc.Id)?.Programs.map(item => item.Name);
      if (task?.State === 'Idle' && task.LastExecutionResult?.Status === 'Completed' && JSON.stringify(names) === JSON.stringify(expected)) break;
      assert.ok(Date.now() < until, JSON.stringify({ status, names, expected, task: task?.LastExecutionResult }));
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    assert.ok((await inventory('?ChannelMappingStatus=' + status)).Items.some((item: Channel) => item.Id === zinc.Id));
  }
  await remap(provider.Id, 'c10', 'ManuallyMapped', ['Scores']);
  await remap(provider.Id, 'c10', 'ManuallyMapped', ['Scores']);
  await remap('none', 'c10', 'Unmapped', []);
  await remap('', '', 'AutoMapped', ['Early', 'Later']);
  assert.equal((await inventory()).Items[0].Id, harbour.Id);
  assert.equal((await move(2)).status, 204);
  assert.equal((await read()).Items[0].Channel.Id, zinc.Id);
  await runtime.users.updatePolicy(reader.Id, { ...await policy(reader.Id), EnableLiveTvAccess: false });
  assert.deepEqual(await json('ChannelTags/Prefixes'), []);
  assert.equal((await json('Folder')).Id, folder.Id);
  assert.deepEqual((await json('Folder')).Subviews, ['folders']);
  assert.ok(!(await json('Info')).EnabledUsers.includes(reader.Id));
  await checkMixed(false);
  assert.equal((await search('LiveTvProgram', 'lat')).TotalRecordCount, 0);
  assert.equal((await search('TvChannel', 'zin')).TotalRecordCount, 0);
  for (const route of ['EPG', 'Channels', 'ChannelTags', 'Programs', shelf + '&IsNewOrPremiere=true', onNow])
    assert.deepEqual(await json(route), { Items: [], TotalRecordCount: 0 });
  assert.deepEqual(await json('Programs', { body: scroll }), { Items: [], TotalRecordCount: 0 });
  for (const route of ['Info', 'Channels', 'Programs']) assert.equal((await request(route, { emby: false })).status, 403);
}, { signal: t.signal }));
