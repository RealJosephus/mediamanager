import test from 'node:test';
import assert from 'node:assert/strict';
import samples from './fixtures/probe-descriptive/oracle.json' with { type: 'json' };
import { descriptiveProbeInfo } from '../../src/storage/probe-tags.js';
import { parseExternalPath } from '../../src/storage/external-streams.js';
import { normalizeProbeChapters } from '../../src/storage/probe-metadata.js';

test('descriptive probe metadata and external names match the frozen native DLL oracle', async t => {
  for (const { input, expected } of samples) await t.test(input.name, () => {
    let actual;
    if (input.chapterNames) {
      const chapters = normalizeProbeChapters(input.chapterNames.map(Name => ({ Name, StartPositionTicks: 0n })));
      assert.ok(chapters);
      actual = chapters.map(chapter => chapter.Name);
    } else if (input.filename) {
      assert.ok(input.type === 'Audio' || input.type === 'Subtitle' || input.type === 'Lyric');
      actual = parseExternalPath(input.filename, input.extra, input.type);
    } else {
      assert.ok(input.raw, input.name);
      actual = descriptiveProbeInfo(input.raw, { isAudio: input.isAudio });
    }
    const projected = expected && 'People' in expected && expected.People
      ? { ...expected, People: expected.People.map(({ Name, Type, Role }) => ({ Name, Type, Role })) } : expected;
    assert.deepEqual(actual, projected);
  });
});
