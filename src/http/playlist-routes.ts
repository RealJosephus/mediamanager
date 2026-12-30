import { BindingError, HttpResult, commaGuidValues, commaStringValues, guidValue, integerValue, member, noContent, queryValue } from './binding.js';
import { bindJsonModel, validateJsonModel, type JsonModelObjectRule, type JsonModelRule, type JsonModelSchema } from './json-model-binding.js';
import { enumName, mediaTypes } from '../sessions/binding.js';
import { clrTrim } from '../metadata/whitespace.js';
import { itemImageTypes } from '../library/dto.js';
import { PlaylistAccessError } from '../library/playlist-access.js';
import { controllerItemFields } from './item-fields.js';
import { embyListMembers } from './list-members.js';
import { configurationCheck, resourceSnapshot } from './configuration-revision.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';
import type { QueryValues } from './binding.js';
import type { RouteAuthentication, RouteContext, RouteRegistrar } from './route-contracts.js';

const zeroGuid = '00000000000000000000000000000000';

const guid = { type: 'guid', clrType: 'System.Guid', preserveEmptyGuid: true } satisfies JsonModelRule;
const permissions = 'MediaBrowser.Model.Entities.PlaylistUserPermissions';
const createDto = 'Jellyfin.Api.Models.PlaylistDtos.CreatePlaylistDto';
const createRoot = { type: 'object', reference: createDto, clrType: createDto, nullable: true } satisfies JsonModelObjectRule;
const createSchema = { definitions: {
  [createDto]: { defaults: { Name: null, Ids: [], UserId: null, MediaType: null, Users: [], IsPublic: true },
    required: ['Name', 'Ids', 'Users'], jsonRequired: ['Name'], fields: {
      Name: { type: 'string', clrType: 'System.String', nullable: true },
      Ids: { type: 'array', clrType: 'System.Collections.Generic.IReadOnlyList`1[System.Guid]', item: guid,
        delimiter: ',', converterArrayRoot: true, nullable: true },
      UserId: { ...guid, nullable: true },
      MediaType: { type: 'enum', clrType: 'Jellyfin.Data.Enums.MediaType', nullable: true,
        values: Object.fromEntries(mediaTypes.map((name, index) => [name, index])) },
      Users: { type: 'array', clrType: 'System.Collections.Generic.IReadOnlyList`1[' + permissions + ']', nullable: true,
        item: { type: 'object', reference: permissions, clrType: permissions } },
      IsPublic: { type: 'boolean', clrType: 'System.Boolean' },
    } },
  [permissions]: { defaults: { UserId: zeroGuid, CanEdit: false }, fields: {
    UserId: guid, CanEdit: { type: 'boolean', clrType: 'System.Boolean' },
  } },
} } satisfies JsonModelSchema;

interface PlaylistUserEntry { UserId: string; CanEdit: boolean }
function isPlaylistUserEntry(value: unknown): value is PlaylistUserEntry {
  return value !== null && typeof value === 'object' && 'UserId' in value && typeof value.UserId === 'string'
    && 'CanEdit' in value && typeof value.CanEdit === 'boolean';
}
function bindCreateBody(body: unknown, source: string) {
  const options = { schema: createSchema, root: createRoot, source };
  const parsed = validateJsonModel(bindJsonModel(body, options), options);
  if (parsed == null) return parsed;
  const { Name, Ids, UserId, MediaType, Users, IsPublic } = parsed;
  if (typeof Name !== 'string' || (UserId !== null && typeof UserId !== 'string') || typeof IsPublic !== 'boolean'
    || (MediaType !== null && typeof MediaType !== 'string' && typeof MediaType !== 'number')
    || !Array.isArray(Ids) || !Ids.every((id: unknown): id is string => typeof id === 'string')
    || !Array.isArray(Users) || !Users.every(isPlaylistUserEntry)) {
    throw new TypeError('Expected a bound playlist request.');
  }
  return { Name, Ids, UserId, MediaType, Users, IsPublic };
}

function bindCreateQuery(query: QueryValues) {
  const name = queryValue(query, 'name'), userId = queryValue(query, 'userId');
  const rawType = queryValue(query, 'mediaType');
  let mediaType: string | number | undefined;
  if (rawType) try { mediaType = enumName(rawType, mediaTypes); } catch { /* Native nullable enum binding leaves it unset. */ }
  return { name: name && clrTrim(name) ? name : undefined, ids: commaGuidValues(query, 'ids'),
    userId: guidValue(userId && clrTrim(userId), 'userId'), mediaType };
}

function nullableBoolean(body: object, name: string) {
  const value = member(body, name);
  if (value == null || typeof value === 'boolean') return value;
  throw new BindingError(name, `The ${name} field must be a boolean.`);
}

function nullableIds(body: object) {
  const value = member(body, 'Ids');
  if (value == null) return value;
  if (typeof value === 'string') {
    const result: string[] = [];
    for (const entry of value.split(',').filter(Boolean)) {
      try {
        const parsed = guidValue(entry.trim(), 'Ids');
        if (parsed !== undefined) result.push(parsed);
      }
      catch { /* The native delimited converter ignores malformed string entries. */ }
    }
    return result;
  }
  if (!Array.isArray(value)) throw new BindingError('Ids', 'The Ids field must be an array or comma-delimited string.');
  return value.map((entry: unknown) => entry == null ? zeroGuid : guidValue(entry, 'Ids'));
}

function nullableUsers(body: object) {
  const value = member(body, 'Users');
  if (value == null) return value;
  if (!Array.isArray(value)) throw new BindingError('Users', 'The Users field must be an array.');
  return value.map((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BindingError(`Users[${index}]`, 'The playlist user must be an object.');
    }
    const rawId = member(entry, 'UserId');
    const rawEdit = member(entry, 'CanEdit');
    if (rawEdit != null && typeof rawEdit !== 'boolean') {
      throw new BindingError(`Users[${index}].CanEdit`, 'The CanEdit field must be a boolean.');
    }
    return { UserId: rawId == null ? zeroGuid : guidValue(rawId, `Users[${index}].UserId`), CanEdit: rawEdit ?? false };
  });
}

function updateBody(body: object) {
  const Name = member(body, 'Name');
  if (Name != null && typeof Name !== 'string') throw new BindingError('Name', 'The Name field must be a string.');
  return { name: Name, ids: nullableIds(body), users: nullableUsers(body), isPublic: nullableBoolean(body, 'IsPublic') };
}

function updateUserBody(body: object) {
  return { canEdit: nullableBoolean(body, 'CanEdit') };
}

type PlaylistUser = NonNullable<RouteAuthentication['User']> | UserSnapshot;
interface PlaylistAccess { user: PlaylistUser; embyEntries?: boolean }
type PlaylistRead = PlaylistAccess & { signal: AbortSignal };
interface PlaylistRouteService {
  create(input: PlaylistAccess & { name: string; ids: readonly string[]; mediaType?: string | number | null; users: readonly PlaylistUserEntry[]; isPublic: boolean }): unknown;
  getSnapshot(id: string | undefined, options: PlaylistRead): Promise<{ value: unknown; revision: unknown }>;
  update(id: string | undefined, options: PlaylistAccess & ReturnType<typeof updateBody> & { check?: (revision: unknown) => void }): unknown;
  getUsers(id: string | undefined, options: PlaylistRead): unknown;
  getUser(id: string | undefined, userId: string | undefined, options: PlaylistRead): unknown;
  updateUser(id: string | undefined, userId: string | undefined, options: PlaylistAccess & ReturnType<typeof updateUserBody>): unknown;
  removeUser(id: string | undefined, userId: string | undefined, options: PlaylistAccess): unknown;
  getAdditionSnapshot(id: string | undefined, ids: readonly string[], options: PlaylistAccess): Promise<{ value: unknown; revision: unknown }>;
  add(id: string | undefined, ids: readonly string[], options: PlaylistAccess & {
    position?: number; skipDuplicates?: boolean; check?: (revision: unknown) => void }): unknown;
  remove(id: string | undefined, ids: readonly string[], options: { user?: RouteAuthentication['User']; isApiKey?: boolean; embyEntries?: boolean }): unknown;
  move(id: string | undefined, itemId: string, newIndex: number | undefined, options: PlaylistAccess): unknown;
  getItems(id: string | undefined, options: PlaylistRead & { startIndex?: number; limit?: number; dtoOptions: Record<string, string> }): unknown;
}

export function registerPlaylistRoutes(add: RouteRegistrar, { playlists, users }: { playlists?: PlaylistRouteService; users: Pick<UserService, 'getUser'> }) {
  const invoke = async <T>(action: (service: PlaylistRouteService) => T) => {
    if (!playlists) throw Object.assign(new Error('Managed playlists require persistent application paths.'), { status: 501 });
    try { return await action(playlists); }
    catch (error) {
      if (!(error instanceof PlaylistAccessError)) throw error;
      if (error.status === 403) throw new HttpResult(403);
      throw new HttpResult(404, error.message, { text: true });
    }
  };
  async function effectiveUser(context: Pick<RouteContext, 'auth'>, requested: string | null | undefined) {
    let id = requested;
    if (!id || id === zeroGuid) id = context.auth.UserId;
    if (!id || id === zeroGuid) throw new HttpResult(403);
    if (id !== context.auth.UserId && !context.auth.IsAdministrator) throw new HttpResult(403);
    const user = await users.getUser(id);
    if (!user) throw new HttpResult(404);
    return user;
  }
  const currentUser = (context: Pick<RouteContext, 'auth'>) => {
    if (!context.auth.User) throw new HttpResult(403);
    return context.auth.User;
  };

  add('POST', '/Playlists', async context => {
    const query = context.queryInput, body = context.body;
    const user = await effectiveUser(context, query.userId ?? body?.UserId);
    const name = query.name ?? body?.Name;
    if (name == null) throw Object.assign(new Error('A playlist name is required.'), { status: 500 });
    return invoke(service => service.create({ name, ids: query.ids.length ? query.ids : body?.Ids ?? [], user,
      mediaType: query.mediaType ?? body?.MediaType, users: body?.Users ?? [], isPublic: body?.IsPublic ?? false }));
  }, { body: true, optionalBody: true, bindBody: bindCreateBody, bindQuery: bindCreateQuery });

  add('GET', '/Playlists/{playlistId}', async context => {
    const id = guidValue(context.params.playlistId, 'playlistId');
    const { value, revision } = await invoke(service => service.getSnapshot(id, { user: currentUser(context), signal: context.signal }));
    return context.embyClient ? value : resourceSnapshot(context.request, 'playlist/' + id, value, revision);
  }, { abortOnDisconnect: true });

  add('POST', '/Playlists/{playlistId}', async context => {
    const id = guidValue(context.params.playlistId, 'playlistId');
    const check = !context.embyClient && configurationCheck(context.request, 'playlist/' + id, value => value);
    await invoke(service => service.update(id, {
      user: currentUser(context), ...updateBody(context.body), ...(check ? { check } : {})
    }));
    return noContent();
  }, { body: true, bodyParameter: 'updatePlaylistRequest' });

  add('GET', '/Playlists/{playlistId}/Users', context => invoke(service => service.getUsers(
    guidValue(context.params.playlistId, 'playlistId'), { user: currentUser(context), signal: context.signal })), { abortOnDisconnect: true });

  add('GET', '/Playlists/{playlistId}/Users/{userId}', context => invoke(service => service.getUser(
    guidValue(context.params.playlistId, 'playlistId'), guidValue(context.params.userId, 'userId'),
    { user: currentUser(context), signal: context.signal })), { abortOnDisconnect: true });

  add('POST', '/Playlists/{playlistId}/Users/{userId}', async context => {
    await invoke(service => service.updateUser(guidValue(context.params.playlistId, 'playlistId'),
      guidValue(context.params.userId, 'userId'), { user: currentUser(context), ...updateUserBody(context.body) }));
    return noContent();
  }, { body: true, bodyParameter: 'updatePlaylistUserRequest' });

  add('DELETE', '/Playlists/{playlistId}/Users/{userId}', async context => {
    await invoke(service => service.removeUser(guidValue(context.params.playlistId, 'playlistId'),
      guidValue(context.params.userId, 'userId'), { user: currentUser(context) }));
    return noContent();
  });

  add('GET', '/Playlists/{playlistId}/AddToPlaylistInfo', async context => {
    const user = await effectiveUser(context, guidValue(queryValue(context.query, 'userId'), 'userId'));
    const id = guidValue(context.params.playlistId, 'playlistId');
    const { value, revision } = await invoke(service => service.getAdditionSnapshot(id, commaGuidValues(context.query, 'ids'), { user }));
    return resourceSnapshot(context.request, 'playlist-add/' + id, value, revision);
  });
  add('POST', '/Playlists/{playlistId}/Items', async context => {
    const input = embyListMembers(context.body, context.embyClient);
    const userId = guidValue(queryValue(context.query, 'userId'), 'userId');
    if (userId && input?.userId && userId !== input.userId) throw new BindingError('UserId', 'Conflicting user IDs.');
    const user = await effectiveUser(context, userId ?? input?.userId);
    const position = integerValue(queryValue(context.query, 'position'), 'position');
    const id = guidValue(context.params.playlistId, 'playlistId');
    const check = input && configurationCheck(context.request, 'playlist-add/' + id, value => value);
    const count = await invoke(service => service.add(id, input?.ids ?? commaGuidValues(context.query, 'ids'),
      { user, position, ...(input && { skipDuplicates: input.skipDuplicates }), ...(check && { check }) }));
    return input ? { ItemAddedCount: count } : noContent();
  }, { body: true, optionalBody: true });

  const removeItems = async (context: RouteContext) => {
    const entries = commaStringValues(context.query, 'entryIds');
    await invoke(service => service.remove(guidValue(context.params.playlistId, 'playlistId'), entries, {
      user: context.auth.User, isApiKey: context.auth.IsApiKey,
      ...(context.embyClient && entries.some(id => id.startsWith('p')) ? { embyEntries: true } : {}),
    }));
    return noContent();
  };
  add('DELETE', '/Playlists/{playlistId}/Items', removeItems);
  add('POST', '/Playlists/{playlistId}/Items/Delete', removeItems);

  add('POST', '/Playlists/{playlistId}/Items/{itemId}/Move/{newIndex}', async context => {
    await invoke(service => service.move(guidValue(context.params.playlistId, 'playlistId'), context.params.itemId,
      integerValue(context.params.newIndex, 'newIndex'), { user: currentUser(context),
        ...(context.embyClient && context.params.itemId.startsWith('p') ? { embyEntries: true } : {}) }));
    return noContent();
  });

  add('GET', '/Playlists/{playlistId}/Items', async context => {
    const user = await effectiveUser(context, guidValue(queryValue(context.query, 'userId'), 'userId'));
    const startIndex = integerValue(queryValue(context.query, 'startIndex'), 'startIndex');
    const limit = integerValue(queryValue(context.query, 'limit'), 'limit');
    const dtoOptions: Record<string, string> = {};
    const scalarNames = new Set(['enableimages', 'enableuserdata', 'imagetypelimit']);
    const enumLists: Readonly<Record<string, readonly string[]>> = { fields: controllerItemFields, enableimagetypes: itemImageTypes };
    const collected = new Map<string, string[]>();
    const firstKey = new Map<string, string>();
    for (const [name, value] of context.query) {
      const lower = name.toLowerCase();
      if (scalarNames.has(lower)) {
        if (!firstKey.has(lower)) { firstKey.set(lower, name); dtoOptions[name] = value; }
      } else if (Object.hasOwn(enumLists, lower)) {
        if (!firstKey.has(lower)) firstKey.set(lower, name);
        const list = collected.get(lower) ?? [];
        list.push(value);
        collected.set(lower, list);
      }
    }
    for (const [lower, rawValues] of collected) {
      const parts = rawValues.length > 1 ? rawValues : rawValues[0]?.split(',').filter(Boolean) ?? [];
      const filtered = parts.flatMap(entry => {
        try {
          const matched = enumName(entry.trim(), enumLists[lower]);
          return typeof matched === 'string' ? [matched] : [];
        } catch { return []; }
      });
      const key = firstKey.get(lower);
      if (filtered.length && key !== undefined) dtoOptions[key] = filtered.join(',');
    }
    return invoke(service => service.getItems(guidValue(context.params.playlistId, 'playlistId'), {
      user, startIndex, limit, dtoOptions, signal: context.signal, ...(context.embyClient ? { embyEntries: true } : {})
    }));
  }, { abortOnDisconnect: true });

}
