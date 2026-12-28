import assert from 'node:assert/strict';
import test from 'node:test';
import { embyDashboard } from './fixtures/dashboard/emby.mts';

export const requiredValidationServices = ['browser', 'embyWeb', 'currentNativeSqlite', 'postgres'];

interface Stream {
  Index: number; Type: string; Language?: string; IsDefault?: boolean; IsHearingImpaired?: boolean;
}

test('hosted Emby Web saves accessible captions and selects an SDH track after a language fallback', {
  timeout: 240000,
}, async t => {
  const order = 'fr,pt,es';
  const { page, fixture, settled, progress, reply, check, inspectOnFailure } = await embyDashboard(t,
    { populated: 'accessible-tracks', administrator: false }, async server => {
      // The first language is absent. Both of the others are available in
      // the movie, and the default audio is deliberately the last choice.
      const saved = await server.administratorRequest('/emby/Users/' + server.userId + '/Configuration/Partial', {
        method: 'POST', body: { AudioLanguagePreference: order, SubtitleLanguagePreference: order,
          PlayDefaultAudioTrack: false, RememberSubtitleSelections: true, ShowSubtitlesOnSkipBack: true, SubtitleMode: 'Default' },
      });
      assert.equal(saved.status, 204);
    });
  const account = '/Users/' + fixture.userId;
  const read = async (path: string) => {
    const response = await fixture.administratorRequest(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const visible = (text: string) => page.getByText(text, { exact: true }).filter({ visible: true }).first();
  const mode = page.locator('.selectSubtitlePlaybackMode:visible');
  const skip = page.locator('.chkShowSubtitlesOnSkipBack');
  const remember = page.locator('.chkRememberSubtitles:visible');
  const preference = () => reply(account + '/Configuration/Partial', 'POST');
  inspectOnFailure(async () => {
    t.diagnostic(JSON.stringify({ screen: new URL(page.url()).hash.split('?')[0],
      controls: await page.locator('[data-settingowner="userconfiguration"]:visible')
        .evaluateAll(rows => rows.map(row => row.getAttribute('data-settingfield'))) }));
  });
  const ready = async () => {
    await visible('Web feature').waitFor();
    await settled();
  };
  await ready();
  // The hosted header routes administrators to the dashboard. Exercise
  // the viewer's personal settings route with the account under test.
  assert.equal((await read(account)).Policy.IsAdministrator, false);
  const home = page.url();
  progress.phase = 'personal subtitle settings';
  await page.locator('.headerSettingsButton:visible').click();
  await visible('App Settings').click();
  await visible('Subtitles').click();
  await page.locator('.chkRememberSubtitles:visible:checked').waitFor();
  await mode.waitFor();
  assert.equal(await mode.inputValue(), 'Default');
  // The hosted application hides skip-back editing on our 4.9.5.0
  // compatibility profile. An existing setting must survive edits to
  // visible preferences and still affect playback on capable clients.
  assert.equal((await read('/emby/System/Info/Public')).Version, '4.9.5.0');
  assert.equal(await skip.locator('xpath=ancestor::*[@data-minserverversion]').getAttribute('data-minserverversion'), '4.11.0.5');
  assert.equal(await skip.isVisible(), false);
  const languages = () => page.locator('.selectSubtitleLanguage').evaluate(element =>
    (element as HTMLSelectElement & { values: string[] }).values);
  assert.deepEqual(await languages(), order.split(','));
  progress.phase = 'change the visible track memory setting';
  const [toggle] = await Promise.all([preference(), remember.locator('..').click()]);
  assert.equal(toggle.status(), 204);
  assert.equal(toggle.request().postDataJSON().RememberSubtitleSelections, false);
  assert.equal(await remember.isChecked(), false);
  progress.phase = 'prefer subtitles with sound descriptions';
  const [selection] = await Promise.all([preference(), mode.selectOption('HearingImpaired')]);
  assert.equal(selection.status(), 204);
  assert.equal(selection.request().postDataJSON().SubtitleMode, 'HearingImpaired');
  const saved = (await read('/emby' + account)).Configuration;
  assert.equal(saved.SubtitleMode, 'HearingImpaired');
  assert.equal(saved.RememberSubtitleSelections, false);
  assert.equal(saved.ShowSubtitlesOnSkipBack, true);
  assert.equal(saved.AudioLanguagePreference, order);
  assert.equal(saved.SubtitleLanguagePreference, order);
  const common = (await read(account)).Configuration;
  assert.equal(common.AudioLanguagePreference, 'fr');
  assert.equal(common.SubtitleLanguagePreference, 'fr');
  assert.equal(common.SubtitleMode, 'Always');
  assert.equal(Object.hasOwn(common, 'ShowSubtitlesOnSkipBack'), false);

  progress.phase = 'restore personal subtitle settings';
  await settled();
  await page.reload();
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('.selectSubtitlePlaybackMode')?.value === 'HearingImpaired');
  assert.equal(await remember.isChecked(), false);
  assert.equal(await skip.isVisible(), false);
  assert.equal(await mode.inputValue(), 'HearingImpaired');
  assert.deepEqual(await languages(), order.split(','));
  await settled();
  await page.goto(home);
  await ready();
  progress.phase = 'inspect the hosted detail playback negotiation';
  const movie = fixture.media!.item!.Id;
  const [response] = await Promise.all([reply('/Items/' + movie + '/PlaybackInfo', 'POST'), visible('Web feature').click()]);
  assert.equal(response.status(), 200);
  const verify = (source: { DefaultAudioStreamIndex?: number; DefaultSubtitleStreamIndex?: number; MediaStreams: Stream[] }) => {
    const { MediaStreams: tracks } = source;
    assert.equal(tracks.filter(track => track.Type === 'Audio').length, 2);
    assert.equal(tracks.filter(track => track.Type === 'Subtitle' && track.Language === 'por').length, 2);
    const audio = tracks.find(track => track.Type === 'Audio' && track.Index === source.DefaultAudioStreamIndex);
    assert.equal(audio?.Language, 'por');
    assert.equal(audio?.IsDefault, false);
    const subtitle = tracks.find(track => track.Type === 'Subtitle' && track.Index === source.DefaultSubtitleStreamIndex);
    assert.equal(subtitle?.Language, 'por');
    assert.equal(subtitle?.IsHearingImpaired, true);
  };
  const negotiated = (await response.json()).MediaSources[0];
  verify(negotiated);
  assert.equal(negotiated.FullSubtitleStreamIndex, negotiated.DefaultSubtitleStreamIndex);
  const detail = '/emby/Users/' + fixture.userId + '/Items/' + movie;
  verify((await read(detail)).MediaSources[0]);
  const path = '/Items/' + movie + '/PlaybackInfo?UserId=' + fixture.userId;
  assert.equal(Object.hasOwn((await read(path)).MediaSources[0], 'FullSubtitleStreamIndex'), false);
  const userSettings = async (value: object) => {
    const saved = await fixture.administratorRequest('/emby' + account + '/Configuration/Partial', { method: 'POST', body: value });
    assert.equal(saved.status, 204);
    return (await read('/emby' + path)).MediaSources[0];
  };
  const forced = await userSettings({ SubtitleMode: 'OnlyForced' });
  assert.equal(forced.DefaultSubtitleStreamIndex ?? -1, -1);
  const alternative = forced.MediaStreams.find((track: Stream) => track.Type === 'Subtitle' && track.Index === forced.FullSubtitleStreamIndex);
  assert.equal(alternative?.Language, 'por');
  const disabled = await userSettings({ ShowSubtitlesOnSkipBack: false });
  assert.equal(Object.hasOwn(disabled, 'FullSubtitleStreamIndex'), false);
  assert.equal(disabled.DefaultSubtitleStreamIndex ?? -1, -1);
  await settled();
  await check();
});
