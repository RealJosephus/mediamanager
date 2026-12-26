import { HttpResult, guidValue, httpError, noContent, notFound, commaGuidValues } from './binding.js';
import { hasFileProtocol } from '../library/delete-permission.js';
import { configurationCheck, resourceSnapshot } from './configuration-revision.js';
import type { ChannelService } from '../library/channel-service.js';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';
import type { RouteRegistrar } from './route-contracts.js';

const emptyId = (id: string | undefined) => !id || /^0{32}$/.test(id.replaceAll('-', ''));

type ChannelAccess = ReturnType<ChannelService['admitOperation']>;
type DeletionCheck = (item: NativeItemEntity) => Promise<void>;
interface ItemDeletionRouteServices {
  library?: {
    getDeletionItem(id: string | undefined, options?: { user?: UserSnapshot | null; channelAccess?: ChannelAccess; review?: boolean }):
      Promise<{ item: NativeItemEntity; canDelete: unknown; revision?: unknown } | null | undefined>;
    deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: boolean; DeleteFromExternalProvider: boolean; verifyDeletion?: DeletionCheck },
      parent: undefined, notify: boolean, channelAccess?: ChannelAccess): unknown;
  };
  playlists?: { delete(id: string | undefined, options?: { user?: UserSnapshot | null; isApiKey?: boolean; channelAccess?: ChannelAccess;
    verifyDeletion?: DeletionCheck }): unknown };
  users?: Pick<UserService, 'getUser'>;
  channels?: Pick<ChannelService, 'admitOperation'>;
}

export function registerItemDeletionRoutes(add: RouteRegistrar, { library, playlists, users, channels }: ItemDeletionRouteServices) {
  const userById = async (id: string | undefined) => {
    if (!users) throw httpError(501, 'Item deletion requires the authoritative user service.');
    return users.getUser(id || '00000000000000000000000000000000');
  };
  async function deletionTarget(id: string | undefined, user: UserSnapshot | null, channelAccess?: ChannelAccess, review = false) {
    if (!library) throw httpError(501, 'Item deletion requires the native library lifecycle.');
    const target = await library.getDeletionItem(id, { user, channelAccess, review });
    if (!target) throw notFound();
    if (user && !target.canDelete) throw new HttpResult(401, 'Unauthorized access');
    if (review && !target.revision) throw httpError(503, 'Deletion revision checks are unavailable.');
    return { library, item: target.item, revision: target.revision };
  }
  async function deleteItem(id: string | undefined, user: UserSnapshot | null, channelAccess?: ChannelAccess, verifyDeletion?: DeletionCheck) {
    const target = await deletionTarget(id, user, channelAccess);
    const checks = verifyDeletion ? { verifyDeletion } : {};
    if (target.item.Type === 'Playlist') {
      if (!playlists) throw httpError(501, 'Playlist deletion requires its serialized mutation lifecycle.');
      await playlists.delete(id, { user, isApiKey: user === null, channelAccess, ...checks });
    } else await target.library.deleteItem(target.item, { DeleteFileLocation: true, DeleteFromExternalProvider: true, ...checks }, undefined, true, channelAccess);
  }
  // Emby Web submits the single-item dialog to the ID in the path. Its
  // multi-select action uses the separate IDs query below.
  for (const [method, path] of [['DELETE', '/Items/{itemId}'], ['POST', '/Items/{itemId}/Delete'],
    ['GET', '/Items/{itemId}/DeleteInfo']] as const) add(method, path, async context => {
    const id = guidValue(context.params.itemId, 'itemId');
    const channelAccess = channels?.admitOperation();
    try {
      const user = emptyId(context.auth.UserId) && context.auth.IsApiKey ? null : await userById(context.auth.UserId);
      if (!user && !context.auth.IsApiKey) throw notFound();
      const scope = 'delete/' + id + '/' + (user?.Id ?? 'api');
      if (method === 'GET') {
        const { item, revision } = await deletionTarget(id, user, channelAccess, !context.embyClient);
        // Logical lists remove only the list. Never present member paths or
        // internal playlist storage as media about to be deleted.
        const physical = item.Type !== 'Playlist' && item.Type !== 'BoxSet' && item.SourceType !== 'Channel' && hasFileProtocol(item);
        const preview = { Paths: physical && item.Path ? [item.Path] : [] };
        return context.embyClient ? preview : resourceSnapshot(context.request, scope, preview, revision);
      }
      const check = configurationCheck(context.request, scope, revision => revision);
      await deleteItem(id, user, channelAccess, check && (async item => {
        const current = user && await userById(context.auth.UserId);
        if (user && (!current || current.Policy.IsDisabled)) throw new HttpResult(403);
        const target = await deletionTarget(id, current, channelAccess, true);
        if (item.Type !== target.item.Type || item.Path !== target.item.Path) throw new HttpResult(412);
        check(target.revision);
        context.signal.throwIfAborted();
      }));
      return noContent();
    } finally { await channelAccess?.release(); }
  });
  for (const [method, path] of [['DELETE', '/Items'], ['POST', '/Items/Delete']] as const) add(method, path, async context => {
    const ids = commaGuidValues(context.query, 'ids');
    const channelAccess = channels?.admitOperation();
    try {
      const user = !context.auth.IsApiKey && !emptyId(context.auth.UserId) ? await userById(context.auth.UserId) : null;
      if (!context.auth.IsApiKey && !emptyId(context.auth.UserId) && !user) throw httpError(404, 'User not found.');
      if (!context.auth.IsApiKey && !user) throw new HttpResult(401, 'Unauthorized access');
      // Native commits each DeleteItem before looking up the next requested ID.
      // Preserve duplicates and all earlier prefixes; never preflight the batch.
      for (const id of ids) await deleteItem(id, user, channelAccess);
      return noContent();
    } finally { await channelAccess?.release(); }
  });
}
