import assert from 'node:assert/strict';
import { dateText } from '../../src/library/records.js';

type WireObject = Record<string, unknown>;
type ProjectedProblem<T> = T extends object ? T | (Omit<T, 'traceId'> & { traceId: string }) : T;

function isWireObject(value: unknown): value is WireObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Request traces belong to the root ProblemDetails document. A metadata key
// with the same spelling is ordinary business data, and absence stays visible.
export function projectProblemTrace<T>(body: T, status?: unknown): ProjectedProblem<T>;
export function projectProblemTrace(body: unknown, status: unknown = isWireObject(body) ? body.status : undefined): unknown {
  if (!isWireObject(body) || typeof status !== 'number'
    || !Number.isInteger(status) || status < 400 || status > 599
    || body.status !== status || typeof body.title !== 'string' || !Object.hasOwn(body, 'traceId')) return body;
  assert.ok(typeof body.traceId === 'string');
  assert.ok(body.traceId.length > 0);
  return { ...body, traceId: '$trace' };
}

// PlaybackInfoResponse has a root correlation ID and declared media source /
// stream paths. Identically named metadata and headers are not those roles.
export function projectPlaybackInfoBody(body: unknown, { status, path = value => value }: {
  status?: number; path?: (value: string) => unknown;
} = {}): unknown {
  if (!isWireObject(body)
    || status !== 200 || !Array.isArray(body.MediaSources)) return projectProblemTrace(body, status);
  const source = structuredClone(body);
  if (Object.hasOwn(source, 'PlaySessionId')) {
    assert.ok(typeof source.PlaySessionId === 'string'); assert.ok(source.PlaySessionId.length > 0);
    source.PlaySessionId = '$play-session';
  }
  const withPath = (value: unknown) => isWireObject(value) && typeof value.Path === 'string'
    ? { ...value, Path: path(value.Path) } : value;
  const mediaSources = source.MediaSources as unknown[];
  source.MediaSources = mediaSources.map(value => {
    const result = withPath(value);
    return isWireObject(result) && Array.isArray(result.MediaStreams)
      ? { ...result, MediaStreams: result.MediaStreams.map(withPath) } : result;
  });
  return source;
}

const identityFields = new Set(['Id', 'ItemId', 'ParentId', 'UserId', 'OwnerId', 'ChannelId', 'ProgramId', 'SeasonId', 'SeriesId',
  'AlbumId', 'DisplayPreferencesId', 'PrimaryImageItemId', 'ParentLogoItemId', 'ParentBackdropItemId',
  'ParentThumbItemId', 'ParentPrimaryImageItemId', 'ChannelPrimaryImageItemId']);
const dateFields = new Set(['DateCreated', 'DateLastMediaAdded',
  'PremiereDate', 'StartDate', 'EndDate']);
const namedItems = new Set(['GenreItems', 'ArtistItems', 'AlbumArtists', 'Studios', 'People']);
const nestedItems = new Set(['CurrentProgram']);

type ItemRole = 'item' | 'source' | 'stream' | 'named' | 'userdata';
interface FieldContext { kind: ItemRole; field: string; owner: WireObject }
type FieldProjection = (value: string, context: FieldContext) => unknown;
interface ItemProjectionOptions {
  status?: number;
  serverId?: string;
  serverToken?: string;
  identity?: FieldProjection;
  path?: FieldProjection;
  date?: FieldProjection;
  item?: (value: WireObject) => unknown;
}

// Traverse declared DTO roles, rather than names found in arbitrary objects.
// ProviderIds, headers, unknown properties and descriptive text stay literal.
export function projectItemBody(value: unknown, { status, serverId, serverToken = '$server', identity = value => value, path = value => value,
  date = value => dateText(value), item = value => value }: ItemProjectionOptions = {}): unknown {
  const fields = (source: unknown, kind: ItemRole, owner: WireObject): unknown => {
    if (!isWireObject(source)) return source;
    return Object.fromEntries(Object.entries(source).map(([key, entry]) => {
      const context = { kind, field: key, owner };
      if (kind === 'item' && key === 'ServerId' && serverId !== undefined) {
        assert.equal(entry, serverId, 'The DTO must identify its actual isolated server.');
        return [key, serverToken];
      }
      if (identityFields.has(key) && typeof entry === 'string') return [key, identity(entry, context)];
      if (key === 'Path' && typeof entry === 'string' && ['item', 'source', 'stream'].includes(kind)) return [key, path(entry, context)];
      if ((kind === 'item' && dateFields.has(key) || kind === 'userdata' && key === 'LastPlayedDate')
        && typeof entry === 'string') return [key, date(entry, context)];
      if (kind === 'item' && namedItems.has(key) && Array.isArray(entry)) return [key, entry.map(value => fields(value, 'named', source))];
      if (kind === 'item' && nestedItems.has(key)) return [key, dto(entry)];
      if (kind === 'item' && key === 'UserData') return [key, fields(entry, 'userdata', source)];
      if (kind === 'item' && key === 'MediaSources' && Array.isArray(entry)) return [key, entry.map(value => fields(value, 'source', source))];
      if (['item', 'source'].includes(kind) && key === 'MediaStreams' && Array.isArray(entry)) return [key, entry.map(value => fields(value, 'stream', source))];
      return [key, entry];
    }));
  };
  const dto = (value: unknown): unknown => isWireObject(value)
    && typeof value.Id === 'string' && typeof value.Type === 'string' ? fields(item(value), 'item', value) : value;
  if (Array.isArray(value)) return value.map(dto);
  if (isWireObject(value) && Array.isArray(value.Items)) return { ...value, Items: value.Items.map(dto) };
  if (isWireObject(value) && typeof value.Id === 'string' && typeof value.Type === 'string') return dto(value);
  return status === undefined ? value : projectProblemTrace(value, status);
}
