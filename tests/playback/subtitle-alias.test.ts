import test from 'node:test';
import assert from 'node:assert/strict';
import input from './fixtures/subtitle-alias-input.json' with { type: 'json' };
import oracle from './fixtures/subtitle-alias-output.json' with { type: 'json' };
import { convertSubtitle } from '../../src/playback/subtitles.js';
import { getMimeType } from '../../src/http/mime-types.js';
import { parseLosslessJson } from '../../src/core/json.js';
import { assertProjectedEqual } from '../comparison-observations.ts';
import { subtitleLayoutProjection } from './layout-projection.ts';

test('subtitle writers, aliases and time filtering match the actual SubtitleEncoder DLL', t => {
  const expected = new Map(oracle.subtitles.map(entry => [entry.name, entry]));
  for (const entry of input.subtitles) {
    const native = expected.get(entry.name);
    assert.ok(native, entry.name);
    const run = () => convertSubtitle(entry.text, entry.inputFormat, entry.outputFormat,
      { startPositionTicks: BigInt(entry.start), endPositionTicks: BigInt(entry.end), copyTimestamps: entry.copy });
    if (native.error) assert.throws(run, { status: 400 }, entry.name);
    else {
      assert.ok(typeof native.text === 'string', entry.name);
      const actual = run();
      assert.ok(typeof actual === 'string', entry.name);
      assertProjectedEqual(t, entry.name, actual, native.text,
        entry.outputFormat.toLowerCase() === 'json' ? parseLosslessJson : value => subtitleLayoutProjection(value, entry.outputFormat));
    }
  }
  for (const [extension, expectedType] of Object.entries(oracle.mimes)) assert.equal(getMimeType(`file.${extension}`), expectedType, extension);
});
