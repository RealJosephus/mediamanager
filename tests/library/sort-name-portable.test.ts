import assert from 'node:assert/strict';
import test from 'node:test';
import { sortName } from '../../src/library/dto.js';

// Native results use the designated Jellyfin transform and ICU4N 60.1.0-alpha.356.
const cases = [
  ['Alpha 中文', 'alpha zhong wen'],
  ['東京', 'dong jing'],
  ['Καλημέρα', 'kalemera'],
  ['Привет', 'privet'],
  ['العربية', 'alʿrbyt'],
  ['हिन्दी', 'hindi'],
  ['ภาษาไทย', 'phasa thiy'],
  ['ｶﾞ', 'ga'],
  ['ｶﾟ', 'ka'],
  ['ﾊﾟ', 'pa'],
  ['ｿﾞ', 'zo'],
  ['ｳﾞ', 'vu'],
  ['￢', '¬'],
  ['中文，東京！', 'zhong wen dong jing'],
  ['हिन्दी भाषा', 'hindi bhasa'],
  ['क', 'ka'],
  ['का', 'ka'],
  ['कि', 'ki'],
  ['क्', 'k'],
  ['कक', 'kaka'],
  ['ँ', 'm'],
  ['अंक', 'anka'],
  ['தமிழ்', 'tamil'],
  ['தமிழ் மொழி', 'tamil moli'],
  ['த', 'ta'],
  ['த்', 't'],
  ['ㄇ', 'm1'],
  ['ㄇˊ', 'm2'],
  ['ㄇㄚ', 'ma1'],
  ['ㄇㄚˇ', 'ma3'],
  ['ㄓ', 'zhi1'],
  ['ㄋㄧˇ', 'ni3'],
  ['ㄅㄆㄇ', 'bpm1'],
  ['ภาษา', 'phasa'],
  ['ไทย', 'thiy'],
  ['ภาษา ไทย', 'phasa thiy'],
  ['ภาษาไทยภาษาไทย', 'phasa thiy phasa thiy'],
  ['เกาะ', 'keaa'],
  ['ขอบคุณ', 'khxbkhun'],
  ['หนังไทย', 'hnang thiy'],
];

test('portable SortName matches native syllables, tone numbers and word boundaries', () => {
  for (const [name, expected] of cases) {
    assert.equal(sortName({ Name: name }), expected, name);
    assert.equal(sortName({ Name: 'ignored', ForcedSortName: name }), expected, name);
  }
  assert.equal(sortName({ Name: '张国荣' }), 'zhang guo rong');
  assert.equal(sortName({ Name: '가나다' }), 'ganada');
  assert.equal(sortName({ Name: 'Crème brûlée' }), 'creme brulee');
  assert.equal(sortName({ Name: '👩🏽‍💻' }), '👩🏽‍💻');
  assert.equal(sortName({ Name: '2𝟚3' }), '0000000002𝟚0000000003');
  assert.equal(sortName({ Name: '𠮷' }), '𠮷', 'unmapped letters must not disappear');
  assert.equal(sortName({ Name: '中𠮷文' }), 'zhong 𠮷 wen', 'unknown letters within a supported run must not disappear');
  assert.equal(sortName({ Name: '中𠀀文' }), 'zhong he wen', 'the text table includes supplementary Han readings');
  assert.equal(sortName({ Name: 'ガ' }), sortName({ Name: 'ｶﾞ' }));
  assert.equal(sortName({ Name: 'ガ'.normalize('NFD') }), sortName({ Name: 'ガ' }));
});

test('portable SortName keeps forced names and Person rules without a stored-key fallback', () => {
  const forced = { Name: 'Should be ignored', ForcedSortName: '東京', SortName: 'stale' };
  const named = { Name: 'Alpha 中文', SortName: 'stale' };
  assert.equal(sortName(forced), 'dong jing');
  assert.equal(sortName(named), 'alpha zhong wen');
  assert.equal(sortName({ Type: 'Person', Name: ' 中文 ' }), '中文 ');
  assert.equal(sortName({ Type: 'Person', Name: 'name', ForcedSortName: ' 東京 ' }), '東京 ');
  assert.equal(sortName({ Name: 'The Movie-12' }), 'movie0000000012');
});
