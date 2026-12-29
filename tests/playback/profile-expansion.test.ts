import { fixtureValue } from '../helpers/required-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import input from './fixtures/profile-expansion-input.json' with { type: 'json' };
import oracle from './fixtures/profile-expansion-output.json' with { type: 'json' };
import { negotiateSource, subtitleProfile, type NegotiationSource } from '../../src/playback/profile.js';
import { selectDefaultTracks } from '../../src/library/media-streams.js';

test('audio selection and profile conditions match additional StreamBuilder DLL cases', () => {
  for (const entry of input.profiles) {
    const expected = oracle.profiles.find(record => record.name === entry.name);
    const source = { ...structuredClone(entry.source), DefaultAudioIndexSource: entry.audioIndexSource ?? 0 };
    const run = () => negotiateSource(source, { Id: source.Id, MediaType: entry.mediaType }, entry.profile, entry.options);
    if (expected!.error) {
      assert.throws(run, { message: expected!.message }, entry.name);
      continue;
    }
    const actual = run();
    const initialProjection = { SupportsDirectPlay: actual.SupportsDirectPlay, AudioStreamIndex: actual.DefaultAudioStreamIndex,
      SubtitleStreamIndex: actual.DefaultSubtitleStreamIndex, TranscodeReasons: fixtureValue(actual, "TranscodeReasons") ?? [] };
    const projection: typeof initialProjection & { [key: string]: unknown } = initialProjection;
    for (const key of Object.keys(projection)) if (projection[key] === undefined) delete projection[key];
    assert.deepEqual(projection, { ...expected!.result, TranscodeReasons: expected!.result!.TranscodeReasons.flat() }, entry.name);
    if (expected!.subtitles) assert.deepEqual(actual.MediaStreams.filter(stream => stream.Type === 'Subtitle').map(stream => {
      const delivery = subtitleProfile(actual, stream, entry.profile);
      return { Index: stream.Index, DeliveryMethod: delivery.Method, Format: delivery.Format };
    }), expected!.subtitles, `${entry.name} delivery`);
  }
});

test('audio codec wildcards only apply to the matching container during direct play negotiation', () => {
  const item = { Id: 'b'.repeat(32), MediaType: 'Audio' };
  const select = (container: string, codec: string, accepted: string) => {
    const source: NegotiationSource = { Id: item.Id, Container: container, Bitrate: 128000, SupportsDirectPlay: true, SupportsDirectStream: true,
      MediaStreams: [{ Type: 'Audio', Index: 0, Codec: codec, IsDefault: true }], MediaAttachments: [] };
    const profile = { DirectPlayProfiles: [{ Type: 'Audio', Container: accepted }] };
    return negotiateSource(source, item, profile, { EnableTranscoding: false }).TranscodeReasons;
  };
  assert.equal(select('mp3', 'mp3', 'mp3'), undefined);
  assert.deepEqual(select('mkv', 'mp3', 'mp3'), ['ContainerNotSupported']);
  assert.deepEqual(select('asf', 'wmav2', 'mp3'), ['ContainerNotSupported', 'VideoCodecNotSupported', 'AudioCodecNotSupported']);
});

test('track selection retains native preference flags without exposing them in JSON', () => {
  const streams = [{ Type: 'Video', Index: 0 }, { Type: 'Audio', Index: 4, Codec: 'aac', Language: 'eng' },
    { Type: 'Audio', Index: 8, Codec: 'aac', Language: 'jpn', IsDefault: true, IsOriginal: true }];
  const cases = [
    [{}, {}, 8, 0],
    [{ PlayDefaultAudioTrack: true }, {}, 8, 1],
    [{ AudioLanguagePreference: 'English' }, {}, 4, 2],
    [{ AudioLanguagePreference: 'English', PlayDefaultAudioTrack: true }, {}, 8, 3],
    [{ RememberAudioSelections: true, AudioLanguagePreference: 'English', PlayDefaultAudioTrack: true }, { AudioStreamIndex: 4 }, 4, 4],
    // MediaSourceManager.FindIndex returns a position for an original track.
    [{ AudioLanguagePreference: 'OriginalLanguage' }, {}, 2, 0],
    [{ AudioLanguagePreference: 'OriginalLanguage', PlayDefaultAudioTrack: true }, {}, 8, 0],
  ] satisfies [
    NonNullable<Parameters<typeof selectDefaultTracks>[2]['Configuration']>,
    NonNullable<Parameters<typeof selectDefaultTracks>[3]>, number, number,
  ][];
  for (const [configuration, data, index, flags] of cases) {
    const source: Parameters<typeof selectDefaultTracks>[0] = { MediaStreams: structuredClone(streams) };
    selectDefaultTracks(source, { MediaType: 'Video', OriginalLanguage: 'jpn' }, { Configuration: configuration }, data);
    assert.equal(source.DefaultAudioStreamIndex, index);
    assert.equal(source.DefaultAudioIndexSource, flags);
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(source)), 'DefaultAudioIndexSource'), false);
  }
});
