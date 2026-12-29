import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Locator, Page } from 'playwright';
import { administrator } from './fixtures/dashboard/administrator.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

interface Stream { Type: string; Index: number; Language?: string; IsExternal: boolean; IsDefault: boolean }
interface Source { DefaultAudioStreamIndex?: number; DefaultSubtitleStreamIndex?: number; MediaStreams: Stream[] }

test('Jellyfin Web combines an undetermined audio track with both scanned subtitle languages in the movie library', {
  timeout: 180000,
}, async t => {
  const { fixture, page, check } = await administrator(t, undefined, 'captions');
  const media = fixture.media;
  assert.ok(media?.item);
  const movie = media.item.Id;
  const library = page.locator('#indexPage a[aria-label="' + media.libraryName + '"]').first();
  await library.waitFor();
  const href = new URL(await library.getAttribute('href') ?? '', page.url());
  const parent = new URLSearchParams(href.hash.split('?')[1]).get('topParentId');
  assert.ok(parent);
  const requests: string[][] = [];
  t.after(() => t.diagnostic(JSON.stringify({ movie, parent, requests })));
  const read = (path: string, audio: string[] = [], subtitles: string[] = []) => page.waitForResponse(response => {
    const url = new URL(response.url());
    if (response.request().method() !== 'GET' || url.origin !== fixture.origin || url.pathname.toLowerCase() !== path) return false;
    const values = (name: string) => [...url.searchParams].flatMap(([key, value]) => key.toLowerCase() === name ? value.split(',') : []);
    if (!values('parentid').includes(parent) || !values('includeitemtypes').includes('Movie')) return false;
    const languages = [values('audiolanguages').join(','), values('subtitlelanguages').join(',')];
    requests.push([path, ...languages]);
    return languages[0] === audio.join(',') && languages[1] === subtitles.join(',');
  });
  const [choices] = await Promise.all([read('/items/filters2'), library.click()]);
  assert.equal(choices.status(), 200);
  const facets: { AudioLanguages: { Value: string }[]; SubtitleLanguages: { Value: string }[] } = await choices.json();
  assert.deepEqual(facets.AudioLanguages.map(row => row.Value), ['und']);
  assert.deepEqual(facets.SubtitleLanguages.map(row => row.Value).sort(), ['por', 'spa']);
  const card = page.locator('#moviesPage .card[data-id="' + movie + '"]:visible').first();
  await card.waitFor();
  await page.locator('#moviesPage button[title="Filter"]:visible').click();
  const filters = page.locator('#filter-popover');
  const select = async (value: string, subtitles: string[]) => {
    const option = filters.locator('input[type="checkbox"][value="' + value + '"]');
    const [filtered] = await Promise.all([read('/items', ['und'], subtitles), option.click()]);
    assert.equal(filtered.status(), 200);
    const result = await filtered.json();
    assert.equal(result.TotalRecordCount, 1);
    assert.deepEqual(result.Items.map((item: { Id: string }) => item.Id), [movie]);
    await card.waitFor();
  };
  await filters.locator('#filtersAudioLanguages-header').click();
  await select('und', []);
  await filters.locator('#filtersSubtitleLanguages-header').click();
  await select('por', ['por']);
  await select('spa', ['por', 'spa']);
  await filters.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await page.keyboard.press('Escape');
  await filters.waitFor({ state: 'hidden' });
  await card.waitFor();
  check({ movie, parent, requests });
});

test('Jellyfin Web uses a viewer’s saved audio priority and regional Smart subtitle selection on the next device', {
  timeout: 240000,
}, async t => {
  const { fixture, client, signIn, userRequest: otherRequest, check } = await administrator(t, undefined, 'track-preferences');
  const media = fixture.media;
  assert.ok(media?.item);
  const movie = media.item.Id;
  const name = 'Track viewer', password = randomUUID();
  fixture.secrets.add(password);
  const created = await fixture.administratorRequest('/Users/New', { method: 'POST', body: { Name: name, Password: password } });
  assert.equal(created.status, 200);
  const { Id: id, Policy } = await created.json();
  assert.equal((await fixture.administratorRequest('/Users/' + id + '/Policy', {
    method: 'POST', body: { ...Policy, EnableAllFolders: true },
  })).status, 204);
  const { page, userRequest } = await signIn(name, password, id);
  const route = '/Items/' + movie + '/PlaybackInfo';
  const query = async (request: typeof userRequest, user: string) => {
    const response = await request(route + '?UserId=' + user);
    assert.equal(response.status, 200);
    const info = await response.json();
    assert.equal(info.MediaSources.length, 1);
    return info.MediaSources[0] as Source;
  };
  const sibling = await query(otherRequest, fixture.userId);
  const before = (await (await otherRequest('/Users/Me')).json()).Configuration;
  const track = (type: string, language: string) => {
    const matches = sibling.MediaStreams.filter(stream => stream.Type === type && stream.Language === language);
    assert.equal(matches.length, 1);
    const stream = matches[0];
    assert.equal(stream.IsExternal, type === 'Subtitle');
    return stream;
  };
  const main = track('Audio', 'spa'), alternate = track('Audio', 'por');
  const portuguese = track('Subtitle', 'por'), spanish = track('Subtitle', 'spa');
  assert.equal(main.IsDefault, true);
  assert.equal(alternate.IsDefault, false);
  assert.equal(sibling.DefaultAudioStreamIndex, main.Index);

  const preferences = client.origin + '/index.html#/mypreferencesmenu';
  const posted = (tab: Page, path: RegExp) => tab.waitForResponse(response => {
    const target = new URL(response.url());
    return target.origin === fixture.origin && path.test(target.pathname) && response.request().method() === 'POST';
  });
  const save = async (form: Locator, values: Record<string, unknown>) => {
    const [saved] = await Promise.all([
      posted(page, /\/Users(?:\/[^/]+)?\/Configuration$/iu), form.locator('button[type="submit"]:visible').click(),
    ]);
    assert.equal(saved.status(), 204);
    const payload = saved.request().postDataJSON();
    const response = await userRequest('/Users/Me');
    assert.equal(response.status, 200);
    const stored = (await response.json()).Configuration;
    for (const [key, value] of Object.entries(values)) {
      assert.equal(payload[key], value, key + ' sent');
      assert.equal(stored[key], value, key + ' persisted');
    }
  };
  const setCheckbox = async (input: Locator, value: boolean) => {
    // The Web component draws its own label over the native checkbox.
    if (await input.isChecked() !== value) await input.locator('..').locator('.checkboxLabel').click();
    assert.equal(await input.isChecked(), value);
  };
  const setAudio = async (preferDefault: boolean) => {
    await page.goto(preferences);
    await page.locator('a.lnkPlaybackPreferences:visible').click();
    const form = page.locator('form:has(#selectAudioLanguage):visible');
    await form.locator('#selectAudioLanguage option[value="pt-br"]').waitFor({ state: 'attached' });
    await form.locator('#selectAudioLanguage').selectOption('pt-br');
    await setCheckbox(form.locator('.chkPlayDefaultAudioTrack'), preferDefault);
    await setCheckbox(form.locator('.chkRememberAudioSelections'), false);
    await setCheckbox(form.locator('.chkRememberSubtitleSelections'), false);
    await save(form, { AudioLanguagePreference: 'pt-br', PlayDefaultAudioTrack: preferDefault,
      RememberAudioSelections: false, RememberSubtitleSelections: false });
  };
  const setSubtitles = async (mode: string, language = 'pt-br') => {
    await page.goto(preferences);
    await page.locator('a.lnkSubtitlePreferences:visible').click();
    const form = page.locator('form:has(#selectSubtitleLanguage):visible');
    await form.locator('#selectSubtitleLanguage option[value="pt-br"]').waitFor({ state: 'attached' });
    await form.locator('#selectSubtitleLanguage').selectOption(language);
    await form.locator('#selectSubtitlePlaybackMode').selectOption(mode);
    await save(form, { SubtitleLanguagePreference: language, SubtitleMode: mode,
      AudioLanguagePreference: 'pt-br', RememberAudioSelections: false, RememberSubtitleSelections: false });
  };
  const evidence: Array<{ mode: string; audio: number; subtitle?: number }> = [];
  const verify = async (mode: string, audio: Stream, subtitle?: Stream) => {
    const response = await userRequest('/Users/' + id + '/Items/' + movie);
    assert.equal(response.status, 200);
    const detail = await response.json();
    assert.equal(detail.MediaSources.length, 1);
    for (const source of [detail.MediaSources[0] as Source, await query(userRequest, id)]) {
      assert.equal(source.DefaultAudioStreamIndex, audio.Index, mode + ' audio');
      assert.equal(source.DefaultSubtitleStreamIndex ?? undefined, subtitle?.Index, mode + ' subtitle');
    }
    evidence.push({ mode, audio: audio.Index, subtitle: subtitle?.Index });
  };
  await setAudio(false);
  await setSubtitles('Smart');
  await verify('Smart with matching language', alternate);
  await setAudio(true);
  await verify('Smart with default audio', main, portuguese);

  const { page: device } = await signIn(name, password, id);
  await device.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
  await device.locator('.page:not(.hide) .card[data-id="' + movie + '"] .cardText a[title="' + media.name + '"]').first().click();
  const [negotiation, started, subtitles] = await Promise.all([
    posted(device, /\/PlaybackInfo$/iu), posted(device, /\/Sessions\/Playing$/iu),
    device.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === fixture.origin && new RegExp('/Subtitles/' + portuguese.Index + '/(?:[0-9]+/)?Stream\\.js$', 'iu').test(url.pathname);
    }),
    device.locator('#itemDetailPage:visible .btnPlay:visible').first().click(),
  ]);
  assert.equal(negotiation.status(), 200);
  const selected: Source = (await negotiation.json()).MediaSources[0];
  assert.equal(selected.DefaultAudioStreamIndex, main.Index);
  assert.equal(selected.DefaultSubtitleStreamIndex, portuguese.Index);
  assert.equal(started.status(), 204);
  const start = started.request().postDataJSON();
  assert.equal(start.ItemId, movie);
  assert.equal(start.SubtitleStreamIndex, portuguese.Index);
  assert.equal(subtitles.status(), 200);
  const text = 'Receiver captions por';
  assert.deepEqual((await subtitles.json()).TrackEvents.map((event: { Text: string }) => event.Text), [text]);
  await device.waitForFunction(expected => {
    const video = document.querySelector<HTMLVideoElement>('video.htmlvideoplayer');
    return video && !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= 2 &&
      (document.querySelector('.videoSubtitlesInner')?.textContent?.includes(expected)
        || Array.from(video.textTracks).some(track => track.mode === 'showing' && track.activeCues &&
          Array.from(track.activeCues).some(cue => cue instanceof VTTCue && cue.text.includes(expected))));
  }, text);
  const [stopped] = await Promise.all([posted(device, /\/Sessions\/Playing\/Stopped$/iu), device.goBack()]);
  assert.equal(stopped.status(), 204);
  assert.equal(stopped.request().postDataJSON().ItemId, movie);

  await setSubtitles('Always', 'spa');
  await verify('Always', main, spanish);
  await setSubtitles('OnlyForced');
  await verify('OnlyForced', main);
  await setSubtitles('None');
  await verify('None', main);
  const after = await query(otherRequest, fixture.userId);
  assert.equal(after.DefaultAudioStreamIndex, sibling.DefaultAudioStreamIndex);
  assert.equal(after.DefaultSubtitleStreamIndex, sibling.DefaultSubtitleStreamIndex);
  assert.deepEqual((await (await otherRequest('/Users/Me')).json()).Configuration, before);
  check({ evidence, movie, displayed: text });
});
