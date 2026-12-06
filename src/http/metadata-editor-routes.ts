import { guidValue, httpError, notFound, noContent, queryValue } from './binding.js';
import { bindItemUpdate } from './item-update-binding.js';
import { registerItemLookupRoutes, type ItemLookupServices } from './item-lookup-routes.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ItemMetadataEditRequest } from '../metadata/item-update.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';

type UserOptions = { user?: RouteAuthentication['User'] };
interface MetadataEditorRouteServices extends ItemLookupServices {
  metadataEditor?: NonNullable<ItemLookupServices['metadataEditor']> & {
    updateContentType?(itemId: string | undefined, contentType: string | undefined, options?: UserOptions): unknown;
    get?(itemId: string | undefined, options?: UserOptions): unknown;
  };
  itemUpdates?: { update?(itemId: string | undefined, body: ItemMetadataEditRequest, options?: UserOptions): unknown };
}

export function registerMetadataEditorRoutes(add: RouteRegistrar, services: MetadataEditorRouteServices = {}) {
  const { metadataEditor, itemUpdates } = services;
  registerItemLookupRoutes(add, services);
  add('POST', '/Items/{itemId}/ContentType', async context => {
    if (!metadataEditor?.updateContentType) throw httpError(501, 'Content-type editing is not configured.');
    try {
      await metadataEditor.updateContentType(guidValue(context.params.itemId, 'itemId'), queryValue(context.query, 'contentType'), { user: context.auth.User });
      return noContent();
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { policy: 'RequiresElevation' });
  add('POST', '/Items/{itemId}', async context => {
    if (!itemUpdates?.update) throw httpError(501, 'Metadata editing is not configured.');
    try {
      await itemUpdates.update(guidValue(context.params.itemId, 'itemId'), context.body, { user: context.auth.User });
      return noContent();
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { policy: 'RequiresElevation', body: true, bodyParameter: 'request', bindBody: bindItemUpdate });
  add('GET', '/Items/{itemId}/MetadataEditor', async context => {
    if (!metadataEditor?.get) throw httpError(501, 'Metadata editor information is not configured.');
    const itemId = guidValue(context.params.itemId, 'itemId');
    try {
      return await metadataEditor.get(itemId, { user: context.auth.User });
    } catch (error) {
      if (failureProperty(error, 'status') === 404) return notFound();
      throw error;
    }
  }, { policy: 'RequiresElevation' });
}
