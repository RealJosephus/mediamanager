import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { assertCaptionPixels, assertFont, captionTypeface, workerRead } from './fixtures/styled-captions.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web combines an MKV typeface and a configured font in the original subtitle renderer', {
  timeout: 240000,
}, async t => {
  const { fixture, signIn, check } = await administrator(t, undefined, 'styled-captions');
  const { media, administratorRequest, origin } = fixture;
  assert.ok(media?.item && media.font);
  const movie = media.item.Id, root = path.join(path.dirname(media.item.Path), 'typefaces');
  const fallback = 'Bold #2.ttf', bytes = await readFile(captionTypeface().bold);
  const bold = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.notEqual(bold.sha256, media.font.sha256);
  await mkdir(root);
  await writeFile(path.join(root, fallback), bytes, { flag: 'wx' });
  const encoding = '/System/Configuration/encoding';
  const configuration = await administratorRequest(encoding);
  assert.equal(configuration.status, 200);
  assert.equal((await administratorRequest(encoding, { method: 'POST', body: {
    ...await configuration.json(), FallbackFontPath: root, EnableFallbackFont: true,
  } })).status, 204);
  const Name = 'Caption viewer', Password = randomUUID();
  fixture.secrets.add(Password);
  const created = await administratorRequest('/Users/New', { method: 'POST', body: { Name, Password } });
  assert.equal(created.status, 200);
  const { Id, Policy, Configuration } = await created.json();
  assert.equal((await administratorRequest('/Users/' + Id + '/Policy', { method: 'POST',
    body: { ...Policy, EnableAllFolders: true, IsAdministrator: false } })).status, 204);
  assert.equal((await administratorRequest('/Users/' + Id + '/Configuration', { method: 'POST',
    body: { ...Configuration, SubtitleMode: 'Always', SubtitleLanguagePreference: 'eng' } })).status, 204);
  const { page, userRequest } = await signIn(Name, Password, Id);
  const route = '/Items/' + movie + '/PlaybackInfo';
  const info = await userRequest(route + '?UserId=' + Id);
  assert.equal(info.status, 200);
  const source = (await info.json()).MediaSources[0];
  assert.equal(source.MediaAttachments.length, 1);
  const font = source.MediaAttachments[0];
  assert.equal(font.FileName, 'Harbour.ttf');
  // The card has a compact id. Native attachment routes use a dashed video
  // GUID and the media source's own identifier, even on a single edition.
  const video = movie.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/u, '$1-$2-$3-$4-$5');
  const delivery = '/Videos/' + video + '/' + source.Id + '/Attachments/' + font.Index;
  const activity: string[] = [];
  page.context().on('response', response => {
    const { pathname } = new URL(response.url());
    if (/\/Videos\/|octopus|FallbackFont|PlaybackInfo/iu.test(pathname)) activity.push(response.status() + ' ' + pathname);
  });
  t.after(() => t.diagnostic(JSON.stringify({ activity })));
  await page.locator('#indexPage a[aria-label="' + media.libraryName + '"]').click();
  await page.locator('.page:not(.hide) .card[data-id="' + movie + '"] .cardText a[title="' + media.name + '"]').first().click();
  const posted = (pattern: RegExp) => page.waitForResponse(response => {
    const target = new URL(response.url());
    return target.origin === origin && pattern.test(target.pathname) && response.request().method() === 'POST';
  });
  const [selected, playing, embedded, list, configured] = await Promise.all([
    posted(/\/PlaybackInfo$/iu), posted(/\/Sessions\/Playing$/iu), workerRead(page, origin, delivery),
    workerRead(page, origin, '/FallbackFont/Fonts'), workerRead(page, origin, '/FallbackFont/Fonts/' + fallback),
    page.locator('#itemDetailPage:visible .btnPlay:visible').first().click(),
  ]);
  assert.equal(selected.status(), 200);
  const negotiated = (await selected.json()).MediaSources[0];
  assert.equal(negotiated.MediaAttachments[0].DeliveryUrl, delivery);
  assert.equal(playing.status(), 204);
  assert.equal(playing.request().postDataJSON().SubtitleStreamIndex, negotiated.DefaultSubtitleStreamIndex);
  assert.equal(list.status(), 200);
  assert.equal((await list.json())[0].Name, fallback);
  await assertFont(embedded, media.font);
  await assertFont(configured, bold);
  await page.waitForFunction(() => Array.from(document.querySelectorAll('video')).some(video =>
    !video.paused && !video.error && video.videoWidth > 0 && video.currentTime >= 2));
  await assertCaptionPixels(page, '.videoPlayerContainer .libassjs-canvas-parent canvas');
  const [stopped] = await Promise.all([posted(/\/Sessions\/Playing\/Stopped$/iu), page.goBack()]);
  assert.equal(stopped.status(), 204);
  assert.equal(stopped.request().postDataJSON().ItemId, movie);
  check({ movie, attachment: font.Index, fallback });
});
