import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { refreshGuideTaskId } from '../../src/tasks/refresh-guide-task.js';
import { declareFileTestResource } from '../helpers/file-test-resource.ts';
import { administrator, selectDashboardFile } from './fixtures/dashboard/administrator.mts';
import { prepareOriginal, serveOriginal, until } from './fixtures/live-tv/scenario.mts';

export const requiredValidationServices = ['postgres', 'currentNativeSqlite', 'jellyfinWeb', 'browser'];
const discovery = declareFileTestResource('hdhomerun-discovery-65001');

test('Jellyfin Web adds a file-backed M3U tuner, limits an XMLTV guide to it and publishes a current program',
  { timeout: 240000 }, t => discovery.run(async () => {
    let phase = 'prepare';
    const calls: string[] = [];
    t.after(() => t.diagnostic(JSON.stringify({ phase, calls })));
    const media = await prepareOriginal({}, { signal: t.signal });
    t.after(() => media.close());
    const upstream = await serveOriginal(media.bytes, []);
    t.after(() => upstream.close());
    const { fixture, client, page, userRequest, waitForQueryExpiry, check } = await administrator(t, undefined, 'books');
    assert.ok(fixture.media?.filename);
    const root = path.dirname(fixture.media.filename), folder = 'TV & radio';
    const playlist = 'Local channels.m3u', listings = 'Current guide.xml';
    const playlistPath = path.join(root, folder, playlist), listingsPath = path.join(root, folder, listings);
    const { origin } = fixture;
    const cache = fixture.application.liveStreamProbe?.cachePath;
    assert.ok(cache);
    await mkdir(cache, { recursive: true });
    await writeFile(path.join(cache, 'sd-countries.json'), '{"Controlled":[]}\n');
    await mkdir(path.join(root, folder));
    const input = await fetch(upstream.origin + '/channels.m3u', { signal: t.signal });
    assert.equal(input.status, 200);
    await writeFile(playlistPath, new Uint8Array(await input.arrayBuffer()));
    const now = Math.floor(Date.now() / 1000) * 1000;
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/\D/gu, '').slice(0, 14) + ' +0000';
    const start = now - 900000, end = now + 2700000;
    await writeFile(listingsPath, '<tv><channel id="web-original"><display-name>' + upstream.name + '</display-name></channel>' +
      '<programme channel="web-original" start="' + stamp(start) + '" stop="' + stamp(end) + '">' +
      '<title>Ocean &amp; sky</title><category>Bulletin</category></programme></tv>');
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === origin && /^\/(?:Environment\/|LiveTv\/|System\/Configuration\/livetv)/iu.test(url.pathname)) {
        calls.push(response.request().method() + ' ' + url.pathname + ' ' + response.status());
      }
    });
    const read = async (endpoint: string) => {
      const response = await userRequest(endpoint);
      assert.equal(response.status, 200);
      return response.json();
    };
    const dashboard = page.locator('#liveTvStatusPage:visible');
    async function save(editor: ReturnType<typeof page.locator>, endpoint: string) {
      const [response] = await Promise.all([page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && url.pathname === endpoint && item.request().method() === 'POST';
      }), editor.locator('button[type="submit"]:visible').click()]);
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.ok(result.Id);
      await dashboard.waitFor();
      return { result, request: response.request().postDataJSON(), url: new URL(response.url()) };
    }
    const refreshed = async () => {
      const task = await fixture.application.tasks.get(refreshGuideTaskId);
      if (task?.State !== 'Idle') return false;
      assert.notEqual(task.LastExecutionResult?.Status, 'Failed');
      return task.LastExecutionResult?.Status === 'Completed';
    };

    phase = 'add the tuner';
    await page.goto(client.origin + '/index.html#/dashboard/livetv');
    await dashboard.getByRole('link', { name: 'Add Tuner Device', exact: true }).click();
    const tuner = page.locator('#liveTvTunerPage:visible');
    await tuner.locator('.selectType').selectOption('m3u');
    await selectDashboardFile(page, origin, tuner.locator('.btnSelectPath'), tuner.locator('.txtDevicePath'), root, folder, playlist);
    await tuner.locator('.txtTunerCount').fill('3');
    await tuner.locator('.txtUserAgent').fill('GuideFixture/1.0');
    const created = await save(tuner, '/LiveTv/TunerHosts');
    assert.equal(created.request.TunerCount, '3');
    assert.equal(created.result.TunerCount, 3);
    assert.equal(created.result.Url, playlistPath);
    assert.equal(created.result.UserAgent, 'GuideFixture/1.0');
    phase = 'wait for the channel';
    const channel = await until(async () => {
      if (!await refreshed()) return;
      const channels = await read('/LiveTv/Channels?EnableImages=false');
      return channels.Items.find((entry: { Name: string }) => entry.Name === upstream.name);
    }, Boolean, 'submitted M3U channel');
    assert.ok(channel.Id);

    // The Web client restores fresh named configuration from IndexedDB across reloads.
    // Verify its own revalidation and the resulting tuner card without clearing browser state.
    phase = 'bind the guide to the tuner';
    const expiry = await waitForQueryExpiry();
    const [configuration] = await Promise.all([
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.origin === origin && url.pathname === '/System/Configuration/livetv' && item.request().method() === 'GET';
      }),
      page.reload(),
    ]);
    assert.equal(configuration.status(), 200);
    assert.equal((await configuration.json()).TunerHosts[0].Id, created.result.Id);
    await dashboard.getByText(playlistPath, { exact: true }).waitFor();
    await dashboard.getByRole('button', { name: 'Add Provider', exact: true }).click();
    await page.getByRole('menuitem', { name: 'XMLTV', exact: true }).click();
    const guide = page.locator('#liveTvGuideProviderPage:visible .xmltvForm');
    const choice = guide.locator('.chkTuner');
    await choice.waitFor({ state: 'attached' });
    assert.equal(await choice.getAttribute('data-id'), created.result.Id);
    await selectDashboardFile(page, origin, guide.locator('#btnSelectPath'), guide.locator('.txtPath'), root, folder, listings);
    const all = guide.locator('.chkAllTuners');
    if (await all.isChecked()) await all.locator('..').click();
    if (!await choice.isChecked()) await choice.locator('..').click();
    await guide.locator('.txtNews').fill('News|Bulletin');
    const added = await save(guide, '/LiveTv/ListingProviders');
    assert.equal(added.url.searchParams.get('ValidateListings'), 'true');
    assert.deepEqual(added.request.EnabledTuners, [created.result.Id]);
    const options = await read('/System/Configuration/livetv');
    assert.equal(options.TunerHosts.length, 1);
    assert.equal(options.TunerHosts[0].Id, created.result.Id);
    assert.equal(options.TunerHosts[0].TunerCount, 3);
    assert.equal(options.ListingProviders.length, 1);
    const [stored] = options.ListingProviders;
    assert.equal(stored.Id, added.result.Id);
    assert.equal(stored.Path, listingsPath);
    assert.equal(stored.EnableAllTuners, false);
    assert.deepEqual(stored.EnabledTuners, [created.result.Id]);
    assert.deepEqual(stored.NewsCategories, ['News', 'Bulletin']);

    phase = 'verify the airing program';
    const program = await until(async () => {
      if (!await refreshed()) return;
      const airing = await read('/LiveTv/Programs?ChannelIds=' + channel.Id + '&IsAiring=true&EnableImages=false');
      return airing.Items.find((item: { Name: string }) => item.Name === 'Ocean & sky');
    }, Boolean, 'current XMLTV program on the submitted channel');
    assert.equal(program.ChannelId, channel.Id);
    assert.equal(program.IsNews, true);
    assert.equal(Date.parse(program.StartDate), start);
    assert.equal(Date.parse(program.EndDate), end);
    phase = 'search the published guide in Jellyfin Web';
    await page.goto(client.origin + '/index.html#/search?collectionType=livetv');
    const search = page.locator('#searchPage:visible');
    const find = async (term: string, type: string, id: string) => {
      phase = 'search ' + type;
      const [result] = await Promise.all([
        page.waitForResponse(item => {
          const url = new URL(item.url());
          if (url.origin !== origin || url.pathname !== '/Items') return false;
          const params = new URLSearchParams(url.search.toLowerCase());
          return params.get('searchterm') === term.toLowerCase() && params.get('includeitemtypes') === type.toLowerCase()
            && (type !== 'LiveTvProgram' || params.get('isnews') === 'true');
        }),
        search.locator('#searchTextInput').fill(term),
      ]);
      assert.equal(result.status(), 200);
      assert.deepEqual((await result.json()).Items.map((item: { Id: string }) => item.Id), [id]);
      await search.locator('.searchResults .card[data-id="' + id + '"]').first().waitFor();
    };
    await find('Ocean', 'LiveTvProgram', program.Id);
    await find('Original', 'TvChannel', channel.Id);
    check({ expiry, host: created.result.Id, provider: stored.Id, channel: channel.Id, program: program.Id });
    phase = 'complete';
  }));
