import { BindingError } from './binding.js';
import { bindJsonModel, type JsonModelObject, type JsonModelObjectRule, type JsonModelRule, type JsonModelScalar, type JsonModelSchema } from './json-model-binding.js';
import { isJsonDateTime, jsonDateTimeUtcTicks } from './json-date-time.js';
import { formatUtcTicks } from '../syncplay/time.js';
import type { UserDataService } from '../sessions/user-data.js';

const nullable = (type: JsonModelScalar, clrType: string): JsonModelRule => ({ type, clrType: `System.${clrType}`, nullable: true });
const fields = {
  Rating: nullable('double', 'Double'), PlayedPercentage: nullable('double', 'Double'),
  UnplayedItemCount: nullable('integer', 'Int32'), PlaybackPositionTicks: nullable('long', 'Int64'),
  PlayCount: nullable('integer', 'Int32'), IsFavorite: nullable('boolean', 'Boolean'),
  Likes: nullable('boolean', 'Boolean'), LastPlayedDate: nullable('datetime', 'DateTime'),
  Played: nullable('boolean', 'Boolean'), Key: nullable('string', 'String'), ItemId: nullable('string', 'String')
};
const schema = { definitions: { UpdateUserItemDataDto: { defaults: Object.fromEntries(Object.keys(fields).map(name => [name, null])), fields } } } satisfies JsonModelSchema;
const root = { type: 'object', clrType: 'MediaBrowser.Model.Dto.UpdateUserItemDataDto', reference: 'UpdateUserItemDataDto', nullable: true } satisfies JsonModelObjectRule;

export function bindUserDataDto(body: unknown, source?: string | null) {
  return bindJsonModel(body, { schema, root, source });
}

type BoundUserData = JsonModelObject & Parameters<UserDataService['update']>[2];
function isBoundUserData(dto: JsonModelObject): dto is BoundUserData {
  const { IsFavorite, Likes, Played, PlayCount, PlaybackPositionTicks, LastPlayedDate, Rating } = dto;
  return (IsFavorite == null || typeof IsFavorite === 'boolean') && (Likes == null || typeof Likes === 'boolean')
    && (Played == null || typeof Played === 'boolean') && (PlayCount == null || typeof PlayCount === 'number')
    && (PlaybackPositionTicks == null || typeof PlaybackPositionTicks === 'bigint' || typeof PlaybackPositionTicks === 'number')
    && (LastPlayedDate == null || typeof LastPlayedDate === 'string') && (Rating == null || typeof Rating === 'number');
}

export function bindUserDataBody(body: unknown, source?: string | null) {
  const dto = bindUserDataDto(body, source);
  if (dto == null) throw new BindingError('', 'A non-empty request body is required.');
  if (dto.LastPlayedDate != null) {
    if (!isJsonDateTime(dto.LastPlayedDate)) throw new TypeError('Expected a bound JSON DateTime.');
    dto.LastPlayedDate = formatUtcTicks(jsonDateTimeUtcTicks(dto.LastPlayedDate));
  }
  if (!isBoundUserData(dto)) throw new TypeError('Expected bound user item data.');
  return dto;
}
