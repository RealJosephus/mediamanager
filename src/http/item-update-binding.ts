import resource from './resources/item-update-schema.json' with { type: 'json' };
import { bindJsonModel, validateJsonModel } from './json-model-binding.js';
import { readJsonModelResource } from './json-model-resource.js';
import { BindingError, member } from './binding.js';
import type { RouteBindingContext } from './route-contracts.js';
import { failureProperty } from '../core/operation-failure.js';
import { isJsonDateTime } from './json-date-time.js';
import type { JsonModelObject, JsonModelSchema } from './json-model-binding.js';
import { linkedFieldIds, nativeFieldValue } from '../metadata/fields.js';
import type { ItemMetadataEditRequest } from '../metadata/item-update.js';

const { definitions, root } = readJsonModelResource(resource.definitions, resource.item);
const schema = { definitions };
const embySchema = withLinkedFieldNames(schema);
export const itemUpdateDefinitions = definitions;

function withLinkedFieldNames({ definitions }: JsonModelSchema): JsonModelSchema {
  const definition = definitions[root.reference];
  const locks = definition?.fields.LockedFields;
  if (!definition || locks?.type !== 'array' || locks.item.type !== 'enum') throw new TypeError('Expected metadata field rules.');
  const item = { ...locks.item, values: { ...locks.item.values, ...linkedFieldIds } };
  return { definitions: { ...definitions, [root.reference]: {
    ...definition, fields: { ...definition.fields, LockedFields: { ...locks, item } },
  } } };
}

const stringFields = ['Name', 'ForcedSortName', 'Overview', 'OriginalTitle', 'OriginalLanguage', 'SeriesName', 'OfficialRating',
  'CustomRating', 'PreferredMetadataCountryCode', 'PreferredMetadataLanguage', 'DisplayOrder', 'AspectRatio', 'Album', 'Status', 'AirTime'] as const;
const numberFields = ['CriticRating', 'CommunityRating', 'IndexNumber', 'ParentIndexNumber', 'AirsAfterSeasonNumber',
  'AirsBeforeEpisodeNumber', 'AirsBeforeSeasonNumber', 'Height', 'ProductionYear'] as const;
const textLists = ['Genres', 'Taglines', 'Tags', 'ProductionLocations'] as const;
const nameLists = ['Studios', 'AlbumArtists', 'ArtistItems'] as const;
const enumLists = ['LockedFields', 'AirDays'] as const;
const dateFields = ['DateCreated', 'EndDate', 'PremiereDate'] as const;
const nullable = (test: (value: unknown) => boolean) => (value: unknown) => value == null || test(value);
const arrayOf = (test: (value: unknown) => boolean) => nullable(value => Array.isArray(value) && value.every(test));
const text = nullable(value => typeof value === 'string');
const number = nullable(value => typeof value === 'number');
const enumValue = (value: unknown) => typeof value === 'string' || typeof value === 'number';
const namePair = (value: unknown) => value != null && typeof value === 'object' && text(failureProperty(value, 'Name'));
const person = (value: unknown) => namePair(value) && text(failureProperty(value, 'Role')) && nullable(enumValue)(failureProperty(value, 'Type'));
const stringDictionary = nullable(value => {
  if (!(value instanceof Map)) return false;
  const entries: Iterable<[unknown, unknown]> = value;
  for (const [key, entry] of entries) if (typeof key !== 'string' || !text(entry)) return false;
  return true;
});

function isBoundItemEdit(value: JsonModelObject): value is JsonModelObject & ItemMetadataEditRequest {
  return stringFields.every(key => text(value[key])) && numberFields.every(key => number(value[key]))
    && textLists.every(key => arrayOf(text)(value[key])) && nameLists.every(key => arrayOf(nullable(namePair))(value[key]))
    && enumLists.every(key => arrayOf(enumValue)(value[key])) && dateFields.every(key => nullable(isJsonDateTime)(value[key]))
    && nullable(value => typeof value === 'boolean')(value.LockData) && nullable(enumValue)(value.Video3DFormat)
    && nullable(value => typeof value === 'bigint' || typeof value === 'number')(value.RunTimeTicks)
    && stringDictionary(value.ProviderIds) && arrayOf(nullable(person))(value.People);
}

// Emby Web submits the full item. Its editor updates the linked records, but
// the old Genres string array can still be present on the same document.
function bindEmbyLists(input: object, value: JsonModelObject) {
  for (const [source, target] of [['TagItems', 'Tags'], ['GenreItems', 'Genres']] as const) {
    const records = member(input, source);
    if (records == null) continue;
    if (!Array.isArray(records)) throw new BindingError(source, 'An array of linked items is required.');
    value[target] = records.map((record, index) => {
      const name = record && typeof record === 'object' && !Array.isArray(record) ? member(record, 'Name') : undefined;
      if (typeof name !== 'string' || !name.trim()) throw new BindingError(`${source}[${index}].Name`, 'A name is required.');
      return name;
    });
  }
}

export function bindItemUpdate(body: unknown, source?: string | null, context?: RouteBindingContext) {
  const model = context?.embyClient ? embySchema : schema;
  const value = bindJsonModel(body, { schema: model, root, source });
  if (value == null) throw new BindingError('', 'A non-empty request body is required.');
  if (context?.embyClient && body && typeof body === 'object') bindEmbyLists(body, value);
  const validated = validateJsonModel(value, { schema: model, root });
  if (!isBoundItemEdit(validated)) throw new TypeError('Expected bound native item edit input.');
  if (context?.embyClient && validated.LockedFields) validated.LockedFields = validated.LockedFields.map(nativeFieldValue);
  return validated;
}
