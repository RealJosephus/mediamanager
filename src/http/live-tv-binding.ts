import { bindJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelScalar, type JsonModelSchema } from './json-model-binding.js';
import { BindingError } from './binding.js';
import { formatUtcTicks } from '../syncplay/time.js';
import { isJsonDateTime, jsonDateTimeUtcTicks } from './json-date-time.js';

interface ProgramsBindingValues {
  sortNames: readonly string[];
  fields: readonly string[];
  imageTypes: readonly string[];
}
interface ProgramsBody extends Record<string, unknown> {
  userid?: string;
  fields?: string[];
}

function isProgramsBody(value: Record<string, unknown>): value is ProgramsBody {
  const { userid, fields } = value;
  return (userid === undefined || typeof userid === 'string')
    && (fields === undefined || Array.isArray(fields) && fields.every((field: unknown) => typeof field === 'string'));
}

export function programsBodyBinding({ sortNames, fields: itemFields, imageTypes }: ProgramsBindingValues) {
  const scalar = (type: JsonModelScalar, clrType: string): JsonModelRule => ({ type, clrType: 'System.' + clrType, nullable: true });
  const enumeration = (clrType: string, names: readonly string[]): JsonModelRule => ({ type: 'enum', clrType, nullable: false,
    values: Object.fromEntries(names.map((name, index) => [name, index])) });
  const list = (type: string, item: JsonModelRule, delimiter = ','): JsonModelRule => ({ type: 'array', clrType: `System.Collections.Generic.IReadOnlyList\`1[${type}]`,
    nullable: true, item, delimiter, converterArrayRoot: true });
  const guid = scalar('guid', 'Guid');
  const booleanNames = ['HasAired', 'IsAiring', 'IsMovie', 'IsSeries', 'IsNews', 'IsKids', 'IsSports', 'EnableImages', 'EnableUserData'];
  const dates = ['MinStartDate', 'MaxStartDate', 'MinEndDate', 'MaxEndDate'];
  const fields: Readonly<Record<string, JsonModelRule>> = { UserId: guid, LibrarySeriesId: guid, SeriesTimerId: scalar('string', 'String'),
    ...Object.fromEntries(booleanNames.map(name => [name, scalar('boolean', 'Boolean')])),
    ...Object.fromEntries(dates.map(name => [name, scalar('datetime', 'DateTime')])),
    ...Object.fromEntries(['StartIndex', 'Limit', 'ImageTypeLimit'].map(name => [name, scalar('integer', 'Int32')])),
    EnableTotalRecordCount: { type: 'boolean', clrType: 'System.Boolean', nullable: false },
    ChannelIds: list('System.Guid', { ...guid, nullable: false }), GenreIds: list('System.Guid', { ...guid, nullable: false }),
    Genres: list('System.String', scalar('string', 'String'), '|'),
    SortBy: list('Jellyfin.Database.Implementations.Enums.ItemSortBy', enumeration('Jellyfin.Database.Implementations.Enums.ItemSortBy', sortNames)),
    SortOrder: list('Jellyfin.Data.Enums.SortOrder', enumeration('Jellyfin.Data.Enums.SortOrder', ['Ascending', 'Descending'])),
    Fields: list('MediaBrowser.Model.Querying.ItemFields', enumeration('MediaBrowser.Model.Querying.ItemFields', itemFields)),
    EnableImageTypes: list('MediaBrowser.Model.Entities.ImageType', enumeration('MediaBrowser.Model.Entities.ImageType', imageTypes)) };
  const reference = 'Jellyfin.Api.Models.LiveTvDtos.GetProgramsDto';
  const schema = { definitions: { [reference]: { fields,
    defaults: { ...Object.fromEntries(Object.keys(fields).map(name => [name, null])), EnableTotalRecordCount: true } } } } satisfies JsonModelSchema;
  const root = { type: 'object', clrType: reference, reference, nullable: true } satisfies JsonModelObjectRule;
  function projectField(key: string, value: unknown): unknown {
    if (dates.includes(key)) {
      if (!isJsonDateTime(value)) throw new TypeError('Expected a bound JSON DateTime.');
      return formatUtcTicks(jsonDateTimeUtcTicks(value));
    }
    if (key === 'Fields' || ['SortBy', 'SortOrder', 'EnableImageTypes'].includes(key)) {
      if (!Array.isArray(value)) throw new TypeError('Expected a bound JSON model list.');
      return key === 'Fields' ? value.filter((entry: unknown): entry is string => typeof entry === 'string') : value.map(String);
    }
    return value;
  }
  return { body: true as const, bodyType: reference, bodyParameter: 'body', bindBody(body: unknown, source?: string | null) {
    const result = bindJsonModel(body, { schema, root, source });
    if (result == null) throw new BindingError('body', 'The body field is required.');
    const projected = Object.fromEntries(Object.entries(result).filter(([, value]) => value != null).map(([key, value]) => [
      key.toLowerCase(), projectField(key, value),
    ]));
    if (!isProgramsBody(projected)) throw new TypeError('Expected a bound programs query.');
    return projected;
  } };
}
