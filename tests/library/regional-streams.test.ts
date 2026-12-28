import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLanguage, projectStream, selectDefaultTracks } from '../../src/library/media-streams.js';
import { inheritedOriginalLanguage } from '../../src/library/dto.js';
import type { DtoItem } from '../../src/library/dto-contracts.js';
import { newNativeItemEntity, cloneNativeItemEntity, withItemLocalization } from '../../src/library/native-item-entity.js';
import { idKey, mapRecord } from '../../src/library/records.js';

test('ordered language fallbacks rank SDH within the chosen language and respect saved tracks', () => {
  const tracks = [
    { Type: 'Audio', Index: 1, Language: 'spa', IsDefault: true },
    { Type: 'Audio', Index: 2, Language: 'por' },
    { Type: 'Subtitle', Index: 3, Language: 'spa', IsExternal: true, IsHearingImpaired: true },
    { Type: 'Subtitle', Index: 4, Language: 'por', IsExternal: true },
    { Type: 'Subtitle', Index: 5, Language: 'por', IsHearingImpaired: true },
    { Type: 'Subtitle', Index: 6, Language: 'por', IsForced: true, IsHearingImpaired: true },
  ];
  const order = ['fr', 'pt-br', 'es'];
  const select = (subtitles: string[], hearingImpaired: boolean, saved = {}, preferDefault = false) => {
    const source = { MediaStreams: structuredClone(tracks), DefaultAudioStreamIndex: -1, DefaultSubtitleStreamIndex: -1 };
    selectDefaultTracks(source, { MediaType: 'Video' }, {
      PlayDefaultAudioTrack: preferDefault, RememberAudioSelections: true, RememberSubtitleSelections: true,
      AudioLanguagePreference: 'fr', SubtitleLanguagePreference: subtitles[0], SubtitleMode: 'Always',
      playbackPreferences: { audioLanguages: order, subtitleLanguages: subtitles, hearingImpaired },
    }, saved);
    return [source.DefaultAudioStreamIndex, source.DefaultSubtitleStreamIndex];
  };
  assert.deepEqual(select(order, true), [2, 5]);
  assert.deepEqual(select(order, false), [2, 4]);
  assert.deepEqual(select(['fr', 'es', 'pt-br'], true, {}, true), [1, 3]);
  assert.deepEqual(select(order, true, { AudioStreamIndex: 1, SubtitleStreamIndex: 4 }), [1, 4]);
  assert.deepEqual(select(order, true, { SubtitleStreamIndex: -1 }), [2, -1]);
  tracks[4].IsHearingImpaired = false;
  assert.deepEqual(select(order, true), [2, 4]);
});

test('stream projection translates bibliographic codes and retains regional and legacy tags', () => {
  for (const [source, expected] of [['Chi', 'zho'], ['fre', 'fra'], ['zh-hans', 'zh-hans'], ['pob', 'pob'],
    ['und', 'und'], ['xx-private', 'xx-private'], [null, null]]) {
    assert.equal(projectStream({ StreamType: 'Audio', StreamIndex: 1, Language: source }).Language, expected);
  }
});

test('original language assignment, mapping and cloning use the same initialized culture table', async () => {
  const type = 'MediaBrowser.Controller.Entities.TV.Series';
  const record = { Type: type, Id: 'f80d6743-c285-4b99-87c7-60109dbbd7bb', OriginalLanguage: 'chi' };
  const series = mapRecord(record)!;
  assert.equal(record.OriginalLanguage, 'chi');
  assert.equal(series.OriginalLanguage, 'zh');
  assert.equal(cloneNativeItemEntity(series).OriginalLanguage, 'zh');
  const offline = withItemLocalization(null, async () => {
    await Promise.resolve();
    return mapRecord(record)!.OriginalLanguage;
  });
  assert.equal(mapRecord(record)!.OriginalLanguage, 'zh');
  assert.equal(await offline, 'chi');
  for (const [value, expected] of [['eng', 'en'], ['Fre', 'fr'], ['pob', 'pt-br'], ['es-MX', 'es-419'],
    ['zh-HANS', 'zh-hans'], ['ast', ''], ['xx-private', 'xx-private'], ['', ''], [null, null]]) {
    Object.assign(series, { OriginalLanguage: value });
    assert.equal(series.OriginalLanguage, expected);
  }
});

test('playback resolves owner chains without rewriting stored languages or following cycles', () => {
  const series = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Series'), {
    Id: 'f80d6743-c285-4b99-87c7-60109dbbd7bb', OriginalLanguage: 'zho',
  });
  const episode = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.TV.Episode'), {
    Id: '1'.repeat(32), SeriesId: series.Id,
  });
  const clip = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Video'), {
    Id: '2'.repeat(32), OwnerId: episode.Id, ExtraType: 'Clip',
  });
  const trailer = Object.assign(newNativeItemEntity('MediaBrowser.Controller.Entities.Video'), {
    Id: '3'.repeat(32), OwnerId: clip.Id, ExtraType: 'Trailer', OriginalLanguage: 'eng',
  });
  const byId = new Map<string, DtoItem>();
  for (const item of [trailer, clip, episode, series]) byId.set(idKey(item.Id), item);
  assert.equal(inheritedOriginalLanguage(trailer, byId), 'zh');
  byId.delete(idKey(series.Id));
  assert.equal(inheritedOriginalLanguage(trailer, byId), null);
  clip.OwnerId = trailer.Id;
  assert.equal(inheritedOriginalLanguage(trailer, byId), null);
  assert.equal(trailer.OriginalLanguage, 'en');
});

test('regional playback preferences fall back to the base-language audio and subtitle tracks', () => {
  const source: Parameters<typeof selectDefaultTracks>[0] = {
    MediaStreams: [
      { Type: 'Audio', Language: 'eng', Index: 1 },
      { Type: 'Audio', Language: 'por', Index: 2 },
      { Type: 'Subtitle', Language: 'por', Index: 3, IsForced: false },
    ],
  };
  selectDefaultTracks(
    source,
    { MediaType: 'Video' },
    {
      Configuration: {
        AudioLanguagePreference: 'pt-br',
        SubtitleLanguagePreference: 'pt-br',
        SubtitleMode: 'Always',
        PlayDefaultAudioTrack: false,
      },
    }
  );
  assert.deepEqual([source.DefaultAudioStreamIndex, source.DefaultSubtitleStreamIndex ?? null], [2, 3]);
});

test('regional tags rank the exact track before the base language and retain legacy inputs', () => {
  assert.deepEqual(normalizeLanguage('pob'), ['pt-br', 'por', 'pob']);
  assert.deepEqual(normalizeLanguage('fr-ca'), ['fr-ca', 'frc', 'fra', 'fre']);
  const source: Parameters<typeof selectDefaultTracks>[0] = {
    MediaStreams: [
      { Type: 'Audio', Index: 1, Language: 'por' },
      { Type: 'Audio', Index: 2, Language: 'pt-br' },
    ],
  };
  selectDefaultTracks(
    source,
    { MediaType: 'Video' },
    { Configuration: { AudioLanguagePreference: 'pt-br', PlayDefaultAudioTrack: false } }
  );
  assert.equal(source.DefaultAudioStreamIndex, 2);
});

test('regional subtitle ranking preserves flag precedence, score order, forced selection and explicit off', () => {
  const tracks = [
    { Type: 'Audio', Index: 1, Language: 'eng' },
    { Type: 'Subtitle', Index: 2, Language: 'por' },
    { Type: 'Subtitle', Index: 3, Language: 'PT-BR' },
  ];
  type Track = NonNullable<NonNullable<Parameters<typeof selectDefaultTracks>[0]['MediaStreams']>[number]>;
  function choose(mode: string, base: Partial<Track> = {}, regional: Partial<Track> = {}, saved?: number) {
    const streams: Track[] = [tracks[0], { ...tracks[1], ...base }, { ...tracks[2], ...regional }];
    const source: Parameters<typeof selectDefaultTracks>[0] = { MediaStreams: streams, DefaultSubtitleStreamIndex: 2 };
    selectDefaultTracks(source, { MediaType: 'Video' }, { SubtitleLanguagePreference: 'pt-br', SubtitleMode: mode,
      RememberSubtitleSelections: true }, { SubtitleStreamIndex: saved });
    return { selected: source.DefaultSubtitleStreamIndex, streams };
  }
  const automatic = choose('Always');
  assert.equal(automatic.selected, 3);
  assert.ok(automatic.streams[2].Score! > automatic.streams[1].Score!);
  assert.equal(choose('Smart').selected, 3);
  assert.equal(choose('Always', { IsExternal: true }).selected, 2);
  assert.equal(choose('Default', { IsDefault: true }, { IsDefault: true }).selected, 3);
  assert.equal(choose('Default', { IsDefault: true }).selected, 2);
  assert.equal(choose('OnlyForced', { IsForced: true }, { IsForced: true }).selected, 3);
  assert.equal(choose('Always', {}, { IsForced: true }).selected, 2);
  assert.equal(choose('Always', {}, {}, -1).selected, -1);
  assert.equal(choose('None', {}, {}, 3).selected, undefined);
});
