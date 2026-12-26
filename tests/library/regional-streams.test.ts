import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLanguage, selectDefaultTracks } from '../../src/library/media-streams.js';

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
