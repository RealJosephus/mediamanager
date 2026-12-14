import resource from './resources/item-update-schema.json' with { type: 'json' };
import { bindJsonModel, validateJsonModel } from './json-model-binding.js';
import { readJsonModelResource } from './json-model-resource.js';
import { BindingError } from './binding.js';
import { failureProperty } from '../core/operation-failure.js';
import { isJsonDateTime } from './json-date-time.js';
import type { JsonModelObject } from './json-model-binding.js';
import type { ItemMetadataEditRequest } from '../metadata/item-update.js';

const { definitions, root } = readJsonModelResource(resource.definitions, resource.item);
const schema = { definitions };
const item = definitions[root.reference];
const embySchema = { definitions: { ...definitions, [root.reference]: { ...item, fields: {
  ...item.fields, Video3DFormat: { ...item.fields.Video3DFormat, emptyStringAsNull: true },
} } } };
export const itemUpdateDefinitions = definitions;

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

export function bindItemUpdate(body: unknown, source?: string | null, { embyClient = false } = {}) {
  const value = bindJsonModel(body, { schema: embyClient ? embySchema : schema, root, source });
  if (value == null) throw new BindingError('', 'A non-empty request body is required.');
  const validated = validateJsonModel(value, { schema, root });
  if (!isBoundItemEdit(validated)) throw new TypeError('Expected bound native item edit input.');
  return validated;
}
