import { BindingError } from './binding.js';
import { parseLegacyPlayedDateValue } from '../core/invariant-date-parse.js';

type DateQuery = URLSearchParams | readonly string[] | string | null | undefined;
type PlayedDateOptions = NonNullable<Parameters<typeof parseLegacyPlayedDateValue>[1]> & { name?: string };

function isRepeatedQuery(query: DateQuery): query is readonly string[] {
  return Array.isArray(query);
}

export function parsePlayedDate(query: DateQuery, { name = 'datePlayed', now = new Date(), offsetMinutes }: PlayedDateOptions = {}) {
  const values = query instanceof URLSearchParams ? [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value) : isRepeatedQuery(query) ? query : query == null ? [] : [query];
  // LegacyDateTimeModelBinder intentionally does not bind repeated values.
  if (values.length !== 1) return undefined;
  const raw = values[0], result = parseLegacyPlayedDateValue(raw, { now, offsetMinutes });
  if (result !== null) return result;
  throw new BindingError(name, `The value '${raw}' is not valid.`);
}
