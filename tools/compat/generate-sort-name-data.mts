import { createHash } from 'node:crypto';
import pinned from '../../src/library/resources/sort-name-sources.json' with { type: 'json' };

const root = 'https://raw.githubusercontent.com/unicode-org/icu/release-60-1/';
const sources = {
  han: root + 'icu4c/source/data/translit/Hani_Latn.txt',
  spacing: root + 'icu4c/source/data/translit/Han_Spacedhan.txt',
  latin: root + 'icu4c/source/data/translit/Latin_ASCII.txt',
  cyrillic: root + 'icu4c/source/data/translit/Cyrl_Latn.txt',
  arabic: root + 'icu4c/source/data/translit/Arab_Latn.txt',
  armenian: root + 'icu4c/source/data/translit/Latn_Armn.txt',
  georgian: root + 'icu4c/source/data/translit/Geor_Latn.txt',
  thaana: root + 'icu4c/source/data/translit/Latn_Thaa.txt',
  hebrew: root + 'icu4c/source/data/translit/Hebr_Latn.txt',
  devanagari: root + 'icu4c/source/data/translit/Devanagari_InterIndic.txt',
  tamil: root + 'icu4c/source/data/translit/Tamil_InterIndic.txt',
  indicLatin: root + 'icu4c/source/data/translit/InterIndic_Latin.txt',
  devanagariFilter: root + 'icu4c/source/data/translit/Deva_Latn.txt',
  tamilFilter: root + 'icu4c/source/data/translit/Taml_Latn.txt',
  thai: root + 'icu4c/source/data/translit/ThaiLogical_Latin.txt',
  thaiLogical: root + 'icu4c/source/data/translit/Thai_ThaiLogical.txt',
  thaiSemi: root + 'icu4c/source/data/translit/Thai_ThaiSemi.txt',
  thaiFilter: root + 'icu4c/source/data/translit/Thai_Latn.txt',
  bopomofo: root + 'icu4c/source/data/translit/Latn_Bopo.txt',
  pinyin: root + 'icu4c/source/data/translit/Latin_NumericPinyin.txt',
  thaiWords: root + 'icu4c/source/data/brkitr/dictionaries/thaidict.txt',
  thaiBreak: root + 'icu4j/main/classes/core/src/com/ibm/icu/text/ThaiBreakEngine.java',
  greek: root + 'icu4c/source/data/translit/Grek_Latn.txt',
  kana: root + 'icu4c/source/data/translit/Latn_Kana.txt',
  hiragana: root + 'icu4c/source/data/translit/Hira_Kana.txt',
  hiraganaFilter: root + 'icu4c/source/data/translit/Hira_Latn.txt',
  hangul: root + 'icu4c/source/data/translit/Latin_ConjoiningJamo.txt',
  hangulFilter: root + 'icu4c/source/data/translit/Hang_Latn.txt',
  scriptRuns: root + 'icu4j/main/classes/translit/src/com/ibm/icu/text/AnyTransliterator.java',
  characters: root + 'icu4c/source/data/unidata/UnicodeData.txt',
  scripts: 'https://raw.githubusercontent.com/unicode-org/unicodetools/main/unicodetools/data/ucd/10.0.0-Update/Scripts.txt',
  properties: 'https://raw.githubusercontent.com/unicode-org/unicodetools/main/unicodetools/data/ucd/10.0.0-Update/PropList.txt',
  license: root + 'icu4c/LICENSE',
};

function literal(text: string, variables: Partial<Record<string, string>> = {}) {
  let result = '', quoted = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (ch === "'") {
      if (text[index + 1] === "'") { result += "'"; index++; }
      else quoted = !quoted;
    } else if (quoted) result += ch;
    else if (/[\s\u0085\u200e\u200f]/u.test(ch)) continue;
    else if (ch === '\\') {
      const escaped = /^\\(?:u([\da-f]{4})|U([\da-f]{8}))/iu.exec(text.slice(index));
      if (escaped) { result += String.fromCodePoint(parseInt(escaped[1] ?? escaped[2], 16)); index += escaped[0].length - 1; }
      else result += text[++index];
    } else if (ch === '$') {
      const name = /^\$\w+/u.exec(text.slice(index))?.[0];
      if (name === undefined || !Object.hasOwn(variables, name)) return null;
      result += variables[name]; index += name.length - 1;
    } else if (/[{}[\]|()*+?=]/u.test(ch)) return null;
    else result += ch;
  }
  return quoted ? null : result;
}

function statements(source: string) {
  return source.split('\n').flatMap((line): string[] => {
    if (/^\s*(?:#|::|$)/u.test(line)) return [];
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\' && !quoted) { i++; continue; }
      if (line[i] === "'") quoted = !quoted;
      if (!quoted && line[i] === ';') return [line.slice(0, i).trim()];
    }
    return [];
  });
}

function mappings(source: string, reverse = false) {
  const variables: Partial<Record<string, string>> = {}, result: Partial<Record<string, string>> = {};
  for (const statement of statements(source)) {
    const variable = /^(\$\w+)\s*=\s*(.*)$/u.exec(statement);
    if (variable) {
      const value = literal(variable[2], variables);
      if (value !== null) variables[variable[1]] = value;
      continue;
    }
    const pair = /^(.*?)\s*([→↔←])\s*(.*?)$/u.exec(statement);
    if (!pair || (reverse ? pair[2] === '→' : pair[2] === '←')) continue;
    const from = literal(reverse ? pair[3] : pair[1], variables);
    // Ante/post-context on the output side of a bidirectional rule constrains
    // only its inverse, not this direction's replacement text.
    const output = (reverse ? pair[1] : pair[3]).replace(/\s*\}.*$/u, '');
    const to = literal(output, variables);
    if (from !== null && from.length && to !== null && !Object.hasOwn(result, from)) result[from] = to;
  }
  return result;
}

// The inter-script alphabet and the ordered lookaround rules come from the
// same ICU data as the consonants, vowel signs and viramas they describe.
function indicRules(source: string) {
  const variables: Record<string, string> = {};
  const rules: Array<string[]> = [];
  const expand = (value: string) => value.replace(/\$\w+/gu, (name) => {
    if (!Object.hasOwn(variables, name)) throw new Error('Undefined InterIndic variable ' + name);
    return variables[name];
  }).replace(/\\u([\da-f]{4})/giu, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\s+/gu, '');
  for (const statement of statements(source)) {
    const variable = /^(\$\w+)\s*=\s*(.*)$/u.exec(statement);
    if (variable) { variables[variable[1]] = expand(variable[2]); continue; }
    const parts = statement.split('→');
    if (parts.length !== 2) throw new Error('Unexpected InterIndic rule: ' + statement);
    const [context, pattern] = parts[0].includes('{') ? parts[0].split('{') : ['', parts[0]];
    const [key, next = ''] = pattern.split('}');
    const value = literal(parts[1]);
    if (value === null) throw new Error('Unexpected InterIndic replacement: ' + statement);
    rules.push([expand(key), context.trim(), expand(next), value]);
  }
  return rules;
}

function ranges(source: string, wanted?: string) {
  return source.split('\n').flatMap((line): [number, number, string][] => {
    const m = /^([\dA-F]+)(?:\.\.([\dA-F]+))?\s*;\s*(\w+)/u.exec(line);
    return m && (!wanted || wanted === m[3]) ? [[parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16), m[3]]] : [];
  }).sort((a, b) => a[0] - b[0]);
}

const downloaded = Object.fromEntries(await Promise.all(Object.entries(sources).map(async ([name, url]) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const source = await response.text();
  const expected = pinned.sources.find(entry => entry.name === name && entry.url === url)?.sha256;
  if (!expected || createHash('sha256').update(source).digest('hex') !== expected) throw new Error(`Source digest mismatch: ${name}`);
  return [name, source];
})));
const hanGroups = new Map();
for (const match of downloaded.han.matchAll(/^\[([^\]]+)\]→([^;]+);$/gmu)) {
  if (/[\\\[]/u.test(match[1])) throw new Error('Unexpected Han set syntax');
  const chars = [...match[1]], expanded: Array<string> = [];
  for (let index = 0; index < chars.length; index++) {
    if (chars[index + 1] !== '-') expanded.push(chars[index]);
    else {
      const first = chars[index].codePointAt(0), last = chars[index + 2]?.codePointAt(0);
      if (!last || first >= last) throw new Error('Invalid Han range');
      for (let point = first; point <= last; point++) expanded.push(String.fromCodePoint(point));
      index += 2;
    }
  }
  const reading = match[2].normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();
  hanGroups.set(reading, (hanGroups.get(reading) ?? '') + expanded.join(''));
}
const categories: Array<number[]> = [], width: Partial<Record<string, string>> = {};
for (const line of downloaded.characters.split('\n')) {
  const fields = line.split(';');
  if (fields.length < 6) continue;
  const point = parseInt(fields[0], 16), category = fields[2];
  if (/^[LP]/u.test(category) || category === 'Mn' || category === 'Mc' || category === 'Me') {
    const prior = categories.at(-1);
    if (fields[1].endsWith(', Last>')) prior![1] = point;
    else if (prior && prior[1] + 1 === point && prior[2] === category) prior[1] = point;
    else categories.push([point, point, category]);
  }
  const decomposition = /^<(wide|narrow)> (.*)$/u.exec(fields[5]);
  if (decomposition) {
    const character = String.fromCodePoint(point);
    width[character] = character.normalize('NFKD');
  }
}
const data = {
  unicodeVersion: '10.0.0',
  han: [...hanGroups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  latin: mappings(downloaded.latin), cyrillic: mappings(downloaded.cyrillic),
  arabic: mappings(downloaded.arabic), kana: mappings(downloaded.kana, true),
  armenian: mappings(downloaded.armenian, true), georgian: mappings(downloaded.georgian),
  thaana: mappings(downloaded.thaana, true), width,
  hebrew: mappings(downloaded.hebrew),
  scripts: ranges(downloaded.scripts), categories,
  ideographic: ranges(downloaded.properties, 'Ideographic').map(([first, last]) => [first, last]),
};
if (data.han.length < 400 || Object.keys(data.latin).length < 600 || data.scripts.length < 1000) throw new Error('Incomplete sources');
const thaiDictionary = downloaded.thaiWords.split(/\r?\n/u).map((line: string) => line.trim()).filter(Boolean);
const files = {
  'sort-name-thai-dictionary.json': JSON.stringify({
    comments: thaiDictionary.filter((line: string) => line.startsWith('#')),
    words: thaiDictionary.filter((line: string) => !line.startsWith('#')).sort(),
  }, null, 2) + '\n',
  'sort-name-phonetic.json': JSON.stringify({
    devanagari: mappings(downloaded.devanagari), tamil: mappings(downloaded.tamil),
    indic: indicRules(downloaded.indicLatin), thai: mappings(downloaded.thai),
    bopomofo: mappings(downloaded.bopomofo, true),
  }, null, 2) + '\n',
  'sort-name-data.json': '{\n' + Object.entries(data).map(([key, value]) => {
    if (Array.isArray(value)) return `  ${JSON.stringify(key)}: [\n${value.map(row => '    ' + JSON.stringify(row)).join(',\n')}\n  ]`;
    return `  ${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replaceAll('\n', '\n  ')}`;
  }).join(',\n') + '\n}\n',
  'sort-name-unicode-license.txt': downloaded.license.slice(0, downloaded.license.indexOf('---------------------')).trimEnd() + '\n',
  'sort-name-sources.json': JSON.stringify({
    generator: 'tools/compat/generate-sort-name-data.mts', unicodeVersion: data.unicodeVersion,
    sources: Object.entries(sources).map(([name, url]) => ({ name, url,
      sha256: createHash('sha256').update(downloaded[name]).digest('hex') })),
    limitations: ['Static mappings are not a complete rule interpreter.', 'Context rules are implemented and tested in transliteration.ts.'],
  }, null, 2) + '\n',
};
// stdout is intentional: review and apply the generated text, without overwriting files.
console.log(JSON.stringify(files));
