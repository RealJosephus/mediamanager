import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { sortName } from '../../src/library/dto.js';
import data from '../../src/library/resources/sort-name-data.json' with { type: 'json' };
import sources from '../../src/library/resources/sort-name-sources.json' with { type: 'json' };
import thaiDictionary from '../../src/library/resources/sort-name-thai-dictionary.json' with { type: 'json' };
import fixture from './fixtures/sort-name-unicode.json' with { type: 'json' };

test('portable SortName matches frozen whole-title Unicode contracts', () => {
  assert.equal(fixture.cases.length, 203);
  for (const { input, expected } of fixture.cases) {
    assert.equal(sortName({ Name: input }), expected, JSON.stringify(input));
    const stored = { Name: 'ignored', ForcedSortName: input, SortName: 'stored' };
    assert.equal(sortName(stored), expected, `forced ${JSON.stringify(input)}`);
  }
});

test('formerly divergent phonetic cases match their recorded native results', () => {
  assert.equal(fixture.phoneticCases.length, 6);
  for (const { input, expected } of fixture.phoneticCases) {
    assert.equal(sortName({ Name: input }), expected, input);
  }
});

test('portable Unicode resources contain ordered, unique, pinned text mappings', () => {
  assert.equal(data.unicodeVersion, '10.0.0');
  // All words from the pinned ICU Thai dictionary in the binary search's UTF-16 order.
  assert.equal(thaiDictionary.words.length, 26382);
  assert.equal(createHash('sha256').update(thaiDictionary.words.join('\n')).digest('hex'),
    '2a78d928ee99bc375bc648aa8224a9c36b9d86aed886a673538a4874c1d27340');
  assert.equal(data.han.length, 412);
  const hanCharacters = data.han.flatMap(([, characters]) => [...characters]);
  assert.equal(hanCharacters.length, 41327);
  assert.equal(new Set(hanCharacters).size, hanCharacters.length);
  for (const [reading] of data.han) assert.match(reading, /^[a-z]+$/u);
  for (const ranges of [data.categories, data.scripts, data.ideographic]) {
    let previous = -1;
    for (const [start, end] of ranges) {
      assert.ok(typeof start === 'number' && typeof end === 'number');
      assert.ok(start > previous && end >= start && end < 0x110000);
      previous = end;
    }
  }
  for (const { url, sha256 } of sources.sources) {
    assert.match(url, /^https:\/\/raw\.githubusercontent\.com\/unicode-org\//u);
    assert.match(sha256, /^[a-f\d]{64}$/u);
  }
});

test('SortName keeps its ASCII gate and configured preprocessing order', () => {
  assert.equal(sortName({ Name: 'Hello!' }), 'hello!');
  assert.equal(sortName({ Name: 'é!' }), 'e!');
  assert.equal(sortName({ Name: 'Hello！' }), 'hello');
  assert.equal(sortName({ Name: '中，文' }), 'zhong wen');
  assert.equal(sortName({ Name: '中，文' }, { configuration: { SortRemoveCharacters: ['，'] } }), 'zhong wen');
  assert.equal(sortName({ Name: 'A，B' }, { configuration: { SortReplaceCharacters: ['，'] } }), 'a b');
  assert.equal(sortName({ Name: '１' }), '0000000001');
  assert.equal(sortName({ Name: '𝟚' }), '𝟚');
  assert.equal(sortName({ Name: '⑩' }), '⑩');
});

test('long mixed-script names retain all supported and unknown letters', () => {
  const input = '中a𠮷'.repeat(2048);
  assert.equal(sortName({ Name: input }), 'zhonga 𠮷 '.repeat(2048).trimEnd());
});

test('kana lookahead, iteration marks and Han spacing survive repeated script boundaries', () => {
  const phrase = 'っカ|シヾ|キャヽ|中文';
  const expected = 'kka|shiji|kyakya|zhong wen';
  assert.equal(sortName({ Name: Array(256).fill(phrase).join('|') }), Array(256).fill(expected).join('|'));
});
