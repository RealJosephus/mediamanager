import { readFileSync } from 'node:fs';
import { ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';

export interface CultureInfo {
  Name: string;
  DisplayName: string;
  TwoLetterISOLanguageName: string;
  ThreeLetterISOLanguageName: string;
  ThreeLetterISOLanguageNames: string[];
}

const claimed = new Set<string>();
const index = new Map<string, CultureInfo>();
const bibliographic = new Map<string, string>();
export const cultures: readonly CultureInfo[] = readFileSync(new URL('./resources/iso6392.txt', import.meta.url), 'utf8')
  .split(/\r?\n/u).filter(line => line.trim()).flatMap(line => {
    const parts = line.split('|');
    if (parts.length !== 5) throw new Error('Invalid ISO culture resource.');
    if (!parts[3].trim()) return [];
    const tag = parts[2].trim() ? parts[2] : '';
    const codes = parts[1].trim() ? [parts[0], parts[1]] : [parts[0]];
    if (parts[1].trim()) {
      const alias = ordinalIgnoreCaseKey(parts[1]);
      if (!bibliographic.has(alias)) bibliographic.set(alias, parts[0]);
    }
    // The first entry claims a shared code. Later regional variants expose
    // their tag first so language pickers can distinguish them.
    const key = ordinalIgnoreCaseKey(parts[0]);
    if (claimed.has(key) && tag) codes.unshift(tag);
    claimed.add(key);
    const culture = { Name: tag.includes('-') ? tag : parts[3], DisplayName: parts[3],
      TwoLetterISOLanguageName: tag, ThreeLetterISOLanguageName: codes[0], ThreeLetterISOLanguageNames: codes };
    for (const name of [culture.DisplayName, culture.Name, ...codes, tag]) {
      const alias = ordinalIgnoreCaseKey(name);
      if (alias && !index.has(alias)) index.set(alias, culture);
    }
    Object.freeze(codes);
    return [Object.freeze(culture)];
  });
Object.freeze(cultures);

export const legacyLanguageTags = { pob: 'pt-br', pb: 'pt-br', pop: 'pt-pt', 'es-mx': 'es-419' } as const;
for (const [name, tag] of Object.entries(legacyLanguageTags)) {
  const entry = index.get(ordinalIgnoreCaseKey(tag));
  if (!entry) throw new Error('Missing language for alias ' + name);
  index.set(ordinalIgnoreCaseKey(name), entry);
}

export function findLanguage(value: unknown): CultureInfo | null {
  return typeof value === 'string' && value ? index.get(ordinalIgnoreCaseKey(value)) ?? null : null;
}

/** ISO 639-2/B to 639-2/T, preserving channel tags and unknown stream codes. */
export function streamLanguage(value: string | null | undefined) {
  return value ? bibliographic.get(ordinalIgnoreCaseKey(value)) ?? value : value;
}
