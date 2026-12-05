import { HttpResult, guidValue, httpError, noContent, notFound, commaGuidValues } from './binding.js';
import type { ChannelService } from '../library/channel-service.js';
import type { NativeItemEntity } from '../library/native-item-entity-contracts.js';
import type { UserSnapshot } from '../users/user-contracts.js';
import type { UserService } from '../users/user-service.js';
import type { RouteRegistrar } from './route-contracts.js';

const emptyId = (id: string | undefined) => !id || /^0{32}$/.test(id.replaceAll('-', ''));

type ChannelAccess = ReturnType<ChannelService['admitOperation']>;
interface ItemDeletionRouteServices {
  library?: {
    getDeletionItem(id: string | undefined, options?: { user?: UserSnapshot | null; channelAccess?: ChannelAccess }):
      Promise<{ item: NativeItemEntity; canDelete: unknown } | null | undefined>;
    deleteItem(item: NativeItemEntity, options: { DeleteFileLocation: boolean; DeleteFromExternalProvider: boolean },
      parent: undefined, notify: boolean, channelAccess?: ChannelAccess): unknown;
  };
  playlists?: { delete(id: string | undefined, options?: { user?: UserSnapshot | null; isApiKey?: boolean; channelAccess?: ChannelAccess }): unknown };
  users?: Pick<UserService, 'getUser'>;
  channels?: Pick<ChannelService, 'admitOperation'>;
}

export function registerItemDeletionRoutes(add: RouteRegistrar, { library, playlists, users, channels }: ItemDeletionRouteServices) {
  const userById = async (id: string | undefined) => {
    if (!users) throw httpError(501, 'Item deletion requires the authoritative user service.');
    return users.getUser(id || '00000000000000000000000000000000');
  };
  async function deleteItem(id: string | undefined, user: UserSnapshot | null, channelAccess?: ChannelAccess) {
    if (!library) throw httpError(501, 'Item deletion requires the native library lifecycle.');
    const target = await library.getDeletionItem(id, { user, channelAccess });
    if (!target) throw notFound();
    if (user && !target.canDelete) throw new HttpResult(401, 'Unauthorized access');
    if (target.item.Type === 'Playlist') {
      if (!playlists) throw httpError(501, 'Playlist deletion requires its serialized mutation lifecycle.');
      await playlists.delete(id, { user, isApiKey: user === null, channelAccess });
    } else await library.deleteItem(target.item, { DeleteFileLocation: true, DeleteFromExternalProvider: true }, undefined, true, channelAccess);
  }
  add('DELETE', '/Items/{itemId}', async context => {
    const id = guidValue(context.params.itemId, 'itemId');
    const channelAccess = channels?.admitOperation();
    try {
      const user = emptyId(context.auth.UserId) && context.auth.IsApiKey ? null : await userById(context.auth.UserId);
      if (!user && !context.auth.IsApiKey) throw notFound();
      await deleteItem(id, user, channelAccess);
      return noContent();
    } finally { await channelAccess?.release(); }
  });
  add('DELETE', '/Items', async context => {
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
