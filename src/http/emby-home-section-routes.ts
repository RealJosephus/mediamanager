import { BindingError, booleanValue, guidValue, noContent, queryValue } from './binding.js';
import { bindJsonModel, type JsonModelObject, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { embyTextResponse } from './client-protocol.js';
import { changeHomeSections, getHomeSections, readHomeLayout, saveHomeSection } from '../users/emby-home-sections.js';
import { sectionItems, type SectionServices } from './emby-section-items.js';
import { failureProperty } from '../core/operation-failure.js';
import { ordinalIgnoreCaseEquals } from '../storage/ordinal-comparer.js';
import type { RouteContext, RouteParameters, RouteRegistrar } from './route-contracts.js';

const string = { type: 'string', nullable: true, clrType: 'System.String' } satisfies JsonModelRule;
const boolean = { type: 'boolean', nullable: true, allowString: true, clrType: 'System.Boolean' } satisfies JsonModelRule;
const integer = { type: 'integer', nullable: false, clrType: 'System.Int32' } satisfies JsonModelRule;
const strings = { type: 'array', nullable: true, clrType: 'System.String[]', item: string } satisfies JsonModelRule;
const enumeration = (values: readonly string[]): JsonModelRule => ({ type: 'enum', nullable: true, clrType: 'System.Int32', values: Object.fromEntries(values.map((name, index) => [name, index])) });
const queryFields: Record<string, JsonModelRule> = Object.fromEntries(['StudioIds', 'TagIds', 'GenreIds', 'CollectionTypes'].map(key => [key, strings]));
for (const key of ['IsFavorite', 'IsPlayed', 'IsMovie', 'IsSeries', 'IsSports', 'IsNews', 'IsRepeat', 'IsResumable']) queryFields[key] = boolean;
const sectionFields: Record<string, JsonModelRule> = Object.fromEntries(['Id', 'UserId', 'Name', 'CustomName', 'Subtitle', 'SectionType', 'CollectionType', 'DisplayMode',
  'ViewType', 'ImageType', 'ParentId', 'SortBy', 'SortOrder', 'PremiumFeature', 'PremiumMessage'].map(key => [key, string]));
Object.assign(sectionFields, { ItemTypes: strings, ExcludedFolders: strings, Monitor: strings, CardSizeOffset: integer,
  RefreshInterval: { ...integer, nullable: true }, IncludeNextUpInResume: { ...boolean, nullable: false },
  ScrollDirection: enumeration(['Horizontal', 'Vertical']), Query: { type: 'object', nullable: true, reference: 'HomeQuery', clrType: 'HomeQuery' },
  TextInfo: { type: 'object', nullable: true, reference: 'TextInfo', clrType: 'TextInfo' } } satisfies Record<string, JsonModelRule>);
const schema = { definitions: {
  TextInfo: { defaults: { Level: 'Normal' }, fields: { Id: string, Name: string, Text: string, Level: { ...enumeration(['Normal', 'Warning', 'Error']), nullable: false } } },
  HomeQuery: { defaults: { StudioIds: [], TagIds: [], GenreIds: [], CollectionTypes: [] }, fields: queryFields },
  HomeSection: { defaults: { Id: null, ItemTypes: [], ExcludedFolders: [], CardSizeOffset: 0, IncludeNextUpInResume: true, Query: null }, fields: sectionFields },
  SectionChange: { defaults: { Ids: null, NewIndex: 0 }, fields: { Ids: strings, NewIndex: integer } },
} } satisfies JsonModelSchema;
const bind = (reference: keyof typeof schema.definitions) => (body: unknown, source: string) =>
  bindJsonModel(body, { schema, root: { type: 'object', reference, clrType: reference } satisfies JsonModelObjectRule, source });

type HomeSectionInput = Parameters<typeof saveHomeSection>[2];
function isHomeSection(input: JsonModelObject): input is HomeSectionInput {
  const { Id, SectionType, Monitor, Query } = input;
  return (Id == null || typeof Id === 'string') && (SectionType == null || typeof SectionType === 'string')
    && (Monitor == null || Array.isArray(Monitor) && Monitor.every((entry: unknown) => entry === null || typeof entry === 'string'))
    && (Query == null || typeof Query === 'object' && !Array.isArray(Query));
}
const bindHomeSection = bind('HomeSection'), bindChange = bind('SectionChange');
function bindSave(body: unknown, source: string): HomeSectionInput {
  const section = bindHomeSection(body, source);
  if (section == null || !isHomeSection(section)) throw new TypeError('Expected a bound home section.');
  return section;
}

export function registerEmbyHomeSectionRoutes(add: RouteRegistrar, services: Parameters<typeof getHomeSections>[0] & SectionServices) {
  const owner = (context: Pick<RouteContext, 'params' | 'auth'>) => {
    const requested = guidValue(context.params.userId, 'userId');
    return context.auth.IsAdministrator ? requested : context.auth.UserId;
  };
  const run = <Body>(operation: (context: RouteContext<Body, undefined, RouteParameters>, userId: string | undefined) => unknown) =>
    async (context: RouteContext<Body, undefined, RouteParameters>) => {
    try { return await operation(context, owner(context)); }
    catch (error) {
      if (error instanceof BindingError) return embyTextResponse(500, error.message);
      const status = failureProperty(error, 'status'), message = failureProperty(error, 'message');
      if ((status === 400 || status === 404 || status === 500) && typeof message === 'string') return embyTextResponse(status, message);
      throw error;
    }
  };
  add('GET', '/Users/{userId}/HomeSections', run<undefined>(async (context, userId) => {
    const value = queryValue(context.query, 'IsEditMode');
    let isEditMode;
    try { isEditMode = booleanValue(value, 'IsEditMode', false); }
    catch { return embyTextResponse(500, `String '${value}' was not recognized as a valid Boolean.`); }
    return getHomeSections(services, userId, { isEditMode, displayMode: queryValue(context.query, 'DisplayMode') });
  }));
  add('GET', '/Users/{userId}/Sections/{sectionId}/Items', run<undefined>(async (context, userId) => {
    // Resolve the public layout for this viewer on every request. In particular,
    // an expanded library ID is not a grant to read it after a policy change.
    const { user, sections } = await readHomeLayout(services, userId);
    const section = sections.find(row => ordinalIgnoreCaseEquals(row.Id, context.params.sectionId));
    if (!section) return embyTextResponse(500, 'Object reference not set to an instance of an object.');
    return sectionItems(services, user, section, context.query, context.signal);
  }), { abortOnDisconnect: true });
  add('POST', '/Users/{userId}/HomeSections', run<HomeSectionInput>(async (context, userId) => {
    await saveHomeSection(services, userId, context.body); return noContent();
  }), { body: true, bindBody: bindSave });
  for (const action of ['Move', 'Delete']) add('POST', '/Users/{userId}/HomeSections/' + action, run<ReturnType<typeof bindChange>>(async (context, userId) => {
    await changeHomeSections(services, userId, action, context.body); return noContent();
  }), { body: true, bindBody: bindChange });
}
