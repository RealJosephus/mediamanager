import { BindingError, booleanValue, guidValue, integerValue, queryValue } from './binding.js';
import { enumName, itemKinds, mediaTypes } from '../sessions/binding.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { QueryValues } from './binding.js';
import type { RouteContext, RouteRegistrar } from './route-contracts.js';

function commaEnums(query: QueryValues, name: string, names: readonly string[]) {
  const values = [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
  const entries = values.length > 1 ? values : values[0]?.split(',').filter(Boolean) ?? [];
  return entries.flatMap(value => {
    try { return [String(enumName(value.trim(), names))]; }
    catch { return []; }
  });
}

function bind(context: Pick<RouteContext, 'query' | 'params'>) {
  const errors: Record<string, string[]> = {}, value = (name: string) => queryValue(context.query, name);
  const read = <Result>(supplied: string | undefined, name: string, reader: (value: string | undefined, name: string) => Result) => {
    try { return reader(supplied, name); }
    catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
  };
  const userId = read<string | undefined>(context.params.userId ?? value('userId'), 'userId', guidValue);
  const input = {
    mediaTypes: commaEnums(context.query, 'mediaType', mediaTypes),
    itemTypes: commaEnums(context.query, 'type', itemKinds),
    startIndex: read<number | undefined>(value('startIndex'), 'startIndex', integerValue),
    limit: read<number | undefined>(value('limit'), 'limit', integerValue),
    enableTotalRecordCount: read(value('enableTotalRecordCount'), 'enableTotalRecordCount', (raw, name) => booleanValue(raw, name, false)),
  };
  if (Object.keys(errors).length) { const error = new BindingError('', ''); error.errors = errors; throw error; }
  return { userId, input };
}

interface SuggestionsLibrary {
  querySuggestions(input: ReturnType<typeof bind>['input'], options?: { user?: UserSnapshot | null; signal?: AbortSignal }): unknown;
}
interface SuggestionsRequestUser {
  optionalRequestUser(context: RouteContext, userId?: string): Promise<UserSnapshot | null>;
}

export function registerSuggestionsRoutes(add: RouteRegistrar, { library }: { library: SuggestionsLibrary }, { optionalRequestUser }: SuggestionsRequestUser) {
  add('GET', ['/Items/Suggestions', '/Users/{userId}/Suggestions'], async context => {
    const { userId, input } = bind(context);
    const user = await optionalRequestUser(context, userId);
    return library.querySuggestions(input, { user, signal: context.signal });
  }, { abortOnDisconnect: true });
}
