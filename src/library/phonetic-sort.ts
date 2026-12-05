import { readFileSync } from 'node:fs';
import rules from './resources/sort-name-phonetic.json' with { type: 'json' };

type IndicRule = { key: string; before: string; after?: RegExp; value: string };
const indic = new Map<string, IndicRule[]>();
for (const [key, before, next, value] of rules.indic) {
  const group = indic.get(key[0]) ?? [];
  group.push({ key, before, after: next ? new RegExp('^' + next, 'u') : undefined, value });
  indic.set(key[0], group);
}

function literalTransform(map: Readonly<Record<string, string>>) {
  const keys = Object.keys(map).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(keys.map(key => key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu');
  return (value: string) => value.replace(pattern, key => map[key]);
}
const devanagari = literalTransform(rules.devanagari), tamil = literalTransform(rules.tamil);
const thaiLatin = literalTransform(rules.thai);

function interIndicLatin(input: string) {
  let output = '';
  for (let at = 0; at < input.length;) {
    const previous = output.at(-1) ?? '';
    const match = indic.get(input[at])?.find(rule => input.startsWith(rule.key, at)
      && (!rule.after || rule.after.test(input.slice(at + rule.key.length, at + rule.key.length + 2)))
      && (rule.before !== '$vowels' || /[aeiour\u0304\u0325\u0306]/u.test(previous))
      && (rule.before !== '$forceIndependentMatra' || previous !== '' && !/[\p{L}\u0300-\u034c]/u.test(previous)));
    if (match) { output += match.value; at += match.key.length; }
    else output += input[at++];
  }
  return output.normalize('NFC');
}
export function indicLatin(value: string, script: 'Devanagari' | 'Tamil') {
  const filter = script === 'Tamil'
    ? /[௦ஂ-ஃஅ-ஊஎ-ஐஒ-கங-சஜஞ-டண-தந-பம-வஷ-ஹா-ூெ-ைொ-்ௗ௧-௲ஶ]+/gu
    : /[ँ-ःऄअ-ह़-्ॐ-॔क़-९ॽ]+/gu;
  const alphabet = script === 'Tamil' ? tamil : devanagari;
  return value.replace(filter, run => interIndicLatin(alphabet(run.normalize('NFD'))));
}

const bopomofo: Readonly<Record<string, string>> = rules.bopomofo;
const syllables = new RegExp(Object.keys(bopomofo).sort((a, b) => b.length - a.length).join('|'), 'gu');
export function bopomofoLatin(value: string) {
  return value.replace(syllables, (syllable, offset: number) => {
    const reading = bopomofo[syllable];
    return /[ˉˊˇˋ˙]/u.test(value[offset + syllable.length] ?? '') ? reading.replace(/1$/u, '') : reading;
  });
}

// The native Any-BreakInternal transform finds dictionary words before
// reordering leading vowels. Use ICU 60's dictionary and three-word lookahead.
let thaiWords: string[] | undefined;
function candidates(text: string, start: number, words: readonly string[]) {
  const ends: number[] = [];
  let low = 0, prefix = 0;
  for (let end = start + 1; end <= text.length; end++) {
    const part = text.slice(start, end);
    let high = words.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (words[mid] < part) low = mid + 1;
      else high = mid;
    }
    if (!words[low]?.startsWith(part)) break;
    prefix++;
    if (words[low] === part) ends.push(end);
  }
  return { ends, prefix };
}
function thaiBoundaries(text: string, words: readonly string[]) {
  if (text.length < 4) return text;
  const parts: string[] = [];
  const at = (start: number) => candidates(text, start, words);
  for (let start = 0; start < text.length;) {
    const first = at(start).ends;
    let end = first.at(-1) ?? start;
    if (first.length > 1 && end < text.length) {
      for (const candidate of first.reverse()) {
        const second = at(candidate).ends;
        if (!second.length) continue;
        end = candidate;
        if (second.at(-1) === text.length || second.some(next => at(next).ends.length)) break;
      }
    }
    if (end < text.length && end - start < 3) {
      const following = at(end);
      if (!following.ends.length && (end === start || following.prefix < 3)) {
        do { end++; } while (end < text.length && (/[ัเ-ไ]/u.test(text[end - 1])
          || !/[ก-ฮเ-ไ]/u.test(text[end]) || !at(end).ends.length));
      }
    }
    while (end < text.length && /\p{M}/u.test(text[end])) end++;
    if (end < text.length && !at(end).ends.length) {
      if (text[end] === 'ฯ' && !/[ฯๆ]/u.test(text[end - 1])) end++;
      if (text[end] === 'ๆ' && text[end - 1] !== 'ๆ') end++;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts.join(' ');
}
export function thaiSortLatin(value: string) {
  thaiWords ??= readFileSync(new URL('./resources/sort-name-thai-dictionary.txt', import.meta.url), 'utf8')
    .split(/\r?\n/u).map(line => line.trim()).filter(line => line && !line.startsWith('#')).sort();
  const words = thaiWords;
  const segmented = value.replace(/[ก-ฺเ-๎]+/gu, run => thaiBoundaries(run, words));
  return thaiLatin(segmented.replace(/([เ-ไ])([ก-ฺๅ-๛])/gu, '$2$1'));
}
