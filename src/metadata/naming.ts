import patterns from './naming-patterns.json' with { type: 'json' };
import { clrWhitespace as whitespace, clrTrim, clrTrimEnd } from './whitespace.js';

const compile = (source: string, flags = 'iu') => new RegExp(source.replaceAll('\\,', ',').replaceAll('[^\\s]', `[^${whitespace}]`).replaceAll('\\s', `[${whitespace}]`)
  .replaceAll('\\w', '[\\p{L}\\p{Mn}\\p{Nd}\\p{Pc}]').replaceAll('\\W', '[^\\p{L}\\p{Mn}\\p{Nd}\\p{Pc}]'), flags);
const years = compile(String.raw`(?:19|20)[0-9]{2}(?![0-9]|\W[0-9]{2}\W[0-9]{2})`, 'giu');
const punctuation = new Set('_,.()[]-');
const singleSeparators = new Set('_.()[]-');
const repeatedSeparators = new Set(' _.()[]-');
const lineBreaks = new Set('\r\n\u2028\u2029');
// Give the whitespace between bracket annotations one owner in the pattern.
const strings = patterns.CleanStrings.map(source => compile(source.replace(
  String.raw`((\s*\[[^\]]+\]\s*)+)`, String.raw`(\s*\[[^\]]+\](?:\s*\[[^\]]+\])*\s*)`)));

function previousCodePoint(value: string, end: number) {
  const last = value.charCodeAt(end - 1), preceding = value.charCodeAt(end - 2);
  return last >= 0xdc00 && last <= 0xdfff && preceding >= 0xd800 && preceding <= 0xdbff ? end - 2 : end - 1;
}

function findYear(name: string, separators: ReadonlySet<string>, repeated = false) {
  let scanned = 0, start = 0, result: { start: number; end: number; year: number } | undefined;
  for (const match of name.matchAll(years)) {
    let end = match.index - 1;
    if (!separators.has(name[end])) continue;
    if (repeated) {
      while (punctuation.has(name[end - 1]) && separators.has(name[end - 1])) end--;
    }
    if (end <= 0 || punctuation.has(name[end - 1])) continue;
    const last = previousCodePoint(name, end);
    while (scanned < last) {
      if (lineBreaks.has(name[scanned])) start = scanned + 1;
      scanned++;
    }
    if (last <= start) continue;
    // The pinned rules choose the leftmost start and a greedy title prefix.
    if (result && start !== result.start) break;
    result = { start, end, year: Number(match[0]) };
  }
  return result;
}

export function cleanMetadataName<Name extends string | null | undefined>(name: Name) {
  if (!name) return name;
  let result: string = name;
  for (const pattern of strings) {
    const match = pattern.exec(result);
    if (match?.groups && Object.hasOwn(match.groups, 'cleaned')) result = clrTrim(match.groups.cleaned);
  }
  return result;
}

export function parseMetadataName<Name extends string | null | undefined>(name: Name) {
  if (!name) return { Name: name, Year: null };
  const text = String(name);
  const year = findYear(text, singleSeparators) ?? findYear(text, repeatedSeparators, true);
  const title = year ? clrTrimEnd(text.slice(year.start, year.end)) : name;
  return { Name: cleanMetadataName(title), Year: year?.year ?? null };
}
