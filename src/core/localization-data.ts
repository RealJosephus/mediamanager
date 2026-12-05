import { readFile, readdir } from 'node:fs/promises';
import { ordinalIgnoreCaseEquals, ordinalIgnoreCaseKey } from '../storage/ordinal-comparer.js';
import { clrTrim } from '../metadata/whitespace.js';
import countries from './resources/countries.json' with { type: 'json' };

const unratedValues = ['n/a', 'unrated', 'not rated', 'nr'];
const present = (value: string | null | undefined): value is string => value !== null && value !== undefined && value !== '';

export interface RatingScore {
  score: number;
  subScore: number | null;
}

export interface ParentalRating {
  Name: string;
  RatingScore: RatingScore | null;
  Value: number | null;
}

interface RatingSystem {
  countryCode: string;
  values: Map<string, RatingScore>;
}

interface RatingResource {
  countryCode: string;
  ratings?: { ratingStrings: string[]; ratingScore: RatingScore }[];
}

export interface CultureInfo {
  Name: string;
  DisplayName: string;
  TwoLetterISOLanguageName: string;
  ThreeLetterISOLanguageName: string;
  ThreeLetterISOLanguageNames: string[];
}

function tryParseRatingAsScore(value: string) {
  // Int32.TryParse(NumberStyles.Integer) accepts U+0009..000D and U+0020
  // around a sign and digits. Jellyfin removes every trailing '+' before calling it.
  const candidate = value.replace(/\++$/u, '').replace(/\0+$/u, '');
  if (!/^[\x09-\x0d\x20]*[+-]?[0-9]+[\x09-\x0d\x20]*$/u.test(candidate)) return null;
  let parsed;
  try { parsed = BigInt(candidate); }
  catch { return null; }
  return parsed >= -2147483648n && parsed <= 2147483647n ? Number(parsed) : null;
}

function createRatingResolver({ ratingSystems, cultures }: { ratingSystems: readonly RatingSystem[]; cultures: readonly CultureInfo[] },
  defaultCountry: string | null = 'US') {
  const systems = new Map(ratingSystems.map(system => [ordinalIgnoreCaseKey(system.countryCode), system]));
  const system = (country: string) => systems.get(ordinalIgnoreCaseKey(country));
  const lookup = (dictionary: ReadonlyMap<string, RatingScore>, rating: string) => dictionary.get(ordinalIgnoreCaseKey(rating));
  const isUnrated = (rating: string) => unratedValues.some(value => ordinalIgnoreCaseEquals(value, clrTrim(rating)));
  const findLanguage = (language: string) => cultures.find(culture => ordinalIgnoreCaseEquals(language, culture.DisplayName)
    || ordinalIgnoreCaseEquals(language, culture.Name)
    || culture.ThreeLetterISOLanguageNames.some(value => ordinalIgnoreCaseEquals(language, value))
    || ordinalIgnoreCaseEquals(language, culture.TwoLetterISOLanguageName));

  const resolve = (rating: string, countryCode?: string | null): RatingScore | null => {
    const numeric = tryParseRatingAsScore(rating);
    if (numeric !== null) return { score: numeric, subScore: null };
    rating = clrTrim(ordinalIgnoreCaseKey(rating).replaceAll('RATED :', '').replaceAll('RATED:', '').replaceAll('RATED ', ''));
    const selectedCountry = present(countryCode) ? countryCode : defaultCountry;
    // The native dictionary lookup is reached after numeric and unrated early
    // returns. An explicitly null server country cannot be a dictionary key.
    if (selectedCountry == null) throw new TypeError("Value cannot be null. (Parameter 'key')");
    const selected = system(selectedCountry);
    if (selected) {
      const direct = lookup(selected.values, rating);
      if (direct !== undefined) return direct;
      const countryText = String(countryCode ?? defaultCountry);
      if (present(countryCode) && rating.length > countryText.length
        && ordinalIgnoreCaseEquals(rating.slice(0, countryText.length), countryText)
        && ['-', ':'].includes(rating[countryText.length])) {
        const normalized = lookup(selected.values, clrTrim(rating.slice(countryText.length + 1)));
        if (normalized !== undefined) return normalized;
      }
    }
    const us = system('us');
    const usValue = us && lookup(us.values, rating);
    if (usValue !== undefined) return usValue;
    for (const candidate of ratingSystems) {
      const value = lookup(candidate.values, rating);
      if (value !== undefined) return value;
    }
    for (const separator of [':', '-']) {
      if (!rating.includes(separator)) continue;
      const countryPart = clrTrim(rating.slice(0, rating.indexOf(separator)));
      const ratingPart = clrTrim(rating.slice(rating.lastIndexOf(separator) + 1));
      if (!ratingPart) continue;
      const resolvedCountry = system(countryPart)?.countryCode ?? findLanguage(countryPart)?.TwoLetterISOLanguageName;
      const countrySystem = resolvedCountry != null ? system(resolvedCountry) : undefined;
      if (countrySystem) {
        const value = lookup(countrySystem.values, ratingPart);
        if (value !== undefined) return value;
        const separatedNumeric = tryParseRatingAsScore(ratingPart);
        if (separatedNumeric !== null) return { score: separatedNumeric, subScore: null };
        // A recognized system prefix owns the value. Unknown and explicitly
        // unrated suffixes are both handled as unrated, without another fallback.
        return null;
      }
      return getRatingScore(ratingPart, resolvedCountry);
    }
    return null;
  };

  function getRatingScore(rating: unknown, countryCode?: string | null): RatingScore | null {
    if (rating === null || rating === undefined || rating === '') throw new TypeError('Rating must not be empty.');
    const text = String(rating);
    if (isUnrated(text)) return null;
    const whole = resolve(text, countryCode);
    if (whole !== null) return structuredClone(whole);
    const parts = text.split('/').map(clrTrim).filter(Boolean);
    if (parts.length === 1) return null;
    for (const part of parts) {
      if (isUnrated(part)) continue;
      const value = resolve(part, countryCode);
      if (value !== null) return structuredClone(value);
    }
    return null;
  }
  return getRatingScore;
}

async function createLocalizationData() {
  const resource = new URL('./resources/', import.meta.url);
  const cultures: CultureInfo[] = (await readFile(new URL('iso6392.txt', resource), 'utf8')).split(/\r?\n/).filter(line=>line.trim()).flatMap(line=>{
    const parts = line.split('|');
    if (parts.length !== 5) throw new Error('Invalid ISO culture resource.');
    if (!parts[3].trim()) return [];
    const twoLetter = parts[2].trim() ? parts[2] : '';
    const threeLetter = parts[1].trim() ? [parts[0],parts[1]] : [parts[0]];
    return [{Name:twoLetter.includes('-')?twoLetter:parts[3],DisplayName:parts[3],TwoLetterISOLanguageName:twoLetter,
      ThreeLetterISOLanguageName:threeLetter[0],ThreeLetterISOLanguageNames:threeLetter}];
  });
  const ratings = new Map<string, ParentalRating[]>();
  const ratingSystems: RatingSystem[] = [];
  const ratingsRoot = new URL('ratings/', resource);
  for (const file of (await readdir(ratingsRoot)).sort()) {
    const system: RatingResource = JSON.parse(await readFile(new URL(file, ratingsRoot), 'utf8'));
    const values = new Map<string, ParentalRating & { RatingScore: RatingScore }>();
    for (const entry of system.ratings ?? []) for (const name of entry.ratingStrings) {
      const key = ordinalIgnoreCaseKey(name), previous = values.get(key);
      values.set(key, { Name: previous?.Name ?? name, RatingScore: entry.ratingScore, Value: entry.ratingScore?.score ?? null });
    }
    ratings.set(ordinalIgnoreCaseKey(system.countryCode), [...values.values()]);
    ratingSystems.push({ countryCode: system.countryCode, values: new Map([...values].map(([key, value]) => [key, value.RatingScore])) });
  }
  const resolvers = new Map<string | null | undefined, ReturnType<typeof createRatingResolver>>();
  const resolverSystems: Record<string, Record<string, [score: number, subScore: number | null]>> = {};
  const resolverOrder: string[] = [];
  for (const system of ratingSystems) {
    const country = ordinalIgnoreCaseKey(system.countryCode);
    resolverOrder.push(country);
    resolverSystems[country] = Object.fromEntries([...system.values]
      .map(([name, score]): [string, [number, number | null]] => [name, [score.score, score.subScore]]));
  }
  const resolverLanguages: Record<string, string> = {};
  const languageAliases: string[] = [], languageDisplayNames: string[] = [];
  for (const culture of cultures) {
    const aliases = [culture.DisplayName, culture.Name,
      ...culture.ThreeLetterISOLanguageNames, culture.TwoLetterISOLanguageName];
    for (const alias of aliases) {
      const key = ordinalIgnoreCaseKey(alias);
      // findLanguage returns the first culture in the frozen resource order.
      if (!Object.hasOwn(resolverLanguages, key)) {
        resolverLanguages[key] = ordinalIgnoreCaseKey(culture.TwoLetterISOLanguageName);
        languageAliases.push(alias);
        languageDisplayNames.push(culture.DisplayName);
      }
    }
  }
  const parentalRatingResolverData = Object.freeze({
    systems: Object.freeze(resolverSystems),
    order: Object.freeze(resolverOrder),
    languages: Object.freeze(resolverLanguages),
  });
  const languageResolverData = Object.freeze({
    aliases: Object.freeze(languageAliases), displayNames: Object.freeze(languageDisplayNames),
  });
  const resolver = (country?: string | null) => {
    const key = country == null ? country : ordinalIgnoreCaseKey(country);
    const existing = resolvers.get(key);
    if (existing) return existing;
    const created = createRatingResolver({ ratingSystems, cultures }, country);
    resolvers.set(key, created);
    return created;
  };
  return {
    countries,
    findLanguage(language: unknown) {
      if (language == null || language === '') return null;
      return cultures.find(culture => ordinalIgnoreCaseEquals(language, culture.DisplayName)
        || ordinalIgnoreCaseEquals(language, culture.Name)
        || culture.ThreeLetterISOLanguageNames.some(name => ordinalIgnoreCaseEquals(language, name))
        || ordinalIgnoreCaseEquals(language, culture.TwoLetterISOLanguageName)) ?? null;
    },
    languageResolverData() {
      return languageResolverData;
    },
    cultures(culture = 'en-US') {
      const unique = new Map<string, CultureInfo>();
      for (const item of cultures) if (!unique.has(item.DisplayName.toLowerCase())) unique.set(item.DisplayName.toLowerCase(), item);
      let collator;
      try { collator = new Intl.Collator(culture); }
      catch (error) {
        if (!(error instanceof RangeError)) throw error;
        collator = new Intl.Collator('en-US');
      }
      return [...unique.values()].sort((a,b)=>collator.compare(a.DisplayName,b.DisplayName));
    },
    options: [{Name:'English',Value:'en-US'}],
    parentalRatings(country = 'US') {
      const values = structuredClone(ratings.get(ordinalIgnoreCaseKey(country)) ?? []);
      values.push({Name:'Unrated',Value:null,RatingScore:null});
      const standaloneScores: [name: string, score: number][] = [['Approved',0],['10',10],['13',13],['14',14],['21',21],['XXX',1000],['Banned',1001]];
      for (const [name,score] of standaloneScores) {
        const exists = score === 21 ? values.some(value=>value.Value !== null && value.Value >= 21) : values.some(value=>value.Value===score);
        if (!exists) values.push({Name:name,Value:score,RatingScore:{score,subScore:null}});
      }
      return values.sort((a,b)=> (a.Value ?? -Infinity)-(b.Value ?? -Infinity) ||
        (a.RatingScore?.subScore ?? -Infinity)-(b.RatingScore?.subScore ?? -Infinity));
    },
    ratingScore(rating: unknown, countryCode?: string | null, defaultCountry: string | null = 'US') {
      return resolver(defaultCountry)(rating, countryCode);
    },
    parentalRatingResolverData() {
      return parentalRatingResolverData;
    },
  };
}

// Resource loading is shared by HTTP and library code. Top-level initialization
// makes the rating resolver authoritative even for standalone LibraryService
// instances instead of silently falling back to stored development-era values.
const localizationData = await createLocalizationData();

export function loadLocalizationData() { return localizationData; }
export const getRatingScore = (rating: unknown, countryCode?: string | null, defaultCountry?: string | null) =>
  localizationData.ratingScore(rating, countryCode, defaultCountry);
