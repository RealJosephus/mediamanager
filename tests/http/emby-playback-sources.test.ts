import assert from 'node:assert/strict';
import test from 'node:test';
import { embyPlaybackSources } from '../../src/http/emby-dto.js';

test('only the authorized playback projection offers edition-bound attachment font streams', () => {
  const item = '1'.repeat(32), edition = '2'.repeat(32);
  const source = { Id: edition, MediaStreams: [{ Type: 'Video', Index: 0 }, { Type: 'Subtitle', Codec: 'ass', Index: 1 }],
    MediaAttachments: [
      { Index: 2, FileName: '../Serif.ttf', Codec: 'ttf', MimeType: 'application/x-truetype-font', DeliveryUrl: '//elsewhere/font' },
      { Index: 3, FileName: 'CJK.OTC', Codec: null, MimeType: 'font/collection' },
      { Index: 4, FileName: 'cover.ttf', Codec: 'mjpeg' },
      { Index: 5, FileName: 'first.ttf' }, { Index: 5, FileName: 'second.ttf' },
      { Index: 6, FileName: 'not-a-font.bin' }, { Index: -1, FileName: 'invalid.ttf' },
    ] };
  const info = { MediaSources: [source, { ...source, Id: 'foreign?source' }, { ...source, IsInfiniteStream: true }] };
  assert.equal(embyPlaybackSources(info), info);
  const access = { item, token: 'viewer + /' };
  const projected = embyPlaybackSources(info, undefined, undefined, access) as { MediaSources: Array<{
    MediaStreams: Array<{ Type: string; Index: number; DisplayTitle?: string; Codec?: string; DeliveryUrl?: string }>;
  }> };
  const streams = projected.MediaSources[0]!.MediaStreams;
  assert.deepEqual(streams.slice(0, 2), source.MediaStreams);
  assert.deepEqual(streams.slice(2).map(row => [row.Type, row.Index, row.Codec, row.DisplayTitle, row.DeliveryUrl]), [
    ['Attachment', 2, 'ttf', 'Serif.ttf', '/Videos/' + item + '/' + edition + '/Attachments/2/Stream?api_key=viewer%20%2B%20%2F'],
    ['Attachment', 3, 'otf', 'CJK.OTC', '/Videos/' + item + '/' + edition + '/Attachments/3/Stream?api_key=viewer%20%2B%20%2F'],
  ]);
  assert.equal(source.MediaStreams.length, 2);
  assert.equal(projected.MediaSources[1], info.MediaSources[1]);
  assert.equal(projected.MediaSources[2], info.MediaSources[2]);
  assert.equal(JSON.stringify(info).includes('api_key'), false);
});

type Source = { DefaultSubtitleStreamIndex: number; FullSubtitleStreamIndex?: number; IsInfiniteStream?: boolean;
  MediaStreams: Array<{ Type: string; Index: number; Language?: string; Score?: number; IsHearingImpaired?: boolean;
    IsExternal?: boolean; IsForced?: boolean; DeliveryMethod?: string }> };

test('skip-back offers a selectable full dialogue track without changing the remembered choice or its scores', () => {
  const base: Source = {
    DefaultSubtitleStreamIndex: -1,
    MediaStreams: [
      { Type: 'Video', Index: 0 },
      { Type: 'Subtitle', Index: 1, Language: 'spa', IsHearingImpaired: true, IsExternal: true },
      { Type: 'Subtitle', Index: 2, Language: 'por', IsForced: true, IsExternal: true },
      { Type: 'Subtitle', Index: 3, Language: 'por', Score: 321, IsExternal: true },
      { Type: 'Subtitle', Index: 4, Language: 'por', IsHearingImpaired: true, DeliveryMethod: 'Embed' },
      { Type: 'Subtitle', Index: 5, Language: 'fra', DeliveryMethod: 'Encode' },
      { Type: 'Subtitle', Index: 6, Language: 'fra', IsExternal: true },
      { Type: 'Subtitle', Index: 6, Language: 'fra' },
      { Type: 'Subtitle', Index: -1, Language: 'fra' },
    ],
  };
  const choices = { SubtitleLanguagePreference: 'fr', playbackPreferences: {
    subtitleLanguages: ['fr', 'pt-br', 'es'], hearingImpaired: true, showSubtitlesOnSkipBack: true,
  } };
  const other: Source = { ...base, DefaultSubtitleStreamIndex: 2, MediaStreams: base.MediaStreams.slice(0, 4) };
  const info = { MediaSources: [base, other, { ...base, IsInfiniteStream: true },
    { ...other, MediaStreams: other.MediaStreams.filter(track => track.Index !== 3 && track.Index !== 1) }] };
  const original = structuredClone(info);
  const projected = embyPlaybackSources(info, -1, choices) as typeof info;
  assert.deepEqual(projected.MediaSources.map(source => source.DefaultSubtitleStreamIndex), [-1, 2, -1, 2]);
  assert.deepEqual(projected.MediaSources.map(source => source.FullSubtitleStreamIndex), [4, 3, undefined, undefined]);
  assert.deepEqual(info, original);
  assert.equal(embyPlaybackSources(info, -1), info);
  assert.equal(embyPlaybackSources(info, undefined, { ...choices, playbackPreferences: { showSubtitlesOnSkipBack: false } }), info);
  assert.equal(embyPlaybackSources(info, 1, { SubtitleLanguagePreference: 'de', playbackPreferences: { showSubtitlesOnSkipBack: true } }), info);
  const plain = embyPlaybackSources(info, 2, { ...choices, playbackPreferences: {
    ...choices.playbackPreferences, hearingImpaired: false,
  } }) as typeof info;
  assert.equal(plain.MediaSources[0]!.FullSubtitleStreamIndex, 3);
  assert.deepEqual(info, original);
});
