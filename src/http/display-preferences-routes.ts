import { BindingError, guidValue, queryValue, noContent, httpError } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { displayPreferenceEnums, type DisplayPreferencesService } from '../users/display-preferences-service.js';
import { clrTrim } from '../metadata/whitespace.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteParameters, RouteRegistrar } from './route-contracts.js';

const string = { type: 'string', clrType: 'System.String', nullable: true } satisfies JsonModelRule;
const boolean = { type: 'boolean', clrType: 'System.Boolean', nullable: false } satisfies JsonModelRule;
const integer = { type: 'integer', clrType: 'System.Int32', nullable: false } satisfies JsonModelRule;
const enumRule = (type: keyof typeof displayPreferenceEnums): JsonModelRule => ({ type: 'enum', clrType: 'Jellyfin.Database.Implementations.Enums.' + type, nullable: false,
  values: Object.fromEntries(displayPreferenceEnums[type].map((name, index) => [name, index])) });
const schema = { definitions: { DisplayPreferencesDto: {
  defaults: { Id: null, ViewType: null, SortBy: null, IndexBy: null, RememberIndexing: false,
    PrimaryImageHeight: 250, PrimaryImageWidth: 250, CustomPrefs: new Map<string, string | null>(), ScrollDirection: 'Horizontal',
    ShowBackdrop: true, RememberSorting: false, SortOrder: 'Ascending', ShowSidebar: false, Client: null },
  required: ['CustomPrefs'],
  fields: { Id: string, ViewType: string, SortBy: string, IndexBy: string, RememberIndexing: boolean,
    PrimaryImageHeight: integer, PrimaryImageWidth: integer,
    CustomPrefs: { type: 'dictionary', clrType: 'System.Collections.Generic.Dictionary`2[System.String,System.String]', nullable: true, item: string },
    ScrollDirection: enumRule('ScrollDirection'), ShowBackdrop: boolean, RememberSorting: boolean,
    SortOrder: enumRule('SortOrder'), ShowSidebar: boolean, Client: string }
} } } satisfies JsonModelSchema;
const root = { type: 'object', reference: 'DisplayPreferencesDto', clrType: 'MediaBrowser.Model.Dto.DisplayPreferencesDto' } satisfies JsonModelObjectRule;
const settingsRoot = { type: 'dictionary', clrType: 'System.Collections.Generic.Dictionary`2[System.String,System.String]',
  nullable: false, item: string } satisfies JsonModelRule;

type DisplayPreferenceInput = Parameters<DisplayPreferencesService['update']>[3];
function isStringDictionary(value: unknown): value is ReadonlyMap<string, string | null> {
  if (!(value instanceof Map)) return false;
  const entries: ReadonlyMap<unknown, unknown> = value;
  for (const [key, entry] of entries) if (typeof key !== 'string' || entry !== null && typeof entry !== 'string') return false;
  return true;
}

function bindUserSettings(body: unknown, source: string) {
  if (body == null) throw new BindingError('', 'A non-empty request body is required.');
  const result = bindJsonModel(body, { schema, root: settingsRoot, source });
  if (!isStringDictionary(result)) throw new TypeError('Expected a bound user settings dictionary.');
  return result;
}
function bindBody(body: unknown, source: string): DisplayPreferenceInput {
  if (body == null) throw new BindingError('', 'A non-empty request body is required.');
  const result = bindJsonModel(body, { schema, root, source });
  try { validateJsonModel(result, { schema, root }); }
  catch (error) { if (error instanceof BindingError) error.modelValidated = true; throw error; }
  const value = result ?? {};
  const { IndexBy, ShowBackdrop, ShowSidebar, ScrollDirection, CustomPrefs, SortBy, SortOrder, RememberIndexing, RememberSorting } = value;
  if ((IndexBy !== null && typeof IndexBy !== 'string') || (SortBy !== null && typeof SortBy !== 'string')
    || typeof ShowBackdrop !== 'boolean' || typeof ShowSidebar !== 'boolean'
    || typeof ScrollDirection !== 'string' && typeof ScrollDirection !== 'number'
    || typeof SortOrder !== 'string' && typeof SortOrder !== 'number'
    || typeof RememberIndexing !== 'boolean' || typeof RememberSorting !== 'boolean' || !isStringDictionary(CustomPrefs)) {
    throw new TypeError('Expected bound display preferences.');
  }
  return { ...value, IndexBy, ShowBackdrop, ShowSidebar, ScrollDirection, CustomPrefs, SortBy, SortOrder, RememberIndexing, RememberSorting };
}
function bindQuery(query: QueryValues, params: { displayPreferencesId: string }) {
  const errors: Record<string, string[]> = {}, client = queryValue(query, 'client');
  if (clrTrim(params.displayPreferencesId) === '') errors.displayPreferencesId = ['The displayPreferencesId field is required.'];
  if (client == null || clrTrim(client) === '') errors.client = ['The client field is required.'];
  let userId: string | undefined;
  try { const raw = queryValue(query, 'userId'); userId = raw == null || clrTrim(raw) === '' ? undefined : guidValue(raw, 'userId'); }
  catch (error) { if (!(error instanceof BindingError)) throw error; Object.assign(errors, error.errors); }
  if (Object.keys(errors).length) { const error = new BindingError('', 'One or more validation errors occurred.'); error.errors = errors; throw error; }
  if (client === undefined) throw new TypeError('Expected a bound display preferences client.');
  return { client, userId };
}

const bindUserSettingsQuery = (_query: QueryValues, params: RouteParameters) => guidValue(params.userId, 'userId');

function authorizeUserSettings(auth: RouteAuthentication, userId: string | undefined) {
  if (userId !== auth.UserId && !auth.IsAdministrator) throw httpError(403, 'Forbidden');
}

function displayUser(auth: RouteAuthentication, userId: string | undefined) {
  const target = userId && !/^0{32}$/u.test(userId) ? userId : auth.UserId ?? '00000000000000000000000000000000';
  authorizeUserSettings(auth, target);
  return target;
}

type DisplayPreferencesRouteService = Pick<DisplayPreferencesService, 'getUserSettings' | 'updateUserSettings' | 'get' | 'update'>;

export function registerDisplayPreferencesRoutes(add: RouteRegistrar,
  { displayPreferences }: { displayPreferences?: DisplayPreferencesRouteService }) {
  if (!displayPreferences) return;
  for (const [method, suffix] of [['GET', ''], ['POST', ''], ['POST', '/Partial']]) {
    const path = '/UserSettings/{userId}' + suffix;
    if (method === 'GET') add(method, path, async ({ auth, queryInput }) => {
      authorizeUserSettings(auth, queryInput);
      return displayPreferences.getUserSettings(queryInput);
    }, { bindQuery: bindUserSettingsQuery });
    else add(method, path, async ({ auth, queryInput, body }) => {
      authorizeUserSettings(auth, queryInput);
      await displayPreferences.updateUserSettings(queryInput, body, { partial: Boolean(suffix) });
      return noContent();
    }, { bindQuery: bindUserSettingsQuery, body: true, bindBody: bindUserSettings, bodyType: settingsRoot.clrType });
  }
  add('GET', '/DisplayPreferences/{displayPreferencesId}', async ({ auth, params, queryInput }) =>
    displayPreferences.get(params.displayPreferencesId, displayUser(auth, queryInput.userId), queryInput.client), { bindQuery });
  add('POST', '/DisplayPreferences/{displayPreferencesId}', async ({ auth, params, queryInput, body }) => {
    await displayPreferences.update(params.displayPreferencesId, displayUser(auth, queryInput.userId), queryInput.client, body);
    return noContent();
  }, { bindQuery, body: true, bindBody, bodyParameter: 'displayPreferences', bodyType: root.clrType });
}
