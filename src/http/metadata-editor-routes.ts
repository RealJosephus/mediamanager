import { guidValue, httpError, notFound, noContent, queryValue } from './binding.js';
import { bindItemUpdate } from './item-update-binding.js';
import { configurationCheck, resourceSnapshot } from './configuration-revision.js';
import { reviewedMediaWrite } from './reviewed-media-write.js';
import { registerItemLookupRoutes, type ItemLookupServices } from './item-lookup-routes.js';
import { failureProperty } from '../core/operation-failure.js';
import type { ItemMetadataEditRequest } from '../metadata/item-update.js';
import type { RouteAuthentication, RouteRegistrar } from './route-contracts.js';

type UserOptions = { user?: RouteAuthentication['User'] };
interface MetadataEditorRouteServices extends ItemLookupServices {
  metadataEditor?: NonNullable<ItemLookupServices['metadataEditor']> & {
    updateContentType?(itemId: string | undefined, contentType: string | undefined,
      options?: UserOptions & { check?: () => Promise<void> }): unknown;
    getSnapshot?(itemId: string | undefined, options?: UserOptions): Promise<{ value: unknown; revision: unknown }>;
  };
  itemUpdates?: { update?(itemId: string | undefined, body: ItemMetadataEditRequest,
    options?: UserOptions & { check?: () => Promise<void> }): unknown };
}

export function registerMetadataEditorRoutes(add: RouteRegistrar, services: MetadataEditorRouteServices = {}) {
  const { metadataEditor, itemUpdates } = services;
  registerItemLookupRoutes(add, services);
  add('POST', '/Items/{itemId}/ContentType', async context => {
    if (!metadataEditor?.updateContentType) throw httpError(501, 'Content-type editing is not configured.');
    try {
      const itemId = guidValue(context.params.itemId, 'itemId');
      const review = reviewedMediaWrite(metadataEditor, context, itemId);
      await metadataEditor.updateContentType(itemId, queryValue(context.query, 'contentType'), { user: context.auth.User, check: review?.check });
      return noContent();
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { policy: 'RequiresElevation' });
  add('POST', '/Items/{itemId}', async context => {
    if (!itemUpdates?.update) throw httpError(501, 'Metadata editing is not configured.');
    try {
      const itemId = guidValue(context.params.itemId, 'itemId'), user = context.auth.User;
      const verify = !context.embyClient && configurationCheck(context.request, 'metadata/' + itemId, value => value);
      const check = verify ? async () => {
        if (!metadataEditor?.getSnapshot) throw httpError(501, 'Metadata editor information is not configured.');
        verify((await metadataEditor.getSnapshot(itemId, { user })).revision);
      } : undefined;
      await itemUpdates.update(itemId, context.body, { user, check });
      return noContent();
    } catch (error) { if (failureProperty(error, 'status') === 404) return notFound(); throw error; }
  }, { policy: 'RequiresElevation', body: true, bodyParameter: 'request', bindBody: bindItemUpdate });
  add('GET', '/Items/{itemId}/MetadataEditor', async context => {
    if (!metadataEditor?.getSnapshot) throw httpError(501, 'Metadata editor information is not configured.');
    const itemId = guidValue(context.params.itemId, 'itemId');
    try {
      const { value, revision } = await metadataEditor.getSnapshot(itemId, { user: context.auth.User });
      return context.embyClient ? value : resourceSnapshot(context.request, 'metadata/' + itemId, value, revision);
    } catch (error) {
      if (failureProperty(error, 'status') === 404) return notFound();
      throw error;
    }
  }, { policy: 'RequiresElevation' });
}
