import { fixtureObject } from '../helpers/required-fixture.ts';
import { fixtureValue } from '../helpers/required-fixture.ts';
import type { LosslessFixture } from '../helpers/lossless-fixture.ts';

import { failureProperty } from '../../src/core/operation-failure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import schema from '../../src/http/resources/playback-body-schema.json' with { type: 'json' };
import recordedSchema from './fixtures/json-model-binding/schema.json' with { type: 'json' };
import { bindJsonModel } from '../../src/http/json-model-binding.js';
import { bindDeviceProfile, bindPlaybackBody, playbackBodySchema, validatePlaybackBody } from '../../src/http/playback-binding.js';
import { negotiateSource, subtitleProfile, type NegotiationSource } from '../../src/playback/profile.js';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { observeComparison } from '../comparison-observations.ts';
import { validationFileUrl } from '../../tools/validation/paths.ts';

const input: typeof import('./fixtures/json-model-binding/input.json') = JSON.parse(await readFile(new URL('./fixtures/json-model-binding/input.json', import.meta.url), 'utf8'));
// JSON module imports round Int64 values before assertions can inspect them.
const expected = parseLosslessJson(await readFile(new URL('./fixtures/json-model-binding/output.json', import.meta.url), 'utf8')) as LosslessFixture<typeof import('./fixtures/json-model-binding/output.json'), 'StartTimeTicks'>;
const project = (value: import('../../src/http/json-model-binding.js').JsonModelObject) => parseLosslessJson(stringifyNativeJson(value)!);
const native = new Map(expected!.map((entry) => [entry.name, entry] as const));
const nativeHttp = new Map((parseLosslessJson(await readFile(validationFileUrl('./fixtures/json-model-binding/http-output.json', import.meta.url), 'utf8'))! as Array<{ name: unknown; }>)
  .map((entry) => [entry.name, entry] as const));

test('Emby Web profile accepts its extended capabilities without weakening Jellyfin binding', () => {
  const condition = { Condition: 'NotEquals', Property: 'ExtendedVideoSubType', Value: 'DoviProfile10|DoviProfile50', IsRequired: 'false' };
  const caption = { Method: 'VideoSideData', Format: 'eia_608', Protocol: 'hls' };
  const input = { DeviceProfile: { CodecProfiles: [{ Type: 'Video', Codec: 'hevc', Conditions: [condition] }], SubtitleProfiles: [caption] } };
  const bound = validatePlaybackBody(input, undefined, { embyClient: true });
  assert.ok(bound?.DeviceProfile);
  assert.throws(() => validatePlaybackBody(input), /could not be converted/i);
  assert.throws(() => validatePlaybackBody({ DeviceProfile: { SubtitleProfiles: [caption] } }));
  assert.throws(() => validatePlaybackBody({ DeviceProfile: { CodecProfiles: [{ Conditions: [{ ...condition, IsRequired: 'sometimes' }] }] } },
    undefined, { embyClient: true }));
  const profile = { DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'hevc' }],
    CodecProfiles: [{ Type: 'Video', Codec: 'hevc', Conditions: [{ ...condition, IsRequired: false }] }], SubtitleProfiles: [caption] };
  for (const dv of [undefined, 5, 8]) {
    const source: NegotiationSource = { Container: 'mp4', Bitrate: 5000000, SupportsDirectPlay: true, MediaAttachments: [],
      MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'hevc', DvProfile: dv, DvBlSignalCompatibilityId: dv === 8 ? 1 : 0 }] };
    negotiateSource(source, { Id: '1'.repeat(32), MediaType: 'Video' }, profile);
    assert.equal(source.SupportsDirectPlay, dv !== 5);
  }
  const stream = { Type: 'Subtitle', Codec: 'eia_608' } as const;
  assert.equal(subtitleProfile({ Container: 'hls' }, stream, profile).Method, 'Embed');
  assert.equal(subtitleProfile({ Container: 'hls' }, { ...stream, IsExternal: true }, profile).Method, 'Encode');
});

test('PlaybackInfo model schema matches the actual frozen DLL reflection snapshot', () => {
  assert.deepEqual(schema, recordedSchema);
  assert.equal(input.length, 163);
  assert.equal(expected!.length, input.length);
  assert.equal(native.size, input.length);
  for (const entry of input) assert.ok(native.has(entry.name), entry.name);
});

test('PlaybackInfo pure JSON deserialization matches 163 actual DLL values and errors', t => {
  for (const entry of input) {
    const oracle = native.get(entry.name);
    const run = () => bindJsonModel(parseLosslessJson(entry.json), { schema: playbackBodySchema, root: playbackBodySchema.playback, source: entry.json });
    if (oracle!.error) {
      assert.throws(run, error => {
        observeComparison(t, entry.name + ' binding failure', { name: failureProperty(error, 'name'), message: failureProperty(error, 'message'), status: failureProperty(error, 'status'), stack: failureProperty(error, 'stack') }, oracle);
        const response = nativeHttp.get(entry.name);
        assert.ok(response, `${entry.name} complete native HTTP response`);
        assert.equal(failureProperty(error, 'status'), fixtureValue(response, "status"), `${entry.name} binding status`);
        assert.ok(error instanceof Error && 'problem' in error && typeof error.problem === 'function');
        const { traceId, ...problem } = error.problem(), { traceId: nativeTraceId, ...nativeProblem } = fixtureObject(response, "body");
        for (const requestId of [traceId, nativeTraceId]) { assert.equal(typeof requestId, 'string'); assert.ok(requestId.length > 0); }
        assert.deepEqual(problem, nativeProblem, `${entry.name} complete binding problem`);
        assert.equal(failureProperty(error, 'path'), oracle!.Path, `${entry.name} path`);
        assert.equal((error as Record<string, unknown>).line, oracle!.LineNumber, `${entry.name} line`);
        assert.equal((error as Record<string, unknown>).position, oracle!.BytePositionInLine, `${entry.name} UTF-8 byte position`);
        return true;
      }, entry.name);
    } else {
      // The CLR oracle serializes with JsonDefaults.Options, which omits nullable
      // object properties but retains Guid.Empty as an explicit serialized null.
      assert.deepEqual(project({ name: entry.name, value: run() }), oracle, entry.name);
    }
  }
});

test('PlaybackInfo body wrappers retain deserialized values and the optional root-null contract', () => {
  for (const entry of input) {
    const oracle = native.get(entry.name);
    if (oracle!.error) continue;
    const body = parseLosslessJson(entry.json) as { DeviceProfile: unknown };
    const actual = bindPlaybackBody(body, entry.json);
    assert.deepEqual(project(actual), oracle!.value ?? {}, entry.name);
    if (body?.DeviceProfile !== undefined) {
      const profileSource = JSON.stringify(body.DeviceProfile);
      assert.deepEqual(project(bindDeviceProfile(body.DeviceProfile, profileSource)!), oracle!.value?.DeviceProfile ?? null, `${entry.name} standalone profile`);
    }
  }
  assert.equal(bindJsonModel(null, { schema: playbackBodySchema, root: playbackBodySchema.playback, source: 'null' }), null);
  assert.deepEqual(bindPlaybackBody(null, 'null'), {});
});
