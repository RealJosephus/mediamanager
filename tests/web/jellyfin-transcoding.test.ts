import assert from 'node:assert/strict';
import test from 'node:test';
import { administrator } from './fixtures/dashboard/administrator.mts';
import { playHlsMovie } from './fixtures/hls-movie.mts';
import { playUniversalAudio } from './fixtures/universal-audio.mts';

export const requiredValidationServices = ['browser', 'jellyfinWeb', 'currentNativeSqlite', 'postgres'];

test('Jellyfin Web uses one universal audio session for HLS playback, reporting and encoder statistics', {
  timeout: 240000,
}, async t => {
  const { fixture, page, userRequest, sessionId, check } = await administrator(t, undefined, 'wma');
  const { origin, media } = fixture;
  assert.ok(media?.item && media.item.MediaStreams?.some(stream => stream.Type === 'Audio' && stream.Codec === 'wmav2'));
  const track = media.item.Id;
  const { device, stop, verifyPlayback } = await playUniversalAudio(t, page, origin, media.libraryName, track);
  const read = async () => {
    const response = await userRequest('/Sessions?DeviceId=' + encodeURIComponent(device));
    assert.equal(response.status, 200);
    const [session] = await response.json();
    assert.equal(session.Id, sessionId);
    return session;
  };
  const active = await read();
  assert.equal(active.NowPlayingItem.Id, track);
  assert.equal(active.PlayState.PlayMethod, 'Transcode');
  assert.equal(active.TranscodingInfo.AudioCodec, 'aac');
  assert.equal(active.TranscodingInfo.IsAudioDirect, false);
  assert.ok(active.TranscodingInfo.TranscodeReasons.includes('AudioCodecNotSupported'));
  await stop();
  const idle = await read();
  assert.equal(idle.NowPlayingItem, undefined);
  assert.equal(idle.TranscodingInfo, undefined);
  await verifyPlayback();
  check({ track, encoding: active.TranscodingInfo, files: media.files });
});

const cases = [
  { mode: 'video-transcode', title: 'Transcoding', section: 'Transcoding Info',
    reason: 'VideoCodecNotSupported', description: 'The video codec is not supported' },
  { mode: 'audio-transcode', title: 'Direct streaming', section: 'Direct Streaming Info',
    reason: 'AudioCodecNotSupported', description: 'The audio codec is not supported' },
  { mode: 'remux', title: 'Remuxing', section: 'Remuxing Info',
    reason: 'ContainerNotSupported', description: 'The container is not supported' },
] as const;

for (const { mode, title, section, reason, description } of cases) {
  test('Jellyfin Web decodes HLS and shows ' + section + ' from the playing session', { timeout: 240000 }, async t => {
    const { fixture, page, sessionId, userRequest, check } = await administrator(t, undefined, mode);
    const { origin, media } = fixture;
    assert.ok(media?.item && media.preparation);
    const movie = media.item.Id;
    const { stop, verifyPlayback } = await playHlsMovie(t, page, origin, media, movie, mode);

    await page.mouse.move(400, 330);
    await page.mouse.move(480, 360, { steps: 4 });
    await page.locator('.btnVideoOsdSettings:visible').click();
    const [read] = await Promise.all([page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === origin && response.request().method() === 'GET' && /\/Sessions$/iu.test(url.pathname)
        && [...url.searchParams.keys()].some(key => key.toLowerCase() === 'deviceid');
    }), page.locator('button[data-id="stats"]:visible').click()]);
    assert.equal(read.status(), 200);
    const sessions = await read.json();
    assert.equal(sessions.length, 1);
    const [current] = sessions;
    assert.equal(current.Id, sessionId);
    assert.equal(current.NowPlayingItem.Id, movie);
    assert.equal(current.PlayState.PlayMethod, 'Transcode');
    const encoding = current.TranscodingInfo;
    assert.ok(encoding);
    assert.equal(encoding.IsVideoDirect, mode !== 'video-transcode');
    assert.equal(encoding.IsAudioDirect, mode !== 'audio-transcode');
    if (encoding.IsVideoDirect) assert.equal(encoding.VideoCodec, 'h264');
    else assert.notEqual(encoding.VideoCodec, 'mpeg2video');
    assert.equal(encoding.AudioCodec, 'aac');
    assert.ok(encoding.TranscodeReasons.includes(reason));
    const stats = page.locator('.playerStats:visible');
    await stats.locator('.playerStats-stat-header').getByText(section, { exact: true }).waitFor();
    const field = (label: string) => stats.locator('.playerStats-stat').filter({
      has: page.getByText(label, { exact: true }),
    }).locator('.playerStats-stat-value');
    assert.ok((await field('Player').innerText()).includes('(' + title + ')'));
    const target = (await field('Target codecs').innerText()).replace(/\s+/gu, ' ');
    const video = encoding.VideoCodec.toUpperCase() + (encoding.IsVideoDirect ? ' (direct)' : '');
    const audio = encoding.AudioCodec.toUpperCase() + (encoding.IsAudioDirect ? ' (direct)' : '');
    assert.ok(target.startsWith(video + ', ' + audio), target);
    assert.ok((await field('Reasons').innerText()).includes(description));
    if (mode === 'video-transcode' && encoding.CompletionPercentage) {
      assert.ok((await field('Progress / speed').innerText()).includes(encoding.CompletionPercentage.toFixed(1) + '%'));
    }
    await stats.locator('.playerStats-closeButton').click();
    await stats.waitFor({ state: 'hidden' });
    await stop();
    const idle = await userRequest('/Sessions?DeviceId=' + encodeURIComponent(current.DeviceId));
    assert.equal(idle.status, 200);
    const [after] = await idle.json();
    assert.equal(after.Id, sessionId);
    assert.equal(after.NowPlayingItem, undefined);
    assert.equal(after.TranscodingInfo, undefined);
    await verifyPlayback();
    check({ mode, movie, target, original: media.preparation.original, encoding, files: media.files });
  });
}
