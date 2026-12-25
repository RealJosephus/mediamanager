import { BindingError, booleanValue, guidValue, integerValue, notFound, queryValue } from './binding.js';
import { enumName, itemKinds, mediaTypes } from '../sessions/binding.js';
import { itemImageTypes } from '../library/dto.js';
import { controllerItemFields } from './item-fields.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';
import type { QueryValues } from './binding.js';
import type { RouteContext, RouteRegistrar } from './route-contracts.js';

function commaEnums(query: QueryValues, name: string, names: readonly string[]) {
  const values = [...query].filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
  const entries = values.length > 1 ? values : values[0]?.split(',').filter(Boolean) ?? [];
  return entries.flatMap(value => {
    try { return [String(enumName(value.trim(), names))]; } catch { return []; }
  });
}

function bindList(context: { query: QueryValues }, sortNames: readonly string[]) {
  const errors: Record<string, string[]> = {}, value = (name: string) => queryValue(context.query, name);
  const read = <Result>(name: string, reader: (value: string | undefined, name: string) => Result) => {
    try { return reader(value(name), name); }
    catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
  };
  const input = {
    startIndex: read<number | undefined>('startIndex', integerValue), limit: read<number | undefined>('limit', integerValue),
    parentId: read<string | undefined>('parentId', guidValue), recursive: read('recursive', (raw, name) => booleanValue(raw, name, true)),
    fields: commaEnums(context.query, 'fields', controllerItemFields),
    includeItemTypes: commaEnums(context.query, 'includeItemTypes', itemKinds),
    excludeItemTypes: commaEnums(context.query, 'excludeItemTypes', itemKinds),
    mediaTypes: commaEnums(context.query, 'mediaTypes', mediaTypes),
    sortBy: commaEnums(context.query, 'sortBy', sortNames),
    sortOrder: commaEnums(context.query, 'sortOrder', ['Ascending', 'Descending']),
    enableuserdata: read<boolean | undefined>('enableUserData', booleanValue), enableimages: read('enableImages', (raw, name) => booleanValue(raw, name, true)),
    imagetypelimit: read<number | undefined>('imageTypeLimit', integerValue),
  };
  const enableimagetypes = commaEnums(context.query, 'enableImageTypes', itemImageTypes);
  read<string | undefined>('userId', guidValue);
  if (Object.keys(errors).length) { const error = new BindingError('', ''); error.errors = errors; throw error; }
  return { ...input, ...(enableimagetypes.length ? { enableimagetypes } : {}) };
}

interface YearRouteServices {
  library: {
    queryYears(input: ReturnType<typeof bindList>, options?: { user?: UserSnapshot | null; hasUser?: boolean; signal?: AbortSignal }): unknown;
    getYearDto(year: number | undefined, options?: { resolveUser?: () => Promise<UserSnapshot | null> }): unknown;
  };
  users: Pick<UserService, 'getUser'>;
}
interface YearRouteBinding {
  optionalRequestUserId(context: RouteContext): string | null | undefined;
  embyYears(context: RouteContext): unknown;
  sortNames: readonly string[];
}

/** Register the scoped list and the independent by-name detail action. */
export function registerYearRoutes(add: RouteRegistrar, { library, users }: YearRouteServices, { optionalRequestUserId, embyYears, sortNames }: YearRouteBinding) {
  add('GET', '/Years', async context => {
    if (context.embyClient) return embyYears(context);
    const input = bindList(context, sortNames), userId = optionalRequestUserId(context);
    const hasUser = Boolean(userId && !/^0{32}$/u.test(userId));
    const user = hasUser ? await users.getUser(userId) : null;
    return library.queryYears(input, { user, hasUser, signal: context.signal });
  }, { abortOnDisconnect: true });
  add('GET', '/Years/{year}', async context => {
    const year = integerValue(context.params.year, 'year');
    const userId = optionalRequestUserId(context);
    return await library.getYearDto(year, { resolveUser: userId && !/^0{32}$/u.test(userId)
      ? () => users.getUser(userId) : undefined }) ?? notFound();
  });
}
